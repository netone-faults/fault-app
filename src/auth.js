'use strict';
const crypto = require('crypto');
const db = require('./db');

const SESSION_COOKIE = 'fa_session';
const ADMIN_RETURN_COOKIE = 'fa_admin_return';
const SESSION_DAYS = 30;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(password), salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(String(password), Buffer.from(parts[1], 'hex'), expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch (_) {
    return false;
  }
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function createSession(role, subjectId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await db.q(
    `insert into sessions (token_hash, role, subject_id, expires_at)
     values ($1, $2, $3, now() + ($4 || ' days')::interval)`,
    [hashToken(token), role, subjectId, String(SESSION_DAYS)]
  );
  return token;
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx < 0) return;
    const key = part.slice(0, idx).trim();
    if (!key) return;
    out[key] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}

function cookieOptions(req) {
  const secure = process.env.COOKIE_SECURE === '1' || req.secure || req.headers['x-forwarded-proto'] === 'https';
  return { httpOnly: true, sameSite: 'lax', path: '/', secure, maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000 };
}

async function currentUser(req) {
  if (req.user !== undefined) return req.user;
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) { req.user = null; return null; }
  const row = await db.one(
    `select s.role, s.subject_id,
            case when s.role = 'admin' then a.name else t.name end as name,
            case when s.role = 'admin' then a.username else t.username end as username,
            case when s.role = 'tech' then t.active else true end as active
       from sessions s
       left join admins a on s.role = 'admin' and a.id = s.subject_id
       left join technicians t on s.role = 'tech' and t.id = s.subject_id
      where s.token_hash = $1 and s.expires_at > now()`,
    [hashToken(token)]
  );
  if (!row || row.active === false) { req.user = null; return null; }
  req.user = { role: row.role, id: Number(row.subject_id), name: row.name, username: row.username };
  return req.user;
}

async function destroySession(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return;
  await db.q('delete from sessions where token_hash = $1', [hashToken(token)]);
}

function requireRole(role) {
  return async (req, res, next) => {
    try {
      const user = await currentUser(req);
      if (!user || user.role !== role) return res.status(401).json({ error: 'unauthorized' });
      next();
    } catch (err) { next(err); }
  };
}

function requireAny(req, res, next) {
  currentUser(req)
    .then((user) => {
      if (!user) return res.status(401).json({ error: 'unauthorized' });
      next();
    })
    .catch(next);
}

module.exports = {
  SESSION_COOKIE, ADMIN_RETURN_COOKIE, hashPassword, verifyPassword, createSession, destroySession,
  currentUser, requireRole, requireAny, cookieOptions, parseCookies,
};
