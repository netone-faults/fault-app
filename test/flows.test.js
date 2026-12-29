'use strict';
/*
  اختبارات التدفقات الأساسية على قاعدة بيانات Postgres حقيقية.
  شغّلها بـ: npm test
*/
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// نقطة استقبال الإشعارات في الاختبار بشهادة موقعة ذاتيًا.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

process.env.ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'test-admin-pass';
process.env.WA_VERIFY_TOKEN = 'test-verify-token';
process.env.WA_APP_SECRET = 'test-app-secret';

const db = require('../src/db');
const auth = require('../src/auth');
const push = require('../src/push');
const domain = require('../src/domain');
const { createApp } = require('../src/server');

// ملاحظة: العميل اللي عنده بلاغ لسه مفتوح على نفس رقمه مبيتعملوش بلاغ مكرر —
// السيرفر بيرجّع البلاغ المفتوح (409). الاختبارات هنا بتاعت حاجات تانية، فبتبعت
// force: true (يعني «دي مشكلة تانية») عشان تعمل بلاغ جديد على نفس الرقم.
let server;
let base;
let fakePush;
let fakePushHits = [];
let fakeGraph;
let fakeGraphHits = [];
let outSeq = 0;
let adminCookie;
let techCookies = {};
let techIds = {};

function listen(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve({ server: s, url: `http://127.0.0.1:${s.address().port}` }));
  });
}

// خدمة الإشعارات الحقيقية بتكلم https بس، فبنشغّل مستقبل وهمي بشهادة محلية.
function listenHttps(handler) {
  const pem = fs.readFileSync(path.join(__dirname, 'fixtures', 'localhost.pem'), 'utf8');
  return new Promise((resolve) => {
    const s = https.createServer({ key: pem, cert: pem }, handler);
    s.listen(0, '127.0.0.1', () => resolve({ server: s, url: `https://127.0.0.1:${s.address().port}` }));
  });
}

async function call(path, { method = 'GET', body, cookie, raw, headers = {} } = {}) {
  const opts = { method, headers: { ...headers } };
  if (cookie) opts.headers.cookie = cookie;
  if (raw !== undefined) { opts.body = raw; opts.headers['content-type'] = headers['content-type'] || 'application/octet-stream'; }
  else if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['content-type'] = 'application/json'; }
  const res = await fetch(base + path, opts);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = { raw: text }; }
  return { status: res.status, body: json, headers: res.headers, text };
}

function cookieFrom(res) {
  const set = res.headers.get('set-cookie') || '';
  return set.split(';')[0];
}

test.before(async () => {
  await db.q('drop schema public cascade');
  await db.q('create schema public');
  await db.migrate(() => {});
  await db.q('insert into admins (username, name, password_hash) values ($1,$2,$3)',
    ['admin', 'أيمن', auth.hashPassword(process.env.ADMIN_PASSWORD)]);
  const techs = [
    ['محمود عبد الله', '01001234567', 'mahmoud'],
    ['سامي فؤاد', '01122334455', 'samy'],
  ];
  for (const [name, phone, username] of techs) {
    const row = await db.one(
      'insert into technicians (name, phone, username, password_hash) values ($1,$2,$3,$4) returning id',
      [name, domain.normalizePhone(phone), username, auth.hashPassword('tech1234')]
    );
    techIds[username] = Number(row.id);
  }
  if (!process.env.VAPID_PUBLIC_KEY) {
    const keys = require('web-push').generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
  }
  push.configure();
  const app = createApp();
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;

  // نقطة استقبال وهمية لإشعارات الموبايل
  const fp = await listenHttps((req, res) => {
    let size = 0;
    req.on('data', (c) => { size += c.length; });
    req.on('end', () => {
      fakePushHits.push({ url: req.url, headers: req.headers, size });
      res.writeHead(201); res.end();
    });
  });
  fakePush = fp.server;
  process.env.FAKE_PUSH_URL = fp.url;

  // Graph API وهمي لواتساب
  const fg = await listen((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      fakeGraphHits.push({ method: req.method, url: req.url, body, auth: req.headers.authorization });
      if (req.url.startsWith('/v21.0/media123')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ url: `${fgUrl}/media-bytes`, mime_type: 'audio/ogg' }));
        return;
      }
      if (req.url === '/media-bytes') {
        res.writeHead(200, { 'content-type': 'audio/ogg' });
        res.end(Buffer.from('OggS-fake-voice-note'));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ messages: [{ id: `wamid.OUT${++outSeq}` }] }));
    });
  });
  fakeGraph = fg.server;
  // eslint-disable-next-line prefer-const
  var fgUrl = fg.url;
  process.env.WA_GRAPH_BASE = fg.url;
  process.env.WA_TOKEN = 'test-token';
  process.env.WA_PHONE_NUMBER_ID = '1234567890';
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (fakePush) await new Promise((r) => fakePush.close(r));
  if (fakeGraph) await new Promise((r) => fakeGraph.close(r));
  await db.close();
});

// ============ 1) العميل بيبلّغ ويتابع ============
test('العميل يبلّغ عن عطل وياخد رقم بلاغ ويقدر يتابعه', async () => {
  const res = await call('/api/public/tickets', {
    method: 'POST',
    body: { name: 'أحمد سيد', phone: '01012345678', line: '2345678', problem: 'outage', note: 'النت واقف' },
  });
  assert.equal(res.status, 201);
  assert.ok(res.body.number >= 1041, 'رقم البلاغ لازم يبدأ من 1041');
  const lookup = await call(`/api/public/tickets/${res.body.number}`);
  assert.equal(lookup.status, 200);
  assert.equal(lookup.body.ticket.status, 'new');
  assert.equal(lookup.body.ticket.problemLabel, 'انقطاع كامل');
  assert.equal(lookup.body.ticket.phone, undefined, 'صفحة العميل مش بترجع رقم الموبايل');
});

test('البلاغ برقم موبايل غلط بيترفض', async () => {
  const res = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'x', phone: '123', line: '1', problem: 'outage' },
  });
  assert.equal(res.status, 400);
  assert.ok(res.body.errors.phone);
});

// ============ 2) الإدارة والفني ============
test('الإدارة تدخل وتوزّع البلاغ على فني، والفني يقفله', async () => {
  const bad = await call('/api/auth/login', { method: 'POST', body: { role: 'admin', username: 'admin', password: 'wrong' } });
  assert.equal(bad.status, 401);

  const login = await call('/api/auth/login', { method: 'POST', body: { role: 'admin', username: 'admin', password: process.env.ADMIN_PASSWORD } });
  assert.equal(login.status, 200);
  adminCookie = cookieFrom(login);

  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'هدى إبراهيم', phone: '01198765432', line: '9876543', problem: 'slow', note: 'السرعة ضعيفة' },
  });
  const number = created.body.number;

  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  assert.equal(list.status, 200);
  const ticket = list.body.tickets.find((t) => t.number === number);
  assert.ok(ticket, 'البلاغ لازم يظهر في اللوحة');

  const assigned = await call(`/api/admin/tickets/${ticket.id}/assign`, {
    method: 'POST', cookie: adminCookie, body: { technicianId: techIds.mahmoud },
  });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.body.ticket.status, 'dispatched');
  assert.equal(assigned.body.ticket.technician.name, 'محمود عبد الله');

  // الفني بيدخل ويشوف بلاغه هو بس
  const techLogin = await call('/api/auth/login', { method: 'POST', body: { role: 'tech', username: 'mahmoud', password: 'tech1234' } });
  assert.equal(techLogin.status, 200);
  techCookies.mahmoud = cookieFrom(techLogin);

  const techList = await call('/api/tech/tickets', { cookie: techCookies.mahmoud });
  assert.equal(techList.status, 200);
  assert.ok(techList.body.tickets.every((t) => t.technician && t.technician.id === techIds.mahmoud));
  assert.ok(techList.body.tickets.some((t) => t.number === number));

  // بلاغ مش بتاعه
  const other = await call(`/api/tech/tickets/${ticket.id + 999}`, { cookie: techCookies.mahmoud });
  assert.equal(other.status, 404);

  // بدأ الشغل + ملاحظة
  const working = await call(`/api/tech/tickets/${ticket.id}/status`, { method: 'POST', cookie: techCookies.mahmoud, body: { status: 'working' } });
  assert.equal(working.status, 200);
  assert.equal(working.body.ticket.status, 'working');

  const note = await call(`/api/tech/tickets/${ticket.id}/note`, { method: 'POST', cookie: techCookies.mahmoud, body: { body: 'الفني في الطريق' } });
  assert.equal(note.status, 200);
  assert.ok(note.body.ticket.events.some((e) => e.body === 'الفني في الطريق'));

  // تسجيل صوتي
  const audio = await call(`/api/tech/tickets/${ticket.id}/audio`, {
    method: 'POST', cookie: techCookies.mahmoud, raw: Buffer.from('fake-webm-audio'),
    headers: { 'content-type': 'audio/webm', 'x-duration-ms': '3100' },
  });
  assert.equal(audio.status, 201);
  const audioEvent = audio.body.ticket.events.find((e) => e.type === 'audio');
  assert.ok(audioEvent, 'التسجيل لازم يتسجل في البلاغ');
  assert.equal(audioEvent.attachment.durationMs, 3100);

  // قفل العطل
  const fixed = await call(`/api/tech/tickets/${ticket.id}/status`, { method: 'POST', cookie: techCookies.mahmoud, body: { status: 'fixed' } });
  assert.equal(fixed.status, 200);
  assert.equal(fixed.body.ticket.status, 'fixed');
  assert.ok(fixed.body.ticket.closedAt);

  // العميل بيشوف «تم الإصلاح»
  const publicView = await call(`/api/public/tickets/${number}`);
  assert.equal(publicView.body.ticket.status, 'fixed');
  assert.equal(publicView.body.ticket.technicianName, 'محمود عبد الله');
  assert.ok(publicView.body.ticket.events.some((e) => e.statusLabel === 'تم الإصلاح'));
  assert.ok(!publicView.body.ticket.events.some((e) => e.type === 'audio'), 'التسجيلات الصوتية داخلية');
});

test('الفني مش بيفتح بلاغ فني تاني', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'شركة النور', phone: '01234567890', line: '1122334', problem: 'router' },
  });
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === created.body.number);
  await call(`/api/admin/tickets/${ticket.id}/assign`, { method: 'POST', cookie: adminCookie, body: { technicianId: techIds.samy } });
  const res = await call(`/api/tech/tickets/${ticket.id}`, { cookie: techCookies.mahmoud });
  assert.equal(res.status, 403);
});

// ============ 3) تنبيه الإدارة + إشعار الموبايل ============
test('بلاغ جديد بيولّد تنبيه للإدارة، والإشعار بيوصل لجهاز مسجل', async () => {
  const login = await call('/api/auth/login', { method: 'POST', body: { role: 'admin', username: 'admin', password: process.env.ADMIN_PASSWORD } });
  adminCookie = cookieFrom(login);

  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const subscription = {
    endpoint: `${process.env.FAKE_PUSH_URL}/push/admin-device`,
    keys: {
      p256dh: ecdh.getPublicKey().toString('base64url'),
      auth: crypto.randomBytes(16).toString('base64url'),
    },
  };
  const sub = await call('/api/push/subscribe', { method: 'POST', cookie: adminCookie, body: { subscription } });
  assert.equal(sub.status, 201);

  fakePushHits = [];
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'كريم فتحي', phone: '01555667788', line: '5566778', problem: 'outage' },
  });
  assert.equal(created.status, 201);

  // التنبيه بيتسجل في صندوق الإشعارات
  const pending = await db.one(
    `select * from notifications where kind = 'new_ticket' and ticket_id = (select id from tickets where number = $1)`,
    [created.body.number]
  );
  assert.ok(pending, 'لازم يتسجل تنبيه للإدارة');
  assert.ok(pending.title.includes(String(created.body.number)));

  // والإشعار بيتبعت فعلاً (Web Push مشفر) للجهاز
  const result = await push.dispatchPending();
  assert.ok(result.sent >= 1, 'لازم إشعار واحد على الأقل يتبعت');
  assert.ok(fakePushHits.length >= 1, 'الجهاز المسجل لازم يستقبل طلب الإشعار');
  const hit = fakePushHits[0];
  assert.equal(hit.headers['content-encoding'], 'aes128gcm');
  assert.ok(hit.headers.ttl, 'لازم TTL في الإشعار');
  assert.ok(hit.size > 0);

  const after = await db.one('select sent_count from notifications where id = $1', [pending.id]);
  assert.equal(after.sent_count, 1);
});

// ============ 3b) الإشعار التجريبي المجدول ============
test('الإشعار التجريبي المجدول مابيتبعتش فورًا وبيوصل بعد المدة', async () => {
  fakePushHits = [];
  const res = await call('/api/push/test', { method: 'POST', cookie: adminCookie, body: { delaySeconds: 1 } });
  assert.equal(res.status, 200);
  assert.equal(res.body.scheduled, true);
  assert.ok(res.body.devices >= 1, 'لازم جهاز مسجل');

  const note = await db.one('select * from notifications where id = $1', [res.body.notificationId]);
  assert.equal(note.sent_at, null, 'الإشعار المجدول ميتسجلش كمتبعت');
  assert.ok(new Date(note.send_after) > new Date(), 'وقت الإرسال لازم يبقى في المستقبل');

  // أي إرسال فوري (زي اللي بيحصل بعد أي طلب) مش بياخده قبل ميعاده.
  await push.dispatchPending();
  assert.equal(fakePushHits.length, 0, 'المجدول ميتاخدش قبل ميعاده');

  await new Promise((resolve) => { setTimeout(resolve, 1600); });
  const after = await db.one('select sent_at, sent_count from notifications where id = $1', [res.body.notificationId]);
  assert.ok(after.sent_at, 'لازم يتبعت بعد المدة');
  assert.equal(after.sent_count, 1);
  assert.equal(fakePushHits.length, 1, 'الجهاز لازم يستقبل الإشعار التجريبي');
});

test('تشخيص الإشعارات بيرجّع الجهاز المسجل وآخر إشعار', async () => {
  const res = await call('/api/push/status', { cookie: adminCookie });
  assert.equal(res.status, 200);
  assert.equal(res.body.configured, true);
  assert.ok(res.body.devices.length >= 1, 'لازم جهاز مسجل');
  assert.ok(res.body.devices[0].tail, 'لازم آخر جزء من الـ endpoint');
  assert.ok(res.body.recent.length >= 1, 'لازم آخر الإشعارات');
});

test('من غير جهاز مسجل: الإشعار التجريبي بيرجّع no_devices', async () => {
  await db.q('delete from push_subscriptions');
  const res = await call('/api/push/test', { method: 'POST', cookie: adminCookie, body: { delaySeconds: 0 } });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'no_devices');
  assert.equal(res.body.devices, 0);
});

// ============ 4) واتساب ============
test('تصنيف رسايل واتساب: العطل بس هو اللي بيعمل بلاغ', () => {
  const wa = require('../src/whatsapp');
  const cases = [
    ['النت واقف عندي من الصبح', true],
    ['الراوتر بيفصل كل شوية', true],
    ['في عطل في الخط', true],
    ['السرعة بقت بطيئة بالليل', true],
    ['النت عندكم بيقطع بكرة كمان؟', false],
    ['هو النت شغال عندكم؟', false],
    ['ممكن نتكلم؟', false],
    ['السلام عليكم', false],
    ['شكرا', false],
  ];
  for (const [text, expected] of cases) {
    assert.equal(wa.looksLikeFault(text, 'text'), expected, `تصنيف غلط للرسالة: ${text}`);
  }
  assert.equal(wa.looksLikeFault('', 'voice'), true, 'الرسالة الصوتية بتتحسب عطل');
});

function sign(body) {
  return `sha256=${crypto.createHmac('sha256', process.env.WA_APP_SECRET).update(body).digest('hex')}`;
}

function waPayload({ id, from, text, name = 'عميل واتساب', type = 'text', extra = {} }) {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      id: '1234',
      changes: [{
        field: 'messages',
        value: {
          contacts: [{ profile: { name }, wa_id: from }],
          messages: [{ from, id, timestamp: '1735000000', type, text: type === 'text' ? { body: text } : undefined, ...extra }],
        },
      }],
    }],
  });
}

test('تحقق الـ webhook: challenge صح وتوقيع مرفوض', async () => {
  const ok = await call('/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=42');
  assert.equal(ok.status, 200);
  assert.equal(ok.text, '42');
  const bad = await call('/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42');
  assert.equal(bad.status, 403);

  const body = waPayload({ id: 'wamid.BADSIG', from: '201555000999', text: 'النت واقف' });
  const rejected = await call('/webhook/whatsapp', {
    method: 'POST', raw: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' },
  });
  assert.equal(rejected.status, 401);
});

test('رسالة واتساب عن عطل بتعمل بلاغ وترد على العميل', async () => {
  fakeGraphHits = [];
  const body = waPayload({ id: 'wamid.FAULT1', from: '201555000111', text: 'النت واقف عندي من الصبح', name: 'عميل واتساب تجريبي' });
  const res = await call('/webhook/whatsapp', {
    method: 'POST', raw: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
  });
  assert.equal(res.status, 200);

  const ticket = await db.one('select * from tickets where phone = $1 order by id desc limit 1', ['201555000111']);
  assert.ok(ticket, 'لازم يتعمل بلاغ من رسالة واتساب');
  assert.equal(ticket.source, 'whatsapp');
  assert.equal(ticket.status, 'new');

  // الرد اتبعت فعلاً على Graph API
  const send = fakeGraphHits.find((h) => h.url.endsWith('/messages'));
  assert.ok(send, 'لازم رد يتبعت للعميل');
  const payload = JSON.parse(send.body);
  assert.equal(payload.to, '201555000111');
  assert.ok(payload.text.body.includes(String(ticket.number)), 'الرد لازم فيه رقم البلاغ');

  // رسالة تانية من نفس الرقم بتتضاف على نفس البلاغ، مش بلاغ جديد
  const second = waPayload({ id: 'wamid.FAULT2', from: '201555000111', text: 'لسه واقف' });
  await call('/webhook/whatsapp', { method: 'POST', raw: second, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(second) } });
  const count = await db.one('select count(*)::int as n from tickets where phone = $1', ['201555000111']);
  assert.equal(count.n, 1, 'الرسالة التانية بتتضاف على البلاغ المفتوح');

  // نفس الرسالة مرتين مايعملش بلاغين
  const again = waPayload({ id: 'wamid.FAULT2', from: '201555000111', text: 'لسه واقف' });
  await call('/webhook/whatsapp', { method: 'POST', raw: again, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(again) } });
  const count2 = await db.one('select count(*)::int as n from tickets where phone = $1', ['201555000111']);
  assert.equal(count2.n, 1, 'التكرار مش بيعمل بلاغ تاني');
});

test('رسالة مش عطل بتروح «رسايل تانية» ومش بتزحم البلاغات، وتتحول لبلاغ بضغطة', async () => {
  const before = await db.one('select count(*)::int as n from tickets');
  const body = waPayload({ id: 'wamid.HI1', from: '201555000222', text: 'السلام عليكم', name: 'محمد جارنا' });
  const res = await call('/webhook/whatsapp', {
    method: 'POST', raw: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
  });
  assert.equal(res.status, 200);
  const after = await db.one('select count(*)::int as n from tickets');
  assert.equal(after.n, before.n, 'السلام مايعملش بلاغ');

  const login = await call('/api/auth/login', { method: 'POST', body: { role: 'admin', username: 'admin', password: process.env.ADMIN_PASSWORD } });
  adminCookie = cookieFrom(login);

  const inbox = await call('/api/admin/inbox', { cookie: adminCookie });
  assert.equal(inbox.status, 200);
  const thread = inbox.body.threads.find((t) => t.phone === '201555000222');
  assert.ok(thread, 'الرسالة لازم تظهر في رسايل تانية');
  assert.equal(inbox.body.unread >= 1, true);

  const threadView = await call('/api/admin/inbox/201555000222', { cookie: adminCookie });
  const msg = threadView.body.messages.find((m) => m.direction === 'in');
  assert.equal(msg.body, 'السلام عليكم');

  const converted = await call(`/api/admin/inbox/${msg.id}/ticket`, { method: 'POST', cookie: adminCookie });
  assert.equal(converted.status, 201);
  assert.ok(converted.body.ticket.number);
  assert.equal(converted.body.ticket.source, 'whatsapp');

  const afterConvert = await call('/api/admin/inbox', { cookie: adminCookie });
  assert.ok(!afterConvert.body.threads.some((t) => t.phone === '201555000222' && t.unread > 0));
});

test('رد الإدارة من التطبيق بيتبعت على واتساب', async () => {
  fakeGraphHits = [];
  const res = await call('/api/admin/inbox/201555000222/reply', {
    method: 'POST', cookie: adminCookie, body: { body: 'أهلاً بيك، ابعتلنا المشكلة وهنعملك بلاغ.' },
  });
  assert.equal(res.status, 200);
  const send = fakeGraphHits.find((h) => h.url.endsWith('/messages'));
  assert.ok(send, 'الرد لازم يتبعت على Graph API');
  assert.equal(JSON.parse(send.body).to, '201555000222');
});

test('رسالة صوتية على واتساب بتتحفظ مع البلاغ', async () => {
  const body = waPayload({
    id: 'wamid.VOICE1', from: '201555000333', text: '', type: 'audio', name: 'عميل صوتي',
    extra: { audio: { id: 'media123', mime_type: 'audio/ogg', voice: true } },
  });
  const res = await call('/webhook/whatsapp', {
    method: 'POST', raw: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
  });
  assert.equal(res.status, 200);
  const ticket = await db.one('select * from tickets where phone = $1 order by id desc limit 1', ['201555000333']);
  assert.ok(ticket);
  const att = await db.one('select * from attachments where ticket_id = $1', [ticket.id]);
  assert.ok(att, 'الرسالة الصوتية لازم تتحفظ');
  assert.equal(att.kind, 'audio');
  assert.ok(att.byte_size > 0);
});

test('أرقام الإدارة محمية من غير تسجيل دخول', async () => {
  const res = await call('/api/admin/tickets');
  assert.equal(res.status, 401);
  const audio = await call('/api/audio/1');
  assert.equal(audio.status, 404);
});

// ============ محادثة البلاغ ============
test('الرد التلقائي بيبقى أول رسالة في محادثة البلاغ', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST',
    body: { force: true, name: 'عميل المحادثة', phone: '01099887766', line: '555', problem: 'slow', note: 'بطء' },
  });
  assert.equal(created.status, 201);
  const lookup = await call(`/api/public/tickets/${created.body.number}`);
  assert.equal(lookup.status, 200);
  const messages = lookup.body.ticket.messages;
  assert.equal(messages.length, 1, 'أول رسالة واحدة بس: الرد التلقائي');
  assert.equal(messages[0].direction, 'out');
  assert.equal(messages[0].channel, 'system');
  assert.match(messages[0].body, /تم استلام العطل/);
});

test('رد الإدارة بيظهر للعميل في صفحة متابعة البلاغ', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST',
    body: { force: true, name: 'عميل رد', phone: '01099887700', line: '556', problem: 'outage' },
  });
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === created.body.number);
  assert.ok(ticket, 'البلاغ لازم يظهر للإدارة');

  const reply = await call(`/api/admin/tickets/${ticket.id}/messages`, {
    method: 'POST', cookie: adminCookie, body: { body: 'الفني جاي لك خلال ساعة.' },
  });
  assert.equal(reply.status, 201);
  assert.equal(reply.body.messages.filter((m) => m.direction === 'out').length, 2, 'الرد التلقائي + رد الإدارة');

  const lookup = await call(`/api/public/tickets/${created.body.number}`);
  const last = lookup.body.ticket.messages.slice(-1)[0];
  assert.equal(last.direction, 'out');
  assert.equal(last.body, 'الفني جاي لك خلال ساعة.');
  assert.equal(last.authorName, 'أيمن');
});

test('رسالة العميل من صفحة المتابعة بتوصل للإدارة في نفس المحادثة', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST',
    body: { force: true, name: 'عميل بيرد', phone: '01099887711', line: '557', problem: 'router' },
  });
  const number = created.body.number;
  const sent = await call(`/api/public/tickets/${number}/messages`, {
    method: 'POST', body: { body: 'اللمبة الحمرا شغالة والنت واقف' },
  });
  assert.equal(sent.status, 201);
  const mine = sent.body.messages.filter((m) => m.direction === 'in');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].authorType, 'customer');

  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === number);
  const detail = await call(`/api/admin/tickets/${ticket.id}`, { cookie: adminCookie });
  const inbound = detail.body.ticket.messages.filter((m) => m.direction === 'in');
  assert.equal(inbound.length, 1, 'رسالة العميل لازم تظهر للإدارة');
  assert.match(inbound[0].body, /اللمبة الحمرا/);
});

test('رسالة واتساب بتتضاف على نفس محادثة البلاغ', async () => {
  fakeGraphHits = [];
  const payload = waPayload({
    id: 'wamid.CHAT1', from: '201555000444', text: 'النت فصل تاني', type: 'text', name: 'عميل واتساب',
  });
  const res = await call('/webhook/whatsapp', {
    method: 'POST', raw: payload, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(payload) },
  });
  assert.equal(res.status, 200);
  const ticket = await db.one('select * from tickets where phone = $1 order by id desc limit 1', ['201555000444']);
  assert.ok(ticket, 'البلاغ لازم يتعمل من رسالة واتساب');
  const messages = await domain.listMessages(ticket.id);
  assert.equal(messages.filter((m) => m.direction === 'in' && m.channel === 'whatsapp').length, 1);
  assert.equal(messages.filter((m) => m.direction === 'out').length, 1, 'رد الاستلام مرة واحدة');
});

test('العميل مش بيرد على بلاغ مقفول', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST',
    body: { force: true, name: 'عميل مقفول', phone: '01099887722', line: '558', problem: 'other' },
  });
  const number = created.body.number;
  await db.q("update tickets set status = 'fixed' where number = $1", [number]);
  const res = await call(`/api/public/tickets/${number}/messages`, { method: 'POST', body: { body: 'لسه واقف' } });
  assert.equal(res.status, 409);
});

test('الفني بيرد على العميل من البلاغ، والرد بيوصل لخيط العميل', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل رد الفني', phone: '01099887788', line: '704', problem: 'slow' },
  });
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === created.body.number);
  await call(`/api/admin/tickets/${ticket.id}/assign`, { method: 'POST', cookie: adminCookie, body: { technicianId: techIds.mahmoud } });

  const sent = await call(`/api/tech/tickets/${ticket.id}/messages`, {
    method: 'POST', cookie: techCookies.mahmoud, body: { body: 'الفني جاي لك النهاردة' },
  });
  assert.equal(sent.status, 201);
  const last = sent.body.messages.slice(-1)[0];
  assert.equal(last.direction, 'out');
  assert.equal(last.authorType, 'technician');

  const cust = await call(`/api/public/tickets/${created.body.number}`);
  assert.ok(cust.body.ticket.messages.some((m) => m.body === 'الفني جاي لك النهاردة'), 'العميل لازم يشوف رد الفني');

  // فني تاني مالوش دعوة
  const other = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل تالت', phone: '01099887799', line: '705', problem: 'outage' },
  });
  const list2 = await call('/api/admin/tickets', { cookie: adminCookie });
  const otherTicket = list2.body.tickets.find((t) => t.number === other.body.number);
  await call(`/api/admin/tickets/${otherTicket.id}/assign`, { method: 'POST', cookie: adminCookie, body: { technicianId: techIds.samy } });
  const forbidden = await call(`/api/tech/tickets/${otherTicket.id}/messages`, {
    method: 'POST', cookie: techCookies.mahmoud, body: { body: 'مش بلاغي' },
  });
  assert.equal(forbidden.status, 403);
});

// ============ التحديث الحيّ (من غير refresh) ============
test('الاستعلام الحيّ بيرجّع الرسايل الجديدة بس', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل لايف', phone: '01099887744', line: '700', problem: 'outage' },
  });
  const number = created.body.number;
  const full = await call(`/api/public/tickets/${number}`);
  const firstId = full.body.ticket.messages[0].id;

  await call(`/api/public/tickets/${number}/messages`, { method: 'POST', body: { body: 'رسالة أولى' } });
  const since = await call(`/api/public/tickets/${number}/messages?after=${firstId}`);
  assert.equal(since.status, 200);
  assert.equal(since.body.messages.length, 1);
  assert.equal(since.body.messages[0].body, 'رسالة أولى');

  // من غير after، بيرجّع الخيط كله
  const all = await call(`/api/public/tickets/${number}/messages`);
  assert.equal(all.body.messages.length, 2);
});

test('الإدارة بتسأل عن الجديد في بلاغ واحد بس', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل إدارة لايف', phone: '01099887755', line: '701', problem: 'slow' },
  });
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === created.body.number);
  const before = await call(`/api/admin/tickets/${ticket.id}/messages`, { cookie: adminCookie });
  const lastId = before.body.messages.slice(-1)[0].id;

  await call(`/api/public/tickets/${created.body.number}/messages`, { method: 'POST', body: { body: 'النت لسه بطيء' } });
  const after = await call(`/api/admin/tickets/${ticket.id}/messages?after=${lastId}`, { cookie: adminCookie });
  assert.equal(after.status, 200);
  assert.equal(after.body.messages.length, 1);
  assert.equal(after.body.messages[0].direction, 'in');
  assert.equal(after.body.messages[0].readByBusiness, false, 'لسه متقرتش وقت الرد');
});

test('الفني بيشوف محادثة بلاغه هو بس، وقايمته فيها عدد رسايل العميل', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل الفني', phone: '01099887766', line: '702', problem: 'router' },
  });
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === created.body.number);
  await call(`/api/admin/tickets/${ticket.id}/assign`, { method: 'POST', cookie: adminCookie, body: { technicianId: techIds.mahmoud } });
  await call(`/api/public/tickets/${created.body.number}/messages`, { method: 'POST', body: { body: 'الراوتر بيفصل' } });

  // القايمة الأول: رسالة العميل لسه متقرتش
  const myList = await call('/api/tech/tickets', { cookie: techCookies.mahmoud });
  const row = myList.body.tickets.find((t) => t.number === created.body.number);
  assert.ok(row, 'البلاغ لازم يظهر للفني');
  assert.equal(row.unreadMessages, 1, 'عدد رسايل العميل اللي لسه متقرتش');

  // بعد ما الفني يفتح المحادثة، الرسالة بتتعلّم مقروءة
  const mine = await call(`/api/tech/tickets/${ticket.id}/messages`, { cookie: techCookies.mahmoud });
  assert.equal(mine.status, 200);
  assert.ok(mine.body.messages.some((m) => m.body === 'الراوتر بيفصل'));
  const afterRead = await call('/api/tech/tickets', { cookie: techCookies.mahmoud });
  assert.equal(afterRead.body.tickets.find((t) => t.number === created.body.number).unreadMessages, 0);

  // بلاغ تاني متسند لفني تاني: محمود مش بيفتح محادثته
  const other = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل تاني', phone: '01099887777', line: '703', problem: 'outage' },
  });
  const list2 = await call('/api/admin/tickets', { cookie: adminCookie });
  const otherTicket = list2.body.tickets.find((t) => t.number === other.body.number);
  await call(`/api/admin/tickets/${otherTicket.id}/assign`, { method: 'POST', cookie: adminCookie, body: { technicianId: techIds.samy } });
  const forbidden = await call(`/api/tech/tickets/${otherTicket.id}/messages`, { cookie: techCookies.mahmoud });
  assert.equal(forbidden.status, 403);

});

// رسالة العميل لازم ترن على موبايل الإدارة والفني حتى لو الصفحة في الخلفية أو مقفولة.
test('رسالة العميل بتبعت إشعار موبايل للإدارة وللفني المسؤول', async () => {
  const mkSub = async (cookie, path) => {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    const res = await call('/api/push/subscribe', {
      method: 'POST', cookie,
      body: { subscription: {
        endpoint: `${process.env.FAKE_PUSH_URL}/push/${path}`,
        keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
      } },
    });
    assert.equal(res.status, 201);
  };
  await mkSub(adminCookie, 'admin-device-2');
  await mkSub(techCookies.mahmoud, 'tech-device');

  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل التنبيه', phone: '01099887700', line: '706', problem: 'slow' },
  });
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === created.body.number);
  await call(`/api/admin/tickets/${ticket.id}/assign`, { method: 'POST', cookie: adminCookie, body: { technicianId: techIds.mahmoud } });

  fakePushHits = [];
  const sent = await call(`/api/public/tickets/${created.body.number}/messages`, { method: 'POST', body: { body: 'محتاج الفني يعدي' } });
  assert.equal(sent.status, 201);

  // الإشعار بيتسجل للاتنين
  const notes = await db.many(
    `select target_role, target_id, sound, sent_at from notifications
      where kind = 'customer_message' and ticket_id = $1 order by id asc`,
    [ticket.id]
  );
  assert.ok(notes.some((n) => n.target_role === 'admin'), 'تنبيه للإدارة');
  assert.ok(notes.some((n) => n.target_role === 'tech' && Number(n.target_id) === techIds.mahmoud), 'تنبيه للفني');

  // وبيتبعت فعلاً للموبايلات (مش بيتسجل بس)
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(fakePushHits.length >= 2, 'لازم إشعار يوصل لجهاز الإدارة وجهاز الفني');
  const after = await db.many(
    `select id, target_role, target_id, sent_count, attempts, last_error, sent_at from notifications where kind = 'customer_message' and ticket_id = $1`,
    [ticket.id]
  );
  assert.ok(after.every((n) => Number(n.sent_count) >= 1), 'كل تنبيه لازم يتبعت ' + JSON.stringify(after));
});

// ============ إشعارات موبايل العميل ============
test('العميل بيشغّل الإشعارات برقمه، والسيرفر بيرفض رقم مش بتاع البلاغ', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل إشعار', phone: '01099887711', line: '707', problem: 'outage' },
  });
  const number = created.body.number;

  const mk = (path) => {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return {
      endpoint: `${process.env.FAKE_PUSH_URL}/push/${path}`,
      keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
    };
  };

  // رقم غلط = مرفوض
  const wrong = await call(`/api/public/tickets/${number}/push`, {
    method: 'POST', body: { phone: '01000000000', subscription: mk('customer-wrong') },
  });
  assert.equal(wrong.status, 403);

  // رقمه = مقبول
  const ok = await call(`/api/public/tickets/${number}/push`, {
    method: 'POST', body: { phone: '01099887711', subscription: mk('customer-device') },
  });
  assert.equal(ok.status, 201);

  const st = await call(`/api/public/tickets/${number}/push?phone=01099887711`);
  assert.equal(st.body.devices, 1);
});

test('رد الإدارة بيرن على موبايل العميل، وإشعار تاني بلاغ مبيوصلوش', async () => {
  const a = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل أ', phone: '01099887722', line: '708', problem: 'slow' },
  });
  const b = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل ب', phone: '01099887733', line: '709', problem: 'router' },
  });
  const mk = (path) => {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return {
      endpoint: `${process.env.FAKE_PUSH_URL}/push/${path}`,
      keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
    };
  };
  await call(`/api/public/tickets/${a.body.number}/push`, { method: 'POST', body: { phone: '01099887722', subscription: mk('cust-a') } });
  await call(`/api/public/tickets/${b.body.number}/push`, { method: 'POST', body: { phone: '01099887733', subscription: mk('cust-b') } });

  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticketA = list.body.tickets.find((t) => t.number === a.body.number);

  fakePushHits = [];
  const reply = await call(`/api/admin/tickets/${ticketA.id}/messages`, {
    method: 'POST', cookie: adminCookie, body: { body: 'الفني جاي بعد ساعة' },
  });
  assert.equal(reply.status, 201);

  const notes = await db.many(
    `select target_role, target_id from notifications where kind = 'ticket_reply' and ticket_id = $1`, [ticketA.id]
  );
  assert.equal(notes.length, 1);
  assert.equal(notes[0].target_role, 'customer');

  await new Promise((r) => setTimeout(r, 1500));
  const urls = fakePushHits.map((h) => h.url);
  assert.ok(urls.some((u) => u.includes('cust-a')), 'جهاز عميل البلاغ لازم يستقبل');
  assert.ok(!urls.some((u) => u.includes('cust-b')), 'جهاز عميل تاني مبيستقبلش رسالة بلاغ مش بتاعه');
});

test('تجربة الإشعار للعميل بتتجدول على السيرفر ومابتوصلش فورًا', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل تجربة', phone: '01099887744', line: '710', problem: 'outage' },
  });
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  await call(`/api/public/tickets/${created.body.number}/push`, {
    method: 'POST',
    body: {
      phone: '01099887744',
      subscription: {
        endpoint: `${process.env.FAKE_PUSH_URL}/push/cust-test`,
        keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
      },
    },
  });
  fakePushHits = [];
  const res = await call(`/api/public/tickets/${created.body.number}/push/test`, {
    method: 'POST', body: { phone: '01099887744', delaySeconds: 30 },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.delaySeconds, 30);
  await new Promise((r) => setTimeout(r, 1500));
  const note = await db.one(
    `select sent_at, send_after from notifications where kind = 'customer_test' and ticket_id = (select id from tickets where number = $1)`,
    [created.body.number]
  );
  assert.ok(note, 'لازم يتسجل إشعار تجربة');
  assert.equal(note.sent_at, null, 'التجربة ميتاخدش قبل ميعادها');
  assert.ok(new Date(note.send_after).getTime() > Date.now() + 20000, 'معاده بعد ٣٠ ثانية');
});

// ============ رد باقتباس + تفاعل على الرسايل ============
test('العميل بيرد على رسالة معيّنة باقتباس، والإدارة بتشوف الاقتباس', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل اقتباس', phone: '01099887766', line: '711', problem: 'slow' },
  });
  const number = created.body.number;
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === number);
  const admin = await call(`/api/admin/tickets/${ticket.id}/messages`, {
    method: 'POST', cookie: adminCookie, body: { body: 'هنبعتلك فني بكرة الصبح' },
  });
  const target = admin.body.messages.slice(-1)[0];

  const reply = await call(`/api/public/tickets/${number}/messages`, {
    method: 'POST', body: { body: 'بكرة الساعة كام؟', replyToId: target.id },
  });
  assert.equal(reply.status, 201);
  const last = reply.body.messages.slice(-1)[0];
  assert.equal(Number(last.replyTo.id), Number(target.id));
  assert.ok(last.replyTo.body.includes('هنبعتلك فني'));

  // رد باقتباس على رسالة من بلاغ تاني = مرفوض (بيتسجل من غير اقتباس)
  const other = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل تاني', phone: '01099887777', line: '712', problem: 'outage' },
  });
  const wrong = await call(`/api/public/tickets/${other.body.number}/messages`, {
    method: 'POST', body: { body: 'اقتباس غلط', replyToId: target.id },
  });
  assert.equal(wrong.body.messages.slice(-1)[0].replyTo, null);
});

test('تفاعل واحد لكل شخص: الإعجاب بيتضاف وبيتشال، وكل دور لوحده', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل تفاعل', phone: '01099887788', line: '713', problem: 'router' },
  });
  const number = created.body.number;
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === number);
  await call(`/api/admin/tickets/${ticket.id}/assign`, { method: 'POST', cookie: adminCookie, body: { technicianId: techIds.mahmoud } });
  const sent = await call(`/api/admin/tickets/${ticket.id}/messages`, {
    method: 'POST', cookie: adminCookie, body: { body: 'الراوتر محتاج تغيير' },
  });
  const msg = sent.body.messages.slice(-1)[0];

  // الإدارة
  const a1 = await call(`/api/admin/tickets/${ticket.id}/messages/${msg.id}/react`, { method: 'POST', cookie: adminCookie, body: { emoji: '👍' } });
  assert.equal(a1.status, 200);
  assert.equal(a1.body.messages.find((m) => m.id === msg.id).reactions.length, 1);

  // الفني
  const t1 = await call(`/api/tech/tickets/${ticket.id}/messages/${msg.id}/react`, { method: 'POST', cookie: techCookies.mahmoud, body: { emoji: '👍' } });
  assert.equal(t1.body.messages.find((m) => m.id === msg.id).reactions.length, 2);

  // العميل
  const c1 = await call(`/api/public/tickets/${number}/messages/${msg.id}/react`, { method: 'POST', body: { emoji: '👍' } });
  assert.equal(c1.body.messages.find((m) => m.id === msg.id).reactions.length, 3);

  // نفس الشخص تاني = بيتشال
  const a2 = await call(`/api/admin/tickets/${ticket.id}/messages/${msg.id}/react`, { method: 'POST', cookie: adminCookie, body: { emoji: '👍' } });
  const after = a2.body.messages.find((m) => m.id === msg.id).reactions;
  assert.equal(after.length, 2);
  assert.ok(!after.some((r) => r.role === 'admin'));

  // رسالة مش من البلاغ ده = 404
  const bad = await call(`/api/admin/tickets/${ticket.id}/messages/999999/react`, { method: 'POST', cookie: adminCookie, body: { emoji: '👍' } });
  assert.equal(bad.status, 404);
});

// التفاعل لازم يوصل للطرف التاني من غير ما يعمل refresh: بييجي مع كل استطلاع.
test('الإعجاب بيظهر في استطلاع الطرف التاني حتى لو الرسالة قديمة', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل لايك', phone: '01099887799', line: '714', problem: 'slow' },
  });
  const number = created.body.number;
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === number);
  await call(`/api/admin/tickets/${ticket.id}/assign`, { method: 'POST', cookie: adminCookie, body: { technicianId: techIds.mahmoud } });
  const sent = await call(`/api/admin/tickets/${ticket.id}/messages`, {
    method: 'POST', cookie: adminCookie, body: { body: 'الفني جاي حالاً' },
  });
  const msg = sent.body.messages.slice(-1)[0];

  // الفني بيشوف الخيط لحد آخر رسالة (مفيش جديد بعد كده)
  const before = await call(`/api/tech/tickets/${ticket.id}/messages?after=${msg.id}`, { cookie: techCookies.mahmoud });
  assert.equal(before.body.messages.length, 0);
  assert.ok(Array.isArray(before.body.reactions), 'الاستطلاع لازم يرجّع التفاعلات');

  // الإدارة بتعمل إعجاب على الرسالة القديمة
  await call(`/api/admin/tickets/${ticket.id}/messages/${msg.id}/react`, { method: 'POST', cookie: adminCookie, body: { emoji: '👍' } });

  // نفس الاستطلاع (مفيش رسايل جديدة) لازم يرجّع الإعجاب
  const after = await call(`/api/tech/tickets/${ticket.id}/messages?after=${msg.id}`, { cookie: techCookies.mahmoud });
  assert.equal(after.body.messages.length, 0);
  const hit = after.body.reactions.find((r) => Number(r.messageId) === Number(msg.id));
  assert.ok(hit, 'الإعجاب لازم يظهر للفني من غير refresh');
  assert.equal(hit.role, 'admin');

  // ولما الفني يشيل إيده، الطرف التاني لازم يشوف إنه اتشال
  await call(`/api/admin/tickets/${ticket.id}/messages/${msg.id}/react`, { method: 'POST', cookie: adminCookie, body: { emoji: '👍' } });
  const gone = await call(`/api/tech/tickets/${ticket.id}/messages?after=${msg.id}`, { cookie: techCookies.mahmoud });
  assert.equal(gone.body.reactions.filter((r) => Number(r.messageId) === Number(msg.id)).length, 0);
});

// الإعجاب زي الرد: بيبعت إشعار للطرف التاني في نفس اللحظة (مش مستني الاستطلاع).
test('الإعجاب بيبعت إشعار للطرف التاني زي الرد، والشيل مبيبعتش', async () => {
  const mk = (path) => {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return {
      endpoint: `${process.env.FAKE_PUSH_URL}/push/${path}`,
      keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
    };
  };

  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل إعجاب', phone: '01099887755', line: '715', problem: 'router' },
  });
  const number = created.body.number;
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === number);
  await call(`/api/admin/tickets/${ticket.id}/assign`, { method: 'POST', cookie: adminCookie, body: { technicianId: techIds.mahmoud } });

  // جهاز الإدارة وجهاز العميل مسجلين للإشعارات
  await call('/api/push/subscribe', { method: 'POST', cookie: adminCookie, body: { subscription: mk('admin-reaction') } });
  const sub = await call(`/api/public/tickets/${number}/push`, {
    method: 'POST', body: { phone: '01099887755', subscription: mk('customer-reaction') },
  });
  assert.equal(sub.status, 201);

  const count = async () => Number((await db.one(
    `select count(*)::int as n from notifications where kind = 'ticket_reaction' and ticket_id = $1`, [ticket.id]
  )).n);

  // الإدارة بتبعت رسالة، والعميل بيعمل إعجاب عليها
  const sent = await call(`/api/admin/tickets/${ticket.id}/messages`, {
    method: 'POST', cookie: adminCookie, body: { body: 'الفني هيمر عليك بعد شوية' },
  });
  const adminMsg = sent.body.messages.slice(-1)[0];

  fakePushHits = [];
  const before = await count();
  const react = await call(`/api/public/tickets/${number}/messages/${adminMsg.id}/react`, {
    method: 'POST', body: { emoji: '👍' },
  });
  assert.equal(react.status, 200);
  assert.equal(await count(), before + 2, 'إعجاب العميل لازم يعمل إشعار للإدارة والفني');

  const notes = await db.many(
    `select target_role, target_id, sound from notifications
      where kind = 'ticket_reaction' and ticket_id = $1 order by id asc`, [ticket.id]
  );
  assert.ok(notes.some((n) => n.target_role === 'admin'), 'تنبيه للإدارة');
  assert.ok(notes.some((n) => n.target_role === 'tech' && Number(n.target_id) === techIds.mahmoud), 'تنبيه للفني المسؤول');
  assert.ok(!notes.some((n) => n.target_role === 'customer'), 'اللي عمل التفاعل مش بيتبعتله إشعار');
  assert.ok(notes.every((n) => n.sound === null), 'الإعجاب إشعار هادي من غير صوت');

  // وبيتبعت للموبايل فعلاً في نفس اللحظة زي الرد (مش بيتسجل بس)
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(fakePushHits.length >= 1, 'الإشعار لازم يوصل لجهاز الإدارة فورًا');
  const delivered = await db.many(
    `select target_role, sent_count from notifications where kind = 'ticket_reaction' and ticket_id = $1`, [ticket.id]
  );
  assert.ok(delivered.some((n) => n.target_role === 'admin' && Number(n.sent_count) >= 1), 'إشعار الإدارة لازم يتبعت');

  // الإدارة بترد الإعجاب على رسالة العميل: الإشعار بيروح للعميل بس
  const custSent = await call(`/api/public/tickets/${number}/messages`, {
    method: 'POST', body: { body: 'تمام، مستني الفني' },
  });
  const custMsg = custSent.body.messages.slice(-1)[0];
  const afterFirst = await count();
  await call(`/api/admin/tickets/${ticket.id}/messages/${custMsg.id}/react`, {
    method: 'POST', cookie: adminCookie, body: { emoji: '👍' },
  });
  const toCustomer = await db.many(
    `select target_role from notifications where kind = 'ticket_reaction' and ticket_id = $1 order by id desc limit 1`, [ticket.id]
  );
  assert.equal(toCustomer[0].target_role, 'customer', 'إعجاب الإدارة لازم يوصل للعميل');
  assert.equal(await count(), afterFirst + 1, 'العميل بس هو اللي بيتبعتله');

  // شيل الإعجاب مش بيبعت إشعار (مفيش حاجة جديدة تتعرض)
  const beforeRemove = await count();
  const removed = await call(`/api/admin/tickets/${ticket.id}/messages/${custMsg.id}/react`, {
    method: 'POST', cookie: adminCookie, body: { emoji: '👍' },
  });
  assert.equal(removed.status, 200);
  assert.equal(await count(), beforeRemove, 'شيل الإعجاب مبيبعتش إشعار');
});

// ============ حركة الفني على البلاغ ============
test('الفني لما يفتح البلاغ أو يبدأ الشغل أو يقفله: الإدارة بتترن وسطر في المحادثة', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل حركة الفني', phone: '01055667788', line: '812', problem: 'slow' },
  });
  const number = created.body.number;
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === number);
  await call(`/api/admin/tickets/${ticket.id}/assign`, {
    method: 'POST', cookie: adminCookie, body: { technicianId: techIds.mahmoud },
  });

  const settings = await domain.getSettings();
  const activity = () => db.many(
    `select kind, target_role, target_id, sound from notifications
      where ticket_id = $1 and kind in ('tech_opened','tech_working','tech_fixed') order by id asc`,
    [ticket.id]
  );

  // فتح البلاغ — مرة واحدة بس لكل فني
  const opened = await call(`/api/tech/tickets/${ticket.id}/open`, { method: 'POST', cookie: techCookies.mahmoud });
  assert.equal(opened.status, 201);
  const again = await call(`/api/tech/tickets/${ticket.id}/open`, { method: 'POST', cookie: techCookies.mahmoud });
  assert.equal(again.status, 200);
  assert.equal(again.body.already, true, 'إعادة فتح البلاغ مش بترن الإدارة تاني');

  // بدأ الشغل
  const working = await call(`/api/tech/tickets/${ticket.id}/status`, {
    method: 'POST', cookie: techCookies.mahmoud, body: { status: 'working' },
  });
  assert.equal(working.status, 200);

  // قفل العطل
  const fixed = await call(`/api/tech/tickets/${ticket.id}/status`, {
    method: 'POST', cookie: techCookies.mahmoud, body: { status: 'fixed' },
  });
  assert.equal(fixed.status, 200);
  assert.equal(fixed.body.ticket.status, 'fixed');

  const rows = await activity();
  assert.deepEqual(rows.map((r) => r.kind), ['tech_opened', 'tech_working', 'tech_fixed'], 'تلات إشعارات بالترتيب');
  assert.ok(rows.every((r) => r.target_role === 'admin'), 'الإدارة بس اللي بتترن');
  assert.ok(rows.every((r) => r.sound === settings.sounds.owner), 'نفس رنة البلاغ الجديد');

  // مفيش إشعار تاني للإدارة على القفل (مترنش مرتين)
  const closed = Number((await db.one(
    `select count(*)::int as n from notifications where kind = 'ticket_closed' and ticket_id = $1`, [ticket.id]
  )).n);
  assert.equal(closed, 0, 'قفل الفني بيتبعت له إشعار واحد بس');

  // العميل مش بيترن على حركة الفني
  const toCustomer = Number((await db.one(
    `select count(*)::int as n from notifications where target_role = 'customer' and ticket_id = $1`, [ticket.id]
  )).n);
  assert.equal(toCustomer, 0, 'العميل مش بيترن على حركة الفني');

  // وكل حركة ليها سطر في المحادثة باسم الفني
  const detail = await call(`/api/admin/tickets/${ticket.id}`, { cookie: adminCookie });
  const lines = detail.body.ticket.messages.filter((m) => m.authorType === 'system' && m.authorName === 'محمود عبد الله');
  assert.equal(lines.length, 3, 'تلات سطور في المحادثة');
  assert.ok(lines.every((m) => m.authorName === 'محمود عبد الله'), 'السطر باسم الفني');
  assert.ok(lines[0].body.includes('فتح البلاغ'));
  assert.ok(lines[1].body.includes('بدأ الشغل'));
  assert.ok(lines[2].body.includes('قفل البلاغ'));

  // والعميل بيشوف التحديثات في متابعة بلاغه
  const publicView = await call(`/api/public/tickets/${number}`);
  assert.ok(publicView.body.ticket.messages.some((m) => m.body.includes('بدأ الشغل')), 'العميل بيشوف إن الشغل بدأ');
});

// ============ المحادثة بترن اللي بيستقبلها ============
test('رسالة في المحادثة بترن اللي بيستقبلها: الإدارة والفني والعميل', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل المحادثة', phone: '01077665544', line: '913', problem: 'router' },
  });
  const number = created.body.number;
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === number);
  await call(`/api/admin/tickets/${ticket.id}/assign`, {
    method: 'POST', cookie: adminCookie, body: { technicianId: techIds.mahmoud },
  });

  const settings = await domain.getSettings();
  const rows = () => db.many(
    `select kind, target_role, target_id, sound from notifications
      where ticket_id = $1 and kind in ('staff_message','ticket_reply','customer_message') order by id asc`,
    [ticket.id]
  );

  // الإدارة بتبعت رسالة → الفني والعميل بيترنوا
  const adminSent = await call(`/api/admin/tickets/${ticket.id}/messages`, {
    method: 'POST', cookie: adminCookie, body: { body: 'الفني هيمر عليك النهاردة' },
  });
  assert.equal(adminSent.status, 201);
  let list1 = await rows();
  const toTech = list1.find((r) => r.kind === 'staff_message');
  assert.ok(toTech, 'رسالة الإدارة لازم تعمل إشعار للفني');
  assert.equal(toTech.target_role, 'tech');
  assert.equal(Number(toTech.target_id), techIds.mahmoud);
  assert.equal(toTech.sound, settings.sounds.tech, 'الفني بيترن بصوته');
  const toCustomer1 = list1.find((r) => r.kind === 'ticket_reply');
  assert.ok(toCustomer1, 'العميل بيترن على رد الشغل');
  assert.equal(toCustomer1.target_role, 'customer');
  assert.equal(toCustomer1.sound, settings.sounds.owner, 'العميل بيترن بصوت التنبيه');

  // الفني بيبعت رسالة → الإدارة والعميل بيترنوا
  const techSent = await call(`/api/tech/tickets/${ticket.id}/messages`, {
    method: 'POST', cookie: techCookies.mahmoud, body: { body: 'انا في الطريق' },
  });
  assert.equal(techSent.status, 201);
  const list2 = await rows();
  const techMsgRows = list2.slice(list1.length);
  const toAdmin = techMsgRows.find((r) => r.kind === 'staff_message');
  assert.ok(toAdmin, 'رسالة الفني لازم تعمل إشعار للإدارة');
  assert.equal(toAdmin.target_role, 'admin');
  assert.equal(toAdmin.sound, settings.sounds.owner, 'الإدارة بترن بصوتها');
  assert.ok(techMsgRows.some((r) => r.kind === 'ticket_reply' && r.target_role === 'customer' && r.sound === settings.sounds.owner));

  // العميل بيرد من صفحة المتابعة → الإدارة والفني بيترنوا
  const custSent = await call(`/api/public/tickets/${number}/messages`, {
    method: 'POST', body: { body: 'مستنيك' },
  });
  assert.equal(custSent.status, 201);
  const list3 = await rows();
  const custMsgRows = list3.slice(list2.length);
  assert.ok(custMsgRows.some((r) => r.kind === 'customer_message' && r.target_role === 'admin' && r.sound === settings.sounds.owner));
  assert.ok(custMsgRows.some((r) => r.kind === 'customer_message' && r.target_role === 'tech' && Number(r.target_id) === techIds.mahmoud));
});

// ============ رنة الفني من الإدارة ============
test('الإدارة ترن الفني: إشعار للفني بس، والفني يرد فتقف الرنة', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل الرنة', phone: '01099887766', line: '913', problem: 'router' },
  });
  const number = created.body.number;
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === number);

  // بلاغ لسه متبعتش لفني: مفيش حد ترن عليه
  const noTech = await call(`/api/admin/tickets/${ticket.id}/ring`, { method: 'POST', cookie: adminCookie });
  assert.equal(noTech.status, 400);
  assert.equal(noTech.body.error, 'no_technician');

  await call(`/api/admin/tickets/${ticket.id}/assign`, {
    method: 'POST', cookie: adminCookie, body: { technicianId: techIds.mahmoud },
  });
  const settings = await domain.getSettings();
  const rung = await call(`/api/admin/tickets/${ticket.id}/ring`, { method: 'POST', cookie: adminCookie });
  assert.equal(rung.status, 201);
  assert.equal(rung.body.ring.technician, 'محمود عبد الله');
  assert.equal(rung.body.ticket.ring.id, rung.body.ring.id, 'تفاصيل البلاغ بترجع ومعاها الرنة');

  const note = await db.one(
    `select kind, target_role, target_id, sound, url from notifications
      where ticket_id = $1 and kind = 'ticket_ring' order by id desc limit 1`, [ticket.id]
  );
  assert.equal(note.target_role, 'tech', 'الفني هو اللي بيترن مش الإدارة');
  assert.equal(Number(note.target_id), techIds.mahmoud);
  assert.equal(note.sound, settings.sounds.tech);
  assert.ok(note.url.includes(`ring=${rung.body.ring.id}`), 'الإشعار بيفتح على شاشة الرنة');

  const pending = await call('/api/tech/rings/pending', { cookie: techCookies.mahmoud });
  assert.equal(pending.status, 200);
  assert.equal(pending.body.ring.id, rung.body.ring.id);
  assert.equal(pending.body.ring.ticketNumber, number);
  assert.equal(pending.body.ring.customerName, 'عميل الرنة');

  // فني تاني مش شايف رنة مش بتاعته ومش قادر يقفلها
  const otherLogin = await call('/api/auth/login', { method: 'POST', body: { role: 'tech', username: 'samy', password: 'tech1234' } });
  techCookies.samy = cookieFrom(otherLogin);
  const otherPending = await call('/api/tech/rings/pending', { cookie: techCookies.samy });
  assert.equal(otherPending.body.ring, null);
  const stolen = await call(`/api/tech/rings/${rung.body.ring.id}/answer`, { method: 'POST', cookie: techCookies.samy });
  assert.equal(stolen.status, 404);

  const answered = await call(`/api/tech/rings/${rung.body.ring.id}/answer`, { method: 'POST', cookie: techCookies.mahmoud });
  assert.equal(answered.status, 200);
  const afterAnswer = await call('/api/tech/rings/pending', { cookie: techCookies.mahmoud });
  assert.equal(afterAnswer.body.ring, null, 'الرنة بتقف أول ما الفني يرد');

  const detail = await call(`/api/admin/tickets/${ticket.id}`, { cookie: adminCookie });
  assert.ok(detail.body.ticket.ring.answeredAt, 'الإدارة بتشوف إن الفني رد على الرنة');
});

test('الرنة اللي خلص وقتها مبتفضلش ترن على الفني', async () => {
  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل رنة قديمة', phone: '01077665544', line: '914', problem: 'other' },
  });
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === created.body.number);
  await call(`/api/admin/tickets/${ticket.id}/assign`, {
    method: 'POST', cookie: adminCookie, body: { technicianId: techIds.samy },
  });
  const rung = await call(`/api/admin/tickets/${ticket.id}/ring`, { method: 'POST', cookie: adminCookie });
  assert.equal(rung.status, 201);

  const before = await call('/api/tech/rings/pending', { cookie: techCookies.samy });
  assert.equal(before.body.ring.id, rung.body.ring.id);

  await db.q(`update ticket_rings set expires_at = now() - interval '1 second' where id = $1`, [rung.body.ring.id]);
  const after = await call('/api/tech/rings/pending', { cookie: techCookies.samy });
  assert.equal(after.body.ring, null, 'الرنة القديمة مش بتفضل ترن');
});

// ============ «بدأت الشغل» بيوصل زي «قفلت العطل» ============
// الحركة لازم تتبعت في نفس الطلب (مش مستنية مؤقت في الخلفية بيتوه على الاستضافة)،
// وكل إشعار بتاجه لوحده عشان الموبايل مايستبدلش اللي قبله في صمت (من غير صوت).
test('«بدأت الشغل»: الإشعار بيتبعت في نفس الطلب وبتاج لوحده زي «قفلت العطل»', async () => {
  const mk = (path) => {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return {
      endpoint: `${process.env.FAKE_PUSH_URL}/push/${path}`,
      keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
    };
  };
  await call('/api/push/subscribe', { method: 'POST', cookie: adminCookie, body: { subscription: mk('admin-tech-activity') } });

  const created = await call('/api/public/tickets', {
    method: 'POST', body: { force: true, name: 'عميل حركة سريعة', phone: '01066554433', line: '614', problem: 'outage' },
  });
  const number = created.body.number;
  const list = await call('/api/admin/tickets', { cookie: adminCookie });
  const ticket = list.body.tickets.find((t) => t.number === number);
  await call(`/api/admin/tickets/${ticket.id}/assign`, {
    method: 'POST', cookie: adminCookie, body: { technicianId: techIds.mahmoud },
  });

  const note = (kind) => db.one(
    `select id, sent_at, sent_count, attempts from notifications where ticket_id = $1 and kind = $2`, [ticket.id, kind]
  );

  // «بدأت الشغل» — من غير أي طلب تاني بعدها: لازم تكون اتبعتت خلاص
  await call(`/api/tech/tickets/${ticket.id}/status`, {
    method: 'POST', cookie: techCookies.mahmoud, body: { status: 'working' },
  });
  const working = await note('tech_working');
  assert.ok(working, 'لازم يتسجل إشعار «بدأ الشغل»');
  assert.ok(working.sent_at, 'الإشعار لازم يتبعت في نفس الطلب، مش يستنى طلب تاني');
  assert.ok(Number(working.sent_count) >= 1, 'الإشعار لازم يوصل لجهاز الإدارة');

  // «قفلت العطل» — نفس الحكاية
  await call(`/api/tech/tickets/${ticket.id}/status`, {
    method: 'POST', cookie: techCookies.mahmoud, body: { status: 'fixed' },
  });
  const fixed = await note('tech_fixed');
  assert.ok(fixed.sent_at && Number(fixed.sent_count) >= 1, 'إشعار «قفلت العطل» بيتبعت في نفس الطلب');

  // تاج مختلف لكل إشعار: نفس التاج بيخلّي الموبايل يستبدل الإشعار اللي قبله في صمت
  const webpush = require('web-push');
  const realSend = webpush.sendNotification;
  const payloads = [];
  webpush.sendNotification = async (sub, payload) => { payloads.push(JSON.parse(payload)); return { statusCode: 201 }; };
  try {
    const a = await db.one(
      `insert into notifications (kind, ticket_id, target_role, title, body, url, sound)
       values ('tech_opened', $1, 'admin', 'أ', '', '/admin.html', null) returning id`, [ticket.id]
    );
    const b = await db.one(
      `insert into notifications (kind, ticket_id, target_role, title, body, url, sound)
       values ('tech_working', $1, 'admin', 'ب', '', '/admin.html', null) returning id`, [ticket.id]
    );
    await push.dispatchPending({ ids: [Number(a.id), Number(b.id)] });
  } finally {
    webpush.sendNotification = realSend;
  }
  const tagOf = (title) => [...new Set(payloads.filter((x) => x.title === title).map((x) => x.tag))];
  assert.equal(tagOf('أ').length, 1, 'الإشعار الأول بيوصل لكل جهاز بتاجه');
  assert.equal(tagOf('ب').length, 1, 'الإشعار التاني بيوصل لكل جهاز بتاجه');
  assert.notEqual(tagOf('أ')[0], tagOf('ب')[0], 'كل إشعار بتاجه عشان كل حركة ترن');

  // سطر الحركة في المحادثة معاه نوعه، عشان ياخد لون حالته
  const detail = await call(`/api/admin/tickets/${ticket.id}`, { cookie: adminCookie });
  const lines = detail.body.ticket.messages.filter((m) => m.authorType === 'system');
  const kinds = lines.map((m) => m.kind);
  assert.ok(kinds.includes('tech_working'), 'سطر «بدأ الشغل» معاه نوعه');
  assert.ok(kinds.includes('tech_fixed'), 'سطر «قفل البلاغ» معاه نوعه');
});

// ============ حضور الفني: أونلاين / أوفلاين ============
function techSubscription(path) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint: `${process.env.FAKE_PUSH_URL}/push/${path}`,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
  };
}

test('حضور الفني: نبضة الصفحة بتخليه أونلاين، وقفل الصفحة بيرجّعه أوفلاين', async () => {
  // جهاز إشعارات مسجل للفني
  const sub = await call('/api/push/subscribe', {
    method: 'POST', cookie: techCookies.mahmoud, body: { subscription: techSubscription('tech-presence') },
  });
  assert.equal(sub.status, 201);

  const team = async () => {
    const res = await call('/api/admin/technicians', { cookie: adminCookie });
    assert.equal(res.status, 200);
    return res.body.technicians.find((t) => Number(t.id) === techIds.mahmoud);
  };

  // لسه مفتحش صفحته
  const before = await team();
  assert.equal(before.presence.state, 'offline');
  assert.equal(before.presence.lastSeenAt, null);
  assert.ok(before.presence.pushDevices >= 1, 'جهاز الإشعارات المسجل بيتحسب');

  // نبضة = أونلاين
  const ping = await call('/api/tech/presence', { method: 'POST', cookie: techCookies.mahmoud, body: {} });
  assert.equal(ping.status, 200);
  assert.equal(ping.body.presence.state, 'online');
  const online = await team();
  assert.equal(online.presence.state, 'online');
  assert.equal(online.presence.online, true);
  assert.ok(online.presence.secondsAgo <= 2, 'النبضة لسه جديدة');

  // حضور الفريق في استعلام لوحده (اللي صفحة الفريق بتسأله كل شوية)
  const quick = await call('/api/admin/presence', { cookie: adminCookie });
  assert.equal(quick.status, 200);
  assert.equal(quick.body.presence[techIds.mahmoud].state, 'online');

  // تفاصيل البلاغ فيها حضور الفني المسؤول، والاستطلاع كمان
  // (بنستخدم بلاغ متبعت لمحمود خلاص بدل ما نعمل بلاغ جديد — الطلبات العامة محدودة).
  const mine = await db.one(
    'select id from tickets where technician_id = $1 order by id desc limit 1', [techIds.mahmoud]
  );
  assert.ok(mine, 'لازم يكون فيه بلاغ متبعت لمحمود');
  const ticket = { id: Number(mine.id) };
  const detail = await call(`/api/admin/tickets/${ticket.id}`, { cookie: adminCookie });
  assert.equal(detail.body.ticket.technician.presence.state, 'online', 'كارت «الفني المسؤول» بيوري الحضور');

  const poll = await call(`/api/admin/tickets/${ticket.id}/messages`, { cookie: adminCookie });
  assert.equal(poll.body.techPresence.state, 'online', 'الاستطلاع بيجيب الحضور عشان يتحدّث من غير ريفريش');

  // إشعارات موبايله اتشالت: صفحته مفتوحة بس مش هيرن
  await db.q(`delete from push_subscriptions where role = 'tech' and subject_id = $1`, [techIds.mahmoud]);
  const quiet = await call('/api/tech/presence', { method: 'POST', cookie: techCookies.mahmoud, body: {} });
  assert.equal(quiet.body.presence.state, 'no_push', 'صفحته مفتوحة بس الإشعارات مقفولة — مش أونلاين كامل');
  assert.equal((await team()).presence.state, 'no_push');

  // الصفحة اتقفلت
  const away = await call('/api/tech/presence/away', { method: 'POST', cookie: techCookies.mahmoud, body: {} });
  assert.equal(away.status, 200);
  const offline = await team();
  assert.equal(offline.presence.state, 'offline');
  assert.ok(offline.presence.lastSeenAt, 'آخر ظهور بيتسجل');

  // رجع فتح الصفحة على طول: النبضة بترجّعه أونلاين حتى لو كانت جوه ٥ ثواني
  const back = await call('/api/tech/presence', { method: 'POST', cookie: techCookies.mahmoud, body: {} });
  assert.equal(back.body.presence.online, true, 'النبضة بتشيل علامة القفل');
});

test('حضور الفني: نبضة قديمة بتبقى أوفلاين من غير ما الصفحة تبعت حاجة', async () => {
  const ping = await call('/api/tech/presence', { method: 'POST', cookie: techCookies.samy, body: {} });
  assert.equal(ping.status, 200);
  const fresh = await call('/api/admin/presence', { cookie: adminCookie });
  assert.equal(fresh.body.presence[techIds.samy].state, 'no_push', 'سامي مفيش إشعارات على موبايله');

  // النبضة بقت أقدم من ٩٠ ثانية (زي ما الصفحة اتقفلت من غير أي إشارة)
  await db.q(
    `update tech_presence set last_seen_at = now() - interval '3 minutes', away_at = null where technician_id = $1`,
    [techIds.samy]
  );
  const stale = await call('/api/admin/presence', { cookie: adminCookie });
  assert.equal(stale.body.presence[techIds.samy].state, 'offline');
  assert.ok(stale.body.presence[techIds.samy].secondsAgo >= 170);
});

test('حضور الفني: من غير تسجيل دخول فني مفيش نبضة', async () => {
  const anon = await call('/api/tech/presence', { method: 'POST', body: {} });
  assert.equal(anon.status, 401);
  const asAdmin = await call('/api/tech/presence', { method: 'POST', cookie: adminCookie, body: {} });
  assert.equal(asAdmin.status, 401, 'الأدمن مش فني');
  const anonAway = await call('/api/tech/presence/away', { method: 'POST', body: {} });
  assert.equal(anonAway.status, 401);
});

// ============ 8) بلاغ مكرر: العميل عنده بلاغ لسه مفتوح ============
// حد المعدل 30 بلاغ لكل IP في 10 دقايق، فكل اختبار هنا بيبعت من IP مختلف.
test('العميل اللي عنده بلاغ مفتوح: مبيتعملوش بلاغ مكرر، وبيشوف البلاغ بتاعه وحالته', async () => {
  const phone = '01011223344';
  const first = await call('/api/public/tickets', {
    headers: { 'x-forwarded-for': '203.0.113.11' },
    method: 'POST', body: { name: 'عميل مكرر', phone, line: '4001', problem: 'outage', note: 'النت واقف' },
  });
  assert.equal(first.status, 201);

  const again = await call('/api/public/tickets', {
    headers: { 'x-forwarded-for': '203.0.113.11' },
    method: 'POST', body: { name: 'عميل مكرر', phone, line: '4001', problem: 'outage' },
  });
  assert.equal(again.status, 409, 'مفيش بلاغ تاني على نفس الرقم');
  assert.equal(again.body.error, 'open_ticket');
  assert.equal(again.body.ticket.number, first.body.number, 'بيرجّع البلاغ المفتوح نفسه');
  assert.equal(again.body.ticket.status, 'new');
  assert.equal(again.body.ticket.statusLabel, 'جديد');
  assert.equal(again.body.ticket.problemLabel, 'انقطاع كامل');
  assert.ok(again.body.ticket.createdAt, 'وقت ما بلّغ بييجي مع البلاغ');
  assert.equal(again.body.ticket.phone, undefined, 'مفيش بيانات زيادة عن اللازم');

  const count = await db.one('select count(*)::int as n from tickets where phone = $1', [domain.normalizePhone(phone)]);
  assert.equal(count.n, 1, 'البلاغ المكرر ماتعملش');

  // نفس الرقم بصيغة دولية بيتعامل كأنه نفس الرقم
  const intl = await call('/api/public/tickets', {
    method: 'POST', headers: { 'x-forwarded-for': '203.0.113.11' },
    body: { name: 'عميل مكرر', phone: '+201011223344', line: '4001', problem: 'slow' },
  });
  assert.equal(intl.status, 409);
  assert.equal(intl.body.ticket.number, first.body.number);
});

test('«دي مشكلة تانية»: بيقدر يعمل بلاغ جديد على نفس الرقم، وبعدها بيرجع للبلاغ المفتوح', async () => {
  const phone = '01022334455';
  const first = await call('/api/public/tickets', {
    headers: { 'x-forwarded-for': '203.0.113.12' },
    method: 'POST', body: { name: 'عميل مشكلتين', phone, line: '4002', problem: 'slow' },
  });
  assert.equal(first.status, 201);

  const second = await call('/api/public/tickets', {
    headers: { 'x-forwarded-for': '203.0.113.12' },
    method: 'POST', body: { force: true, name: 'عميل مشكلتين', phone, line: '4002', problem: 'router' },
  });
  assert.equal(second.status, 201, 'force بيعمل بلاغ جديد');
  assert.notEqual(second.body.number, first.body.number);

  // بعده بقى عنده بلاغين مفتوحين، واللي بيترجع هو الأحدث
  const third = await call('/api/public/tickets', {
    headers: { 'x-forwarded-for': '203.0.113.12' },
    method: 'POST', body: { name: 'عميل مشكلتين', phone, line: '4002', problem: 'outage' },
  });
  assert.equal(third.status, 409);
  assert.equal(third.body.ticket.number, second.body.number);
});

test('البلاغ المقفول مبيوقفش بلاغ جديد لنفس الرقم', async () => {
  const phone = '01033445566';
  const first = await call('/api/public/tickets', {
    headers: { 'x-forwarded-for': '203.0.113.13' },
    method: 'POST', body: { name: 'عميل اتقفل', phone, line: '4003', problem: 'outage' },
  });
  assert.equal(first.status, 201);

  const login = await call('/api/auth/login', { method: 'POST', body: { role: 'admin', username: 'admin', password: process.env.ADMIN_PASSWORD } });
  const cookie = cookieFrom(login);
  const list = await call('/api/admin/tickets', { cookie });
  const ticket = list.body.tickets.find((t) => t.number === first.body.number);
  const closed = await call(`/api/admin/tickets/${ticket.id}/status`, { method: 'POST', cookie, body: { status: 'fixed' } });
  assert.equal(closed.body.ticket.status, 'fixed');

  const again = await call('/api/public/tickets', {
    headers: { 'x-forwarded-for': '203.0.113.13' },
    method: 'POST', body: { name: 'عميل اتقفل', phone, line: '4003', problem: 'outage' },
  });
  assert.equal(again.status, 201, 'بعد القفل بيقدر يبلّغ من جديد');
  assert.notEqual(again.body.number, first.body.number);
});

// ============ 9) سجل البلاغ بتاريخه ووقته ============
test('سجل البلاغ: كل حركة بتاريخها ووقتها ومين عملها، وبيفضل بعد القفل', async () => {
  const phone = '01044556677';
  const created = await call('/api/public/tickets', {
    headers: { 'x-forwarded-for': '203.0.113.14' },
    method: 'POST', body: { name: 'عميل السجل', phone, line: '5001', problem: 'router', note: 'الراوتر بيفصل' },
  });
  assert.equal(created.status, 201);

  const login = await call('/api/auth/login', { method: 'POST', body: { role: 'admin', username: 'admin', password: process.env.ADMIN_PASSWORD } });
  const cookie = cookieFrom(login);
  const list = await call('/api/admin/tickets', { cookie });
  const ticket = list.body.tickets.find((t) => t.number === created.body.number);
  await call(`/api/admin/tickets/${ticket.id}/assign`, { method: 'POST', cookie, body: { technicianId: techIds.mahmoud } });

  const techLogin = await call('/api/auth/login', { method: 'POST', body: { role: 'tech', username: 'mahmoud', password: 'tech1234' } });
  const techCookie = cookieFrom(techLogin);
  const opened = await call(`/api/tech/tickets/${ticket.id}/open`, { method: 'POST', cookie: techCookie });
  assert.equal(opened.status, 201);
  await call(`/api/tech/tickets/${ticket.id}/status`, { method: 'POST', cookie: techCookie, body: { status: 'working' } });
  await call(`/api/tech/tickets/${ticket.id}/status`, { method: 'POST', cookie: techCookie, body: { status: 'fixed' } });

  const detail = await call(`/api/admin/tickets/${ticket.id}`, { cookie });
  assert.equal(detail.status, 200);
  const hist = detail.body.ticket.history;
  assert.ok(Array.isArray(hist), 'السجل بييجي مع تفاصيل البلاغ');
  const labels = hist.map((h) => h.label);
  ['اتفتح البلاغ', 'اتبعت للفني', 'فتح البلاغ', 'بدأ الشغل', 'اتقفل — تم الإصلاح'].forEach((want) => {
    assert.ok(labels.includes(want), `السجل فيه «${want}» — اللي موجود: ${labels.join(' / ')}`);
  });

  // كل سطر بتاريخ ووقت، والسجل مرتب
  assert.ok(hist.every((h) => h.at && !Number.isNaN(new Date(h.at).getTime())), 'كل سطر له وقت');
  const times = hist.map((h) => new Date(h.at).getTime());
  assert.deepEqual(times, [...times].sort((a, b) => a - b), 'السجل مرتب بالوقت');

  // مين عمل إيه
  assert.equal(hist.find((h) => h.label === 'اتفتح البلاغ').who, 'عميل السجل');
  assert.equal(hist.find((h) => h.label === 'اتبعت للفني').who, 'أيمن');
  assert.equal(hist.find((h) => h.label === 'فتح البلاغ').who, 'محمود عبد الله');
  assert.equal(hist.find((h) => h.label === 'اتقفل — تم الإصلاح').who, 'محمود عبد الله');
  assert.equal(hist.find((h) => h.label === 'اتفتح البلاغ').note, 'الراوتر بيفصل', 'ملاحظة العميل محفوظة في السجل');

  // بعد القفل: البلاغ بيتفتح والسجل زي ما هو
  const after = await call(`/api/admin/tickets/${ticket.id}`, { cookie });
  assert.equal(after.body.ticket.status, 'fixed');
  assert.ok(after.body.ticket.closedAt);
  assert.equal(after.body.ticket.history.length, hist.length, 'السجل محفوظ بعد القفل');
  assert.deepEqual(after.body.ticket.history.map((h) => h.label), labels);

  // والبحث بيرجّع البلاغ القديم المقفول برقمه
  const found = await call(`/api/admin/tickets?status=all&q=${ticket.number}`, { cookie });
  assert.ok(found.body.tickets.some((t) => t.id === ticket.id), 'البحث برقم البلاغ بيرجّعه');
  // وبالاسم كمان
  const byName = await call('/api/admin/tickets?status=all&q=%D8%B9%D9%85%D9%8A%D9%84%20%D8%A7%D9%84%D8%B3%D8%AC%D9%84', { cookie });
  assert.ok(byName.body.tickets.some((t) => t.id === ticket.id), 'البحث بالاسم بيرجّعه');
});

// ============ 10) رسالة واتساب للعميل لما البلاغ يتقفل ============
// الرسالة اللي بتخرج فعلًا على Graph API (مش اللي متسجلة في المحادثة بس).
function waTextSends() {
  return fakeGraphHits
    .filter((h) => h.method === 'POST' && h.url.endsWith('/messages'))
    .map((h) => { try { return JSON.parse(h.body); } catch (e) { return null; } })
    .filter(Boolean);
}

async function ticketByNumber(number, cookie = adminCookie) {
  const list = await call('/api/admin/tickets?status=all', { cookie });
  return list.body.tickets.find((t) => t.number === number);
}

test('قفل البلاغ بيبعت رسالة واتساب للعميل مرة واحدة بس، باسم الفني', async () => {
  const techLogin = await call('/api/auth/login', { headers: { 'x-forwarded-for': '203.0.113.61' }, method: 'POST', body: { role: 'tech', username: 'samy', password: 'tech1234' } });
  assert.equal(techLogin.status, 200);
  const samyCookie = cookieFrom(techLogin);

  const created = await call('/api/public/tickets', {
    headers: { 'x-forwarded-for': '203.0.113.61' },
    method: 'POST', body: { force: true, name: 'عميل القفل', phone: '01099880001', line: '801', problem: 'outage' },
  });
  const number = created.body.number;
  const ticket = await ticketByNumber(number);
  await call(`/api/admin/tickets/${ticket.id}/assign`, { method: 'POST', cookie: adminCookie, body: { technicianId: techIds.samy } });
  await call(`/api/tech/tickets/${ticket.id}/status`, { method: 'POST', cookie: samyCookie, body: { status: 'working' } });

  fakeGraphHits = [];
  const fixed = await call(`/api/tech/tickets/${ticket.id}/status`, { method: 'POST', cookie: samyCookie, body: { status: 'fixed' } });
  assert.equal(fixed.status, 200);
  assert.equal(fixed.body.notice.ok, true, 'رسالة القفل لازم تخرج');

  const sends = waTextSends();
  assert.equal(sends.length, 1, 'رسالة واتساب واحدة بس');
  assert.equal(sends[0].to, '201099880001', 'على رقم صاحب البلاغ');
  const text = sends[0].text.body;
  assert.match(text, new RegExp(String(number)), 'فيه رقم البلاغ');
  assert.match(text, /تم إصلاح العطل/);
  assert.match(text, /الفني: سامي فؤاد/, 'اسم الفني اللي قفل');
  assert.match(text, /رد على الرسالة/, 'سطر الرد لو المشكلة رجعت');

  const row = await db.one('select fixed_notice_sent_at from tickets where id = $1', [ticket.id]);
  assert.ok(row.fixed_notice_sent_at, 'وقت الإرسال متسجل على البلاغ');

  const out = await db.many("select * from ticket_messages where ticket_id = $1 and direction = 'out' order by id", [ticket.id]);
  const notices = out.filter((m) => m.channel === 'whatsapp' && /تم إصلاح العطل/.test(m.body));
  assert.equal(notices.length, 1, 'الرسالة في محادثة البلاغ مرة واحدة');

  const view = await call(`/api/public/tickets/${number}`);
  assert.ok(view.body.ticket.messages.some((m) => /تم إصلاح العطل/.test(m.body)), 'العميل بيشوفها في صفحة المتابعة');

  // قفل تاني لنفس البلاغ: مفيش رسالة تانية
  fakeGraphHits = [];
  const again = await call(`/api/tech/tickets/${ticket.id}/status`, { method: 'POST', cookie: samyCookie, body: { status: 'fixed' } });
  assert.equal(again.status, 200);
  assert.equal(again.body.notice.reason, 'already_sent');
  assert.equal(waTextSends().length, 0, 'البلاغ المقفول مرتين مبيتبعتش له رسالة تانية');
  const after = await db.many("select id from ticket_messages where ticket_id = $1 and direction = 'out'", [ticket.id]);
  assert.equal(after.length, out.length, 'مفيش رسالة زيادة في المحادثة');
});

test('قفل من الإدارة: الرسالة على رقم العميل من غير اسم فني', async () => {
  const created = await call('/api/public/tickets', {
    headers: { 'x-forwarded-for': '203.0.113.62' },
    method: 'POST', body: { force: true, name: 'عميل قفل الإدارة', phone: '01099880002', line: '802', problem: 'slow' },
  });
  const ticket = await ticketByNumber(created.body.number);

  fakeGraphHits = [];
  const res = await call(`/api/admin/tickets/${ticket.id}/status`, { method: 'POST', cookie: adminCookie, body: { status: 'fixed' } });
  assert.equal(res.status, 200);
  assert.equal(res.body.notice.ok, true);

  const sends = waTextSends();
  assert.equal(sends.length, 1, 'رسالة واحدة بس — مش لكل البلاغات');
  assert.equal(sends[0].to, '201099880002');
  assert.match(sends[0].text.body, /تم إصلاح العطل/);
  assert.ok(!/الفني:/.test(sends[0].text.body), 'مفيش اسم فني لما الإدارة هي اللي قفلت');
});

test('الواتساب مش متوصل: الرسالة بتتسجل إنها مابعتتش، وتتبعت بعدين بزرار', async () => {
  const token = process.env.WA_TOKEN;
  try {
    process.env.WA_TOKEN = '';
    const created = await call('/api/public/tickets', {
      headers: { 'x-forwarded-for': '203.0.113.63' },
      method: 'POST', body: { force: true, name: 'عميل من غير واتساب', phone: '01099880003', line: '803', problem: 'router' },
    });
    const ticket = await ticketByNumber(created.body.number);

    fakeGraphHits = [];
    const res = await call(`/api/admin/tickets/${ticket.id}/status`, { method: 'POST', cookie: adminCookie, body: { status: 'fixed' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.notice.reason, 'whatsapp_not_configured');
    assert.equal(waTextSends().length, 0, 'مفيش إرسال والواتساب مش متوصل');

    const row = await db.one('select fixed_notice_sent_at, fixed_notice_error from tickets where id = $1', [ticket.id]);
    assert.equal(row.fixed_notice_sent_at, null, 'مش متسجل إنها اتبعتت');
    assert.equal(row.fixed_notice_error, 'whatsapp_not_configured');

    const note = await db.one(
      "select * from ticket_events where ticket_id = $1 and type = 'note' and body like '%مابعتتش%'", [ticket.id]
    );
    assert.ok(note, 'السجل لازم يقول إن رسالة الواتساب مابعتتش');
    assert.equal(note.visible_to_customer, false, 'السطر ده للإدارة بس');

    const detail = await call(`/api/admin/tickets/${ticket.id}`, { cookie: adminCookie });
    assert.equal(detail.body.ticket.closeNotice.sentAt, null);
    assert.equal(detail.body.ticket.closeNotice.error, 'whatsapp_not_configured');

    // الواتساب اتوصل بعد كده: الإدارة بتبعتها بزرار، مرة واحدة بس
    process.env.WA_TOKEN = token;
    fakeGraphHits = [];
    const resend = await call(`/api/admin/tickets/${ticket.id}/close-notice`, { method: 'POST', cookie: adminCookie });
    assert.equal(resend.status, 200);
    assert.equal(waTextSends().length, 1);
    assert.equal(waTextSends()[0].to, '201099880003');
    assert.ok(resend.body.ticket.closeNotice.sentAt, 'التفاصيل بقت بتقول إنها اتبعتت');

    const twice = await call(`/api/admin/tickets/${ticket.id}/close-notice`, { method: 'POST', cookie: adminCookie });
    assert.equal(twice.status, 409);
    assert.equal(twice.body.error, 'already_sent');
    assert.equal(waTextSends().length, 1, 'مرة واحدة بس');
  } finally {
    process.env.WA_TOKEN = token;
  }
});

test('الإعدادات: رسالة القفل ممكن تتقفل من غير كود', async () => {
  const off = await call('/api/admin/settings', { method: 'PATCH', cookie: adminCookie, body: { notify_whatsapp_on_close: false } });
  assert.equal(off.status, 200);
  assert.equal(off.body.settings.notify_whatsapp_on_close, false);
  try {
    const created = await call('/api/public/tickets', {
      headers: { 'x-forwarded-for': '203.0.113.64' },
      method: 'POST', body: { force: true, name: 'عميل الرسالة المقفولة', phone: '01099880004', line: '804', problem: 'other' },
    });
    const ticket = await ticketByNumber(created.body.number);
    fakeGraphHits = [];
    const res = await call(`/api/admin/tickets/${ticket.id}/status`, { method: 'POST', cookie: adminCookie, body: { status: 'fixed' } });
    assert.equal(res.body.notice.reason, 'disabled');
    assert.equal(waTextSends().length, 0, 'مفيش رسالة والاختيار مقفول');
  } finally {
    const on = await call('/api/admin/settings', { method: 'PATCH', cookie: adminCookie, body: { notify_whatsapp_on_close: true } });
    assert.equal(on.body.settings.notify_whatsapp_on_close, true);
  }
});

test('الشعار: بيترفع من الإعدادات، بيظهر لكل الصفحات، والفشل بيرجّع خطأ واضح', async () => {
  const tiny = 'data:image/png;base64,' + Buffer.from('fake-png-bytes').toString('base64');
  const saved = await call('/api/admin/settings', { method: 'PATCH', cookie: adminCookie, body: { logo: tiny } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.settings.logo, tiny);
  assert.equal((await call('/api/public/biz')).body.logo, tiny, 'الشعار بيظهر للعميل والفني والإدارة');

  // نفس حجم الصور اللي بتطلع من الموبايل بعد التصغير (حوالي ١٠٠ كيلو)
  const realSize = 'data:image/webp;base64,' + 'A'.repeat(100 * 1024);
  const big = await call('/api/admin/settings', { method: 'PATCH', cookie: adminCookie, body: { logo: realSize } });
  assert.equal(big.status, 200, 'صورة ١٠٠ كيلو بتتحفظ');
  assert.equal((await call('/api/public/biz')).body.logo, realSize);

  const notDataUrl = await call('/api/admin/settings', { method: 'PATCH', cookie: adminCookie, body: { logo: 'https://example.com/logo.png' } });
  assert.equal(notDataUrl.status, 400);
  assert.equal(notDataUrl.body.error, 'bad_logo');

  const huge = 'data:image/png;base64,' + 'A'.repeat(400 * 1024);
  const tooBig = await call('/api/admin/settings', { method: 'PATCH', cookie: adminCookie, body: { logo: huge } });
  assert.equal(tooBig.status, 400);
  assert.equal(tooBig.body.error, 'logo_too_big');
  assert.equal((await call('/api/public/biz')).body.logo, realSize, 'الفشل مبيغيّرش الشعار اللي متسجل');

  const cleared = await call('/api/admin/settings', { method: 'PATCH', cookie: adminCookie, body: { logo: null } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.settings.logo, null);
  assert.equal((await call('/api/public/biz')).body.logo, null);

  const anonymous = await call('/api/admin/settings', { method: 'PATCH', body: { logo: tiny } });
  assert.equal(anonymous.status, 401, 'من غير دخول مفيش حفظ');
});

test('الترحيلات مش بتعلّق لو نسخة تانية ماسكة القفل', async () => {
  const holder = await db.getPool().connect();
  try {
    await holder.query('select pg_advisory_lock(918273645)');
    const startedAt = Date.now();
    await db.migrate(() => {});
    const took = Date.now() - startedAt;
    assert.ok(took < 5000, `migrate() خلص في ${took}ms بدل ما يستنى القفل للأبد`);
  } finally {
    await holder.query('select pg_advisory_unlock(918273645)').catch(() => {});
    holder.release();
  }
});
