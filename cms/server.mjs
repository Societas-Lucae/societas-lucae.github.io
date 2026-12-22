import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAuth } from './lib/auth.mjs';
import { loadConfig } from './lib/config.mjs';
import { openDb } from './lib/db.mjs';
import { UserError } from './lib/errors.mjs';
import { createMailer } from './lib/mail.mjs';
import { createMedia, MAX_UPLOAD } from './lib/media.mjs';
import { createRepo } from './lib/repo.mjs';
import { createService } from './lib/service.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.pdf': 'application/pdf',
  '.xml': 'application/xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};
/** Same value in public/core.js. */
const PART = 2 * 1024 * 1024;
const VENDOR = {
  'preact.js': 'node_modules/htm/preact/standalone.module.js',
  'cropper.js': 'node_modules/cropperjs/dist/cropper.esm.js',
  'cropper.css': 'node_modules/cropperjs/dist/cropper.min.css',
  'inter.woff2': 'node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
};
const PREVIEW_BAR = `<p style="position:fixed;z-index:99999;left:50%;top:8px;translate:-50%;margin:0;padding:6px 12px;border-radius:4px;background:#1c3a58;color:#fff;font:600 14px/1.4 sans-serif;box-shadow:0 2px 8px #0005">Preview, not published</p>`;
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

export async function createApp(overrides = {}) {
  const config = loadConfig(overrides);
  const db = openDb(config.data);
  const auth = createAuth(db);
  const mailer = createMailer(config);
  const repo = createRepo(config);
  const media = createMedia(config, db, repo);
  const service = createService({ config, db, repo, media });
  await repo.init();

  const origin = new URL(config.publicUrl).origin;
  const secure = origin.startsWith('https:');
  const COOKIE = secure ? '__Secure-sl_cms' : 'sl_cms';
  const PREVIEW_COOKIE = 'sl_preview';

  const cookie = (req, name) =>
    (req.headers.cookie ?? '')
      .split(/;\s*/)
      .find((c) => c.startsWith(`${name}=`))
      ?.slice(name.length + 1);
  const sessionCookie = (value, maxAge) =>
    `${COOKIE}=${value}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  /** Only informative when the request bypasses the proxy: the limits per account do not depend on it. */
  const address = (req) =>
    String(
      req.headers['x-nf-client-connection-ip'] ??
        req.headers['x-forwarded-for']?.split(',')[0] ??
        req.socket.remoteAddress
    )
      .trim()
      .slice(0, 60);

  function send(res, status, body, headers = {}) {
    res.writeHead(status, {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'no-referrer',
      ...headers,
    });
    res.end(body);
  }
  const json = (res, value, status = 200, headers = {}) =>
    send(res, status, JSON.stringify(value ?? {}), { 'Content-Type': TYPES['.json'], ...headers });

  async function readBody(req, limit) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit)
        throw new UserError(`This file is too large (${Math.round(limit / 1048576)} MB at most).`, 413);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  async function readJson(req) {
    if (!/^application\/json/.test(req.headers['content-type'] ?? ''))
      throw new UserError('Unexpected request.', 415);
    try {
      const value = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8') || '{}');
      if (!value || typeof value !== 'object') throw new Error();
      return value;
    } catch (error) {
      if (error instanceof UserError) throw error;
      throw new UserError('Unexpected request.');
    }
  }

  // The proxy of Netlify is not reliable above a few megabytes: large files arrive in parts.
  const uploads = new Map();
  async function receive(req, params, user) {
    const parts = Number(params.get('parts') ?? 1);
    const part = Number(params.get('part') ?? 0);
    const id = `${user.id}:${params.get('upload')}`;
    if (parts === 1) return readBody(req, MAX_UPLOAD);
    if (
      !Number.isInteger(parts) ||
      !Number.isInteger(part) ||
      part < 0 ||
      part >= parts ||
      parts > MAX_UPLOAD / PART + 1
    )
      throw new UserError(`This file is too large (${MAX_UPLOAD / 1048576} MB at most).`, 413);
    const body = await readBody(req, PART);
    for (const [key, old] of uploads) if (Date.now() - old.at > 10 * 60_000) uploads.delete(key);
    if (!uploads.has(id)) {
      if (uploads.size >= 6)
        throw new UserError('Too many files are being sent. Try again in a minute.', 429);
      uploads.set(id, { at: Date.now(), parts: new Map() });
    }
    const upload = uploads.get(id);
    upload.at = Date.now();
    upload.parts.set(part, body);
    if (upload.parts.size < parts) return null;
    uploads.delete(id);
    return Buffer.concat(Array.from({ length: parts }, (_, i) => upload.parts.get(i)));
  }

  function sendFile(res, file, headers = {}) {
    const { size, mtimeMs } = statSync(file);
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
      'Content-Length': size,
      ETag: `"${size}-${Math.round(mtimeMs)}"`,
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
      ...headers,
    });
    createReadStream(file).pipe(res);
  }

  const linkFor = (kind, token) => `${origin}/admin#/${kind === 'invite' ? 'welcome' : 'reset'}/${token}`;
  async function mailLink(user, kind, token) {
    try {
      return await mailer.sendLink(user, kind, linkFor(kind, token));
    } catch (error) {
      console.error('[mail]', error.message);
      return false;
    }
  }

  // --- API --------------------------------------------------------------------
  async function api(req, res, url) {
    const route = `${req.method} ${url.pathname.slice('/admin/api'.length)}`;
    if (req.method !== 'GET' && req.headers.origin !== origin)
      throw new UserError('Unexpected request.', 403);
    const signedIn = (session, extra = {}) =>
      json(res, { user: session.user, ...extra }, 200, {
        'Set-Cookie': sessionCookie(session.secret, session.maxAge),
      });

    // Without an account
    switch (route) {
      case 'POST /login': {
        const { email, password } = await readJson(req);
        return signedIn(await auth.login(email, password, address(req)));
      }
      case 'POST /forgot': {
        const { email } = await readJson(req);
        const reset = auth.requestReset(email, address(req));
        // Not awaited: the answer is the same, at the same speed, for unknown addresses.
        if (reset) mailLink(reset.user, reset.user.password ? 'reset' : 'invite', reset.token);
        return json(res);
      }
      case 'POST /token':
        return json(res, auth.tokenInfo((await readJson(req)).token));
      case 'POST /set-password': {
        const { token, password } = await readJson(req);
        return signedIn(await auth.setPasswordWithToken(token, password));
      }
    }

    const secret = cookie(req, COOKIE);
    const user = auth.session(secret);
    if (!user) throw new UserError('Please sign in.', 401);
    const key = url.searchParams.get('key');

    switch (route) {
      case 'GET /me': {
        await repo.refresh().catch((e) => console.error('[repo] refresh failed:', e.message));
        const defs = (await service.defs()).filter((d) => !d.adminOnly || user.role === 'admin');
        return json(res, {
          user,
          collections: defs.map(({ folder, file, ...d }) => ({ ...d, single: Boolean(file) })),
          siteUrl: config.siteUrl,
          drafts: (await service.pending(user)).length,
        });
      }
      case 'POST /logout':
        auth.logout(secret);
        return json(res, {}, 200, { 'Set-Cookie': sessionCookie('', 0) });
      case 'POST /password': {
        const { current, next } = await readJson(req);
        return signedIn({ user, ...(await auth.changePassword(user.id, current, next, address(req))) });
      }

      case 'GET /list':
        return json(res, await service.list(url.searchParams.get('collection'), user));
      case 'GET /entry':
        return json(res, await service.get(key, user));
      case 'POST /entry': {
        const { collection, data } = await readJson(req);
        return json(res, await service.create(collection, data, user));
      }
      case 'PUT /entry':
        return json(res, await service.save(key, await readJson(req), user));
      case 'DELETE /entry':
        return json(res, await service.remove(key, user));
      case 'DELETE /draft':
        return json(res, await service.discard(key, user));

      case 'GET /drafts':
        return json(res, await service.pending(user));
      case 'POST /preview': {
        const { keys } = await readJson(req);
        return json(res, service.preview(keys, user));
      }
      case 'POST /publish': {
        const { keys, force } = await readJson(req);
        return json(res, service.publish(keys, user, { force: force === true }));
      }
      case 'GET /job':
        return json(res, service.job(url.searchParams.get('id'), user));
      case 'GET /status':
        return json(res, await service.status());

      case 'GET /history':
        return json(
          res,
          await service.history({ key, skip: Math.max(0, Number(url.searchParams.get('skip')) || 0) }, user)
        );
      case 'GET /version':
        return json(res, await service.version(key, url.searchParams.get('sha') ?? '', user));
      case 'POST /restore': {
        const body = await readJson(req);
        await service.restore(body.key, body.sha ?? '', user, { before: body.before === true });
        return json(res);
      }
      case 'POST /undo':
        return json(res, { keys: await service.undo((await readJson(req)).sha, user) });

      case 'GET /media':
        return json(res, await service.library());
      case 'POST /media': {
        const buffer = await receive(req, url.searchParams, user);
        if (!buffer) return json(res, {});
        const saved = await media.upload({
          kind: url.searchParams.get('kind') === 'file' ? 'file' : 'image',
          folder: url.searchParams.get('folder'),
          name: (url.searchParams.get('name') ?? '').slice(0, 200),
          buffer,
          by: user.name,
        });
        return json(res, { path: saved });
      }
      case 'DELETE /media':
        return json(res, service.deleteMedia(url.searchParams.get('path'), user));
      case 'GET /thumb': {
        const width = [160, 480, 1600].find((w) => w >= Number(url.searchParams.get('w') ?? 480)) ?? 1600;
        const buffer = await media.thumbnail(url.searchParams.get('path'), width);
        return send(res, 200, buffer, {
          'Content-Type': 'image/webp',
          'Cache-Control': 'private, max-age=86400',
        });
      }
    }

    if (url.pathname.startsWith('/admin/api/users')) {
      if (user.role !== 'admin') throw new UserError('Only an administrator can manage the accounts.', 403);
      switch (route) {
        case 'GET /users':
          return json(res, { users: auth.users(), mail: mailer.enabled });
        case 'POST /users': {
          const { user: created, token } = auth.invite(await readJson(req), user.email);
          return json(res, {
            link: linkFor('invite', token),
            sent: await mailLink(created, 'invite', token),
          });
        }
        case 'POST /users/link': {
          const { id } = await readJson(req);
          const { user: target, kind, token } = auth.newLink(Number(id), user.email);
          return json(res, { link: linkFor(kind, token), sent: await mailLink(target, kind, token) });
        }
        case 'PATCH /users': {
          const { id, ...changes } = await readJson(req);
          return json(res, auth.updateUser(Number(id), changes, user));
        }
      }
    }
    throw new UserError('Unknown address.', 404);
  }

  // --- Preview of the site ------------------------------------------------------
  function servePreview(req, res, url) {
    if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, '');
    const open = /^\/cms-preview\/([0-9a-f]{32})$/.exec(url.pathname);
    if (open) {
      const to = url.searchParams.get('to') ?? '/';
      return send(res, 302, '', {
        Location: /^\/(?![/\\])/.test(to) ? to : '/',
        'Set-Cookie': `${PREVIEW_COOKIE}=${open[1]}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${secure ? '; Secure' : ''}`,
      });
    }
    const id = cookie(req, PREVIEW_COOKIE);
    const base = /^[0-9a-f]{32}$/.test(id ?? '') ? path.join(service.previewsDir, id) : null;
    const missing = (text) =>
      send(
        res,
        404,
        `<!doctype html><meta charset="utf-8"><title>Preview</title><p style="font:16px/1.5 sans-serif;margin:15vh auto;max-width:30em">${text}</p>`,
        {
          'Content-Type': TYPES['.html'],
        }
      );
    if (!base || !existsSync(base))
      return missing('This preview has expired. Open a new one from the admin of the site.');
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return missing('This page does not exist.');
    }
    const wanted = path.join(base, path.normalize(pathname));
    const candidates = pathname === '/' ? [path.join(base, 'index.html')] : [wanted, `${wanted}.html`];
    const file = candidates.find(
      (f) => f.startsWith(base + path.sep) && existsSync(f) && statSync(f).isFile()
    );
    if (!file) return missing('This page does not exist in the preview.');
    if (!file.endsWith('.html')) return sendFile(res, file, { 'Cache-Control': 'private, no-cache' });
    return send(res, 200, readFileSync(file, 'utf8').replace('</body>', `${PREVIEW_BAR}</body>`), {
      'Content-Type': TYPES['.html'],
    });
  }

  // --- Router -------------------------------------------------------------------
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://internal');
      if (url.pathname === '/healthz') return json(res, { ok: true });
      if (url.pathname !== '/admin' && !url.pathname.startsWith('/admin/'))
        return servePreview(req, res, url);

      // The admin answers on the domain of the site only, never on the preview domain.
      // Netlify identifies the site it forwards for. (Not a protection: signing in requires the right Origin.)
      const direct =
        req.headers.host !== new URL(origin).host && req.headers['x-nf-site-id'] !== config.netlifySite;
      if (config.previewUrl !== config.publicUrl && direct)
        return send(res, 302, '', { Location: `${origin}/admin` });

      if (url.pathname.startsWith('/admin/api/')) return await api(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, '');
      const asset = /^\/admin\/(vendor\/)?([\w.-]+\.(?:js|css|woff2|svg|png))$/.exec(url.pathname);
      if (asset) {
        const file = asset[1] ? VENDOR[asset[2]] : `public/${asset[2]}`;
        const full = file && path.join(root, file);
        if (!full || !existsSync(full)) return send(res, 404, '');
        const long = asset[1] && asset[2].endsWith('.woff2');
        return sendFile(res, full, { 'Cache-Control': long ? 'public, max-age=604800' : 'no-cache' });
      }
      return sendFile(res, path.join(root, 'public/index.html'), {
        'Cache-Control': 'no-cache',
        'Content-Security-Policy': CSP,
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
      });
    } catch (error) {
      if (res.headersSent) return res.destroy();
      if (error instanceof UserError)
        return json(res, { error: error.message, details: error.details }, error.status, {
          Connection: 'close',
        });
      console.error('[server]', error);
      return json(res, { error: 'Something went wrong on the server. Try again in a moment.' }, 500);
    }
  });
  server.requestTimeout = 120_000;

  const daily = setInterval(() => {
    auth.purge();
    service.cleanUp().catch((e) => console.error('[clean-up]', e.message));
  }, 6 * 3_600_000);
  daily.unref();

  return { config, db, auth, mailer, repo, service, server, linkFor, mailLink };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = await createApp();
  app.server.listen(app.config.port, app.config.host, () =>
    console.log(`CMS ready on http://${app.config.host}:${app.config.port}/admin`)
  );
}
