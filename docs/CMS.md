# The CMS (technical notes)

`cms/` is a small Node application (no framework, no build step) that edits the files of `src/content/` and
`src/assets/uploads/`, and commits them to `main`. Netlify then builds the site as before: the site stays static.

```
browser ── societaslucae.org/admin ── Netlify rewrite (public/_redirects)
                                         └─ societaslucae.orqeo.com (Derusheo, nginx) ── societaslucae-cms :8740
                                               /admin → the CMS        /  → previews (noindex)
publish ── test build ── commit ── local socket ── societaslucae-relay ── GitHub main ── Netlify
```

## Why this design

- Sveltia/Decap need a GitHub account per editor, or a gateway holding a token that can write anywhere in the repository.
- A hosted CMS means another account, another place for the content and a subscription.
- Here the content stays in Git (history, rollback, no lock-in). If the CMS is down, the site is not affected.

## Parts

| File | Role |
| --- | --- |
| `cms/fields.yml` | The forms. Read from `main` at run time: changing a label needs no redeployment |
| `cms/lib/content.mjs` | Reading, writing, validation, differences |
| `cms/lib/service.mjs` | Drafts, preview, publishing, history |
| `cms/lib/repo.mjs` | Two working copies: `repo` (published) and `build` (drafts applied, built, committed) |
| `cms/lib/auth.mjs` | Accounts, sessions, links, limits |
| `cms/deploy/relay.sh` | Pushes the commit; refuses anything other than content and media |
| `cms/public/` | Interface (Preact, Cropper.js) |

**Adding a field**: schema in `src/content.schemas.ts`, form in `cms/fields.yml`, use in the component. `npm test` in `cms/`
fails when the first two disagree.

## Security

- Passwords: scrypt, 12 characters at least. Sessions and links are stored hashed. Cookie `HttpOnly`, `Secure`, `SameSite=Strict`.
- 6 attempts per account and 25 per address in 15 minutes; the e-mailed link unlocks the account.
- Every write checks the `Origin` header. Strict Content-Security-Policy.
- Texts cannot contain HTML or script links, because the site renders Markdown without filtering.
- Previews are served from another origin than the admin, at an address that cannot be guessed, for 7 days at most.
- The CMS runs as its own system user, without any GitHub credential. The relay (user `ubuntu`) uses the server's `gh` session.
- Deploy keys are disabled in the GitHub organisation, hence the relay.

## Operations (server Derusheo)

| What | Where |
| --- | --- |
| Code | `/opt/societaslucae-cms` |
| Accounts, drafts, waiting photos (backed up every night) | `/var/lib/orqeo-societaslucae` |
| Working copies, previews, thumbnails (disposable) | `/var/cache/societaslucae-cms` |
| Settings and SMTP password (root only) | `/etc/orqeo/societaslucae-cms.env` |

```bash
sudo bash /opt/societaslucae-cms/cms/deploy/update.sh      # deploy the version of main
journalctl -u societaslucae-cms -u 'societaslucae-relay@*' # logs
curl https://societaslucae.orqeo.com/healthz
```

Changes in `cms/` are **not** deployed by Netlify: run `update.sh` after merging.

Lost access of the only administrator (sends a link; `--print` shows it instead):

```bash
sudo bash -c 'set -a; . /etc/orqeo/societaslucae-cms.env; cd /opt/societaslucae-cms/cms;
  exec setpriv --reuid societaslucae --regid societaslucae --clear-groups node invite.mjs person@example.org "Name" admin'
```

## Local development

```bash
npm ci && cd cms && npm ci && npm test
git clone --bare .. /tmp/site.git            # a remote that can be written to safely
CMS_GIT_REMOTE=/tmp/site.git CMS_PUBLIC_URL=http://localhost:8740 npm start
CMS_PUBLIC_URL=http://localhost:8740 node invite.mjs me@example.org "Me" admin --print
```
