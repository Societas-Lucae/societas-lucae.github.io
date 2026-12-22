import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  blobHash,
  diffEntries,
  entryFile,
  entrySlug,
  loadDefinitions,
  mediaPaths,
  mergeFields,
  parseEntry,
  serializeEntry,
  validate,
} from './content.mjs';
import { audit } from './db.mjs';
import { UserError } from './errors.mjs';

const LOCAL_FIELDS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fields.yml');
const DAY = 86_400_000;

export function createService({ config, db, repo, media }) {
  const previewsDir = path.join(config.cache, 'previews');
  const q = {
    draft: db.prepare('SELECT * FROM drafts WHERE key = ?'),
    drafts: db.prepare('SELECT * FROM drafts ORDER BY updated_at DESC'),
    remove: db.prepare('DELETE FROM drafts WHERE key = ?'),
  };

  // --- Definitions ----------------------------------------------------------
  let definitions = { hash: null, list: [] };
  async function defs() {
    const text = (await repo.read('cms/fields.yml')) ?? readFileSync(LOCAL_FIELDS, 'utf8');
    const hash = blobHash(text);
    if (hash !== definitions.hash) definitions = { hash, list: loadDefinitions(text) };
    return definitions.list;
  }

  async function locate(key, user) {
    const [name, slug = '', extra] = String(key).split('/');
    const def = (await defs()).find((d) => d.name === name);
    if (!def || extra !== undefined || (def.file ? slug : !slug))
      throw new UserError('This content does not exist.', 404);
    if (def.adminOnly && user && user.role !== 'admin')
      throw new UserError('Only an administrator can change this.', 403);
    const file = entryFile(def, slug);
    if (!file) throw new UserError('This content does not exist.', 404);
    return { def, slug, file, key: def.file ? def.name : `${def.name}/${slug}` };
  }

  async function published(entry) {
    const text = await repo.read(entry.file);
    return text === null ? null : { data: parseEntry(entry.def, text), hash: blobHash(text) };
  }

  const titleOf = (def, data) => {
    if (def.file) return def.label;
    const text = data?.[def.title] || data?.[def.titleFallback] || 'Untitled';
    return text.length > 90 ? `${text.slice(0, 88).trimEnd()}…` : text;
  };
  const urlOf = (def, slug) => def.url.replace('{slug}', slug);
  const isHidden = (def, data) =>
    Object.entries(def.hiddenWhen ?? {}).some(([name, value]) => {
      const field = def.fields.find((f) => f.name === name);
      return (data[name] ?? field?.default) === value;
    });

  // --- Reading --------------------------------------------------------------
  async function list(name, user) {
    const def = (await defs()).find((d) => d.name === name && !d.file);
    if (!def) throw new UserError('This content does not exist.', 404);
    if (def.adminOnly && user.role !== 'admin')
      throw new UserError('Only an administrator can see this.', 403);
    const slugs = new Map();
    for (const filename of await repo.list(def.folder))
      if (filename.endsWith(`.${def.ext}`) && !filename.startsWith('_'))
        slugs.set(filename.slice(0, -def.ext.length - 1), null);
    for (const draft of q.drafts.all())
      if (draft.key.startsWith(`${name}/`)) slugs.set(draft.key.slice(name.length + 1), draft);
    const items = [];
    for (const [slug, draft] of slugs) {
      const live = draft ? null : await published({ def, file: `${def.folder}/${slug}.${def.ext}` });
      const data = draft ? JSON.parse(draft.data) : live?.data;
      if (!data) continue;
      items.push({
        key: `${name}/${slug}`,
        slug,
        title: titleOf(def, data),
        subtitle: (def.subtitle ?? []).map((f) => data[f]).filter(Boolean),
        thumbnail: def.thumbnail ? data[def.thumbnail] || null : null,
        group: def.filter ? data[def.filter] : null,
        sort: data[(def.sort ?? 'title').replace('-', '')] ?? null,
        hidden: isHidden(def, data),
        state: draft ? (draft.deleted ? 'deleted' : draft.is_new ? 'new' : 'changed') : 'published',
        updatedBy: draft?.updated_by,
        updatedAt: draft?.updated_at,
      });
    }
    const descending = def.sort?.startsWith('-') ? -1 : 1;
    const rank = (v) => (typeof v === 'number' ? v : String(v ?? ''));
    items.sort((a, b) => {
      const [x, y] = [rank(a.sort), rank(b.sort)];
      const order =
        typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return order * descending || a.title.localeCompare(b.title);
    });
    return items;
  }

  async function get(key, user) {
    const entry = await locate(key, user);
    const live = await published(entry);
    const draft = q.draft.get(entry.key);
    if (!live && !draft) throw new UserError('This content does not exist any more.', 404);
    const data = draft ? JSON.parse(draft.data) : live.data;
    return {
      key: entry.key,
      collection: entry.def.name,
      title: titleOf(entry.def, data),
      data,
      published: live?.data ?? null,
      url: urlOf(entry.def, entry.slug),
      hidden: isHidden(entry.def, data),
      draft: draft && {
        version: draft.version,
        by: draft.updated_by,
        at: draft.updated_at,
        isNew: Boolean(draft.is_new),
        deleted: Boolean(draft.deleted),
        conflict: Boolean(live) && !draft.is_new && draft.base !== live.hash,
      },
    };
  }

  // --- Drafts ---------------------------------------------------------------
  function store(key, { data, deleted = false, isNew = false, base = null }, user) {
    db.prepare(
      `INSERT INTO drafts (key, data, deleted, is_new, base, version, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(key) DO UPDATE SET data = excluded.data, deleted = excluded.deleted, is_new = excluded.is_new,
         base = excluded.base, version = version + 1, updated_by = excluded.updated_by, updated_at = excluded.updated_at`
    ).run(key, JSON.stringify(data), Number(deleted), Number(isNew), base, user.name, Date.now());
  }

  async function freeSlug(def, data, current) {
    const base = entrySlug(def, data) || def.singular;
    for (let i = 1; ; i++) {
      const slug = i > 1 ? `${base}-${i}` : base;
      if (slug === current) return slug;
      if (!repo.exists(entryFile(def, slug)) && !q.draft.get(`${def.name}/${slug}`)) return slug;
    }
  }

  async function create(name, data, user) {
    const def = (await defs()).find((d) => d.name === name && !d.file && !d.fixed);
    if (!def) throw new UserError('This content cannot be created here.', 404);
    if (def.adminOnly && user.role !== 'admin')
      throw new UserError('Only an administrator can change this.', 403);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new UserError('Nothing to save.');
    const key = `${def.name}/${await freeSlug(def, data)}`;
    store(key, { data, isNew: true }, user);
    return get(key, user);
  }

  async function save(key, { data, version }, user) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new UserError('Nothing to save.');
    const entry = await locate(key, user);
    const draft = q.draft.get(entry.key);
    const live = await published(entry);
    if (!draft && !live) throw new UserError('This content does not exist any more.', 404);
    if ((draft?.version ?? 0) !== (version ?? 0))
      throw new UserError(
        draft
          ? `${draft.updated_by} has just changed this draft. Reload the page to see the latest version.`
          : 'This draft has been published or discarded in the meantime. Reload the page.',
        409
      );
    if (!draft && JSON.stringify(data) === JSON.stringify(live.data)) return get(entry.key, user);
    let target = entry.key;
    // The address of an entry follows its title until the first publication.
    if (draft?.is_new) {
      target = `${entry.def.name}/${await freeSlug(entry.def, data, entry.slug)}`;
      if (target !== entry.key) db.prepare('UPDATE drafts SET key = ? WHERE key = ?').run(target, entry.key);
    }
    store(target, { data, isNew: Boolean(draft?.is_new), base: draft ? draft.base : live.hash }, user);
    return get(target, user);
  }

  async function discard(key, user) {
    const entry = await locate(key, user);
    const draft = q.draft.get(entry.key);
    if (!draft) return;
    q.remove.run(entry.key);
    audit(db, user.email, 'draft-discarded', `${entry.key} ${draft.data}`.slice(0, 20_000));
  }

  async function remove(key, user) {
    const entry = await locate(key, user);
    if (entry.def.file || entry.def.fixed) throw new UserError('This page cannot be deleted.');
    const draft = q.draft.get(entry.key);
    const live = await published(entry);
    if (!live) {
      await discard(key, user);
      return { discarded: true };
    }
    if (entry.def.name === 'eventCategories') {
      const used = (await list('events', user)).filter(
        (e) => e.group === entry.slug && e.state !== 'deleted'
      );
      if (used.length)
        throw new UserError(`This category still contains ${used.length} event(s). Move them first.`);
    }
    store(
      entry.key,
      { data: draft ? JSON.parse(draft.data) : live.data, deleted: true, base: live.hash },
      user
    );
    return { discarded: false };
  }

  async function pending(user) {
    const out = [];
    for (const draft of q.drafts.all()) {
      const entry = await locate(draft.key).catch(() => null);
      if (!entry || (entry.def.adminOnly && user.role !== 'admin')) continue;
      const live = await published(entry);
      const data = JSON.parse(draft.data);
      out.push({
        key: draft.key,
        section: entry.def.label,
        title: titleOf(entry.def, data),
        state: draft.deleted ? 'deleted' : draft.is_new ? 'new' : 'changed',
        by: draft.updated_by,
        at: draft.updated_at,
        conflict: Boolean(live) && !draft.is_new && draft.base !== live.hash,
        changes: draft.deleted ? [] : diffEntries(entry.def, live?.data ?? {}, data),
      });
    }
    return out;
  }

  // --- Preview and publishing -----------------------------------------------
  async function collect(keys, user, { force }) {
    if (!Array.isArray(keys) || !keys.length) throw new UserError('Nothing to publish.');
    const entries = [];
    for (const key of new Set(keys)) {
      const entry = await locate(key, user);
      const draft = q.draft.get(entry.key);
      if (!draft) throw new UserError('There is no unpublished change left here. Reload the page.', 409);
      entries.push({ ...entry, draft, data: JSON.parse(draft.data), live: await published(entry) });
    }
    const conflict = entries.find((e) => e.live && (e.draft.is_new || e.draft.base !== e.live.hash));
    if (conflict && !force)
      throw new UserError(
        `“${titleOf(conflict.def, conflict.data)}” was changed on the site after this draft was started.`,
        409,
        { conflict: conflict.key }
      );

    const removed = new Set(entries.filter((e) => e.draft.deleted).map((e) => e.key));
    const added = new Set(entries.filter((e) => !e.draft.deleted).map((e) => e.key));
    const context = {
      imageExists: (p) =>
        /^\/src\/assets\/uploads\//.test(p) && (media.exists(p) || recovered.has(p.slice(1))),
      fileExists: (p) => /^\/files\//.test(p) && (media.exists(p) || recovered.has(`public${p}`)),
      entryExists: (collection, slug) => {
        const key = `${collection}/${slug}`;
        const def = definitions.list.find((d) => d.name === collection);
        const file = def && entryFile(def, slug);
        return Boolean(file) && !removed.has(key) && (added.has(key) || repo.exists(file));
      },
    };

    const files = new Map();
    const recovered = new Set();
    const mediaUsed = new Set();
    const problems = [];
    for (const entry of entries) {
      if (entry.draft.deleted) {
        files.set(entry.file, { file: entry.file, remove: true });
        continue;
      }
      // Photos: waiting in the CMS, on the site, or (restored version) in the history.
      for (const file of mediaPaths(entry.data)) {
        if (repo.exists(file)) continue;
        const waiting = media.pending(file);
        if (waiting) {
          files.set(file, { file, from: waiting.file });
          mediaUsed.add(file);
          continue;
        }
        const buffer =
          /^(src\/assets\/uploads|public\/files)\/[\w./ -]+$/.test(file) && !file.includes('..')
            ? await repo.recover(file)
            : null;
        if (buffer) {
          files.set(file, { file, text: buffer });
          recovered.add(file);
        }
      }
      const errors = validate(entry.def, entry.data, context);
      if (errors.length) problems.push({ key: entry.key, title: titleOf(entry.def, entry.data), errors });
      else {
        const merged = mergeFields(entry.def.fields, entry.data, entry.live?.data ?? {});
        files.set(entry.file, { file: entry.file, text: serializeEntry(entry.def, merged) });
      }
    }
    if (problems.length)
      throw new UserError(
        problems.length === 1 && entries.length === 1
          ? 'Some fields need your attention.'
          : `Some fields need your attention in: ${problems.map((p) => `“${p.title}”`).join(', ')}.`,
        422,
        { problems }
      );
    return { entries, files: [...files.values()], mediaUsed };
  }

  const verb = (e) => (e.draft.deleted ? 'delete' : e.draft.is_new || !e.live ? 'add' : 'update');
  const nameOf = (e) =>
    e.def.file ? e.def.label.toLowerCase() : `${e.def.singular} “${titleOf(e.def, e.data)}”`;

  function commitMessage(entries) {
    if (entries.length === 1) return `content: ${verb(entries[0])} ${nameOf(entries[0])}`;
    return `content: ${entries.length} changes\n\n${entries.map((e) => `- ${verb(e)} ${nameOf(e)}`).join('\n')}`;
  }

  async function prunePreviews() {
    const found = [];
    for (const id of await readdir(previewsDir).catch(() => [])) {
      const dir = path.join(previewsDir, id);
      const { mtimeMs } = await stat(dir).catch(() => ({ mtimeMs: 0 }));
      found.push({ dir, mtimeMs });
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const [i, { dir, mtimeMs }] of found.entries())
      if (i >= 4 || Date.now() - mtimeMs > 7 * DAY) await rm(dir, { recursive: true, force: true });
  }

  // Jobs run one after the other: one build at a time on the server.
  const jobs = new Map();
  let chain = Promise.resolve();
  function enqueue(kind, user, work) {
    const id = randomBytes(12).toString('hex');
    const job = {
      id,
      kind,
      userId: user.id,
      state: 'waiting',
      step: 'Waiting for the previous operation',
      at: Date.now(),
    };
    for (const [key, old] of jobs) if (Date.now() - old.at > DAY / 24) jobs.delete(key);
    if ([...jobs.values()].filter((j) => j.state === 'waiting').length >= 8)
      throw new UserError('Too many operations are waiting. Try again in a minute.', 429);
    jobs.set(id, job);
    chain = chain.then(async () => {
      job.state = 'running';
      try {
        job.result = await work((step) => (job.step = step));
        job.state = 'done';
      } catch (error) {
        if (!(error instanceof UserError)) console.error(`[${kind}]`, error);
        job.state = 'failed';
        job.error =
          error instanceof UserError
            ? error.message
            : 'Something went wrong on the server. Nothing was published; your draft is safe. Try again in a few minutes.';
        job.details = error.details;
      }
    });
    return job;
  }

  function preview(keys, user) {
    return enqueue('preview', user, async (step) => {
      step('Checking the content');
      await repo.refresh(true);
      const { files, entries } = await collect(keys, user, { force: true });
      step('Generating the preview');
      await repo.prepare(files);
      const id = randomBytes(16).toString('hex');
      await repo.build(path.join(previewsDir, id));
      await prunePreviews();
      const first = entries[0];
      const page =
        entries.length === 1 && !first.draft.deleted && !isHidden(first.def, first.data)
          ? urlOf(first.def, first.slug)
          : '/';
      return { url: `${config.previewUrl}/cms-preview/${id}?to=${encodeURIComponent(page)}` };
    });
  }

  let lastPublished = null;
  function publish(keys, user, { force = false } = {}) {
    return enqueue('publish', user, async (step) => {
      for (let attempt = 1; ; attempt++) {
        step('Checking the content');
        await repo.refresh(true);
        const { files, entries, mediaUsed } = await collect(keys, user, { force });
        step('Testing the site with your changes');
        await repo.prepare(files);
        if (config.build) {
          const test = path.join(config.cache, 'last-test');
          await rm(test, { recursive: true, force: true });
          await repo.build(test);
          await rm(test, { recursive: true, force: true });
        }
        step('Publishing');
        let sha;
        try {
          sha = await repo.commit({ message: commitMessage(entries), author: user.name });
        } catch (error) {
          // Somebody else pushed in between: start again from the new version.
          if (
            attempt < 3 &&
            /rejected|fetch first|non-fast-forward|cannot lock ref/i.test(String(error.stderr))
          )
            continue;
          throw error;
        }
        for (const entry of entries)
          // A draft edited during the publication stays a draft, based on the new version.
          if (
            !db
              .prepare('DELETE FROM drafts WHERE key = ? AND version = ?')
              .run(entry.key, entry.draft.version).changes
          ) {
            const live = await published(entry);
            db.prepare('UPDATE drafts SET base = ?, is_new = 0 WHERE key = ?').run(
              live?.hash ?? null,
              entry.key
            );
          }
        await media.forget(mediaUsed);
        if (sha) lastPublished = { sha, at: Date.now() };
        audit(db, user.email, 'published', `${sha ?? 'no change'} ${entries.map((e) => e.key).join(' ')}`);
        return { sha, count: entries.length };
      }
    });
  }

  let liveCheck = { at: 0, sha: null };
  async function status() {
    if (!lastPublished) return { publishing: false };
    if (lastPublished.live) return { publishing: false, live: true, sha: lastPublished.sha };
    if (Date.now() - liveCheck.at > 4000) {
      liveCheck.at = Date.now();
      try {
        const res = await fetch(`${config.siteUrl}/version.json?t=${Date.now()}`, {
          signal: AbortSignal.timeout(6000),
        });
        if (res.ok) liveCheck.sha = (await res.json()).commit;
      } catch {
        // The site did not answer: checked again at the next call.
      }
      if (liveCheck.sha && (await repo.contains(lastPublished.sha, liveCheck.sha))) lastPublished.live = true;
    }
    return {
      publishing: !lastPublished.live,
      live: Boolean(lastPublished.live),
      late: Date.now() - lastPublished.at > 10 * 60_000,
      sha: lastPublished.sha,
    };
  }

  // --- History --------------------------------------------------------------
  async function entryOfFile(file) {
    for (const def of await defs()) {
      if (def.file === file) return { def, slug: '', key: def.name, file };
      if (def.folder && file.startsWith(`${def.folder}/`) && file.endsWith(`.${def.ext}`)) {
        const slug = file.slice(def.folder.length + 1, -def.ext.length - 1);
        if (entryFile(def, slug) === file) return { def, slug, key: `${def.name}/${slug}`, file };
      }
    }
    return null;
  }
  const allowed = (def, user) => !def.adminOnly || user.role === 'admin';
  const ACTIONS = { A: 'added', D: 'deleted', M: 'changed' };

  async function history({ key, skip = 0 }, user) {
    const file = key ? (await locate(key, user)).file : undefined;
    const commits = await repo.log({ file, skip, limit: 40 });
    const out = [];
    for (const commit of commits) {
      const items = [];
      for (const { status, name } of commit.files) {
        const entry = await entryOfFile(name);
        if (!entry || !allowed(entry.def, user)) continue;
        const text = await repo.show(commit.sha, name, status === 'D');
        let title = entry.slug || entry.def.label;
        try {
          if (text) title = titleOf(entry.def, parseEntry(entry.def, text));
        } catch {
          // Unreadable old version: its file name is shown instead.
        }
        items.push({ key: entry.key, title, section: entry.def.label, action: ACTIONS[status] ?? 'changed' });
      }
      const photos = commit.files.filter((f) => /uploads|public\/files/.test(f.name)).length;
      out.push({
        sha: commit.sha,
        author: commit.author,
        date: commit.date,
        subject: commit.subject,
        items,
        photos,
      });
    }
    return { items: out, more: commits.length === 40 };
  }

  async function version(key, sha, user) {
    const entry = await locate(key, user);
    const [before, after, live] = await Promise.all([
      repo.show(sha, entry.file, true),
      repo.show(sha, entry.file),
      published(entry),
    ]);
    const read = (text) => (text === null ? null : parseEntry(entry.def, text));
    return {
      deleted: after === null,
      changes: after === null ? [] : diffEntries(entry.def, read(before) ?? {}, read(after)),
      sinceThen: after === null ? [] : diffEntries(entry.def, read(after), live?.data ?? {}),
    };
  }

  /** Puts an old version back as a draft: it is then previewed and published like any change. */
  async function restore(key, sha, user, { before = false } = {}) {
    const entry = await locate(key, user);
    const text = await repo.show(sha, entry.file, before);
    const live = await published(entry);
    const existing = q.draft.get(entry.key);
    if (existing) audit(db, user.email, 'draft-replaced', `${entry.key} ${existing.data}`.slice(0, 20_000));
    if (text === null) {
      if (!live) {
        q.remove.run(entry.key);
        return;
      }
      if (entry.def.file || entry.def.fixed)
        throw new UserError('This page did not exist before this change.');
      store(entry.key, { data: live.data, deleted: true, base: live.hash }, user);
      return;
    }
    const data = parseEntry(entry.def, text);
    if (live && blobHash(text) === live.hash) {
      q.remove.run(entry.key);
      return;
    }
    store(entry.key, { data, isNew: !live, base: live?.hash ?? null }, user);
  }

  async function undo(sha, user) {
    const commit = (await history({}, user)).items.find((c) => c.sha === sha) ?? null;
    if (!commit)
      throw new UserError('This publication is too old to be undone in one go. Restore each item instead.');
    if (!commit.items.length) throw new UserError('There is nothing to undo in this publication.');
    for (const item of commit.items) await restore(item.key, sha, user, { before: true });
    return commit.items.map((i) => i.key).filter((key) => q.draft.get(key));
  }

  // --- Media library ----------------------------------------------------------
  async function mediaUsage() {
    const usage = new Map();
    const add = (value, title) => {
      for (const file of mediaPaths(value))
        usage.set(file, [...new Set([...(usage.get(file) ?? []), title])]);
    };
    for (const def of await defs()) {
      const files = def.file
        ? [def.file]
        : (await repo.list(def.folder))
            .filter((f) => f.endsWith(`.${def.ext}`))
            .map((f) => `${def.folder}/${f}`);
      for (const file of files) {
        const live = await published({ def, file });
        if (live) add(live.data, titleOf(def, live.data));
      }
    }
    for (const draft of q.drafts.all()) {
      const def = definitions.list.find((d) => d.name === draft.key.split('/')[0]);
      if (def) add(JSON.parse(draft.data), `${titleOf(def, JSON.parse(draft.data))} (draft)`);
    }
    return usage;
  }

  async function library() {
    const [items, usage] = [await media.list(), await mediaUsage()];
    return items.map(({ file, ...m }) => ({ ...m, usedIn: usage.get(file) ?? [] }));
  }

  function deleteMedia(publicPath, user) {
    const file = media.clean(publicPath);
    return enqueue('delete-photo', user, async (step) => {
      step('Checking that this file is not used');
      await repo.refresh(true);
      if ((await mediaUsage()).has(file)) throw new UserError('This file is used on the site or in a draft.');
      if (/\/brand\//.test(file))
        throw new UserError('The files of the visual identity cannot be deleted here.');
      if (media.pending(file)) await media.forget([file]);
      else {
        if (!repo.exists(file)) throw new UserError('This file no longer exists.', 404);
        await repo.prepare([{ file, remove: true }]);
        // Templates may use a photo directly: the test build tells.
        if (config.build) {
          const test = path.join(config.cache, 'last-test');
          await rm(test, { recursive: true, force: true });
          await repo.build(test);
          await rm(test, { recursive: true, force: true });
        }
        await repo.commit({ message: `media: delete “${path.basename(file)}”`, author: user.name });
      }
      audit(db, user.email, 'media-deleted', file);
      return {};
    });
  }

  /** Uploads never used by any draft are removed after 30 days. */
  async function cleanUp() {
    const usage = await mediaUsage();
    const old = db.prepare('SELECT path FROM media WHERE uploaded_at < ?').all(Date.now() - 30 * DAY);
    await media.forget(old.map((m) => m.path).filter((file) => !usage.has(file)));
    await prunePreviews();
    await media.purgeThumbs();
  }

  return {
    previewsDir,
    defs,
    list,
    get,
    create,
    save,
    discard,
    remove,
    pending,
    preview,
    publish,
    status,
    history,
    version,
    restore,
    undo,
    library,
    deleteMedia,
    cleanUp,
    job(id, user) {
      const job = jobs.get(id);
      if (!job || job.userId !== user.id)
        throw new UserError('This operation is no longer known. Reload the page.', 404);
      const { userId, at, ...visible } = job;
      return visible;
    },
  };
}
