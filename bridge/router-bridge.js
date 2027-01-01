#!/usr/bin/env node
'use strict';
/*
 * جسر المايكروتك — بيشتغل على جهاز في المكتب (ويندوز أو لينكس) على نفس شبكة الراوتر.
 * بيقرأ كل دقيقة: مين متصل ومين واقع من PPPoE، ويبعتهم للبرنامج.
 *
 * الإعدادات: ملف config.json جنب الملف ده، أو متغيرات بيئة بنفس الأسماء.
 *   { "routerHost": "192.168.88.1", "routerPort": 8728, "routerUser": "admin",
 *     "routerPass": "....", "appUrl": "https://fault-app-pi.vercel.app",
 *     "token": "....", "everySeconds": 60 }
 */

const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function loadConfig() {
  const defaults = {
    routers: [],
    routerHost: '', routerPort: 8728, routerUser: 'admin', routerPass: '',
    appUrl: 'https://fault-app-pi.vercel.app', token: '', everySeconds: 60,
  };
  let file = {};
  const p = path.join(__dirname, 'config.json');
  try { file = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { file = {}; }
  const env = {
    routerHost: process.env.ROUTER_HOST, routerPort: process.env.ROUTER_PORT,
    routerUser: process.env.ROUTER_USER, routerPass: process.env.ROUTER_PASS,
    appUrl: process.env.APP_URL, token: process.env.ROUTER_TOKEN,
    everySeconds: process.env.EVERY_SECONDS,
  };
  const out = { ...defaults, ...file };
  Object.keys(env).forEach((k) => { if (env[k]) out[k] = env[k]; });
  out.routerPort = Number(out.routerPort) || 8728;
  out.everySeconds = Math.max(20, Number(out.everySeconds) || 60);
  // قايمة الراوترات: لو فيه routers نستخدمها، وإلا الراوتر الواحد القديم.
  const list = Array.isArray(out.routers) && out.routers.length
    ? out.routers
    : (out.routerHost ? [{ name: out.routerName || out.routerHost, host: out.routerHost, port: out.routerPort, user: out.routerUser, pass: out.routerPass }] : []);
  out.routerList = list.map((r, i) => ({
    name: String(r.name || r.host || ('راوتر ' + (i + 1))).slice(0, 80),
    host: String(r.host || ''),
    port: Number(r.port) || 8728,
    user: String(r.user || out.routerUser || 'admin'),
    pass: String(r.pass != null ? r.pass : out.routerPass || ''),
  })).filter((r) => r.host);
  return out;
}

// ---------- بروتوكول RouterOS API (بدون أي مكتبات) ----------
function encodeLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x4000) return Buffer.from([(len >> 8) | 0x80, len & 0xff]);
  if (len < 0x200000) return Buffer.from([(len >> 16) | 0xc0, (len >> 8) & 0xff, len & 0xff]);
  if (len < 0x10000000) return Buffer.from([(len >> 24) | 0xe0, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]);
  return Buffer.from([0xf0, (len >> 24) & 0xff, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]);
}

function encodeSentence(words) {
  const parts = [];
  words.forEach((w) => {
    const b = Buffer.from(String(w), 'utf8');
    parts.push(encodeLength(b.length), b);
  });
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function readLength(buf, i) {
  const b0 = buf[i];
  if (b0 < 0x80) return { len: b0, next: i + 1 };
  if ((b0 & 0xc0) === 0x80) return { len: ((b0 & 0x3f) << 8) + buf[i + 1], next: i + 2 };
  if ((b0 & 0xe0) === 0xc0) return { len: ((b0 & 0x1f) << 16) + (buf[i + 1] << 8) + buf[i + 2], next: i + 3 };
  if ((b0 & 0xf0) === 0xe0) return { len: ((b0 & 0x0f) * 0x1000000) + (buf[i + 1] << 16) + (buf[i + 2] << 8) + buf[i + 3], next: i + 4 };
  return { len: (buf[i + 1] << 24) + (buf[i + 2] << 16) + (buf[i + 3] << 8) + buf[i + 4], next: i + 5 };
}

class RouterClient {
  constructor(opts) {
    this.host = opts.host;
    this.port = opts.port || 8728;
    this.timeoutMs = opts.timeoutMs || 12000;
    this.buf = Buffer.alloc(0);
    this.words = [];
    this.queue = [];
    this.pending = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const failOnce = (err) => {
        if (settled) return;
        settled = true;
        try { if (this.sock) this.sock.destroy(); } catch (e) {}
        reject(err);
      };
      this.sock = net.createConnection({ host: this.host, port: this.port });
      this.sock.setTimeout(this.timeoutMs, () => failOnce(new Error('الراوتر مبيردّش — اتأكد إنه شغال وإن خدمة api مفتوحة')));
      this.sock.once('connect', () => { if (!settled) { settled = true; resolve(); } });
      this.sock.once('error', (e) => {
        const msg = e && e.code === 'ECONNREFUSED'
          ? 'الراوتر رفض الاتصال — خدمة api مقفولة (IP → Services → api)'
          : (e && e.code === 'EHOSTUNREACH' ? 'مفيش طريق للراوتر ده من الكمبيوتر' : (e && e.message) || 'مشكلة في الاتصال');
        failOnce(new Error(msg));
      });
      this.sock.on('data', (chunk) => this.onData(chunk));
      this.sock.on('close', () => this.fail(new Error('الاتصال بالراوتر اتقفل')));
    });
  }

  fail(err) {
    if (this.sock) { try { this.sock.destroy(); } catch (e) {} }
    const p = this.pending; this.pending = null;
    if (p) p.reject(err);
  }

  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 1) return;
      const { len, next } = readLength(this.buf, 0);
      if (this.buf.length < next + len) return;
      const word = this.buf.slice(next, next + len).toString('utf8');
      this.buf = this.buf.slice(next + len);
      if (len === 0) { this.finishSentence(); continue; }
      this.words.push(word);
    }
  }

  finishSentence() {
    const sentence = this.words;
    this.words = [];
    const p = this.pending;
    if (!p) return;
    if (sentence[0] === '!re') { p.rows.push(parseAttrs(sentence.slice(1))); return; }
    if (sentence[0] === '!done') { this.pending = null; p.resolve({ rows: p.rows, done: parseAttrs(sentence.slice(1)) }); return; }
    if (sentence[0] === '!trap' || sentence[0] === '!fatal') {
      const attrs = parseAttrs(sentence.slice(1));
      this.pending = null;
      p.reject(new Error(attrs.message || 'الراوتر رفض الأمر'));
    }
  }

  send(words) {
    return new Promise((resolve, reject) => {
      if (!this.sock) return reject(new Error('مفيش اتصال'));
      this.pending = { rows: [], resolve, reject };
      this.sock.write(encodeSentence(words));
    });
  }

  close() { if (this.sock) { try { this.sock.destroy(); } catch (e) {} } }
}

function parseAttrs(words) {
  const out = {};
  words.forEach((w) => {
    if (w.startsWith('=')) {
      const i = w.indexOf('=', 1);
      if (i > 0) out[w.slice(1, i)] = w.slice(i + 1);
    }
  });
  return out;
}

async function login(client, user, pass) {
  // RouterOS 6.43+ بيسألش على challenge؛ الأقدم بيسأل، فبنجرب الاتنين.
  try {
    await client.send(['/login', '=name=' + user, '=password=' + pass]);
    return;
  } catch (e) {
    const challenge = await client.send(['/login']);
    const ret = challenge && challenge.done && challenge.done.ret;
    if (!ret) throw e;
    const md5 = crypto.createHash('md5');
    md5.update(Buffer.from([0x00]));
    md5.update(Buffer.from(pass, 'utf8'));
    md5.update(Buffer.from(ret, 'hex'));
    await client.send(['/login', '=name=' + user, '=response=00' + md5.digest('hex')]);
  }
}

// ---------- قراءة المشتركين ----------
function pickPhone(text) {
  const m = String(text || '').match(/0\d{9,10}/);
  return m ? m[0] : null;
}

function cleanName(text) {
  if (!text) return null;
  return String(text).replace(/0\d{9,10}/g, '').replace(/[|,\-_/]+/g, ' ').replace(/\s+/g, ' ').trim() || null;
}

async function readSubscribers(router) {
  const client = new RouterClient({ host: router.host, port: router.port });
  await client.connect();
  try {
    await login(client, router.user, router.pass);

    const activeReply = await client.send(['/ppp/active/print',
      '=.proplist=.id,name,address,uptime,caller-id,service']);
    const secretsReply = await client.send(['/ppp/secret/print',
      '=.proplist=.id,name,comment,profile,service,disabled,caller-id']);
    const active = activeReply.rows;
    const secrets = secretsReply.rows;

    const activeByName = new Map();
    active.forEach((a) => {
      if (a.name) activeByName.set(a.name, a);
    });

    const list = [];
    const seen = new Set();
    secrets.forEach((s) => {
      if (!s.name) return;
      if (s.service && s.service !== 'pppoe') return;
      if (s.disabled === 'true') return;
      const act = activeByName.get(s.name);
      seen.add(s.name);
      const comment = s.comment || '';
      list.push({
        username: s.name,
        name: cleanName(comment) || s.name,
        phone: pickPhone(comment),
        profile: s.profile || null,
        online: !!act,
        address: act ? act.address || null : null,
        uptime: act ? act.uptime || null : null,
      });
    });
    // متصلين بس مش موجودين في الـ secrets (حالات نادرة) — نضيفهم برضه
    active.forEach((a) => {
      if (!a.name || seen.has(a.name)) return;
      list.push({
        username: a.name, name: a.name, phone: null, profile: null,
        online: true, address: a.address || null, uptime: a.uptime || null,
      });
    });
    return list;
  } finally {
    client.close();
  }
}

async function pushToApp(cfg, routerName, subscribers) {
  const url = String(cfg.appUrl).replace(/\/+$/, '') + '/api/public/router/sync';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-router-token': cfg.token },
    body: JSON.stringify({ router: routerName, subscribers }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error('البرنامج رفض البيانات (' + res.status + '): ' + text.slice(0, 200));
  return text;
}

function stamp() { return new Date().toLocaleString('ar-EG'); }

// سجل بسيط في ملف جنب البرنامج، عشان يبقى فيه أثر لو اشتغل في الخلفية.
const LOG_PATH = path.join(__dirname, 'bridge.log');
function logLine(line) {
  const text = '[' + new Date().toISOString() + '] ' + line;
  console.log(line);
  try {
    try {
      const st = fs.statSync(LOG_PATH);
      if (st.size > 2 * 1024 * 1024) fs.writeFileSync(LOG_PATH, '', 'utf8');
    } catch (e) { /* أول مرة */ }
    fs.appendFileSync(LOG_PATH, text + '\n', 'utf8');
  } catch (e) { /* مش مشكلة لو ماقدرش يكتب */ }
}


async function cycle(cfg) {
  let okCount = 0;
  for (const router of cfg.routerList) {
    try {
      const list = await readSubscribers(router);
      const online = list.filter((s) => s.online).length;
      await pushToApp(cfg, router.name, list);
      okCount += 1;
      logLine('[' + stamp() + '] ' + router.name + ' — ' + online + ' متصل من ' + list.length);
    } catch (e) {
      logLine('[' + stamp() + '] ' + router.name + ' مشكلة: ' + (e && e.message ? e.message : e));
    }
  }
  if (!okCount) throw new Error('مفيش راوتر واحد رد');
}

async function main() {
  const cfg = loadConfig();
  if (!cfg.token) { console.error('ناقص في config.json: token'); process.exit(1); }
  if (!cfg.routerList.length) { console.error('ناقص في config.json: routers'); process.exit(1); }
  logLine('جسر المايكروتك v4 شغال — ' + cfg.routerList.length + ' راوتر، كل ' + cfg.everySeconds + ' ثانية.');
  cfg.routerList.forEach((r) => logLine('  · ' + r.name + ' → ' + r.host + ':' + r.port));
  let stopped = false;
  process.on('SIGINT', () => { stopped = true; console.log('وقف.'); process.exit(0); });

  const run = async () => {
    if (stopped) return;
    try { await cycle(cfg); }
    catch (e) { logLine('[' + stamp() + '] مشكلة: ' + (e && e.message ? e.message : e)); }
    if (!stopped) setTimeout(run, cfg.everySeconds * 1000);
  };
  run();
}

if (require.main === module) {
  main().catch((e) => {
    console.error('مشكلة في التشغيل: ' + (e && e.message ? e.message : e));
    process.exitCode = 1;
  });
}
module.exports = { readSubscribers, pushToApp, loadConfig };
