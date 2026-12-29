'use strict';
/*
  اختبارات حسابات الإدارة (أكتر من أدمن) وسجل حركة الإدارة.
  شغّلها زي باقي الاختبارات: npm test
*/
const test = require('node:test');
const assert = require('node:assert');

process.env.ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'test-admin-pass';
process.env.WA_APP_SECRET = 'test-app-secret';

const db = require('../src/db');
const auth = require('../src/auth');
const { createApp } = require('../src/server');

let server;
let base;

function call(path, { method = 'GET', body, cookie } = {}) {
  const opts = { method, headers: {} };
  if (cookie) opts.headers.cookie = cookie;
  if (body !== undefined) {
    opts.body = JSON.stringify(body);
    opts.headers['content-type'] = 'application/json';
  }
  return fetch(base + path, opts).then(async (res) => {
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = { raw: text }; }
    return { status: res.status, body: json, headers: res.headers };
  });
}

function cookieOf(res) {
  return String(res.headers.get('set-cookie') || '').split(';')[0];
}

async function login(username, password, role = 'admin') {
  const res = await call('/api/auth/login', { method: 'POST', body: { role, username, password } });
  return { res, cookie: res.status === 200 ? cookieOf(res) : null };
}

test.before(async () => {
  await db.q('drop schema public cascade');
  await db.q('create schema public');
  await db.migrate(() => {});
  await db.q(
    'insert into admins (username, name, password_hash) values ($1, $2, $3)',
    ['admin', 'أيمن', auth.hashPassword(process.env.ADMIN_PASSWORD)]
  );
  const app = createApp();
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.close().catch(() => {});
});

test('الحساب الأول: أدمن واحد، وهو اللي داخل دلوقتي', async () => {
  const { res, cookie } = await login('admin', process.env.ADMIN_PASSWORD);
  assert.equal(res.status, 200, 'الدخول بالحساب الأساسي');
  const list = await call('/api/admin/admins', { cookie });
  assert.equal(list.status, 200);
  assert.equal(list.body.admins.length, 1);
  assert.equal(list.body.admins[0].isMe, true);
  assert.equal(list.body.admins[0].name, 'أيمن');
});

test('إضافة أدمن باسم وباسورد بس، والدخول بيه من نفس شاشة الإدارة', async () => {
  const { cookie } = await login('admin', process.env.ADMIN_PASSWORD);
  const created = await call('/api/admin/admins', {
    method: 'POST', cookie, body: { name: 'كريم منصور', password: 'karim-1234' },
  });
  assert.equal(created.status, 201);
  // مفيش اسم دخول منفصل: بيدخل باسمه زي ما هو مكتوب.
  assert.equal(created.body.admin.username, 'كريم منصور');
  assert.equal(created.body.admin.isMe, false);

  const second = await login('كريم منصور', 'karim-1234');
  assert.equal(second.res.status, 200, 'الأدمن الجديد بيدخل من نفس الشاشة');
  assert.equal(second.res.body.role, 'admin');

  // بيشوف كل حاجة الأدمن الأول بيشوفها.
  const tickets = await call('/api/admin/tickets', { cookie: second.cookie });
  assert.equal(tickets.status, 200);
  const settings = await call('/api/admin/settings', { cookie: second.cookie });
  assert.equal(settings.status, 200);
  const admins = await call('/api/admin/admins', { cookie: second.cookie });
  assert.equal(admins.body.admins.length, 2);
  assert.equal(admins.body.admins.filter((a) => a.isMe).length, 1);
});

test('باسورد غلط أو قصير أو اسم مكرر', async () => {
  const { cookie } = await login('admin', process.env.ADMIN_PASSWORD);
  const weak = await call('/api/admin/admins', {
    method: 'POST', cookie, body: { name: 'هدى', password: '123' },
  });
  assert.equal(weak.status, 400);
  assert.equal(weak.body.error, 'weak_password');

  const noName = await call('/api/admin/admins', {
    method: 'POST', cookie, body: { name: '   ', password: '123456' },
  });
  assert.equal(noName.status, 400);
  assert.equal(noName.body.error, 'missing_name');

  const dup = await call('/api/admin/admins', {
    method: 'POST', cookie, body: { name: 'كريم منصور', password: '123456' },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error, 'username_taken');

  // باسورد غلط على حساب الأدمن التاني
  const wrong = await login('كريم منصور', 'غلط-خالص');
  assert.equal(wrong.res.status, 401);
});

test('الأدمن الجديد بيترن ويشوف التنبيهات زي الأول', async () => {
  const { cookie: second } = await login('كريم منصور', 'karim-1234');
  // اشتراك إشعارات الجهاز بيتسجل على الأدمن ده نفسه، والإشعارات بتتبعت لكل أدمن.
  const sub = await call('/api/push/subscribe', {
    method: 'POST', cookie: second,
    body: { subscription: { endpoint: 'https://push.example/second-admin', keys: { p256dh: 'x'.repeat(20), auth: 'y'.repeat(10) } } },
  });
  assert.equal(sub.status, 201);
  const row = await db.one(
    `select role, subject_id from push_subscriptions where endpoint = 'https://push.example/second-admin'`
  );
  assert.equal(row.role, 'admin');
  assert.ok(Number(row.subject_id) > 0);

  // الإشعارات اللي بتتبعت للإدارة (من غير target_id) بتوصل لكل اشتراكات الإدارة.
  const { cookie: owner } = await login('admin', process.env.ADMIN_PASSWORD);
  await call('/api/push/subscribe', {
    method: 'POST', cookie: owner,
    body: { subscription: { endpoint: 'https://push.example/owner', keys: { p256dh: 'x'.repeat(20), auth: 'y'.repeat(10) } } },
  });
  const admins = await db.many(`select subject_id from push_subscriptions where role = 'admin' order by id`);
  assert.equal(admins.length, 2);
});

test('مينفعش نشيل آخر أدمن، والأدمن الوحيد مايشيلش نفسه', async () => {
  const { cookie } = await login('admin', process.env.ADMIN_PASSWORD);
  const list = await call('/api/admin/admins', { cookie });
  const owner = list.body.admins.find((a) => a.username === 'admin');
  const karim = list.body.admins.find((a) => a.username === 'كريم منصور');
  assert.ok(owner && karim);

  // أدمن تالت بيتشال عادي
  const third = await call('/api/admin/admins', {
    method: 'POST', cookie, body: { name: 'محمود سامي', username: 'mahmoud', password: 'mahmoud-123' },
  });
  assert.equal(third.status, 201);
  const removed = await call(`/api/admin/admins/${third.body.admin.id}`, { method: 'DELETE', cookie });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.self, false);

  // دلوقتي فيه اتنين: كريم يتشال عادي
  const removedKarim = await call(`/api/admin/admins/${karim.id}`, { method: 'DELETE', cookie });
  assert.equal(removedKarim.status, 200);

  // فضل أدمن واحد بس: هو نفسه مايقدرش يشيل نفسه
  const last = await call(`/api/admin/admins/${owner.id}`, { method: 'DELETE', cookie });
  assert.equal(last.status, 409);
  assert.equal(last.body.error, 'last_admin');

  // ولسه قادر يدخل ويكمل شغل
  const again = await login('admin', process.env.ADMIN_PASSWORD);
  assert.equal(again.res.status, 200);
  const still = await call('/api/admin/admins', { cookie: again.cookie });
  assert.equal(still.body.admins.length, 1);
});

test('سجل الحركة: فتح، إرسال لفني، رد، إقفال — باسم الأدمن', async () => {
  const { cookie: owner } = await login('admin', process.env.ADMIN_PASSWORD);
  const ticketRes = await call('/api/public/tickets', {
    method: 'POST',
    body: { name: 'أحمد سيد', phone: '01012345678', line: '2345678', problem: 'outage' },
  });
  assert.equal(ticketRes.status, 201);
  const number = ticketRes.body.number;
  const ticket = await db.one('select * from tickets where number = $1', [number]);

  // فتح البلاغ
  const detail = await call(`/api/admin/tickets/${ticket.id}`, { cookie: owner });
  assert.equal(detail.status, 200);
  assert.ok(Array.isArray(detail.body.activity));
  const opened = detail.body.activity.find((a) => a.action === 'opened');
  assert.ok(opened, 'فتح البلاغ بيتسجل');
  assert.equal(opened.adminName, 'أيمن');
  assert.equal(opened.label, 'فتح البلاغ');

  // فتحه تاني بعد شوية مبيزودش سطر جديد
  await call(`/api/admin/tickets/${ticket.id}`, { cookie: owner });
  const after = await call(`/api/admin/tickets/${ticket.id}`, { cookie: owner });
  assert.equal(after.body.activity.filter((a) => a.action === 'opened').length, 1);

  // إرسال لفني
  const tech = await call('/api/admin/technicians', {
    method: 'POST', cookie: owner,
    body: { name: 'محمود عبد الله', phone: '01001234567', username: 'mahmoud', password: 'tech1234' },
  });
  assert.equal(tech.status, 201);
  const assign = await call(`/api/admin/tickets/${ticket.id}/assign`, {
    method: 'POST', cookie: owner, body: { technicianId: tech.body.technician.id },
  });
  assert.equal(assign.status, 200);

  // رد
  const reply = await call(`/api/admin/tickets/${ticket.id}/messages`, {
    method: 'POST', cookie: owner, body: { body: 'الفني جاي النهاردة' },
  });
  assert.equal(reply.status, 201);

  // إقفال
  const close = await call(`/api/admin/tickets/${ticket.id}/status`, {
    method: 'POST', cookie: owner, body: { status: 'fixed' },
  });
  assert.equal(close.status, 200);

  // السجل بيظهر في الإعدادات وفي البلاغ نفسه
  const log = await call('/api/admin/activity?limit=20', { cookie: owner });
  assert.equal(log.status, 200);
  const actions = log.body.activity.map((a) => a.action);
  for (const action of ['opened', 'assigned', 'replied', 'closed']) {
    assert.ok(actions.includes(action), `السجل فيه ${action}`);
  }
  const assignedRow = log.body.activity.find((a) => a.action === 'assigned');
  assert.equal(assignedRow.adminName, 'أيمن');
  assert.match(assignedRow.detail, /محمود/);
  assert.equal(assignedRow.ticketNumber, number);

  const inTicket = await call(`/api/admin/tickets/${ticket.id}`, { cookie: owner });
  const ticketActions = inTicket.body.activity.map((a) => a.action);
  for (const action of ['assigned', 'replied', 'closed']) {
    assert.ok(ticketActions.includes(action), `حركة البلاغ فيها ${action}`);
  }

  // الاستطلاع بيجيب الحركة كمان عشان تبان من غير تحديث
  const poll = await call(`/api/admin/tickets/${ticket.id}/messages?after=0`, { cookie: owner });
  assert.equal(poll.status, 200);
  assert.ok(Array.isArray(poll.body.activity));
  assert.ok(poll.body.activity.length >= 3);
});

test('أدمن تاني بيفتح نفس البلاغ: اسمه هو اللي بيتسجل', async () => {
  const { cookie: owner } = await login('admin', process.env.ADMIN_PASSWORD);
  const created = await call('/api/admin/admins', {
    method: 'POST', cookie: owner, body: { name: 'سامي فؤاد', password: 'samy-1234' },
  });
  assert.equal(created.status, 201);
  const { cookie: samy } = await login('سامي فؤاد', 'samy-1234');

  const ticket = await db.one('select * from tickets order by id asc limit 1');
  const res = await call(`/api/admin/tickets/${ticket.id}`, { cookie: samy });
  assert.equal(res.status, 200);
  const mine = res.body.activity.filter((a) => a.adminName === 'سامي فؤاد');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].action, 'opened');

  // صاحب الشغل بيشوف الاتنين في السجل
  const log = await call('/api/admin/activity?limit=30', { cookie: owner });
  const names = new Set(log.body.activity.map((a) => a.adminName));
  assert.ok(names.has('أيمن'));
  assert.ok(names.has('سامي فؤاد'));

  // وبنشيله في الآخر عشان الاختبارات تفضل معزولة.
  // وسجل حركته بيفضل موجود باسمه، عشان ما نضيّعش مين عمل إيه.
  const del = await call(`/api/admin/admins/${created.body.admin.id}`, { method: 'DELETE', cookie: owner });
  assert.equal(del.status, 200);
  const kept = await db.many(`select admin_id, admin_name, action from admin_activity where admin_name = $1`, ['سامي فؤاد']);
  assert.ok(kept.length >= 1, 'سجل الأدمن المشال بيفضل');
  assert.equal(kept[0].admin_id, null, 'مش مربوط بحساب اتمسح');
});
