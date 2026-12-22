import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { audit } from './db.mjs';
import { UserError } from './errors.mjs';

const scryptAsync = promisify(scrypt);
const COST = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SESSION_DAYS = 14;
const LOCK_WINDOW = 15 * MINUTE;
const MAX_PER_ACCOUNT = 6;
const MAX_PER_ADDRESS = 25;
const TOKEN_LIFE = { invite: 7 * DAY, reset: 60 * MINUTE };

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const newSecret = () => randomBytes(32).toString('base64url');

/** One password computation at a time: a login flood cannot exhaust the server. */
let chain = Promise.resolve();
function derive(password, salt) {
  const run = chain.then(() => scryptAsync(password.normalize('NFKC'), salt, 32, COST));
  chain = run.catch(() => {});
  return run;
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await derive(password, salt)).toString('base64')}`;
}

async function verifyPassword(password, stored) {
  // Unknown accounts cost the same time as known ones.
  const [, salt, hash] = (stored ?? `scrypt$${'A'.repeat(22)}==$${'A'.repeat(43)}=`).split('$');
  const expected = Buffer.from(hash, 'base64');
  const actual = await derive(password, Buffer.from(salt, 'base64'));
  return timingSafeEqual(actual, expected) && Boolean(stored);
}

const COMMON = /^(.)\1+$|password|motdepasse|123456|qwerty|azerty|societas|lucae/i;

export function checkPasswordStrength(password, user) {
  if (typeof password !== 'string' || password.length < 12)
    throw new UserError('Please choose a password of at least 12 characters.');
  if (password.length > 200) throw new UserError('This password is too long.');
  const local = user.email.split('@')[0].toLowerCase();
  if (COMMON.test(password) || (local.length > 3 && password.toLowerCase().includes(local)))
    throw new UserError('This password is too easy to guess. Try three or four unrelated words.');
}

export const publicUser = (u) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  disabled: Boolean(u.disabled),
  pending: !u.password,
  lastLogin: u.last_login,
});

export function createAuth(db) {
  const q = {
    byEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    byId: db.prepare('SELECT * FROM users WHERE id = ?'),
    count: db.prepare('SELECT count(*) AS n FROM attempts WHERE key = ? AND at > ?'),
    fail: db.prepare('INSERT INTO attempts VALUES (?, ?)'),
    clear: db.prepare('DELETE FROM attempts WHERE key = ?'),
  };
  const attempts = (key, window) => q.count.get(key, Date.now() - window).n;

  function purge() {
    const now = Date.now();
    db.prepare('DELETE FROM attempts WHERE at < ?').run(now - DAY);
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
    db.prepare('DELETE FROM tokens WHERE expires_at < ?').run(now);
  }

  function openSession(user) {
    const secret = newSecret();
    const now = Date.now();
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(
      sha256(secret),
      user.id,
      now,
      now + SESSION_DAYS * DAY
    );
    db.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(now, user.id);
    return { secret, maxAge: SESSION_DAYS * 86400 };
  }

  function issueToken(user, kind) {
    db.prepare('DELETE FROM tokens WHERE user_id = ?').run(user.id);
    const secret = newSecret();
    db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?)').run(
      sha256(secret),
      user.id,
      kind,
      Date.now() + TOKEN_LIFE[kind]
    );
    return secret;
  }

  function readToken(secret) {
    const row = db
      .prepare('SELECT * FROM tokens WHERE hash = ? AND expires_at > ?')
      .get(sha256(String(secret ?? '')), Date.now());
    const user = row && q.byId.get(row.user_id);
    if (!user || user.disabled)
      throw new UserError('This link has expired or has already been used. Ask for a new one.', 410);
    return { row, user };
  }

  return {
    purge,
    issueToken,

    async login(email, password, address) {
      const accountKey = `account:${String(email ?? '')
        .trim()
        .toLowerCase()}`;
      const addressKey = `address:${address}`;
      if (
        attempts(accountKey, LOCK_WINDOW) >= MAX_PER_ACCOUNT ||
        attempts(addressKey, LOCK_WINDOW) >= MAX_PER_ADDRESS
      )
        throw new UserError(
          'Too many attempts. Wait 15 minutes, or use “Forgot your password?” to get back in now.',
          429
        );
      // Counted before the check, so parallel guesses cannot slip through.
      const now = Date.now();
      q.fail.run(accountKey, now);
      q.fail.run(addressKey, now);
      const user = q.byEmail.get(String(email ?? '').trim());
      const ok = await verifyPassword(String(password ?? '').slice(0, 200), user?.password);
      if (!ok || user.disabled) {
        audit(db, String(email).slice(0, 120), 'login-failed', address);
        throw new UserError('The e-mail address or the password is not correct.', 401);
      }
      q.clear.run(accountKey);
      audit(db, user.email, 'login', address);
      return { user: publicUser(user), ...openSession(user) };
    },

    session(secret) {
      if (!secret) return null;
      const row = db
        .prepare('SELECT user_id FROM sessions WHERE hash = ? AND expires_at > ?')
        .get(sha256(secret), Date.now());
      const user = row && q.byId.get(row.user_id);
      return user && !user.disabled ? publicUser(user) : null;
    },

    logout(secret) {
      db.prepare('DELETE FROM sessions WHERE hash = ?').run(sha256(secret ?? ''));
    },

    /** Returns { user, token } or null; the caller always gives the same answer to the visitor. */
    requestReset(email, address) {
      const key = `reset:${String(email ?? '')
        .trim()
        .toLowerCase()}`;
      if (attempts(key, 60 * MINUTE) >= 3 || attempts(`reset:${address}`, 60 * MINUTE) >= 10) return null;
      q.fail.run(key, Date.now());
      q.fail.run(`reset:${address}`, Date.now());
      const user = q.byEmail.get(String(email ?? '').trim());
      if (!user || user.disabled) return null;
      return { user, token: issueToken(user, user.password ? 'reset' : 'invite') };
    },

    tokenInfo(secret) {
      const { row, user } = readToken(secret);
      return { kind: row.kind, email: user.email, name: user.name };
    },

    async setPasswordWithToken(secret, password) {
      const { user } = readToken(secret);
      checkPasswordStrength(password, user);
      const hash = await hashPassword(password);
      const used = db.prepare('DELETE FROM tokens WHERE hash = ?').run(sha256(secret));
      if (!used.changes) throw new UserError('This link has already been used.', 410);
      db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hash, user.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      q.clear.run(`account:${user.email.toLowerCase()}`);
      audit(db, user.email, 'password-set');
      return { user: publicUser(q.byId.get(user.id)), ...openSession(user) };
    },

    async changePassword(userId, current, next, address) {
      const user = q.byId.get(userId);
      const key = `account:${user.email.toLowerCase()}`;
      if (attempts(key, LOCK_WINDOW) >= MAX_PER_ACCOUNT)
        throw new UserError('Too many attempts. Wait 15 minutes.', 429);
      if (!(await verifyPassword(String(current ?? '').slice(0, 200), user.password))) {
        q.fail.run(key, Date.now());
        throw new UserError('Your current password is not correct.');
      }
      checkPasswordStrength(next, user);
      db.prepare('UPDATE users SET password = ? WHERE id = ?').run(await hashPassword(next), userId);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      audit(db, user.email, 'password-changed', address);
      return openSession(user);
    },

    users: () => db.prepare('SELECT * FROM users ORDER BY name').all().map(publicUser),

    invite({ email, name, role }, by) {
      email = String(email ?? '').trim();
      name = String(name ?? '')
        .replace(/[<>\r\n"]/g, '')
        .trim();
      if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email))
        throw new UserError('This e-mail address is not valid.');
      if (!name) throw new UserError('Please enter a name.');
      if (!['admin', 'editor'].includes(role)) throw new UserError('Choose a role.');
      if (q.byEmail.get(email)) throw new UserError('There is already an account with this e-mail address.');
      db.prepare('INSERT INTO users (email, name, role, created_at) VALUES (?, ?, ?, ?)').run(
        email,
        name,
        role,
        Date.now()
      );
      const user = q.byEmail.get(email);
      audit(db, by, 'user-invited', `${email} (${role})`);
      return { user, token: issueToken(user, 'invite') };
    },

    newLink(id, by) {
      const user = q.byId.get(id);
      if (!user || user.disabled) throw new UserError('This account does not exist or is disabled.', 404);
      audit(db, by, 'user-link', user.email);
      const kind = user.password ? 'reset' : 'invite';
      return { user, kind, token: issueToken(user, kind) };
    },

    updateUser(id, { role, disabled, name, remove }, me) {
      const user = q.byId.get(id);
      if (!user) throw new UserError('This account does not exist.', 404);
      if (id === me.id && (remove || disabled || (role && role !== user.role)))
        throw new UserError('You cannot remove, disable or change the role of your own account.');
      if (remove) {
        db.prepare('DELETE FROM users WHERE id = ?').run(id);
        audit(db, me.email, 'user-removed', user.email);
        return null;
      }
      if (role && !['admin', 'editor'].includes(role)) throw new UserError('Unknown role.');
      db.prepare('UPDATE users SET role = ?, disabled = ?, name = ? WHERE id = ?').run(
        role ?? user.role,
        disabled === undefined ? user.disabled : Number(Boolean(disabled)),
        name
          ? String(name)
              .replace(/[<>\r\n"]/g, '')
              .trim() || user.name
          : user.name,
        id
      );
      if (disabled) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
        db.prepare('DELETE FROM tokens WHERE user_id = ?').run(id);
      }
      audit(db, me.email, 'user-updated', `${user.email} role=${role ?? '-'} disabled=${disabled ?? '-'}`);
      return publicUser(q.byId.get(id));
    },
  };
}
