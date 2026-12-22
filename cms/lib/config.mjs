import path from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
const here = path.dirname(fileURLToPath(import.meta.url));

/** All settings come from the environment (see docs/CMS.md). */
export function loadConfig(overrides = {}) {
  const data = overrides.data ?? env.CMS_DATA ?? path.join(here, '..', '.data');
  const cache = overrides.cache ?? env.CMS_CACHE ?? data;
  return {
    port: Number(env.CMS_PORT ?? 8740),
    host: env.CMS_HOST ?? '127.0.0.1',
    /** Public address of the admin, e.g. https://societaslucae.org (the app lives under /admin). */
    publicUrl: env.CMS_PUBLIC_URL ?? 'http://localhost:8740',
    /** Separate origin that serves the previews: never the origin of the admin in production. */
    previewUrl: env.CMS_PREVIEW_URL ?? 'http://127.0.0.1:8740',
    /** Identifier of the Netlify site that forwards /admin here. */
    netlifySite: env.CMS_NETLIFY_SITE ?? 'local',
    siteUrl: env.CMS_SITE_URL ?? 'https://societaslucae.org',
    remote: env.CMS_GIT_REMOTE ?? '',
    branch: env.CMS_GIT_BRANCH ?? 'main',
    /** Socket of cms/deploy/relay.sh; without it, commits are pushed directly (tests). */
    relay: env.CMS_RELAY ?? '',
    commitEmail: env.CMS_COMMIT_EMAIL ?? 'cms@societaslucae.org',
    smtp: env.CMS_SMTP_HOST
      ? {
          host: env.CMS_SMTP_HOST,
          port: Number(env.CMS_SMTP_PORT ?? 587),
          user: env.CMS_SMTP_USER,
          pass: env.CMS_SMTP_PASS,
          from: env.CMS_MAIL_FROM ?? env.CMS_SMTP_USER,
        }
      : null,
    build: env.CMS_BUILD !== 'off',
    ...overrides,
    /** Accounts, drafts and waiting photos: to be backed up. */
    data,
    /** Working copies, previews, thumbnails: can be deleted at any time. */
    cache,
  };
}
