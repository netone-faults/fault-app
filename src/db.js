'use strict';
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

let pool = null;

// رابط القاعدة: Vercel (تكامل Neon) بيحط DATABASE_URL ممرّر عبر PgBouncer وDATABASE_URL_UNPOOLED مباشر.
// الترحيلات بتستخدم pg_advisory_lock (قفل جلسة) وده مش مضمون مع الـ pooler، فبنفضّل المباشر.
function databaseUrl() {
  return process.env.DATABASE_URL_UNPOOLED
    || process.env.POSTGRES_URL_NON_POOLING
    || process.env.DATABASE_URL
    || process.env.POSTGRES_URL
    || '';
}

function sslConfig() {
  const url = databaseUrl();
  if (process.env.PGSSLMODE === 'disable') return false;
  if (/sslmode=(require|verify-ca|verify-full)/.test(url) || process.env.PGSSL === 'require') {
    return { rejectUnauthorized: false };
  }
  return undefined;
}

function getPool() {
  if (pool) return pool;
  const connectionString = databaseUrl();
  if (!connectionString) throw new Error('DATABASE_URL مش متظبط. شوف .env.example');
  pool = new Pool({
    connectionString,
    max: Number(process.env.PGPOOL_MAX || 10),
    ssl: sslConfig(),
    keepAlive: true,
    connectionTimeoutMillis: Number(process.env.PGCONNECT_TIMEOUT_MS || 15000),
    idleTimeoutMillis: 30000,
  });
  pool.on('error', (err) => console.error('[db] pool error', err.message));
  return pool;
}

async function q(text, params) {
  return getPool().query(text, params);
}

async function one(text, params) {
  const r = await q(text, params);
  return r.rows[0] || null;
}

async function many(text, params) {
  const r = await q(text, params);
  return r.rows;
}

async function tx(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

async function migrate(log = console.log) {
  const dir = path.join(__dirname, 'migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const client = await getPool().connect();
  try {
    await client.query('select pg_advisory_lock(918273645)');
    await client.query(`create table if not exists schema_migrations (
      version text primary key,
      applied_at timestamptz not null default now()
    )`);
    const done = new Set((await client.query('select version from schema_migrations')).rows.map((r) => r.version));
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('insert into schema_migrations (version) values ($1)', [file]);
        await client.query('COMMIT');
        log(`[migrate] applied ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${file} failed: ${err.message}`);
      }
    }
  } finally {
    try { await client.query('select pg_advisory_unlock(918273645)'); } catch (_) { /* ignore */ }
    client.release();
  }
}

async function close() {
  if (pool) { const p = pool; pool = null; await p.end(); }
}

module.exports = { getPool, q, one, many, tx, migrate, close, databaseUrl };
