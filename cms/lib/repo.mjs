import { execFile } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { connect } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { UserError } from './errors.mjs';

const run = promisify(execFile);
const CONTENT = ['src/content', 'src/assets/uploads', 'public/files'];
const SHA = /^[0-9a-f]{40}$/;

/**
 * Two working copies of the repository:
 *  - `repo`  : exactly what is published (read by the forms);
 *  - `build` : where drafts are applied, built, then committed.
 */
export function createRepo(config) {
  const repoDir = path.join(config.cache, 'repo');
  const buildDir = path.join(config.cache, 'build');
  const env = { PATH: process.env.PATH, HOME: config.cache, LANG: 'C.UTF-8', GIT_TERMINAL_PROMPT: '0' };

  const git = async (cwd, ...args) => {
    const { stdout } = await run('git', args, { cwd, env, maxBuffer: 64 * 1024 * 1024, timeout: 90_000 });
    return stdout;
  };
  const gitRaw = async (...args) => {
    const { stdout } = await run('git', args, {
      cwd: repoDir,
      env,
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
      encoding: 'buffer',
    });
    return stdout;
  };

  let lastFetch = 0;
  let fetching = null;

  async function init() {
    await mkdir(config.cache, { recursive: true });
    if (!existsSync(path.join(repoDir, '.git')))
      await git(config.cache, 'clone', '-q', '-b', config.branch, config.remote, repoDir);
    if (!existsSync(path.join(buildDir, '.git'))) {
      await git(repoDir, 'worktree', 'prune');
      await git(repoDir, 'worktree', 'add', '-q', '--detach', buildDir, `origin/${config.branch}`);
    }
    await refresh(true).catch((e) => console.error('[repo] first refresh failed:', e.message));
    if (config.build)
      installSite().catch((e) => console.error('[repo] installation of the site failed:', e.message));
  }

  /** Brings `repo` up to date with GitHub; at most twice a minute unless forced. */
  async function refresh(force = false) {
    if (fetching) await fetching.catch(() => {});
    if (!force && Date.now() - lastFetch < 30_000) return;
    fetching = (async () => {
      lastFetch = Date.now();
      await git(repoDir, 'fetch', '-q', 'origin', config.branch);
      await git(repoDir, 'reset', '-q', '--hard', `origin/${config.branch}`);
    })();
    try {
      await fetching;
    } finally {
      fetching = null;
    }
  }

  /** One installation at a time; started when the CMS starts, so that the first preview is fast. */
  let installing = Promise.resolve();
  const installSite = () => (installing = installing.catch(() => {}).then(install));

  async function install() {
    const lock = await readFile(path.join(buildDir, 'package-lock.json'));
    const hash = createHash('sha256').update(lock).digest('hex');
    const stamp = path.join(buildDir, 'node_modules', '.cms-lock');
    if (existsSync(stamp) && (await readFile(stamp, 'utf8')) === hash) return;
    await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: buildDir,
      env,
      timeout: 300_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    await writeFile(stamp, hash);
  }

  /** The CMS holds no GitHub credential: cms/deploy/relay.sh checks the commit and pushes it. */
  async function handOver(sha) {
    const bundle = path.join(config.cache, 'publish.bundle');
    await git(buildDir, 'update-ref', 'refs/cms/publish', sha);
    await git(buildDir, 'bundle', 'create', '-q', bundle, 'refs/cms/publish', `^${sha}^`);
    const answer = await new Promise((resolve, reject) => {
      const socket = connect({ path: config.relay, allowHalfOpen: true });
      let text = '';
      socket.setEncoding('utf8');
      socket.setTimeout(170_000, () => socket.destroy(new Error('The relay did not answer')));
      socket.on('data', (chunk) => (text += chunk));
      socket.on('end', () => (socket.end(), resolve(text.trim())));
      socket.on('error', reject);
      createReadStream(bundle).on('error', reject).pipe(socket);
    });
    if (answer !== 'ok') throw Object.assign(new Error(`Relay: ${answer}`), { stderr: answer });
  }

  return {
    repoDir,
    buildDir,
    init,
    refresh,

    async head() {
      return (await git(repoDir, 'rev-parse', 'HEAD')).trim();
    },

    async read(file) {
      return readFile(path.join(repoDir, file), 'utf8').catch(() => null);
    },

    path: (file) => path.join(repoDir, file),
    exists: (file) => existsSync(path.join(repoDir, file)),

    async list(folder) {
      return readdir(path.join(repoDir, folder)).catch(() => []);
    },

    /** Starts from the published site, then applies the changes: [{ file, text | from | remove }]. */
    async prepare(changes) {
      await git(buildDir, 'checkout', '-q', '--force', '--detach', `origin/${config.branch}`);
      await git(buildDir, 'clean', '-fdq');
      for (const change of changes) {
        const target = path.join(buildDir, change.file);
        if (!target.startsWith(buildDir + path.sep)) throw new Error('Unexpected path');
        if (change.remove) {
          await rm(target, { force: true });
          continue;
        }
        await mkdir(path.dirname(target), { recursive: true });
        if (change.text !== undefined) await writeFile(target, change.text);
        else await cp(change.from, target);
      }
    },

    /** Builds the prepared copy; the result is moved to `output`. */
    async build(output) {
      await installSite();
      await rm(path.join(buildDir, 'dist'), { recursive: true, force: true });
      try {
        await run('nice', ['-n', '15', process.execPath, 'node_modules/astro/bin/astro.mjs', 'build'], {
          cwd: buildDir,
          env: {
            ...env,
            SITE_URL: config.siteUrl,
            ASTRO_TELEMETRY_DISABLED: '1',
            NODE_OPTIONS: '--max-old-space-size=700',
          },
          timeout: 180_000,
          maxBuffer: 16 * 1024 * 1024,
        });
      } catch (error) {
        const log = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
        console.error('[build]', log.slice(-3000));
        const reason = /(?:\*\*|→|✖)?\s*([\w.]+):\s*(Invalid|Expected|Required|Image paths)[^\n]*/.exec(
          log
        )?.[0];
        throw new UserError(
          `The site could not be generated with these changes, so nothing was published.${reason ? ` Detail: ${reason.trim()}` : ''}`,
          422
        );
      }
      await mkdir(path.dirname(output), { recursive: true });
      await rename(path.join(buildDir, 'dist'), output);
    },

    /** Commits the prepared copy and pushes it. Returns the commit, or null when nothing changed. */
    async commit({ message, author }) {
      await git(
        buildDir,
        'add',
        '-A',
        '--',
        ...CONTENT.filter((dir) => existsSync(path.join(buildDir, dir)))
      );
      const staged = await git(buildDir, 'diff', '--cached', '--name-only');
      if (!staged.trim()) return null;
      const name = author.replace(/[<>\r\n]/g, '');
      await git(
        buildDir,
        '-c',
        'user.name=Societas Lucae CMS',
        '-c',
        `user.email=${config.commitEmail}`,
        'commit',
        '-q',
        '--no-verify',
        `--author=${name} <${config.commitEmail}>`,
        '-m',
        message
      );
      const sha = (await git(buildDir, 'rev-parse', 'HEAD')).trim();
      if (config.relay) await handOver(sha);
      else await git(buildDir, 'push', '-q', 'origin', `HEAD:refs/heads/${config.branch}`);
      await refresh(true);
      return sha;
    },

    async log({ file, limit = 60, skip = 0 } = {}) {
      const out = await git(
        repoDir,
        'log',
        `-n${limit}`,
        `--skip=${skip}`,
        '--no-merges',
        '--name-status',
        '--no-renames',
        '--format=%x1e%H%x1f%an%x1f%aI%x1f%s',
        '--',
        ...(file ? [file] : CONTENT)
      );
      return out
        .split('\x1e')
        .slice(1)
        .map((block) => {
          const [head, ...lines] = block.split('\n');
          const [sha, author, date, subject] = head.split('\x1f');
          const files = lines
            .filter(Boolean)
            .map((line) => line.split('\t'))
            .map(([status, name]) => ({ status, name }));
          return { sha, author, date, subject, files };
        });
    },

    /** Text of a file at a commit (or just before it); null when it did not exist. */
    async show(sha, file, before = false) {
      if (!SHA.test(sha)) throw new UserError('Unknown version.', 404);
      return git(repoDir, 'show', `${sha}${before ? '^' : ''}:${file}`).catch(() => null);
    },

    /** Finds a file that is no longer on the site but still in the history. */
    async recover(file) {
      const sha = (await git(repoDir, 'log', '-n1', '--diff-filter=AM', '--format=%H', '--', file)).trim();
      return sha ? gitRaw('show', `${sha}:${file}`).catch(() => null) : null;
    },

    async contains(ancestor, commit) {
      if (!SHA.test(ancestor) || !SHA.test(commit)) return false;
      return git(repoDir, 'merge-base', '--is-ancestor', ancestor, commit).then(
        () => true,
        () => false
      );
    },
  };
}
