// The whole journey through HTTP, against a local copy of the repository.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createApp } from '../server.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), 'cms-test-'));
const remote = path.join(dir, 'remote.git');
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.org', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
const ORIGIN = 'https://site.example';
let app, base;

function client() {
  let cookie = '';
  return async (method, route, body, headers = {}) => {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(`${base}/admin/api${route}`, {
      method,
      headers: {
        Origin: ORIGIN,
        Cookie: cookie,
        'X-Nf-Site-Id': 'the-site',
        'Content-Type': raw ? 'application/octet-stream' : 'application/json',
        ...headers,
      },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') ?? '';
    return {
      status: res.status,
      set,
      value: type.includes('json') ? await res.json() : await res.arrayBuffer(),
    };
  };
}
async function finish(call, job) {
  for (let j = job.value; ; j = (await call('GET', `/job?id=${j.id}`)).value) {
    if (['done', 'failed'].includes(j.state)) return j;
    await new Promise((r) => setTimeout(r, 50));
  }
}
async function account(email, role) {
  const { token } = app.auth.invite({ email, name: `The ${role}`, role }, 'test');
  const call = client();
  const res = await call('POST', '/set-password', { token, password: 'violet harbour tuesday' });
  assert.equal(res.status, 200);
  return call;
}
const show = (file, ref = 'main') => git(remote, 'show', `${ref}:${file}`);

before(async () => {
  const work = path.join(dir, 'work');
  for (const part of [
    'src/content',
    'src/assets/uploads',
    'public/files',
    'cms/fields.yml',
    'package-lock.json',
  ])
    cpSync(path.join(root, part), path.join(work, part), { recursive: true });
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'content: start');
  git(dir, 'clone', '-q', '--bare', work, remote);
  app = await createApp({
    data: path.join(dir, 'data'),
    remote,
    publicUrl: ORIGIN,
    previewUrl: 'https://preview.example',
    netlifySite: 'the-site',
    smtp: null,
    build: false,
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => {
  app?.server.closeAllConnections();
  app?.server.close();
  rmSync(dir, { recursive: true, force: true });
});

test('nothing is readable or writable without signing in', async () => {
  const call = client();
  for (const [method, route] of [
    ['GET', '/me'],
    ['GET', '/entry?key=home'],
    ['PUT', '/entry?key=home'],
    ['POST', '/publish'],
    ['GET', '/users'],
    ['POST', '/media?folder=events&name=a.jpg'],
    ['GET', '/thumb?path=/src/assets/uploads/brand/logo-cross.png'],
  ])
    assert.equal(
      (await call(method, route, method === 'GET' ? undefined : {})).status,
      401,
      `${method} ${route}`
    );
});

test('an editor changes a text, adds a photo, publishes, then goes back', async () => {
  const call = await account('editor@example.org', 'editor');
  const photo = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: '#2e5984' } })
    .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '46/1 0/1 0/1' } })
    .jpeg()
    .toBuffer();
  const upload = await call('POST', '/media?folder=events&name=Photo%20d%E2%80%99%C3%A9t%C3%A9.JPG', photo);
  assert.equal(upload.value.path, '/src/assets/uploads/events/photo-dete.webp');

  const key = 'events/2026-10-15-lucae-lab-camposampiero';
  const url = `/entry?key=${encodeURIComponent(key)}`;
  const original = (await call('GET', url)).value;
  const data = {
    ...original.data,
    title: 'A better title',
    gallery: [...original.data.gallery, upload.value.path],
  };
  const saved = await call('PUT', url, { data, version: 0 });
  assert.equal(saved.value.draft.version, 1);
  // A second person, with an old version of the draft, does not overwrite it.
  assert.equal((await call('PUT', url, { data, version: 0 })).status, 409);
  assert.equal((await call('GET', '/drafts')).value[0].changes.length, 2);

  const job = await finish(call, await call('POST', '/publish', { keys: [key] }));
  assert.equal(job.state, 'done', job.error);
  assert.match(show(`src/content/${key}.md`), /title: "A better title"/);
  assert.equal(
    git(remote, 'log', '-1', '--format=%an|%s', 'main'),
    'The editor|content: update event “A better title”'
  );
  const written = execFileSync('git', ['show', 'main:src/assets/uploads/events/photo-dete.webp'], {
    cwd: remote,
  });
  const meta = await sharp(written).metadata();
  assert.deepEqual([meta.width, meta.exif], [2000, undefined]);
  assert.equal((await call('GET', '/drafts')).value.length, 0);

  const { items } = (await call('GET', '/history')).value;
  assert.equal(items[0].author, 'The editor');
  const undo = await call('POST', '/undo', { sha: items[0].sha });
  assert.deepEqual(undo.value.keys, [key]);
  assert.equal((await finish(call, await call('POST', '/publish', { keys: [key] }))).state, 'done');
  assert.deepEqual((await call('GET', url)).value.data, original.data);
});

test('a new event gets its address from its date and title; deleting it can be undone', async () => {
  const call = await account('second@example.org', 'editor');
  let entry = (await call('POST', '/entry', { collection: 'events', data: { title: 'First idea' } })).value;
  const failed = await finish(call, await call('POST', '/publish', { keys: [entry.key] }));
  assert.equal(failed.state, 'failed');
  assert.deepEqual(failed.details.problems[0].errors.map((e) => e.path).sort(), [
    'category',
    'startDate',
    'summary',
  ]);
  entry = (
    await call('PUT', `/entry?key=${entry.key}`, {
      version: entry.draft.version,
      data: { title: 'Final title', category: 'lucae-lab', startDate: '2027-05-01', summary: 'Hello' },
    })
  ).value;
  assert.equal(entry.key, 'events/2027-05-01-final-title');
  assert.equal((await finish(call, await call('POST', '/publish', { keys: [entry.key] }))).state, 'done');
  await call('DELETE', `/entry?key=${entry.key}`);
  assert.equal((await finish(call, await call('POST', '/publish', { keys: [entry.key] }))).state, 'done');
  assert.throws(() => show(`src/content/${entry.key}.md`));
  const { items } = (await call('GET', '/history')).value;
  assert.equal(items[0].items[0].action, 'deleted');
  await call('POST', '/undo', { sha: items[0].sha });
  assert.equal((await finish(call, await call('POST', '/publish', { keys: [entry.key] }))).state, 'done');
  assert.match(show(`src/content/${entry.key}.md`), /Final title/);
});

test('a change made elsewhere is detected, and never lost silently', async () => {
  const call = await account('third@example.org', 'editor');
  const { data } = (await call('GET', '/entry?key=navigation')).value;
  data.header[0].label = 'Mine';
  await call('PUT', '/entry?key=navigation', { data, version: 0 });
  const other = path.join(dir, 'other');
  git(dir, 'clone', '-q', remote, other);
  execFileSync('sed', [
    '-i',
    '0,/"label": "[^"]*"/s//"label": "Theirs"/',
    path.join(other, 'src/content/settings/navigation.json'),
  ]);
  git(other, 'commit', '-qam', 'content: elsewhere');
  git(other, 'push', '-q');
  const job = await finish(call, await call('POST', '/publish', { keys: ['navigation'] }));
  assert.equal(job.details.conflict, 'navigation');
  assert.match(show('src/content/settings/navigation.json'), /Theirs/);
  assert.equal(
    (await finish(call, await call('POST', '/publish', { keys: ['navigation'], force: true }))).state,
    'done'
  );
  assert.match(show('src/content/settings/navigation.json'), /Mine/);
});

test('a large file sent in parts is put back together, in any order', async () => {
  const call = await account('parts@example.org', 'editor');
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4'), randomBytes(5_000_000)]);
  const PART = 2 * 1024 * 1024;
  const send = (part) =>
    call(
      'POST',
      `/media?kind=file&name=Big.pdf&upload=abc&parts=3&part=${part}`,
      pdf.subarray(part * PART, (part + 1) * PART)
    );
  assert.deepEqual((await send(1)).value, {});
  assert.deepEqual((await send(1)).value, {});
  await send(0);
  const { path: saved } = (await send(2)).value;
  assert.equal(saved, '/files/big.pdf');
  const { file } = app.db.prepare('SELECT file FROM media WHERE path = ?').get(`public${saved}`);
  assert.ok(readFileSync(file).equals(pdf));
  assert.equal(
    (await call('POST', '/media?kind=file&name=x.pdf&upload=y&parts=500&part=0', pdf.subarray(0, 9))).status,
    413
  );
});

test('editors and administrators have different rights', async () => {
  const editor = await account('fourth@example.org', 'editor');
  assert.equal((await editor('GET', '/users')).status, 403);
  assert.equal((await editor('GET', '/entry?key=seo')).status, 403);
  assert.equal((await editor('POST', '/publish', { keys: ['seo'] })).value.state !== 'done', true);
  const admin = await account('admin@example.org', 'admin');
  const { users } = (await admin('GET', '/users')).value;
  assert.ok(!JSON.stringify(users).includes('scrypt'));
  const target = users.find((u) => u.email === 'fourth@example.org');
  await admin('PATCH', '/users', { id: target.id, disabled: true });
  assert.equal((await editor('GET', '/me')).status, 401, 'a disabled account is signed out at once');
  const me = users.find((u) => u.email === 'admin@example.org');
  assert.equal((await admin('PATCH', '/users', { id: me.id, role: 'editor' })).status, 400);
});

test('foreign sites, wrong files and wrong paths are refused', async () => {
  const call = await account('fifth@example.org', 'editor');
  assert.equal(
    (await call('PUT', '/entry?key=home', { data: {} }, { Origin: 'https://evil.example' })).status,
    403
  );
  assert.equal(
    (await call('POST', '/media?folder=events&name=a.jpg', Buffer.from('<svg onload=alert(1)>'))).status,
    400
  );
  assert.equal((await call('POST', '/media?folder=../..&name=a.jpg', Buffer.from('x'))).status, 400);
  assert.equal((await call('POST', '/media?kind=file&name=a.pdf', Buffer.from('MZ'))).status, 400);
  for (const p of [
    '/src/assets/uploads/../../content/settings/home.json',
    '/etc/passwd',
    '/files/../../package-lock.json',
  ])
    assert.equal((await call('GET', `/thumb?path=${encodeURIComponent(p)}`)).status, 404, p);
  for (const key of ['events/../../x', 'unknown', 'home/x', 'events'])
    assert.equal((await call('GET', `/entry?key=${encodeURIComponent(key)}`)).status, 404, key);
  assert.equal((await call('GET', '/version?key=home&sha=--output=x')).status, 404);
});

test('repeated wrong passwords lock the account, whatever the address; the e-mailed link unlocks it', async () => {
  await account('locked@example.org', 'editor');
  const call = client();
  const attempt = (password, i) =>
    call(
      'POST',
      '/login',
      { email: 'Locked@example.org', password },
      { 'X-Nf-Client-Connection-Ip': `10.0.0.${i}` }
    );
  const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => attempt('wrong', i)));
  assert.deepEqual(answers.map((r) => r.status).sort(), [401, 401, 401, 401, 401, 401, 429, 429]);
  assert.equal((await attempt('violet harbour tuesday', 99)).status, 429);
  const { token } = app.auth.requestReset('locked@example.org', '10.0.0.9');
  assert.equal(
    (await call('POST', '/set-password', { token, password: 'locked locked locked' })).status,
    400
  );
  assert.equal(
    (await call('POST', '/set-password', { token, password: 'orchard winter violin' })).status,
    200
  );
  assert.equal(
    (await call('POST', '/set-password', { token, password: 'orchard winter violin' })).status,
    410
  );
  const ok = await attempt('orchard winter violin', 100);
  assert.equal(ok.status, 200);
  assert.match(ok.set, /^__Secure-sl_cms=.*HttpOnly; SameSite=Strict;.*Secure$/);
  const unknown = await call('POST', '/forgot', { email: 'nobody@example.org' });
  assert.deepEqual([unknown.status, unknown.value], [200, {}]);
});

test('the admin does not answer on the preview domain', async () => {
  const res = await fetch(`${base}/admin`, {
    headers: { 'X-Forwarded-Host': 'preview.example' },
    redirect: 'manual',
  });
  assert.equal(res.headers.get('location'), `${ORIGIN}/admin`);
  const home = await fetch(`${base}/`);
  assert.equal(home.status, 404);
  assert.ok(
    !existsSync(path.join(dir, 'data/previews')) || !readdirSync(path.join(dir, 'data/previews')).length
  );
});

test('the relay pushes content only, and only on top of the current version', () => {
  const work = path.join(dir, 'relay-work');
  git(dir, 'clone', '-q', remote, work);
  const relay = (change) => {
    git(work, 'fetch', '-q');
    git(work, 'checkout', '-q', '--force', '--detach', 'origin/main');
    git(work, 'clean', '-fdq');
    change();
    git(work, 'add', '-A');
    git(work, 'commit', '-qm', 'relay');
    git(work, 'update-ref', 'refs/cms/publish', 'HEAD');
    git(work, 'bundle', 'create', '-q', '../b', 'refs/cms/publish', '^HEAD^');
    return execFileSync('bash', [path.join(root, 'cms/deploy/relay.sh')], {
      input: readFileSync(path.join(dir, 'b')),
      env: { PATH: process.env.PATH, RELAY_REPO: path.join(dir, 'relay.git'), RELAY_REMOTE: remote },
      stdio: ['pipe', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
  };
  const write = (file) => () => {
    mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    writeFileSync(path.join(work, file), 'x');
  };
  assert.equal(relay(write('src/content/events/2027-01-01-a.md')), 'ok');
  assert.equal(show('src/content/events/2027-01-01-a.md'), 'x');
  for (const file of ['.github/workflows/x.yml', 'package.json', 'src/pages/x.astro', 'public/files/x.html'])
    assert.match(relay(write(file)), /^refused/, file);
  assert.match(
    relay(() => symlinkSync('/etc/passwd', path.join(work, 'src/content/events/b.md'))),
    /^refused/
  );
  assert.match(
    relay(() => {
      write('src/content/c.md')();
      git(work, 'add', '-A');
      git(work, 'commit', '-qm', 'first');
      write('src/content/d.md')();
    }),
    /^(rejected|unreadable)/
  );
});
