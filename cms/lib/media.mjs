import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { slugify } from './content.mjs';
import { UserError } from './errors.mjs';

sharp.concurrency(1);
sharp.cache(false);

export const UPLOADS = 'src/assets/uploads';
const FILES = 'public/files';
const FOLDERS = ['home', 'events', 'testimonials', 'brand'];
const IMAGE = /\.(png|jpe?g|webp|avif|gif)$/i;
export const MAX_UPLOAD = 20 * 1024 * 1024;

/** Photos wait in `media/` until the entry that uses them is published. */
export function createMedia(config, db, repo) {
  const pendingDir = path.join(config.data, 'media');
  const thumbsDir = path.join(config.cache, 'thumbs');
  const find = db.prepare('SELECT * FROM media WHERE path = ?');

  const exists = (file) => repo.exists(file) || Boolean(find.get(file));

  function freeName(folder, name, ext) {
    const base = slugify(name.replace(/\.[^.]*$/, '')) || 'photo';
    for (let i = 1; ; i++) {
      const file = `${folder}/${base}${i > 1 ? `-${i}` : ''}.${ext}`;
      if (!exists(file)) return file;
    }
  }

  async function save(file, buffer, by) {
    await mkdir(pendingDir, { recursive: true });
    const stored = path.join(pendingDir, randomUUID());
    await writeFile(stored, buffer);
    db.prepare('INSERT INTO media VALUES (?, ?, ?, ?, ?)').run(file, stored, buffer.length, by, Date.now());
    return `/${file}`.replace(/^\/public/, '');
  }

  /** Accepts /src/assets/uploads/… and /files/… only. */
  function clean(publicPath) {
    const file = String(publicPath ?? '')
      .replace(/^\/files\//, '/public/files/')
      .slice(1);
    const normal = path.posix.normalize(file);
    if (normal !== file || !(file.startsWith(`${UPLOADS}/`) || file.startsWith(`${FILES}/`)))
      throw new UserError('Unknown file.', 404);
    return file;
  }

  async function locate(publicPath) {
    const file = clean(publicPath);
    const pending = find.get(file);
    if (pending) return pending.file;
    if (repo.exists(file)) return repo.path(file);
    throw new UserError('Unknown file.', 404);
  }

  return {
    exists: (publicPath) => {
      try {
        return exists(clean(publicPath));
      } catch {
        return false;
      }
    },
    clean,
    locate,
    pending: (file) => find.get(file),

    async upload({ kind, folder, name, buffer, by }) {
      if (!buffer.length) throw new UserError('This file is empty.');
      if (kind === 'file') {
        if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-')
          throw new UserError('Only PDF files are accepted here.');
        return save(freeName(FILES, name, 'pdf'), buffer, by);
      }
      if (!FOLDERS.includes(folder)) throw new UserError('Unknown folder.');
      let output;
      try {
        // Re-encoding also removes the hidden data of the photo (place, device…).
        const image = sharp(buffer, { limitInputPixels: 80_000_000, failOn: 'error' });
        const { format } = await image.metadata();
        if (!['jpeg', 'png', 'webp', 'avif', 'gif', 'heif', 'tiff'].includes(format)) throw new Error(format);
        output = await image
          .rotate()
          .resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 85 })
          .toBuffer();
      } catch {
        throw new UserError('This photo cannot be read. Please use a JPEG, PNG or WebP file.');
      }
      return save(freeName(`${UPLOADS}/${folder}`, name, 'webp'), output, by);
    },

    async thumbnail(publicPath, width) {
      const source = await locate(publicPath);
      if (!IMAGE.test(publicPath)) throw new UserError('No thumbnail for this file.', 404);
      const { mtimeMs, size } = await stat(source);
      const key = createHash('sha1').update(`${source}|${mtimeMs}|${size}|${width}`).digest('hex');
      const cached = path.join(thumbsDir, `${key}.webp`);
      if (existsSync(cached)) return readFile(cached);
      const buffer = await sharp(source, { limitInputPixels: 80_000_000 })
        .rotate()
        .resize({ width, height: width, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 78 })
        .toBuffer();
      await mkdir(thumbsDir, { recursive: true });
      await writeFile(cached, buffer);
      return buffer;
    },

    async list() {
      const walk = async (dir) => {
        const entries = await readdir(repo.path(dir), { withFileTypes: true }).catch(() => []);
        const nested = await Promise.all(
          entries.map((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]))
        );
        return nested.flat();
      };
      const published = (await Promise.all([UPLOADS, FILES].map(walk))).flat();
      const waiting = db.prepare('SELECT * FROM media ORDER BY uploaded_at DESC').all();
      const waitingPaths = new Set(waiting.map((m) => m.path));
      return [
        ...waiting.map((m) => ({ file: m.path, pending: true })),
        ...published.filter((f) => !waitingPaths.has(f)).map((file) => ({ file, pending: false })),
      ].map((m) => ({ ...m, path: `/${m.file}`.replace(/^\/public/, ''), image: IMAGE.test(m.file) }));
    },

    async forget(files) {
      for (const file of files) {
        const row = find.get(file);
        if (!row) continue;
        db.prepare('DELETE FROM media WHERE path = ?').run(file);
        await rm(row.file, { force: true });
      }
    },

    async purgeThumbs() {
      const names = await readdir(thumbsDir).catch(() => []);
      if (names.length > 3000) await rm(thumbsDir, { recursive: true, force: true });
    },
  };
}
