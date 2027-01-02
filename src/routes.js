'use strict';
const express = require('express');
const crypto = require('crypto');
const db = require('./db');
const domain = require('./domain');
const auth = require('./auth');
const push = require('./push');
const presence = require('./presence');
const wa = require('./whatsapp');

const router = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---- حد بسيط لمعدل الطلبات (في الذاكرة) ----
const buckets = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || now - b.start > windowMs) { buckets.set(key, { start: now, count: 1 }); return false; }
  b.count += 1;
  return b.count > max;
}
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of buckets) if (now - v.start > 3600_000) buckets.delete(k);
}, 600_000).unref?.();

function bad(res, error, extra = {}) {
  return res.status(400).json({ error, ...extra });
}

// ================= المصادقة =================
router.post('/auth/login', wrap(async (req, res) => {
  const { role, username, password } = req.body || {};
  const ip = clientIp(req);
  if (limited(`login:${ip}`, 20, 10 * 60 * 1000)) return res.status(429).json({ error: 'too_many_attempts' });
  if (!username || !password) return bad(res, 'missing_credentials');
  let row = null;
  if (role === 'tech') {
    row = await db.one('select * from technicians where lower(username) = lower($1)', [username]);
    if (row && !row.active) row = null;
  } else {
    row = await db.one('select * from admins where lower(username) = lower($1)', [username]);
  }
  if (!row || !auth.verifyPassword(password, row.password_hash)) {
    return res.status(401).json({ error: 'wrong_credentials' });
  }
  const finalRole = role === 'tech' ? 'tech' : 'admin';
  const token = await auth.createSession(finalRole, row.id);
  res.cookie(auth.SESSION_COOKIE, token, auth.cookieOptions(req));
  res.json({ role: finalRole, name: row.name, username: row.username });
}));

router.post('/auth/logout', wrap(async (req, res) => {
  await auth.destroySession(req);
  res.clearCookie(auth.SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
}));

router.get('/auth/me', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const settings = await domain.getSettings();
  const cookies = auth.parseCookies(req.headers.cookie);
  const impersonating = !!(user && user.role === 'tech' && cookies[auth.ADMIN_RETURN_COOKIE]);
  res.json({ user: user || null, pushKey: push.publicKey(), techSound: settings.sounds.tech, impersonating });
}));

// رجوع من صفحة الفني للإدارة بعد ما الأدمن دخل كفني.
router.post('/auth/back-to-admin', wrap(async (req, res) => {
  const cookies = auth.parseCookies(req.headers.cookie);
  const back = cookies[auth.ADMIN_RETURN_COOKIE];
  if (!back) return res.status(400).json({ error: 'no_return' });
  await auth.destroySession(req);
  res.cookie(auth.SESSION_COOKIE, back, auth.cookieOptions(req));
  res.clearCookie(auth.ADMIN_RETURN_COOKIE, { path: '/' });
  res.json({ ok: true });
}));

// ================= هوية الشغل (الشعار) =================
// من غير تسجيل دخول: الهيدر في كل الصفحات (عميل، فني، إدارة) بيقرا الشعار من هنا.
router.get('/public/biz', wrap(async (req, res) => {
  const [settings, logo] = await Promise.all([domain.getSettings(), domain.getLogo()]);
  res.set('Cache-Control', 'no-store');
  res.json({
    business_name: settings.business_name || '',
    logo: logo || null,
    phone: settings.admin_phone || '',
  });
}));

// العميل بيدوس «كلمني»: بنسجّل الطلب وبنرن على موبايل الإدارة — من غير أي رد آلي.
router.post('/public/call-request', wrap(async (req, res) => {
  const ip = clientIp(req);
  if (limited(`call:${ip}`, 6, 10 * 60 * 1000)) return res.status(429).json({ error: 'too_many_calls' });
  const phone = domain.normalizePhone(req.body?.phone);
  if (!domain.isValidEgyptPhone(phone)) return bad(res, 'bad_phone');
  const name = String(req.body?.name || '').trim().slice(0, 80) || null;
  const note = String(req.body?.note || '').trim().slice(0, 300) || null;
  const number = Number(String(req.body?.ticketNumber || '').replace(/[^0-9]/g, '')) || null;
  const ticket = number
    ? await db.one('select id, number from tickets where number = $1', [number])
    : null;

  // نفس رقم في آخر دقيقتين = نفس الطلب، مش طلب جديد.
  const dup = await db.one(
    `select id from call_requests
      where phone = $1 and created_at > now() - interval '2 minutes' limit 1`, [phone]
  );
  if (dup) return res.json({ ok: true, duplicate: true });

  await db.q(
    `insert into call_requests (name, phone, ticket_id, note) values ($1, $2, $3, $4)`,
    [name, phone, ticket ? ticket.id : null, note]
  );
  const settings = await domain.getSettings();
  await db.q(
    `insert into notifications (kind, ticket_id, target_role, title, body, url, sound)
     values ('call_request', $1, 'admin', $2, $3, '/admin.html?calls=1', $4)`,
    [ticket ? ticket.id : null,
      `${name || 'عميل'} عايز يكلمك`,
      [phone, ticket ? `بلاغ ${ticket.number}` : null, note].filter(Boolean).join(' · ').slice(0, 140),
      settings.sounds.owner]
  );
  push.notifyPending();
  res.status(201).json({ ok: true });
}));

// طلبات المكالمة اللي لسه محتاجة رد (للإدارة).
router.get('/admin/call-requests', wrap(async (req, res) => {
  const rows = await db.many(
    `select c.*, t.number as ticket_number from call_requests c
       left join tickets t on t.id = c.ticket_id
      where c.called_at is null and c.created_at > now() - interval '12 hours'
      order by c.created_at desc limit 30`
  );
  res.json({
    calls: rows.map((r) => ({
      id: Number(r.id), name: r.name, phone: r.phone, note: r.note,
      ticketNumber: r.ticket_number == null ? null : Number(r.ticket_number),
      at: r.created_at,
    })),
  });
}));

router.post('/admin/call-requests/:id/called', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  await db.q(
    'update call_requests set called_at = now(), called_by = $2 where id = $1 and called_at is null',
    [req.params.id, user.name]
  );
  res.json({ ok: true });
}));

// ================= العملاء (من غير حساب) =================
router.post('/public/tickets', wrap(async (req, res) => {
  const ip = clientIp(req);
  if (limited(`report:${ip}`, 30, 10 * 60 * 1000)) return res.status(429).json({ error: 'too_many_reports' });
  const { name, phone, line, problem, note, photo } = req.body || {};
  const errors = {};
  if (!String(name || '').trim()) errors.name = 'اكتب اسمك.';
  if (!domain.isValidEgyptPhone(phone)) errors.phone = 'الرقم لازم يكون 11 رقم ويبدأ بـ 01.';
  if (!String(line || '').trim()) errors.line = 'اكتب رقم الخط أو الاشتراك.';
  if (!['outage', 'slow', 'router', 'other'].includes(problem)) errors.problem = 'اختار نوع العطل.';
  if (Object.keys(errors).length) return res.status(400).json({ error: 'validation', errors });

  // العميل اللي عنده بلاغ لسه مفتوح (أو جاري العمل عليه) مبيتعملوش بلاغ مكرر:
  // بنوريه البلاغ اللي موجود برقمه وحالته ووقت ما بلّغ، وهو بيختار يتابعه
  // أو يقول إن دي مشكلة تانية (force) فيتعمل بلاغ جديد عادي.
  if (req.body?.force !== true) {
    const open = await domain.findOpenTicketByPhone(phone);
    if (open) {
      return res.status(409).json({
        error: 'open_ticket',
        ticket: {
          number: open.number,
          status: open.status,
          statusLabel: domain.STATUS_LABEL[open.status] || open.status,
          problem: open.problem,
          problemLabel: domain.PROBLEM_LABEL[open.problem] || domain.PROBLEM_LABEL.other,
          createdAt: open.created_at,
          technicianName: open.technician_name || null,
        },
      });
    }
  }

  const ticket = await domain.createTicket({
    name: String(name).trim(), phone, line: String(line).trim(), problem,
    note: String(note || '').trim() || null, source: 'web', actorType: 'customer',
    area: String((req.body && req.body.area) || '').trim() || null,
  });
  // لو فيه عطل عام مفتوح في نفس المنطقة، البلاغ بيتلزق بيه.
  await domain.linkToMassOutage(ticket).catch(() => {});

  if (photo && photo.data && photo.mime) {
    const buf = Buffer.from(String(photo.data), 'base64');
    if (buf.length > 0 && buf.length <= 6 * 1024 * 1024 && /^image\//.test(photo.mime)) {
      const att = await domain.addAttachment({
        ticketId: ticket.id, kind: 'image', mime: photo.mime, data: buf, source: 'web', createdBy: ticket.name,
      });
      await domain.addEvent(ticket.id, {
        type: 'photo', body: 'صورة من العميل', actorType: 'customer', actorName: ticket.name,
        attachmentId: att.id, visible: false,
      });
    }
  }
  const settings = await domain.getSettings();
  res.status(201).json({ number: ticket.number, status: ticket.status, reply: settings.auto_reply || '' });
}));

router.get('/public/tickets/:number', wrap(async (req, res) => {
  const ip = clientIp(req);
  if (limited(`lookup:${ip}`, 120, 10 * 60 * 1000)) return res.status(429).json({ error: 'too_many_lookups' });
  const number = Number(String(req.params.number).replace(/[^0-9]/g, ''));
  if (!number) return bad(res, 'bad_number');
  const ticket = await domain.getTicketByNumber(number);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  const events = await db.many(
    `select e.*, a.kind as attachment_kind from ticket_events e
       left join attachments a on a.id = e.attachment_id
      where e.ticket_id = $1 order by e.created_at asc, e.id asc`,
    [ticket.id]
  );
  const tech = ticket.technician_id
    ? await db.one('select id, name, phone from technicians where id = $1', [ticket.technician_id])
    : null;
  const messages = await domain.listMessages(ticket.id);
  await domain.markMessagesRead(ticket.id, 'customer');
  res.json({ ticket: domain.serializePublicTicket(ticket, events, tech, messages) });
}));

// العميل بيرد من صفحة المتابعة: الرسالة بتدخل المحادثة، وبتوصل إشعار للإدارة.
router.post('/public/tickets/:number/messages', wrap(async (req, res) => {
  const ip = clientIp(req);
  if (limited(`reply:${ip}`, 40, 10 * 60 * 1000)) return res.status(429).json({ error: 'too_many_messages' });
  const number = Number(String(req.params.number).replace(/[^0-9]/g, ''));
  if (!number) return bad(res, 'bad_number');
  const body = String(req.body?.body || '').trim().slice(0, 2000);
  if (!body) return bad(res, 'empty_message');
  const ticket = await domain.getTicketByNumber(number);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  if (ticket.status === 'fixed') return res.status(409).json({ error: 'ticket_closed' });

  const replyToId = Number(req.body?.replyToId) || null;
  await domain.addMessage(ticket.id, {
    direction: 'in', channel: 'app', authorType: 'customer', authorName: ticket.name, body, replyToId,
  });
  const settings = await domain.getSettings();
  await db.q(
    `insert into notifications (kind, ticket_id, target_role, title, body, url, sound)
     values ('customer_message', $1, 'admin', $2, $3, $4, $5)`,
    [ticket.id, `رسالة من ${ticket.name} · بلاغ ${ticket.number}`, body.slice(0, 140), `/admin.html?t=${ticket.number}`, settings.sounds.owner]
  );
  // الفني المسؤول عن البلاغ بيترن على موبايله هو كمان، مش الإدارة بس.
  if (ticket.technician_id) {
    await db.q(
      `insert into notifications (kind, ticket_id, target_role, target_id, title, body, url, sound)
       values ('customer_message', $1, 'tech', $2, $3, $4, $5, $6)`,
      [ticket.id, ticket.technician_id, `رسالة من ${ticket.name} · بلاغ ${ticket.number}`,
        body.slice(0, 140), `/tech.html?t=${ticket.number}`, settings.sounds.tech]
    );
  }
  // من غير السطر ده الإشعار بيتسجل بس مبيتبعتش، فالموبايل مبيرنش لو الصفحة في الخلفية أو مقفولة.
  push.notifyPending();

  const messages = await domain.listMessages(ticket.id);
  await domain.markMessagesRead(ticket.id, 'customer');
  res.status(201).json({ ok: true, messages: messages.map(domain.serializeMessage) });
}));

// ================= إشعارات موبايل العميل =================
// العميل مالوش حساب، فبنربط اشتراك الجهاز بالبلاغ نفسه (ticket_id).
// الشرط الوحيد: رقم الموبايل اللي بلّغ بيه. من غير الشرط ده أي حد يعرف رقم
// بلاغ (أرقام متتالية) يقدر يشترك على بلاغ مش بتاعه ويقرا ردود الشغل على موبايله.
function customerOwnsTicket(ticket, phone) {
  const given = domain.normalizePhone(phone);
  return Boolean(given) && given === ticket.phone;
}

router.post('/public/tickets/:number/push', wrap(async (req, res) => {
  const ip = clientIp(req);
  if (limited(`cpush:${ip}`, 20, 10 * 60 * 1000)) return res.status(429).json({ error: 'too_many_lookups' });
  const number = Number(String(req.params.number).replace(/[^0-9]/g, ''));
  const ticket = await domain.getTicketByNumber(number);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  if (!customerOwnsTicket(ticket, req.body?.phone)) return res.status(403).json({ error: 'phone_mismatch' });
  const sub = req.body?.subscription || {};
  if (!sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) return bad(res, 'bad_subscription');
  const ua = String(req.headers['user-agent'] || '');
  const device = /Android/i.test(ua) ? 'أندرويد' : (/iPhone|iPad/i.test(ua) ? 'آيفون' : 'كمبيوتر');
  await db.q(
    `insert into ticket_subscriptions (ticket_id, endpoint, p256dh, auth, user_agent, device)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (endpoint) do update set ticket_id = excluded.ticket_id, p256dh = excluded.p256dh,
       auth = excluded.auth, user_agent = excluded.user_agent, device = excluded.device`,
    [ticket.id, sub.endpoint, sub.keys.p256dh, sub.keys.auth, ua.slice(0, 200), device]
  );
  res.status(201).json({ ok: true });
}));

router.get('/public/tickets/:number/push', wrap(async (req, res) => {
  const number = Number(String(req.params.number).replace(/[^0-9]/g, ''));
  const ticket = await domain.getTicketByNumber(number);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  if (!customerOwnsTicket(ticket, req.query?.phone)) return res.status(403).json({ error: 'phone_mismatch' });
  const row = await db.one(
    `select count(*)::int as devices, max(created_at) as last_at from ticket_subscriptions where ticket_id = $1`,
    [ticket.id]
  );
  res.json({ devices: Number(row.devices || 0), lastAt: row.last_at || null });
}));

// إشعار تجريبي بيتجدول على السيرفر، فالعميل يقفل الصفحة ويستنى ويشوفه بيوصل.
router.post('/public/tickets/:number/push/test', wrap(async (req, res) => {
  const ip = clientIp(req);
  if (limited(`ctest:${ip}`, 6, 10 * 60 * 1000)) return res.status(429).json({ error: 'too_many_lookups' });
  const number = Number(String(req.params.number).replace(/[^0-9]/g, ''));
  const ticket = await domain.getTicketByNumber(number);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  if (!customerOwnsTicket(ticket, req.body?.phone)) return res.status(403).json({ error: 'phone_mismatch' });
  const delay = Math.min(60, Math.max(5, Number(req.body?.delaySeconds || 15)));
  const note = await db.one(
    `insert into notifications (kind, ticket_id, target_role, target_id, title, body, url, sound, send_after)
     values ('customer_test', $1, 'customer', $1, $2, $3, $4, 'chime', now() + make_interval(secs => $5))
     returning id`,
    [ticket.id, 'تجربة إشعار من نت وان', `ده إشعار تجريبي على بلاغ ${ticket.number}.`,
      `/?n=${ticket.number}#track`, delay]
  );
  push.notifyPending();
  res.status(201).json({ ok: true, id: Number(note.id), delaySeconds: delay });
}));

// ================= ردود الفعل (الإعجاب) =================
// الإعجاب لازم يوصل للطرف التاني زي الرد بالظبط. الإشعار بيتسجّل هنا، واللي
// بيبعته هو نفس المسار اللي بيبعت إشعار الرسايل بعد كل رد — فالصفحة المفتوحة
// عند الطرف التاني بتسحب الجديد في نفس اللحظة بدل ما تستنى الاستطلاع الجاي.
// مفيش إشعار للي عمل التفاعل نفسه، ولا لما الإعجاب يتشال.
async function notifyReaction({ ticket, role, actorName, emoji, result }) {
  if (!result || !(result.added || result.changed)) return 0;
  // اللي عمل التفاعل مش بيتبعتله إشعار — الطرف التاني بس.
  const actorSide = role === 'customer' ? 'customer' : 'staff';
  const icon = String(emoji || '👍').slice(0, 4);
  const who = String(actorName || '').trim() || (actorSide === 'customer' ? 'العميل' : 'الإدارة');
  const rows = [];
  if (actorSide !== 'customer') {
    rows.push({
      role: 'customer', id: null,
      title: `رد فعل على رسالتك · بلاغ ${ticket.number}`,
      body: `${who} عمل ${icon} على رسالة في المحادثة.`,
      url: `/?n=${ticket.number}#track`,
    });
  }
  if (actorSide !== 'staff') {
    rows.push({
      role: 'admin', id: null,
      title: `${who} عمل ${icon} · بلاغ ${ticket.number}`,
      body: 'رد فعل جديد على رسالة في المحادثة.',
      url: `/admin.html?t=${ticket.number}`,
    });
    if (ticket.technician_id) {
      rows.push({
        role: 'tech', id: ticket.technician_id,
        title: `${who} عمل ${icon} · بلاغ ${ticket.number}`,
        body: 'رد فعل جديد على رسالة في المحادثة.',
        url: `/tech.html?t=${ticket.number}`,
      });
    }
  }
  for (const row of rows) {
    await db.q(
      `insert into notifications (kind, ticket_id, target_role, target_id, title, body, url, sound)
       values ('ticket_reaction', $1, $2, $3, $4, $5, $6, null)`,
      [ticket.id, row.role, row.id, row.title, row.body, row.url]
    );
  }
  return rows.length;
}

// ================= المحادثة بترن اللي بيستقبلها =================
// أي رسالة في خيط البلاغ بترن اللي بيستقبلها: رسالة الفني بترن الإدارة، ورسالة
// الإدارة بترن الفني المسؤول. العميل بيتسجل له إشعار في الراوت نفسه (مع رد
// الإدارة ورد الفني). الصوت هو نفس صوت التنبيه اللي كل دور متعوّد عليه.
// لما واتساب يرفض يبعت الرد للعميل، بنسجّل السبب في سجل البلاغ (الإدارة بس شايفة)
// عشان نعرف نظبطه بدل ما الرسالة تفضل في التطبيق من غير ما حد يعرف ليه.
async function noteWaFailure(ticket, sent) {
  if (!sent || !sent.error) return;
  try {
    await domain.addEvent(ticket.id, {
      type: 'note',
      body: `واتساب مابعتش للعميل: ${String(sent.error).slice(0, 300)}`,
      actorType: 'system', actorName: 'النظام', visible: false,
    });
  } catch (err) { /* سجل البلاغ مش هيمنع الرد نفسه */ }
}

async function notifyStaffChat({ ticket, from, authorName, body }) {
  const settings = await domain.getSettings();
  const who = String(authorName || '').trim() || 'الشغل';
  const rows = [];
  if (from !== 'admin') {
    rows.push({ role: 'admin', id: null, url: `/admin.html?t=${ticket.number}`, sound: settings.sounds.owner });
  }
  if (from !== 'tech' && ticket.technician_id) {
    rows.push({ role: 'tech', id: ticket.technician_id, url: `/tech.html?t=${ticket.number}`, sound: settings.sounds.tech });
  }
  for (const row of rows) {
    await db.q(
      `insert into notifications (kind, ticket_id, target_role, target_id, title, body, url, sound)
       values ('staff_message', $1, $2, $3, $4, $5, $6, $7)`,
      [ticket.id, row.role, row.id, `رسالة من ${who} · بلاغ ${ticket.number}`,
        String(body || '').slice(0, 140), row.url, row.sound]
    );
  }
  return rows.length;
}

// تفاعل العميل على رسالة في بلاغه (واحد لكل عميل على كل رسالة).
router.post('/public/tickets/:number/messages/:messageId/react', wrap(async (req, res) => {
  const ip = clientIp(req);
  if (limited(`creact:${ip}`, 120, 10 * 60 * 1000)) return res.status(429).json({ error: 'too_many_lookups' });
  const number = Number(String(req.params.number).replace(/[^0-9]/g, ''));
  const ticket = await domain.getTicketByNumber(number);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  const emoji = String(req.body?.emoji || '👍').slice(0, 4);
  const result = await domain.toggleReaction(ticket.id, req.params.messageId, {
    role: 'customer', actorId: Number(ticket.id), emoji,
  });
  if (!result.ok) return res.status(404).json({ error: 'not_found' });
  await notifyReaction({ ticket, role: 'customer', actorName: ticket.name, emoji, result });
  const messages = await domain.listMessages(ticket.id);
  res.json({ ok: true, messages: messages.map(domain.serializeMessage) });
}));

// ================= الإدارة =================
// ================= ربط المايكروتك =================
// جهاز في المكتب (bridge) بيقرأ من الراوتر عبر RouterOS API ويبعت القايمة هنا
// بكود سرّي، فالبرنامج يعرف مين متصل ومين واقع من غير ما حد يفتح حاجة.
async function getRouterToken() {
  const row = await db.one(`select value from settings where key = 'router_token'`);
  return row && row.value && row.value.token ? row.value.token : null;
}

// حالة بسيطة: هل الجسر بعت حاجة قبل كده؟ (مفيش أي بيانات مشتركين هنا)
router.get('/public/router/ping', wrap(async (req, res) => {
  const row = await db.one(`select value from settings where key = 'router_sync'`);
  const value = row ? row.value : null;
  res.json({ last: value && value.at ? value.at : null, routers: value && value.routers ? Object.keys(value.routers).length : 0 });
}));

router.post('/public/router/sync', wrap(async (req, res) => {
  const token = await getRouterToken();
  const given = String(req.get('x-router-token') || (req.body && req.body.token) || '');
  if (!token || !given || given !== token) return res.status(401).json({ error: 'bad_token' });
  const routerName = String((req.body && req.body.router) || 'الراوتر').slice(0, 80).trim() || 'الراوتر';
  const list = Array.isArray(req.body && req.body.subscribers) ? req.body.subscribers : [];
  if (!list.length) return res.json({ ok: true, count: 0 });
  if (list.length > 5000) return res.status(413).json({ error: 'too_many' });

  const clean = list
    .filter((s) => s && s.username)
    .map((s) => ({
      username: String(s.username).slice(0, 120),
      name: s.name ? String(s.name).slice(0, 120) : null,
      phone: s.phone ? String(s.phone).slice(0, 40) : null,
      profile: s.profile ? String(s.profile).slice(0, 120) : null,
      online: !!s.online,
      address: s.address ? String(s.address).slice(0, 60) : null,
      uptime: s.uptime ? String(s.uptime).slice(0, 60) : null,
    }));

  await db.q(
    `insert into router_subscribers (router, username, name, phone, profile, online, address, uptime, last_seen, updated_at)
     select $2, x->>'username', x->>'name', x->>'phone', x->>'profile',
            coalesce((x->>'online')::boolean, false), x->>'address', x->>'uptime',
            case when coalesce((x->>'online')::boolean, false) then now() else null end, now()
       from jsonb_array_elements($1::jsonb) x
      where coalesce(x->>'username', '') <> ''
     on conflict (router, username) do update set
       name = coalesce(excluded.name, router_subscribers.name),
       phone = coalesce(excluded.phone, router_subscribers.phone),
       profile = coalesce(excluded.profile, router_subscribers.profile),
       online = excluded.online,
       address = excluded.address,
       uptime = excluded.uptime,
       last_seen = case when excluded.online then now() else router_subscribers.last_seen end,
       updated_at = now()`,
    [JSON.stringify(clean), routerName]
  );

  const names = clean.map((s) => s.username);
  await db.q(
    `update router_subscribers set online = false, updated_at = now()
      where router = $2 and online = true and not (username = any($1::text[]))`,
    [names, routerName]
  );

  const onlineCount = clean.filter((s) => s.online).length;
  const at = new Date().toISOString();
  const syncRow = await db.one(`select value from settings where key = 'router_sync'`);
  const prev = (syncRow && syncRow.value && syncRow.value.routers) ? syncRow.value.routers : {};
  prev[routerName] = { at, online: onlineCount, total: clean.length };
  await db.q(
    `insert into settings (key, value) values ('router_sync', $1::jsonb)
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [JSON.stringify({ routers: prev, at })]
  );

  // كشف تلقائي: مشتركين نازلين من مدة، أو عطل عام على الراوتر كله.
  // مش بنكسّر المزامنة لو حصل خطأ — الجسر لازم يكمل شغله.
  let auto = null;
  try {
    auto = await domain.autoFaultCheck(routerName);
  } catch (err) {
    console.error('[auto] fault check failed', err.message);
  }
  // وراوتر ساكت خالص: كل مزامنة بتشوف باقي الراوترات كمان.
  let silent = null;
  try {
    silent = await domain.routerSilentCheck();
  } catch (err) {
    console.error('[router] silence check failed', err.message);
  }
  res.json({ ok: true, count: clean.length, online: onlineCount, auto, silent });
}));
router.use('/admin', auth.requireRole('admin'));

// العميل بيسأل عن أي رد جديد (من غير ما يرجّع الخيط كله كل مرة).
router.get('/public/tickets/:number/messages', wrap(async (req, res) => {
  const ip = clientIp(req);
  if (limited(`poll:${ip}`, 600, 10 * 60 * 1000)) return res.status(429).json({ error: 'too_many_lookups' });
  const number = Number(String(req.params.number).replace(/[^0-9]/g, ''));
  if (!number) return bad(res, 'bad_number');
  const ticket = await domain.getTicketByNumber(number);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  const messages = await domain.listMessages(ticket.id, { after: afterId(req) });
  if (messages.length) await domain.markMessagesRead(ticket.id, 'customer');
  const reactions = domain.serializeReactions(await domain.listReactions(ticket.id));
  res.json({ messages: messages.map(domain.serializeMessage), reactions });
}));

router.get('/admin/tickets', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 40);
  const tickets = await domain.listTickets({ status: req.query.status || 'all', q: q || null });
  const statsRows = await db.many('select status, count(*)::int as n from tickets group by status');
  const stats = { new: 0, dispatched: 0, working: 0, fixed: 0, total: 0 };
  for (const row of statsRows) { stats[row.status] = row.n; stats.total += row.n; }
  const inbox = await db.one(`select count(*)::int as unread, count(distinct phone)::int as threads from wa_inbox where status = 'new'`);
  res.json({ tickets, stats, inboxUnread: inbox.unread, inboxThreads: inbox.threads });
}));

router.get('/admin/tickets/:id', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const data = await domain.ticketWithDetails(req.params.id);
  if (!data) return res.status(404).json({ error: 'not_found' });
  const messages = await domain.listMessages(data.ticket.id);
  await domain.markMessagesRead(data.ticket.id, 'business');
  // «فتح البلاغ» بيتسجل في سجل الإدارة عشان صاحب الشغل يعرف مين فتحه.
  await domain.logOpened({
    adminId: user.id, adminName: user.name, ticketId: data.ticket.id, ticketNumber: data.ticket.number,
  });
  const ticket = domain.serializeTicket(data.ticket, data.events, data.technician, messages);
  // آخر رنة للفني على البلاغ ده — عشان الإدارة تشوف رد ولا لسه بيرن.
  ticket.ring = await latestRing(data.ticket.id);
  res.json({
    ticket,
    activity: domain.serializeActivity(await domain.listActivity({ ticketId: data.ticket.id })),
  });
}));

// رد الإدارة على العميل من المحادثة. بيتبعت على واتساب لو متظبط، وأي حال بيتسجل في المحادثة.
router.post('/admin/tickets/:id/messages', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const body = String(req.body?.body || '').trim().slice(0, 2000);
  if (!body) return bad(res, 'empty_message');
  const ticket = await domain.getTicketById(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'not_found' });

  const sent = wa.isConfigured()
    ? await wa.sendText(ticket.phone, body, { ticketId: ticket.id })
    : null;
  const channel = sent && sent.ok ? 'whatsapp' : 'app';
  await domain.addMessage(ticket.id, {
    direction: 'out', channel, authorType: user.role === 'tech' ? 'technician' : 'admin',
    authorName: user.name, body, waMessageId: sent && sent.id ? sent.id : null,
    replyToId: Number(req.body?.replyToId) || null,
  });
  await domain.logActivity({
    adminId: user.id, adminName: user.name, ticketId: ticket.id, ticketNumber: ticket.number,
    action: 'replied', detail: body.slice(0, 90),
  });

  // العميل بيترن على موبايله هو كمان (حتى لو الصفحة مقفولة)، بنفس صوت التنبيه.
  const settings = await domain.getSettings();
  await db.q(
    `insert into notifications (kind, ticket_id, target_role, target_id, title, body, url, sound)
     values ('ticket_reply', $1, 'customer', $1, $2, $3, $4, $5)`,
    [ticket.id, `رد جديد على بلاغ ${ticket.number}`, body.slice(0, 140), `/?n=${ticket.number}#track`, settings.sounds.owner]
  );
  // والفني المسؤول عن البلاغ بيترن هو كمان إن الإدارة ردت.
  await notifyStaffChat({ ticket, from: 'admin', authorName: user.name, body });
  push.notifyPending();
  await noteWaFailure(ticket, sent);

  const messages = await domain.listMessages(ticket.id);
  res.status(201).json({
    ok: true,
    delivered: Boolean(sent && sent.ok),
    whatsapp: wa.isConfigured(),
    waError: (sent && sent.error) || null,
    messages: messages.map(domain.serializeMessage),
  });
}));

router.patch('/admin/tickets/:id', wrap(async (req, res) => {
  const { problem, line, name, note } = req.body || {};
  const ticket = await domain.getTicketById(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  const next = {
    problem: ['outage', 'slow', 'router', 'other'].includes(problem) ? problem : ticket.problem,
    line_no: typeof line === 'string' ? line.trim() : ticket.line_no,
    name: typeof name === 'string' && name.trim() ? name.trim() : ticket.name,
    note: typeof note === 'string' ? note.trim() : ticket.note,
  };
  await db.q(
    'update tickets set problem = $2, line_no = $3, name = $4, note = $5, updated_at = now() where id = $1',
    [ticket.id, next.problem, next.line_no, next.name, next.note]
  );
  const editor = await auth.currentUser(req);
  await domain.logActivity({
    adminId: editor.id, adminName: editor.name, ticketId: ticket.id, ticketNumber: ticket.number,
    action: 'edit', detail: 'عدّل بيانات البلاغ',
  });
  const data = await domain.ticketWithDetails(ticket.id);
  res.json({ ticket: domain.serializeTicket(data.ticket, data.events, data.technician, data.messages) });
}));

// مسح بلاغ واحد نهائي (الأدمن بس).
router.post('/admin/tickets/:id/delete', wrap(async (req, res) => {
  const ticket = await domain.getTicketById(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  const id = ticket.id;
  await db.q('delete from message_reactions where message_id in (select id from ticket_messages where ticket_id = $1)', [id]);
  await db.q('delete from attachments where ticket_id = $1', [id]);
  await db.q('delete from ticket_messages where ticket_id = $1', [id]);
  await db.q('delete from ticket_events where ticket_id = $1', [id]);
  await db.q('delete from ticket_rings where ticket_id = $1', [id]);
  await db.q('delete from ticket_subscriptions where ticket_id = $1', [id]);
  await db.q('delete from notifications where ticket_id = $1', [id]);
  await db.q('update wa_inbox set ticket_id = null where ticket_id = $1', [id]);
  await db.q('delete from tickets where id = $1', [id]);
  res.json({ ok: true });
}));

router.post('/admin/tickets/:id/assign', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const result = await domain.assignTicket(req.params.id, Number(req.body?.technicianId), {
    actorId: user.id, actorName: user.name,
  });
  if (result.error) return res.status(400).json({ error: result.error });
  await domain.logActivity({
    adminId: user.id, adminName: user.name, ticketId: result.ticket.id, ticketNumber: result.ticket.number,
    action: 'assigned', detail: result.technician.name,
  });
  wa.notifyAssigned(result.ticket, result.technician).catch(() => {});
  // تذكير متكرر للفني كل فترة لحد ما يبدأ الشغل على البلاغ.
  try {
    const st = await domain.getSettings();
    const mins = [10];
    for (const m of mins) {
      await db.q(
        `insert into notifications (kind, ticket_id, target_role, target_id, title, body, url, sound, send_after)
         values ('tech_reminder', $1, 'tech', $2, $3, $4, $5, $6, now() + make_interval(mins => $7))`,
        [result.ticket.id, result.technician.id,
          `تذكير · بلاغ ${result.ticket.number} لسه مستني`,
          [result.ticket.name, domain.PROBLEM_LABEL[result.ticket.problem]].filter(Boolean).join(' · '),
          `/tech.html?t=${result.ticket.number}`,
          (st.sounds && st.sounds.tech) || null, m]
      );
    }
  } catch (err) { console.error('[reminders] schedule failed', err.message); }
  const data = await domain.ticketWithDetails(result.ticket.id);
  res.json({ ticket: domain.serializeTicket(data.ticket, data.events, data.technician, data.messages) });
}));

// ================= رنة الفني من الإدارة =================
// الإدارة بتدوس «رن» على بلاغ متبعت لفني، فموبايل الفني يرن زي مكالمة جاية
// (نفس مسار الإشعارات الموجود: notifications ← web push)، والسطر في ticket_rings
// بيمسك حالة الرنة عشان التطبيق يعرف يكمّلها لو الفني فتحه بعد كده، وتبطل لما يرد.
const RING_TTL_SECONDS = 300;

// آخر رنة على البلاغ: مين رن، ورد الفني ولا لسه. بتترجع مع تفاصيل البلاغ للإدارة.
async function latestRing(ticketId) {
  const row = await db.one(
    `select r.id, r.admin_name, r.created_at, r.answered_at, r.dismissed_at, r.expires_at, t.name as technician_name
       from ticket_rings r
       left join technicians t on t.id = r.technician_id
      where r.ticket_id = $1
      order by r.id desc limit 1`,
    [ticketId]
  );
  if (!row) return null;
  return {
    id: Number(row.id),
    adminName: row.admin_name || null,
    technicianName: row.technician_name || null,
    at: row.created_at,
    answeredAt: row.answered_at || null,
    dismissedAt: row.dismissed_at || null,
    expired: !row.answered_at && !row.dismissed_at && new Date(row.expires_at).getTime() <= Date.now(),
  };
}

router.post('/admin/tickets/:id/ring', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const ticket = await domain.getTicketById(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  const tech = ticket.technician_id
    ? await db.one('select id, name, phone, active from technicians where id = $1', [ticket.technician_id])
    : null;
  if (!tech || !tech.active) return bad(res, 'no_technician');

  const settings = await domain.getSettings();
  const ring = await db.one(
    `insert into ticket_rings (ticket_id, technician_id, admin_id, admin_name, expires_at)
     values ($1, $2, $3, $4, now() + make_interval(secs => $5))
     returning id, created_at, expires_at`,
    [ticket.id, tech.id, user.id, user.name, RING_TTL_SECONDS]
  );
  // نفس مسار الإشعارات بالظبط: نوع جديد (ticket_ring) بيوصله، والفرونت بيتصرف عليه كرنة.
  const label = domain.PROBLEM_LABEL[ticket.problem] || '';
  await db.q(
    `insert into notifications (kind, ticket_id, target_role, target_id, title, body, url, sound)
     values ('ticket_ring', $1, 'tech', $2, $3, $4, $5, $6)`,
    [ticket.id, tech.id, `رنة من ${user.name} · بلاغ ${ticket.number}`,
      [ticket.name, label].filter(Boolean).join(' · '),
      `/tech.html?t=${ticket.number}&ring=${ring.id}`, settings.sounds.tech]
  );
  // سطر في سجل البلاغ (مش في المحادثة، والعميل مش بيشوفه) عشان يبان مين رن وامتى.
  await domain.addEvent(ticket.id, {
    type: 'note', body: `الإدارة (${user.name}) رنّت على المسؤول ${tech.name}.`,
    actorType: 'admin', actorId: user.id, actorName: user.name, visible: false,
  });
  push.notifyPending();

  const data = await domain.ticketWithDetails(ticket.id);
  const payload = domain.serializeTicket(data.ticket, data.events, data.technician, data.messages);
  payload.ring = await latestRing(ticket.id);
  res.status(201).json({ ok: true, ring: { id: Number(ring.id), technician: tech.name }, ticket: payload });
}));

router.post('/admin/tickets/:id/status', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const status = req.body?.status;
  if (!['new', 'dispatched', 'working', 'fixed'].includes(status)) return bad(res, 'bad_status');
  const updated = await domain.changeStatus(req.params.id, status, {
    actorType: 'admin', actorId: user.id, actorName: user.name, note: req.body?.note || null,
  });
  if (!updated) return res.status(404).json({ error: 'not_found' });
  await domain.logActivity({
    adminId: user.id, adminName: user.name, ticketId: updated.id, ticketNumber: updated.number,
    action: status === 'fixed' ? 'closed' : 'status',
    detail: domain.STATUS_LABEL[status] || status,
  });
  // رسالة واتساب للعميل بالقفل. notifyFixed بيرجع notice فيها لو الرسالة
  // اتبعتت (ok) أو ليه ماتبعتتش (reason)، عشان الشاشة تقول الحقيقة.
  const notice = status === 'fixed'
    ? await wa.notifyFixed(updated).catch((err) => ({ error: err.message }))
    : null;
  const data = await domain.ticketWithDetails(updated.id);
  res.json({ ticket: domain.serializeTicket(data.ticket, data.events, data.technician, data.messages), notice });
}));

// إعادة إرسال رسالة القفل للعميل: البلاغ اتقفل والواتساب مكانش متوصل،
// أو الإرسال فشل. الرسالة بتروح مرة واحدة بس — لو اتبعتت قبل كده بنرفض.
router.post('/admin/tickets/:id/close-notice', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const ticket = await domain.getTicketById(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  if (ticket.status !== 'fixed') return res.status(409).json({ error: 'not_closed' });
  if (ticket.fixed_notice_sent_at) return res.status(409).json({ error: 'already_sent' });
  if (!wa.isConfigured()) return res.status(409).json({ error: 'whatsapp_not_configured' });
  const notice = await wa.notifyFixed(ticket);
  if (notice && notice.reason === 'already_sent') return res.status(409).json({ error: 'already_sent' });
  if (!notice || !notice.ok) return res.status(502).json({ error: 'send_failed', detail: notice && notice.reason });
  await domain.logActivity({
    adminId: user.id, adminName: user.name, ticketId: ticket.id, ticketNumber: ticket.number,
    action: 'close_notice', detail: 'رسالة القفل اتبعتت للعميل على واتساب',
  });
  const data = await domain.ticketWithDetails(ticket.id);
  res.json({ ok: true, notice, ticket: domain.serializeTicket(data.ticket, data.events, data.technician, data.messages) });
}));

router.post('/admin/tickets/:id/note', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const body = String(req.body?.body || '').trim();
  if (!body) return bad(res, 'empty_note');
  await domain.addEvent(req.params.id, {
    type: 'note', body, actorType: 'admin', actorId: user.id, actorName: user.name, visible: false,
  });
  const noted = await domain.getTicketById(req.params.id);
  if (noted) {
    await domain.logActivity({
      adminId: user.id, adminName: user.name, ticketId: noted.id, ticketNumber: noted.number,
      action: 'note', detail: body.slice(0, 90),
    });
  }
  const data = await domain.ticketWithDetails(req.params.id);
  if (!data) return res.status(404).json({ error: 'not_found' });
  res.json({ ticket: domain.serializeTicket(data.ticket, data.events, data.technician, data.messages) });
}));

// التحديث الحيّ: بنرجّع الرسايل اللي بعد آخر واحد معروف عند المتصفح بس.
function afterId(req) {
  const n = Number(String(req.query.after || '0').replace(/[^0-9]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

router.get('/admin/tickets/:id/messages', wrap(async (req, res) => {
  const ticket = await domain.getTicketById(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  const messages = await domain.listMessages(ticket.id, { after: afterId(req) });
  if (messages.length) await domain.markMessagesRead(ticket.id, 'business');
  const reactions = domain.serializeReactions(await domain.listReactions(ticket.id));
  // حركة الإدارة بتتبعت مع الاستطلاع كمان، عشان لو أدمن تاني اشتغل على البلاغ
  // وهي مفتوحة عندك، تشوفها من غير ما تعمل تحديث.
  const activity = domain.serializeActivity(await domain.listActivity({ ticketId: ticket.id }));
  // وحضور الفني المسؤول كمان: البلاغ مفتوح عندك والفني يقفل صفحته → «أوفلاين» على طول.
  const techPresence = ticket.technician_id ? await presence.forTechnician(ticket.technician_id) : null;
  res.json({ messages: messages.map(domain.serializeMessage), reactions, activity, techPresence });
}));

router.post('/admin/tickets/:id/messages/:messageId/react', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const ticket = await domain.getTicketById(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  const emoji = String(req.body?.emoji || '👍').slice(0, 4);
  const result = await domain.toggleReaction(ticket.id, req.params.messageId, {
    role: 'admin', actorId: Number(user.id), emoji,
  });
  if (!result.ok) return res.status(404).json({ error: 'not_found' });
  await notifyReaction({ ticket, role: 'admin', actorName: user.name, emoji, result });
  const messages = await domain.listMessages(ticket.id);
  res.json({ ok: true, messages: messages.map(domain.serializeMessage) });
}));

router.get('/admin/technicians', wrap(async (req, res) => {
  const rows = await db.many(
    `select t.id, t.name, t.phone, t.username, t.active, t.created_at,
            (select count(*)::int from tickets k where k.technician_id = t.id and k.status <> 'fixed') as open_tickets
       from technicians t order by t.active desc, t.name asc`
  );
  // أونلاين / أوفلاين لكل فني في نفس الرد، عشان تبان جنب اسمه في صفحة الفريق.
  const live = await presence.forTechnicians(rows.map((r) => Number(r.id)));
  res.json({ technicians: rows.map((r) => ({ ...r, presence: live.get(Number(r.id)) })) });
}));

// حضور الفريق بس (بدون بيانات الفنيين) — الصفحة بتسأله كل شوية وهي مفتوحة
// عشان النقطة الخضرا تتغيّر من غير ما القايمة كلها تترسم من جديد.
router.get('/admin/presence', wrap(async (req, res) => {
  const rows = await db.many('select id from technicians where active = true');
  const live = await presence.forTechnicians(rows.map((r) => Number(r.id)));
  const out = {};
  for (const [id, p] of live) out[id] = p;
  res.json({ presence: out, windowSeconds: presence.WINDOW_SECONDS });
}));

router.post('/admin/technicians', wrap(async (req, res) => {
  const { name, phone, username, password } = req.body || {};
  if (!String(name || '').trim()) return bad(res, 'missing_name');
  if (!String(username || '').trim()) return bad(res, 'missing_username');
  if (String(password || '').length < 6) return bad(res, 'weak_password');
  try {
    const row = await db.one(
      `insert into technicians (name, phone, username, password_hash) values ($1, $2, $3, $4)
       returning id, name, phone, username, active`,
      [String(name).trim(), domain.normalizePhone(phone), String(username).trim(), auth.hashPassword(password)]
    );
    res.status(201).json({ technician: row });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'username_taken' });
    throw err;
  }
}));

function serializeStaff(m) {
  return {
    id: Number(m.id), fromRole: m.from_role, authorName: m.author_name || null,
    body: m.body, at: m.created_at,
  };
}

// شات مباشر بين الإدارة والفني — مش مربوط ببلاغ.
router.get('/admin/technicians/:id/chat', wrap(async (req, res) => {
  const tech = await db.one('select id, name, active from technicians where id = $1', [req.params.id]);
  if (!tech) return res.status(404).json({ error: 'not_found' });
  const rows = await db.many(
    'select * from staff_messages where technician_id = $1 order by id asc limit 200', [tech.id]
  );
  await db.q(
    `update staff_messages set read_by_admin_at = now()
      where technician_id = $1 and from_role = 'tech' and read_by_admin_at is null`, [tech.id]
  );
  // آخر ردوده على العملاء، عشان الإدارة تتابع أسلوبه وردوده.
  const activity = await db.many(
    `select m.id, m.body, m.created_at, t.number
       from ticket_messages m join tickets t on t.id = m.ticket_id
      where m.author_type = 'technician' and t.technician_id = $1
      order by m.id desc limit 8`, [tech.id]
  );
  res.json({
    technician: { id: Number(tech.id), name: tech.name },
    messages: rows.map(serializeStaff),
    activity: activity.map((a) => ({ id: Number(a.id), body: a.body, at: a.created_at, ticketNumber: a.number })),
  });
}));

router.post('/admin/technicians/:id/chat', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const tech = await db.one('select id, name, active from technicians where id = $1', [req.params.id]);
  if (!tech) return res.status(404).json({ error: 'not_found' });
  const body = String(req.body?.body || '').trim().slice(0, 2000);
  if (!body) return bad(res, 'empty_message');
  await db.q(
    `insert into staff_messages (technician_id, from_role, author_name, body, read_by_admin_at)
     values ($1, 'admin', $2, $3, now())`, [tech.id, user.name, body]
  );
  const settings = await domain.getSettings();
  await db.q(
    `insert into notifications (kind, target_role, target_id, title, body, url, sound)
     values ('staff_chat', 'tech', $1, $2, $3, $4, $5)`,
    [tech.id, `رسالة من ${user.name}`, body.slice(0, 140), '/tech.html?chat=1', settings.sounds.tech]
  );
  push.notifyPending();
  const rows = await db.many(
    'select * from staff_messages where technician_id = $1 order by id asc limit 200', [tech.id]
  );
  res.status(201).json({ ok: true, messages: rows.map(serializeStaff) });
}));

// رنة على الفني من تاب «الفريق» — من غير بلاغ (زي «تعالى» أو «فينك»).
// نفس جدول الرنات ونفس مسار الإشعارات، بس من غير بلاغ مرتبط.
router.post('/admin/technicians/:id/ring', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const tech = await db.one('select id, name, phone, active from technicians where id = $1', [req.params.id]);
  if (!tech || !tech.active) return bad(res, 'no_technician');

  const settings = await domain.getSettings();
  const ring = await db.one(
    `insert into ticket_rings (ticket_id, technician_id, admin_id, admin_name, expires_at)
     values (null, $1, $2, $3, now() + make_interval(secs => $4))
     returning id, created_at, expires_at`,
    [tech.id, user.id, user.name, RING_TTL_SECONDS]
  );
  await db.q(
    `insert into notifications (kind, ticket_id, target_role, target_id, title, body, url, sound)
     values ('ticket_ring', null, 'tech', $1, $2, $3, $4, $5)`,
    [tech.id, `رنة من ${user.name}`, 'الإدارة بتدق عليك.', `/tech.html?ring=${ring.id}`, settings.sounds.tech]
  );
  push.notifyPending();
  res.status(201).json({ ok: true, ring: { id: Number(ring.id), technician: tech.name } });
}));

router.post('/admin/technicians/:id/enter', wrap(async (req, res) => {
  const tech = await db.one('select id, name, active from technicians where id = $1', [req.params.id]);
  if (!tech) return res.status(404).json({ error: 'not_found' });
  if (!tech.active) return bad(res, 'tech_inactive');
  const cookies = auth.parseCookies(req.headers.cookie);
  const adminToken = cookies[auth.SESSION_COOKIE];
  if (!adminToken) return res.status(401).json({ error: 'unauthorized' });
  const token = await auth.createSession('tech', tech.id);
  res.cookie(auth.ADMIN_RETURN_COOKIE, adminToken, { ...auth.cookieOptions(req), maxAge: 2 * 60 * 60 * 1000 });
  res.cookie(auth.SESSION_COOKIE, token, auth.cookieOptions(req));
  res.json({ ok: true, name: tech.name });
}));

router.patch('/admin/technicians/:id', wrap(async (req, res) => {
  const { name, phone, username, password, active } = req.body || {};
  const current = await db.one('select * from technicians where id = $1', [req.params.id]);
  if (!current) return res.status(404).json({ error: 'not_found' });
  const nextName = typeof name === 'string' && name.trim() ? name.trim() : current.name;
  const nextPhone = typeof phone === 'string' ? domain.normalizePhone(phone) : current.phone;
  const nextUser = typeof username === 'string' && username.trim() ? username.trim() : current.username;
  const nextActive = typeof active === 'boolean' ? active : current.active;
  const hash = typeof password === 'string' && password.length >= 6 ? auth.hashPassword(password) : current.password_hash;
  try {
    const row = await db.one(
      `update technicians set name = $2, phone = $3, username = $4, active = $5, password_hash = $6
        where id = $1 returning id, name, phone, username, active`,
      [current.id, nextName, nextPhone, nextUser, nextActive, hash]
    );
    if (!nextActive) await db.q('delete from sessions where role = $1 and subject_id = $2', ['tech', current.id]);
    res.json({ technician: row });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'username_taken' });
    throw err;
  }
}));

// ---- حسابات الإدارة ----
// أكتر من أدمن: كلهم بيدخلوا من نفس الشاشة، وكلهم بيشوفوا نفس البلاغات ونفس الإشعارات.
// اسم الدخول اختياري: لو مش مبعوت، الأدمن بيدخل باسمه زي ما هو مكتوب.
function adminShape(row, meId) {
  return {
    id: Number(row.id),
    name: row.name,
    username: row.username,
    createdAt: row.created_at,
    activeSessions: Number(row.active_sessions || 0),
    isMe: Number(row.id) === Number(meId),
  };
}

router.get('/admin/admins', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const admins = await domain.listAdmins();
  res.json({ admins: admins.map((row) => adminShape(row, user.id)) });
}));

router.post('/admin/admins', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const name = String(req.body?.name || '').trim().slice(0, 60);
  const username = String(req.body?.username || '').trim().slice(0, 60) || name;
  const password = String(req.body?.password || '');
  if (!name) return bad(res, 'missing_name');
  if (!username) return bad(res, 'missing_username');
  if (password.length < 6) return bad(res, 'weak_password');
  try {
    const row = await domain.addAdmin({
      name, username, passwordHash: auth.hashPassword(password), createdBy: user.id,
    });
    await domain.logActivity({
      adminId: user.id, adminName: user.name, action: 'admin_added', detail: `${name} (${username})`,
    });
    res.status(201).json({ admin: adminShape(row, user.id) });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'username_taken' });
    throw err;
  }
}));

// تعديل الاسم أو اسم الدخول أو الباسورد (باسورد جديد لأي أدمن، أو لنفسك).
router.patch('/admin/admins/:id', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const current = await db.one('select * from admins where id = $1', [Number(req.params.id)]);
  if (!current) return res.status(404).json({ error: 'not_found' });
  const name = typeof req.body?.name === 'string' && req.body.name.trim() ? req.body.name.trim().slice(0, 60) : null;
  const username = typeof req.body?.username === 'string' && req.body.username.trim() ? req.body.username.trim().slice(0, 60) : null;
  const password = String(req.body?.password || '');
  if (password && password.length < 6) return bad(res, 'weak_password');
  try {
    const row = await domain.updateAdmin(current.id, {
      name, username, passwordHash: password.length >= 6 ? auth.hashPassword(password) : null,
    });
    // باسورد جديد لأدمن تاني بيقفل دخوله على الأجهزة القديمة.
    if (password.length >= 6 && Number(current.id) !== Number(user.id)) {
      await db.q('delete from sessions where role = $1 and subject_id = $2', ['admin', current.id]);
    }
    res.json({ admin: adminShape(row, user.id) });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'username_taken' });
    throw err;
  }
}));

// إزالة أدمن. آخر أدمن في الشغل ميتشالش (وبالتالي الأدمن الوحيد مش بيقدر يشيل نفسه).
router.delete('/admin/admins/:id', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const result = await domain.removeAdmin(Number(req.params.id));
  if (result.error === 'not_found') return res.status(404).json({ error: 'not_found' });
  if (result.error === 'last_admin') return res.status(409).json({ error: 'last_admin' });
  await domain.logActivity({
    adminId: user.id, adminName: user.name, action: 'admin_removed',
    detail: `${result.removed.name} (${result.removed.username})`,
  });
  const self = Number(result.removed.id) === Number(user.id);
  if (self) res.clearCookie(auth.SESSION_COOKIE, { path: '/' });
  res.json({ ok: true, self });
}));

// سجل حركة الإدارة — اللي بيظهر في الإعدادات، ومين عمل إيه على أي بلاغ.
// كل حركة بلاغ واحد (لما تدوس على البلاغ في تاب الحركات).
router.get('/admin/tickets/:id/activity', wrap(async (req, res) => {
  const ticket = await domain.getTicketById(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  const rows = await domain.listActivityForTicket(ticket.id, { limit: 200 });
  res.json({ ticket: { id: Number(ticket.id), number: ticket.number, name: ticket.name }, activity: domain.serializeActivity(rows) });
}));

router.get('/admin/activity', wrap(async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const rows = await domain.listActivityAll({ limit });
  res.json({ activity: domain.serializeActivity(rows) });
}));

// ---- رسايل تانية: واتساب مش أعطال ----
router.get('/admin/inbox', wrap(async (req, res) => {
  const threads = await wa.inboxThreads();
  const unread = threads.reduce((sum, t) => sum + Number(t.unread || 0), 0);
  res.json({ threads, unread });
}));

router.get('/admin/inbox/:phone', wrap(async (req, res) => {
  const thread = await wa.inboxThread(req.params.phone);
  res.json(thread);
}));

router.post('/admin/inbox/:phone/reply', wrap(async (req, res) => {
  const body = String(req.body?.body || '').trim();
  if (!body) return bad(res, 'empty_reply');
  if (!wa.isConfigured()) return res.status(409).json({ error: 'whatsapp_not_configured' });
  const result = await wa.replyTo(req.params.phone, body);
  if (result.error) {
    try {
      await db.q(`insert into settings (key, value) values ('wa_diag', $1::jsonb)
                  on conflict (key) do update set value = $1::jsonb, updated_at = now()`,
                 [JSON.stringify({ at: new Date().toISOString(), param: String(req.params.phone || ''), detail: String(result.error).slice(0, 200) })]);
    } catch (e) { /* ignore */ }
    return res.status(502).json({ error: 'send_failed', detail: result.error });
  }
  res.json({ ok: true, id: result.id || null });
}));

router.post('/admin/inbox/:id/ticket', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const result = await wa.convertInboxToTicket(req.params.id, { actorId: user.id, actorName: user.name });
  if (result.error) return res.status(404).json({ error: result.error });
  const data = await domain.ticketWithDetails(result.ticket.id);
  res.status(201).json({ ticket: domain.serializeTicket(data.ticket, data.events, data.technician, data.messages), already: Boolean(result.already) });
}));

router.post('/admin/inbox/:id/ignore', wrap(async (req, res) => {
  await wa.ignoreInbox(req.params.id);
  res.json({ ok: true });
}));

// مسح بيانات التجربة: البلاغات والرسايل كلها (الأدمن بس). مابيمسحش الفريق ولا الإعدادات.
router.post('/admin/test-data/clear', wrap(async (req, res) => {
  const what = String(req.body?.what || 'all');
  const cleared = {};
  const run = async (sql) => {
    const r = await db.q(sql);
    return r && r.rowCount != null ? r.rowCount : 0;
  };
  if (what === 'tickets' || what === 'all') {
    cleared.message_reactions = await run(
      'delete from message_reactions where message_id in (select id from ticket_messages)'
    );
    cleared.attachments = await run('delete from attachments where ticket_id is not null');
    cleared.ticket_messages = await run('delete from ticket_messages');
    cleared.ticket_events = await run('delete from ticket_events');
    cleared.ticket_rings = await run('delete from ticket_rings');
    cleared.ticket_subscriptions = await run('delete from ticket_subscriptions');
    cleared.notifications = await run('delete from notifications where ticket_id is not null');
    await run('update wa_inbox set ticket_id = null where ticket_id is not null');
    cleared.tickets = await run('delete from tickets');
    cleared.call_requests = await run('delete from call_requests');
  }
  if (what === 'whatsapp' || what === 'all') {
    cleared.wa_attachments = await run('delete from attachments where wa_inbox_id is not null');
    cleared.wa_inbox = await run('delete from wa_inbox');
    cleared.wa_messages = await run('delete from wa_messages');
  }
  res.json({ ok: true, what, cleared });
}));

// تحديد/تغيير منطقة البلاغ يدويًا (وللعميل نفسه كمان).
router.post('/admin/tickets/:id/area', wrap(async (req, res) => {
  const ticket = await domain.getTicketById(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  const area = String(req.body?.area || '').trim().slice(0, 60) || null;
  await db.q('update tickets set area = $2, updated_at = now() where id = $1', [ticket.id, area]);
  if (ticket.customer_id && area) {
    await db.q('update customers set area = $2 where id = $1', [ticket.customer_id, area]).catch(() => {});
  }
  const linked = await domain.linkToMassOutage(Object.assign({}, ticket, { area })).catch(() => null);
  const data = await domain.ticketWithDetails(ticket.id);
  res.json({ ticket: domain.serializeTicket(data.ticket, data.events, data.technician, data.messages), linkedTo: linked ? linked.number : null });
}));

// أسماء المناطق لقايمة «عطل عام»: راوترات جسر المايكروتك اللي اتضافت + المناطق المستخدمة قبل كده.
router.get('/admin/areas', wrap(async (req, res) => {
  const areas = await domain.listAreaOptions();
  res.json({ areas });
}));

// عطل عام في منطقة: بلاغ واحد بيتفتح، وأي بلاغ تاني من نفس المنطقة بيتلزق بيه.
router.post('/admin/mass-outage', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const area = String(req.body?.area || '').trim().slice(0, 60);
  const note = String(req.body?.note || '').trim().slice(0, 500);
  if (!area) return bad(res, 'no_area');
  const ticket = await domain.createTicket({
    name: `عطل عام — ${area}`,
    phone: '000000000000',
    line: null,
    problem: 'mass',
    note: note || (area === domain.ALL_AREAS ? 'عطل عام شامل — كل المناطق' : `عطل عام في منطقة ${area}`),
    // 'admin' مش 'manual': قاعدة البيانات بتقبل web/whatsapp/admin بس،
    // و'manual' كانت بتخلّي فتح العطل العام يفشل بخطأ 500.
    source: 'admin',
    actorType: 'admin',
    actorName: user.name,
    area,
  });
  await domain.logActivity({
    adminId: user.id, adminName: user.name, ticketId: ticket.id, ticketNumber: ticket.number,
    action: 'created', detail: `عطل عام — ${area}`,
  });
  const data = await domain.ticketWithDetails(ticket.id);
  res.status(201).json({ ticket: domain.serializeTicket(data.ticket, data.events, data.technician, data.messages) });
}));

// ===== رسالة واتساب جماعية لكل المشتركين (قالب معتمد من ميتا) =====
// مابتتبعتش غير من بلاغ عام، وبضغطة إدارة مؤكدة — مفيش أي إرسال تلقائي.
const BROADCAST_CAP = 100; // أقصى عدد في الضغطة الواحدة
const BROADCAST_BUDGET_MS = 25000; // ميزانية الوقت عشان الطلب يخلص قبل مهلة Vercel
const BROADCAST_PAUSE_MS = 120; // فاصل بسيط بين الرسايل
const broadcastLocks = new Set();

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

// مين هيستلم: كل المشتركين اللي عندهم رقم موبايل صالح، ومحدودين بمنطقة البلاغ
// العام لو هو على منطقة/راوتر معين (عشان رسالة «عطل في منطقتك» ماتروحش لحد تاني).
async function broadcastRecipients(ticket) {
  const rows = await db.many(
    `select id, phone, name, area from customers
      where coalesce(phone, '') <> '' order by id`
  );
  const seen = new Set();
  const all = [];
  for (const r of rows) {
    const phone = domain.normalizePhone(r.phone);
    if (!domain.isValidEgyptPhone(phone) || seen.has(phone)) continue;
    seen.add(phone);
    all.push({ phone, name: r.name || null, area: r.area || null });
  }
  const zone = String(ticket.area || '').trim();
  if (!zone || zone === domain.ALL_AREAS) return { scope: 'all', zone: null, list: all };

  const phones = new Set();
  const subs = await db.many(
    `select distinct phone from router_subscribers where lower(trim(router)) = lower($1)`, [zone]
  ).catch(() => []);
  for (const s of subs) {
    const p = domain.normalizePhone(s.phone);
    if (p) phones.add(p);
  }
  const linked = await db.many(
    `select distinct phone from tickets
      where mass_id = $1 and coalesce(phone, '') <> ''`, [ticket.id]
  ).catch(() => []);
  for (const s of linked) {
    const p = domain.normalizePhone(s.phone);
    if (p) phones.add(p);
  }
  const list = all.filter((c) => phones.has(c.phone)
    || (c.area && c.area.trim().toLowerCase() === zone.toLowerCase()));
  return { scope: 'area', zone, list };
}

// مين اتبعتله فعلًا على البلاغ ده — بنعتمد على سجل رسايل واتساب نفسه (مفيش جدول جديد).
async function broadcastProgress(ticketId) {
  const sent = await db.many(
    `select distinct phone from wa_messages
      where ticket_id = $1 and type = 'template' and status = 'sent' and phone is not null`, [ticketId]
  );
  const failed = await db.many(
    `select distinct phone from wa_messages
      where ticket_id = $1 and type = 'template' and status = 'failed' and phone is not null`, [ticketId]
  );
  const sentSet = new Set(sent.map((r) => r.phone));
  const failedSet = new Set(failed.map((r) => r.phone).filter((p) => !sentSet.has(p)));
  return { sentSet, failedSet };
}

function broadcastTemplate(settings) {
  const name = String(settings.broadcast_template || '').trim();
  const lang = String(settings.broadcast_lang || 'ar').trim() || 'ar';
  return { name, lang };
}

// متغيرات القالب بالترتيب: {{1}} اسم العميل، {{2}} المنطقة.
function templateParams(info, recipient) {
  const count = Number(info && info.vars) || 0;
  if (!count) return [];
  const values = [
    (recipient && recipient.name) || 'عميلنا',
    (recipient && recipient.area) || 'منطقتك',
  ];
  return values.slice(0, count);
}

function renderTemplate(body, params) {
  return String(body || '').replace(/\{\{\s*(\d+)\s*\}\}/g, (match, index) => {
    const value = params[Number(index) - 1];
    return value == null ? match : String(value);
  });
}

// أخطاء مالهاش معنى إننا نكمل بعدها (قالب مش معتمد، مفيش وسيلة دفع، توكن بايظ).
function isFatalWaError(message) {
  const msg = String(message || '');
  const code = (msg.match(/"code"\s*:\s*(\d+)/) || [])[1];
  return ['131042', '131044', '131045', '132001', '132000', '132005', '132007', '131030', '190', '102']
    .includes(code);
}

// كام واحد هيستلم وإيه النص بالظبط — قبل أي إرسال.
router.get('/admin/tickets/:id/broadcast', wrap(async (req, res) => {
  const ticket = await domain.getTicketById(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  if (ticket.problem !== 'mass') return res.status(400).json({ error: 'الرسالة الجماعية في البلاغ العام بس.' });
  const settings = await domain.getSettings();
  const { name, lang } = broadcastTemplate(settings);
  const scope = await broadcastRecipients(ticket);
  const { sentSet, failedSet } = await broadcastProgress(ticket.id);
  const remaining = scope.list.filter((r) => !sentSet.has(r.phone));
  const sample = remaining[0] || scope.list[0] || null;
  const info = await wa.templateInfo(name, lang).catch(() => ({ known: false }));
  const params = templateParams(info, sample);
  res.json({
    total: scope.list.length,
    sent: sentSet.size,
    failed: failedSet.size,
    remaining: remaining.length,
    cap: BROADCAST_CAP,
    scope: scope.scope,
    zone: scope.zone,
    waConfigured: wa.isConfigured(),
    template: {
      name,
      lang,
      known: !!info.known,
      exists: info.exists !== false,
      status: info.status || null,
      approved: info.known && info.exists !== false && info.status === 'APPROVED',
      vars: info.vars || 0,
      body: info.body || '',
      preview: info.body ? renderTemplate(info.body, params) : '',
      sampleName: sample ? sample.name : null,
    },
  });
}));

// الإرسال نفسه: دفعة محدودة، فاصل بين الرسايل، وبنوقف فورًا لو ميتا رفضت لسبب جوهري.
router.post('/admin/tickets/:id/broadcast', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const ticket = await domain.getTicketById(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  if (ticket.problem !== 'mass') return res.status(400).json({ error: 'الرسالة الجماعية في البلاغ العام بس.' });
  if (!req.body || req.body.confirm !== true) return res.status(400).json({ error: 'الإرسال محتاج تأكيد.' });
  const settings = await domain.getSettings();
  const { name, lang } = broadcastTemplate(settings);
  if (!name) return res.status(400).json({ error: 'مفيش قالب محدد في الإعدادات.' });
  if (!wa.isConfigured()) return res.status(400).json({ error: 'الواتساب مش متظبط على السيرفر.' });
  if (broadcastLocks.has(ticket.id)) {
    return res.status(409).json({ error: 'فيه إرسال شغال على البلاغ ده بالفعل — استنى لحد ما يخلص.' });
  }

  const info = await wa.templateInfo(name, lang).catch(() => ({ known: false }));
  if (info.known && info.exists === false) {
    return res.status(400).json({
      error: wa.explainError('graph 400: {"error":{"code":132001}}'),
      code: 'template_missing',
    });
  }
  if (info.known && info.exists && info.status && info.status !== 'APPROVED') {
    return res.status(400).json({
      error: `القالب «${name}» حالته ${info.status} — لازم يبقى APPROVED على ميتا قبل ما نبعته.`,
      code: 'template_not_approved',
    });
  }

  broadcastLocks.add(ticket.id);
  try {
    const scope = await broadcastRecipients(ticket);
    const { sentSet } = await broadcastProgress(ticket.id);
    const queue = scope.list.filter((r) => !sentSet.has(r.phone)).slice(0, BROADCAST_CAP);
    const deadline = Date.now() + BROADCAST_BUDGET_MS;
    let sent = 0;
    let failed = 0;
    let stopReason = null;
    let timedOut = false;
    for (const recipient of queue) {
      if (Date.now() > deadline) { timedOut = true; break; }
      const params = templateParams(info, recipient);
      const result = await wa.sendTemplate(recipient.phone, {
        name, lang, params, meta: { ticketId: ticket.id },
      }).catch((err) => ({ error: err.message }));
      if (result && result.ok) {
        sent += 1;
      } else {
        failed += 1;
        const reason = wa.explainError(result && result.error);
        if (!stopReason) stopReason = reason;
        if (isFatalWaError(result && result.error)) break;
      }
      await sleep(BROADCAST_PAUSE_MS);
    }

    const after = await broadcastProgress(ticket.id);
    const remaining = scope.list.filter((r) => !after.sentSet.has(r.phone)).length;
    if (sent || failed) {
      await domain.addEvent(ticket.id, {
        type: 'note',
        body: `رسالة جماعية «${name}»: اتبعتت لـ ${sent}${failed ? ` وفشلت لـ ${failed}` : ''}${remaining ? ` — فاضل ${remaining}` : ' — خلصت'}`,
        actorType: 'admin',
        actorName: user ? user.name : null,
        visible: false,
      }).catch(() => {});
    }
    res.json({
      sent,
      failed,
      remaining,
      total: scope.list.length,
      cap: BROADCAST_CAP,
      message: stopReason || (timedOut ? 'الوقت خلص والباقي محتاج ضغطة تانية.' : null),
    });
  } finally {
    broadcastLocks.delete(ticket.id);
  }
}));

// تحديد ميعاد زيارة الفني للعميل.
router.post('/admin/tickets/:id/visit', wrap(async (req, res) => {
  const ticket = await domain.getTicketById(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  const raw = String(req.body?.visitAt || '').trim();
  let when = null;
  if (raw) {
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return bad(res, 'bad_time');
    when = d;
  }
  await db.q(
    `update tickets set visit_at = $2, visit_reminder_at = null, updated_at = now() where id = $1`,
    [ticket.id, when]
  );
  await domain.addEvent(ticket.id, {
    type: 'note',
    body: when ? `ميعاد زيارة المسؤول: ${when.toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' })}` : 'اتشال ميعاد الزيارة.',
    actorType: 'admin', actorName: 'الإدارة', visible: false,
  });
  const data = await domain.ticketWithDetails(ticket.id);
  res.json({ ticket: domain.serializeTicket(data.ticket, data.events, data.technician, data.messages) });
}));

// سجل العميل: كل بلاغات نفس رقم الموبايل.
router.get('/admin/customer/:phone', wrap(async (req, res) => {
  const intl = domain.normalizePhone(req.params.phone);
  if (!intl) return bad(res, 'bad_phone');
  const rows = await db.many(
    `select t.id, t.number, t.name, t.problem, t.status, t.created_at, t.closed_at, tech.name as technician_name
       from tickets t left join technicians tech on tech.id = t.technician_id
      where t.phone = $1 order by t.created_at desc limit 50`,
    [intl]
  );
  res.json({
    phone: intl,
    count: rows.length,
    tickets: rows.map((r) => ({
      id: Number(r.id), number: r.number, name: r.name, problem: r.problem,
      problemLabel: domain.PROBLEM_LABEL[r.problem] || r.problem,
      status: r.status, statusLabel: domain.STATUS_LABEL[r.status] || r.status,
      createdAt: r.created_at, closedAt: r.closed_at, technicianName: r.technician_name || null,
    })),
  });
}));

// تفاصيل تقرير اليوم لصفحة مستقلة.
router.get('/admin/report/today', wrap(async (req, res) => {
  const day = await db.one(`select (now() at time zone 'Africa/Cairo')::date::text as d`);
  const stats = await db.one(
    `select
       count(*) filter (where (created_at at time zone 'Africa/Cairo')::date = (now() at time zone 'Africa/Cairo')::date)::int as new_today,
       count(*) filter (where status = 'fixed' and closed_at is not null and (closed_at at time zone 'Africa/Cairo')::date = (now() at time zone 'Africa/Cairo')::date)::int as closed_today,
       count(*) filter (where status <> 'fixed')::int as open_now,
       count(*) filter (where status = 'fixed' and closed_at is not null and (closed_at at time zone 'Africa/Cairo')::date = (now() at time zone 'Africa/Cairo')::date
                          and closed_at > created_at)::int as closed_today_dated
     from tickets`
  );
  const avgToday = await db.one(
    `select round(avg(extract(epoch from (closed_at - created_at)) / 60))::int as avg_min
       from tickets
      where status = 'fixed' and closed_at is not null
        and (closed_at at time zone 'Africa/Cairo')::date = (now() at time zone 'Africa/Cairo')::date
        and closed_at > created_at`
  );
  const todayTickets = await db.many(
    `select t.number, t.name, t.problem, t.status, t.created_at, t.area, tech.name as technician_name
       from tickets t left join technicians tech on tech.id = t.technician_id
      where (t.created_at at time zone 'Africa/Cairo')::date = (now() at time zone 'Africa/Cairo')::date
      order by t.created_at desc limit 100`
  );
  const closedToday = await db.many(
    `select t.number, t.name, t.closed_at, tech.name as technician_name
       from tickets t left join technicians tech on tech.id = t.technician_id
      where t.status = 'fixed' and t.closed_at is not null
        and (t.closed_at at time zone 'Africa/Cairo')::date = (now() at time zone 'Africa/Cairo')::date
      order by t.closed_at desc limit 100`
  );
  // حساب الفنيين بالشهر — الإدارة بتحاسبهم كل شهر على عدد الأعطال اللي قفلوها.
  const resetAt = await getReportResetAt();
  const periodStart = await currentPeriodStart(resetAt);
  const month = await reportPeriodStats(periodStart);
  const monthInfo = await db.one(
    `select to_char(now() at time zone 'Africa/Cairo', 'YYYY-MM') as ym`
  );
  const archives = await db.many(
    `select id, started_at, ended_at, closed_total, new_total, techs
       from report_archives order by ended_at desc limit 12`
  );
  const techs = await db.many(
    `select tech.name,
            count(*) filter (where t.status = 'fixed' and t.closed_at > now() - interval '7 days')::int as closed_week,
            round(avg(extract(epoch from (t.closed_at - t.created_at)) / 60)
                  filter (where t.status = 'fixed' and t.closed_at > now() - interval '7 days' and t.closed_at > t.created_at))::int as avg_min,
            count(*) filter (where t.status <> 'fixed')::int as open_now
       from technicians tech left join tickets t on t.technician_id = tech.id
      where tech.active
      group by tech.name order by closed_week desc nulls last`
  );
  res.json({
    date: day && day.d,
    stats: {
      newToday: stats ? stats.new_today : 0,
      closedToday: stats ? stats.closed_today : 0,
      openNow: stats ? stats.open_now : 0,
      avgTodayMin: avgToday ? avgToday.avg_min : null,
    },
    todayTickets: todayTickets.map((r) => ({
      number: r.number, name: r.name,
      problemLabel: domain.PROBLEM_LABEL[r.problem] || r.problem,
      status: r.status, statusLabel: domain.STATUS_LABEL[r.status] || r.status,
      createdAt: r.created_at, area: r.area || null, technicianName: r.technician_name || null,
    })),
    closedToday: closedToday.map((r) => ({
      number: r.number, name: r.name, closedAt: r.closed_at, technicianName: r.technician_name || null,
    })),
    techs,
    month: {
      label: monthInfo ? monthInfo.ym : null,
      startAt: periodStart || null,
      resetAt: resetAt || null,
      closed: month.closed,
      newTickets: month.newTickets,
      techs: month.techs,
    },
    archives: archives.map((a) => ({
      id: Number(a.id),
      startedAt: a.started_at,
      endedAt: a.ended_at,
      closed: a.closed_total,
      newTickets: a.new_total,
      techs: Array.isArray(a.techs) ? a.techs : [],
    })),
  });
}));

// ===== حساب الفترة (تقرير اليوم/الشهر) =====
async function getReportResetAt() {
  const row = await db.one(`select value from settings where key = 'report_reset'`);
  return row && row.value && row.value.at ? row.value.at : null;
}

// بداية الفترة الحالية: أول الشهر، أو آخر تصفير لو كان بعد أول الشهر.
async function currentPeriodStart(resetAt) {
  const row = await db.one(
    `select greatest(date_trunc('month', now() at time zone 'Africa/Cairo') at time zone 'Africa/Cairo',
                     coalesce($1::timestamptz, '-infinity'::timestamptz)) as start_at`,
    [resetAt || null]
  );
  return row ? row.start_at : null;
}

async function reportPeriodStats(periodStart) {
  const techs = await db.many(
    `select tech.id, tech.name,
            count(*) filter (where t.status = 'fixed' and t.closed_at is not null
              and t.closed_at >= $1::timestamptz)::int as closed_month,
            count(*) filter (where t.created_at >= $1::timestamptz)::int as got_month,
            round(avg(extract(epoch from (t.closed_at - t.created_at)) / 60)
                  filter (where t.status = 'fixed' and t.closed_at is not null and t.closed_at > t.created_at
                    and t.closed_at >= $1::timestamptz))::int as avg_min_month
       from technicians tech left join tickets t on t.technician_id = tech.id
      where tech.active
      group by tech.id, tech.name
      order by closed_month desc, tech.name`, [periodStart]
  );
  const totals = await db.one(
    `select count(*) filter (where status = 'fixed' and closed_at is not null
              and closed_at >= $1::timestamptz)::int as closed_month,
            count(*) filter (where created_at >= $1::timestamptz)::int as new_month
       from tickets`, [periodStart]
  );
  return {
    closed: totals ? totals.closed_month || 0 : 0,
    newTickets: totals ? totals.new_month || 0 : 0,
    techs: techs.map((t) => ({
      id: Number(t.id), name: t.name,
      closedMonth: t.closed_month || 0,
      gotMonth: t.got_month || 0,
      avgMinMonth: t.avg_min_month,
    })),
  };
}

// تصفير عدادات الحساب: بيحفظ الفترة اللي خلصت في الأرشيف، وبعدها العدّ يبدأ من دلوقتي.
// البلاغات نفسها مش بتتمسح.
router.post('/admin/report/reset', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const resetAt = await getReportResetAt();
  const periodStart = await currentPeriodStart(resetAt);
  const stats = await reportPeriodStats(periodStart);
  const at = new Date().toISOString();
  await db.q(
    `insert into report_archives (started_at, ended_at, closed_total, new_total, techs, created_by)
     values ($1::timestamptz, now(), $2, $3, $4::jsonb, $5)`,
    [periodStart, stats.closed, stats.newTickets, JSON.stringify(stats.techs), user && user.name ? user.name : null]
  );
  await db.q(
    `insert into settings (key, value) values ('report_reset', $1::jsonb)
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [JSON.stringify({ at, by: user && user.name ? user.name : null })]
  );
  res.json({ ok: true, at, archived: stats });
}));

// قايمة مشتركين المايكروتك + حالة الربط + الكود السرّي.
router.get('/admin/router', wrap(async (req, res) => {
  const token = await getRouterToken();
  const syncRow = await db.one(`select value from settings where key = 'router_sync'`);
  const syncValue = syncRow ? syncRow.value : null;
  const rows = await db.many(
    `select router, username, name, phone, profile, online, address, uptime, last_seen, updated_at
       from router_subscribers
      order by router asc, online desc, coalesce(name, username) asc
      limit 4000`
  );
  const counts = await db.one(
    `select count(*)::int as total, count(*) filter (where online)::int as online from router_subscribers`
  );
  const perRouter = await db.many(
    `select router, count(*)::int as total, count(*) filter (where online)::int as online
       from router_subscribers group by router order by router asc`
  );
  const syncMap = (syncValue && syncValue.routers) || {};
  const settings = await domain.getSettings();
  const silentMinutes = Math.max(1, Math.min(240, Number(settings.router_silent_minutes) || 5));
  const nowMs = Date.now();
  res.json({
    token: token,
    sync: syncValue,
    total: counts ? counts.total : 0,
    online: counts ? counts.online : 0,
    silentMinutes,
    autoEnabled: settings.auto_fault_enabled !== false,
    routers: perRouter.map((r) => {
      const at = syncMap[r.router] ? syncMap[r.router].at : null;
      const ms = at ? nowMs - Date.parse(at) : null;
      return {
        name: r.router,
        total: r.total,
        online: r.online,
        at,
        sinceMinutes: ms == null ? null : Math.max(0, Math.round(ms / 60000)),
        silent: ms != null && ms > silentMinutes * 60 * 1000,
      };
    }),
    subscribers: rows.map((r) => ({
      router: r.router,
      username: r.username, name: r.name || null, phone: r.phone || null, profile: r.profile || null,
      online: !!r.online, address: r.address || null, uptime: r.uptime || null,
      lastSeen: r.last_seen || null, updatedAt: r.updated_at || null,
    })),
  });
}));

// توليد كود ربط جديد (الكود القديم يبطل فورًا).
router.post('/admin/router/token', wrap(async (req, res) => {
  const token = crypto.randomBytes(18).toString('hex');
  await db.q(
    `insert into settings (key, value) values ('router_token', $1::jsonb)
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [JSON.stringify({ token, created_at: new Date().toISOString() })]
  );
  res.json({ ok: true, token });
}));

// تقرير اليوم — بيندرج كإشعار للإدارة (مرة واحدة في اليوم).
router.all('/cron/daily-report', wrap(async (req, res) => {
  const today = await db.one(`select (now() at time zone 'Africa/Cairo')::date::text as d`);
  const day = today && today.d;
  const already = await db.one(`select value from settings where key = 'daily_report'`);
  if (already && already.value && already.value.day === day) {
    return res.json({ ok: true, skipped: 'already_sent', day });
  }
  const stats = await db.one(
    `select
       count(*) filter (where (created_at at time zone 'Africa/Cairo')::date = (now() at time zone 'Africa/Cairo')::date)::int as new_today,
       count(*) filter (where status = 'fixed' and closed_at is not null and (closed_at at time zone 'Africa/Cairo')::date = (now() at time zone 'Africa/Cairo')::date)::int as closed_today,
       count(*) filter (where status <> 'fixed')::int as open_now
     from tickets`
  );
  const slow = await db.one(
    `select tech.name, count(*)::int as n,
            round(avg(extract(epoch from (t.closed_at - t.created_at)) / 60))::int as avg_min
       from tickets t join technicians tech on tech.id = t.technician_id
      where t.status = 'fixed' and t.closed_at is not null and t.closed_at > now() - interval '7 days'
      group by tech.name order by avg_min desc nulls last limit 1`
  );
  const parts = [
    `بلاغات النهاردة: ${stats ? stats.new_today : 0}`,
    `اتقفلت النهاردة: ${stats ? stats.closed_today : 0}`,
    `لسه مفتوحة: ${stats ? stats.open_now : 0}`,
  ];
  if (slow && slow.name) parts.push(`أبطأ فني الأسبوع: ${slow.name} (متوسط ${slow.avg_min} دقيقة)`);
  const body = parts.join(' · ');
  await db.q(
    `insert into notifications (kind, target_role, title, body, url, sound)
     values ('daily_report', 'admin', $1, $2, '/admin.html', $3)`,
    ['تقرير اليوم', body, null]
  );
  await db.q(`insert into settings (key, value) values ('daily_report', $1::jsonb)
              on conflict (key) do update set value = $1::jsonb, updated_at = now()`,
             [JSON.stringify({ day, at: new Date().toISOString() })]);
  push.notifyPending();
  res.json({ ok: true, day, body });
}));

router.get('/admin/settings', wrap(async (req, res) => {
  res.json({ settings: await domain.getSettings(), pushConfigured: push.isConfigured(), whatsappConfigured: wa.isConfigured() });
}));

router.patch('/admin/settings', wrap(async (req, res) => {
  const body = req.body || {};
  const patch = {};
  if (typeof body.business_name === 'string') patch.business_name = body.business_name.slice(0, 80);
  if (typeof body.admin_phone === 'string') patch.admin_phone = domain.normalizePhone(body.admin_phone);
  if (typeof body.alert_enabled === 'boolean') patch.alert_enabled = body.alert_enabled;
  if (typeof body.notify_whatsapp_on_new === 'boolean') patch.notify_whatsapp_on_new = body.notify_whatsapp_on_new;
  if (typeof body.notify_whatsapp_on_close === 'boolean') patch.notify_whatsapp_on_close = body.notify_whatsapp_on_close;
  if (typeof body.auto_reply === 'string') patch.auto_reply = body.auto_reply.trim().slice(0, 500);
  if (typeof body.welcome_message === 'string') patch.welcome_message = body.welcome_message.trim().slice(0, 900);
  if (typeof body.broadcast_template === 'string') patch.broadcast_template = body.broadcast_template.trim().slice(0, 80);
  if (typeof body.broadcast_lang === 'string') patch.broadcast_lang = (body.broadcast_lang.trim().slice(0, 10) || 'ar');
  if (typeof body.auto_fault_enabled === 'boolean') patch.auto_fault_enabled = body.auto_fault_enabled;
  if (body.auto_fault_minutes != null) {
    const mins = Number(body.auto_fault_minutes);
    if (!Number.isFinite(mins)) return bad(res, 'bad_minutes');
    patch.auto_fault_minutes = Math.max(1, Math.min(240, Math.round(mins)));
  }
  if (body.router_silent_minutes != null) {
    const mins = Number(body.router_silent_minutes);
    if (!Number.isFinite(mins)) return bad(res, 'bad_minutes');
    patch.router_silent_minutes = Math.max(1, Math.min(240, Math.round(mins)));
  }
  // الشعار بيتحفظ في صف مستقل (مش جوه إعدادات التطبيق) عشان ميتقراش مع كل طلب.
  let logoChanged = false;
  let logo = null;
  if (body.logo === null) {
    logo = await domain.saveLogo(null);
    logoChanged = true;
    console.log('[logo] cleared');
  } else if (typeof body.logo === 'string') {
    const wanted = body.logo.trim();
    if (!/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(wanted)) return bad(res, 'bad_logo');
    if (wanted.length > 400 * 1024) return bad(res, 'logo_too_big');
    const startedAt = Date.now();
    try {
      logo = await domain.saveLogo(wanted);
    } catch (err) {
      console.error('[logo] save failed', err.message);
      return res.status(500).json({ error: 'logo_save_failed' });
    }
    logoChanged = true;
    console.log(`[logo] saved ${wanted.length} chars in ${Date.now() - startedAt}ms`);
  }
  if (body.sounds && typeof body.sounds === 'object') {
    const allowed = { owner: ['alarm', 'siren', 'beeps'], tech: ['alarm', 'siren', 'beeps', 'tech', 'ping', 'pulse'], closed: ['chime', 'ding', 'soft'] };
    patch.sounds = {};
    for (const key of Object.keys(allowed)) {
      if (allowed[key].includes(body.sounds[key])) patch.sounds[key] = body.sounds[key];
    }
  }
  const saved = await domain.saveSettings(patch);
  res.json({ settings: logoChanged ? { ...saved, logo } : saved });
}));

// ================= الفنيين =================
// أي طلب من صفحة الفني (وهي بتسأل عن بلاغاتها كل شوية) بيسجّل حضوره على طول،
// فالحضور مايتعلقش بنبضة واحدة ممكن تفشل أو المتصفح يبطّأ مؤقتها.
router.use('/tech', auth.requireRole('tech'), (req, res, next) => {
  if (req.user && req.user.role === 'tech') {
    presence.touch(req.user.id, { userAgent: req.headers['user-agent'] }).catch(() => {});
  }
  next();
});

// سجل العميل من صفحة الفني (نفس بيانات الإدارة).
router.get('/tech/customer/:phone', wrap(async (req, res) => {
  const intl = domain.normalizePhone(req.params.phone);
  if (!intl) return bad(res, 'bad_phone');
  const rows = await db.many(
    `select t.id, t.number, t.name, t.problem, t.status, t.created_at, t.closed_at, tech.name as technician_name
       from tickets t left join technicians tech on tech.id = t.technician_id
      where t.phone = $1 order by t.created_at desc limit 50`,
    [intl]
  );
  res.json({
    phone: intl,
    count: rows.length,
    tickets: rows.map((r) => ({
      id: Number(r.id), number: r.number, name: r.name, problem: r.problem,
      problemLabel: domain.PROBLEM_LABEL[r.problem] || r.problem,
      status: r.status, statusLabel: domain.STATUS_LABEL[r.status] || r.status,
      createdAt: r.created_at, closedAt: r.closed_at, technicianName: r.technician_name || null,
    })),
  });
}));

// رد الفني على العميل — بيتبعت واتساب وبيتسجل في محادثة البلاغ.
router.post('/tech/tickets/:id/reply', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const body = String(req.body?.body || '').trim().slice(0, 1000);
  if (!body) return bad(res, 'empty_message');
  const ticket = await domain.getTicketById(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'not_found' });
  if (Number(ticket.technician_id) !== Number(user.id)) return res.status(403).json({ error: 'not_your_ticket' });
  const sent = wa.isConfigured() ? await wa.sendText(ticket.phone, body, { ticketId: ticket.id }) : null;
  const channel = sent && sent.ok ? 'whatsapp' : 'app';
  await domain.addMessage(ticket.id, {
    direction: 'out', channel, authorType: 'technician', authorName: user.name, body,
  }).catch(() => {});
  if (!sent || !sent.ok) {
    return res.status(502).json({ error: 'whatsapp_failed', saved: true });
  }
  res.json({ ok: true });
}));

// شات الفني مع الإدارة.
router.get('/tech/chat', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const rows = await db.many(
    'select * from staff_messages where technician_id = $1 order by id asc limit 200', [user.id]
  );
  await db.q(
    `update staff_messages set read_by_tech_at = now()
      where technician_id = $1 and from_role = 'admin' and read_by_tech_at is null`, [user.id]
  );
  res.json({ messages: rows.map(serializeStaff) });
}));

router.post('/tech/chat', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const body = String(req.body?.body || '').trim().slice(0, 2000);
  if (!body) return bad(res, 'empty_message');
  await db.q(
    `insert into staff_messages (technician_id, from_role, author_name, body, read_by_tech_at)
     values ($1, 'tech', $2, $3, now())`, [user.id, user.name, body]
  );
  const settings = await domain.getSettings();
  await db.q(
    `insert into notifications (kind, target_role, title, body, url, sound)
     values ('staff_chat', 'admin', $1, $2, $3, $4)`,
    [`رسالة من ${user.name}`, body.slice(0, 140), '/admin.html?team=1', settings.sounds.owner]
  );
  push.notifyPending();
  const rows = await db.many(
    'select * from staff_messages where technician_id = $1 order by id asc limit 200', [user.id]
  );
  res.status(201).json({ ok: true, messages: rows.map(serializeStaff) });
}));

// ================= حضور الفني (أونلاين / أوفلاين) =================
// صفحة الفني بتبعت نبضة وهي مفتوحة. الإدارة بتشوف «أونلاين» طول ما آخر نبضة
// لسه جديدة، و«أوفلاين» أول ما الصفحة تقفل.
router.post('/tech/presence', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const me = await presence.touch(user.id, { userAgent: req.headers['user-agent'] });
  res.json({ ok: true, presence: me });
}));

// الصفحة اتقفلت (أو الفني خرج): بنعلّمه أوفلاين على طول بدل ما نستنى النبضة تقدم.
router.post('/tech/presence/away', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  await presence.away(user.id);
  res.json({ ok: true });
}));

router.get('/tech/tickets', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const tickets = await domain.listTickets({ status: req.query.status || 'all', technicianId: user.id });
  // عدد رسايل العملاء اللي لسه متقرتش على كل بلاغ — عشان الفني يرن لما واحدة توصل.
  const unread = await db.many(
    `select t.id, count(m.id)::int as unread
       from tickets t
       join ticket_messages m on m.ticket_id = t.id
      where t.technician_id = $1 and m.direction = 'in' and m.read_by_business_at is null
      group by t.id`,
    [user.id]
  );
  const byId = new Map(unread.map((r) => [Number(r.id), Number(r.unread)]));
  const withUnread = tickets.map((t) => ({ ...t, unreadMessages: byId.get(Number(t.id)) || 0 }));
  res.json({ tickets: withUnread, me: { id: user.id, name: user.name } });
}));

async function techTicket(req, res) {
  const user = await auth.currentUser(req);
  const data = await domain.ticketWithDetails(req.params.id);
  if (!data) { res.status(404).json({ error: 'not_found' }); return null; }
  if (Number(data.ticket.technician_id) !== user.id) { res.status(403).json({ error: 'not_yours' }); return null; }
  return { user, data };
}

// ================= حركة الفني على البلاغ =================
// الفني لما يفتح البلاغ أو يبدأ الشغل أو يقفله: الإدارة بتترن زي البلاغ الجديد بالظبط
// (نفس مسار إشعارات الرسايل، فالإشعار بيتبعت بعد الرد في نفس اللحظة)، وكمان بيتسجل
// سطر في محادثة البلاغ باسم الفني عشان يبان في الخيط مش في الإشعار بس.
// العميل مالوش فيه: مفيش إشعار بيتبعتله، والسطر بيوصله في المحادثة كتحديث على بلاغه.
const TECH_ACTIVITY = {
  opened: {
    kind: 'tech_opened',
    title: (name, ticket) => `الفني ${name} فتح البلاغ · بلاغ ${ticket.number}`,
    line: (name) => `المسؤول ${name} فتح البلاغ.`,
  },
  working: {
    kind: 'tech_working',
    title: (name, ticket) => `الفني ${name} بدأ الشغل · بلاغ ${ticket.number}`,
    line: (name) => `المسؤول ${name} بدأ الشغل على البلاغ.`,
  },
  fixed: {
    kind: 'tech_fixed',
    title: (name, ticket) => `الفني ${name} قفل البلاغ · بلاغ ${ticket.number}`,
    line: (name) => `المسؤول ${name} خلّص الشغل وقفل البلاغ — تم الإصلاح.`,
  },
};

async function notifyTechActivity({ ticket, action, actorName }) {
  const spec = TECH_ACTIVITY[action];
  if (!spec) return;
  const name = String(actorName || '').trim() || 'المسؤول';
  const settings = await domain.getSettings();
  const label = domain.PROBLEM_LABEL[ticket.problem] || '';
  const saved = await db.q(
    `insert into notifications (kind, ticket_id, target_role, title, body, url, sound)
     values ($1, $2, 'admin', $3, $4, $5, $6)
     returning id`,
    [spec.kind, ticket.id, spec.title(name, ticket), [ticket.name, label].filter(Boolean).join(' · '),
      `/admin.html?t=${ticket.number}`, settings.sounds.owner]
  );
  // سطر في المحادثة: author_type system عشان ميتحسبش رد من حد، والاسم اسم الفني.
  // وkind عشان السطر ياخد لون حالته في المحادثة.
  await domain.addMessage(ticket.id, {
    direction: 'out', channel: 'app', authorType: 'system', authorName: name, body: spec.line(name),
    kind: spec.kind,
  });
  // الإشعار بيتبعت جوه نفس الطلب، مش مستني مؤقت في الخلفية: على الاستضافة اللي
  // بتوقف الدالة بعد الرد، الإرسال المؤجل ممكن يتأجل لحد أول طلب تاني — فالحركة
  // كانت بتوصل متأخرة أو لما حد يعمل تحديث. الإرسال هنا بيضمن إنها توصل في نفس اللحظة.
  const noteId = saved && saved.rows && saved.rows[0] ? Number(saved.rows[0].id) : null;
  if (noteId) await push.dispatchPending({ ids: [noteId] }).catch(() => {});
  push.notifyPending();
}

// الفني فتح البلاغ → الإدارة تعرف. مرة واحدة لكل فني على كل بلاغ،
// عشان لو قفل الصفحة وفتحها تاني الإدارة مترنش كل شوية.
// العلامة هي سطر المحادثة نفسه، مش حدث في السجل، فمفيش حاجة جديدة في قاعدة البيانات.
router.post('/tech/tickets/:id/open', wrap(async (req, res) => {
  const ctx = await techTicket(req, res);
  if (!ctx) return;
  const ticket = ctx.data.ticket;
  const name = String(ctx.user.name || '').trim() || 'المسؤول';
  const line = TECH_ACTIVITY.opened.line(name);
  const seen = await db.one(
    `select id from ticket_messages
      where ticket_id = $1 and author_type = 'system' and author_name = $2 and body = $3 limit 1`,
    [ticket.id, name, line]
  );
  if (seen) return res.json({ ok: true, already: true });
  await notifyTechActivity({ ticket, action: 'opened', actorName: name });
  res.status(201).json({ ok: true });
}));

// ================= رنة الفني (ناحية الفني) =================
// التطبيق بيسأل هنا: فيه رنة لسه مفتوحة علىّ؟ عشان الرنة تكمّل حتى لو الإشعار
// ماوصلش (تطبيق مفتوح ومفيش إشعار)، وتقف أول ما الفني يرد أو يقفلها.
router.get('/tech/rings/pending', wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const row = await db.one(
    `select r.id, r.ticket_id, r.admin_name, r.created_at, r.expires_at,
            t.number, t.name, t.problem
       from ticket_rings r
       left join tickets t on t.id = r.ticket_id
      where r.technician_id = $1
        and r.answered_at is null and r.dismissed_at is null and r.expires_at > now()
      order by r.id desc limit 1`,
    [user.id]
  );
  if (!row) return res.json({ ring: null });
  res.json({
    ring: {
      id: Number(row.id),
      // رنة من تاب الفريق مش مرتبطة ببلاغ، فبتبقى فاضية.
      ticketId: row.ticket_id ? Number(row.ticket_id) : null,
      ticketNumber: row.number || null,
      customerName: row.name || null,
      problemLabel: row.problem ? (domain.PROBLEM_LABEL[row.problem] || '') : '',
      adminName: row.admin_name || null,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    },
  });
}));

// رد على الرنة أو قفلها: الرنة بتتقفل للفني ده وبس، والرنة القديمة اللي خلص وقتها
// مش بتتلمس. الرد معناه إنه فتح البلاغ (والتطبيق بيسجّل «فتح البلاغ» في نفس اللحظة).
async function closeRing(req, res, action) {
  const user = await auth.currentUser(req);
  const column = action === 'answer' ? 'answered_at' : 'dismissed_at';
  const row = await db.one(
    `update ticket_rings
        set ${column} = now()
      where id = $1 and technician_id = $2
        and answered_at is null and dismissed_at is null
      returning id, ticket_id`,
    [req.params.id, user.id]
  );
  if (!row) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true, ticketId: Number(row.ticket_id) });
}

router.post('/tech/rings/:id/answer', wrap((req, res) => closeRing(req, res, 'answer')));
router.post('/tech/rings/:id/dismiss', wrap((req, res) => closeRing(req, res, 'dismiss')));

router.get('/tech/tickets/:id/messages', wrap(async (req, res) => {
  const ctx = await techTicket(req, res);
  if (!ctx) return;
  const messages = await domain.listMessages(ctx.data.ticket.id, { after: afterId(req) });
  if (messages.length) await domain.markMessagesRead(ctx.data.ticket.id, 'business');
  const reactions = domain.serializeReactions(await domain.listReactions(ctx.data.ticket.id));
  res.json({ messages: messages.map(domain.serializeMessage), reactions });
}));

// الفني بيرد على العميل من نفس البلاغ (بتوصل لخيط المحادثة اللي العميل شايفه).
router.post('/tech/tickets/:id/messages', wrap(async (req, res) => {
  const ctx = await techTicket(req, res);
  if (!ctx) return;
  const body = String(req.body?.body || '').trim().slice(0, 2000);
  if (!body) return bad(res, 'empty_message');
  const ticket = ctx.data.ticket;

  const sent = wa.isConfigured()
    ? await wa.sendText(ticket.phone, body, { ticketId: ticket.id })
    : null;
  const channel = sent && sent.ok ? 'whatsapp' : 'app';
  await domain.addMessage(ticket.id, {
    direction: 'out', channel, authorType: 'technician',
    authorName: ctx.user.name, body, waMessageId: sent && sent.id ? sent.id : null,
    replyToId: Number(req.body?.replyToId) || null,
  });

  // نفس الحكاية: الفني بيرد والعميل بيترن على موبايله، والإدارة بتترن إن الفني رد.
  const settings = await domain.getSettings();
  await db.q(
    `insert into notifications (kind, ticket_id, target_role, target_id, title, body, url, sound)
     values ('ticket_reply', $1, 'customer', $1, $2, $3, $4, $5)`,
    [ticket.id, `رد جديد على بلاغ ${ticket.number}`, body.slice(0, 140), `/?n=${ticket.number}#track`, settings.sounds.owner]
  );
  await notifyStaffChat({ ticket, from: 'tech', authorName: ctx.user.name, body });
  push.notifyPending();
  await noteWaFailure(ticket, sent);

  const messages = await domain.listMessages(ticket.id);
  res.status(201).json({
    ok: true,
    delivered: Boolean(sent && sent.ok),
    whatsapp: wa.isConfigured(),
    waError: (sent && sent.error) || null,
    messages: messages.map(domain.serializeMessage),
  });
}));

router.post('/tech/tickets/:id/messages/:messageId/react', wrap(async (req, res) => {
  const ctx = await techTicket(req, res);
  if (!ctx) return;
  const emoji = String(req.body?.emoji || '👍').slice(0, 4);
  const result = await domain.toggleReaction(ctx.data.ticket.id, req.params.messageId, {
    role: 'tech', actorId: Number(ctx.user.id), emoji,
  });
  if (!result.ok) return res.status(404).json({ error: 'not_found' });
  await notifyReaction({ ticket: ctx.data.ticket, role: 'tech', actorName: ctx.user.name, emoji, result });
  const messages = await domain.listMessages(ctx.data.ticket.id);
  res.json({ ok: true, messages: messages.map(domain.serializeMessage) });
}));

router.get('/tech/tickets/:id', wrap(async (req, res) => {
  const ctx = await techTicket(req, res);
  if (!ctx) return;
  res.json({ ticket: domain.serializeTicket(ctx.data.ticket, ctx.data.events, ctx.data.technician, ctx.data.messages) });
}));

router.post('/tech/tickets/:id/status', wrap(async (req, res) => {
  const ctx = await techTicket(req, res);
  if (!ctx) return;
  const status = req.body?.status;
  if (!['working', 'fixed'].includes(status)) return bad(res, 'bad_status');
  const before = ctx.data.ticket.status;
  const updated = await domain.changeStatus(ctx.data.ticket.id, status, {
    actorType: 'technician', actorId: ctx.user.id, actorName: ctx.user.name, note: req.body?.note || null,
  });
  const notice = status === 'fixed'
    ? await wa.notifyFixed(updated).catch((err) => ({ error: err.message }))
    : null;
  // الإدارة تترن لما الفني يبدأ الشغل أو يقفل البلاغ (وقفل البلاغ مبيتبعتش له إشعار تاني من changeStatus).
  if (status !== before && TECH_ACTIVITY[status]) {
    await notifyTechActivity({ ticket: updated, action: status, actorName: ctx.user.name });
  }
  const data = await domain.ticketWithDetails(updated.id);
  res.json({ ticket: domain.serializeTicket(data.ticket, data.events, data.technician, data.messages), notice });
}));

router.post('/tech/tickets/:id/note', wrap(async (req, res) => {
  const ctx = await techTicket(req, res);
  if (!ctx) return;
  const body = String(req.body?.body || '').trim();
  if (!body) return bad(res, 'empty_note');
  await domain.addEvent(ctx.data.ticket.id, {
    type: 'note', body, actorType: 'technician', actorId: ctx.user.id, actorName: ctx.user.name, visible: true,
  });
  await db.q('update tickets set updated_at = now() where id = $1', [ctx.data.ticket.id]);
  const data = await domain.ticketWithDetails(ctx.data.ticket.id);
  res.json({ ticket: domain.serializeTicket(data.ticket, data.events, data.technician, data.messages) });
}));

// ================= المرفقات الصوتية =================
async function canPlayAudio(req) {
  const user = await auth.currentUser(req);
  if (!user) return null;
  const att = await db.one(
    `select a.*, t.technician_id from attachments a left join tickets t on t.id = a.ticket_id where a.id = $1`,
    [req.params.id]
  );
  if (!att) return null;
  if (user.role === 'admin') return att;
  if (user.role === 'tech' && Number(att.technician_id) === user.id) return att;
  return null;
}

router.get('/audio/:id', wrap(async (req, res) => {
  const att = await canPlayAudio(req);
  if (!att) return res.status(404).json({ error: 'not_found' });
  res.setHeader('Content-Type', att.mime);
  res.setHeader('Content-Length', att.byte_size);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.end(att.data);
}));

function audioUploader(req, res, next) {
  express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '10mb' })(req, res, next);
}

async function saveAudio(req, res, { actorType, actorId, actorName, visible }) {
  const ticketId = Number(req.params.id);
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!buf.length) return bad(res, 'empty_audio');
  const mime = String(req.headers['content-type'] || 'audio/webm').split(';')[0];
  const durationMs = Number(req.headers['x-duration-ms'] || 0) || null;
  const att = await domain.addAttachment({
    ticketId, kind: 'audio', mime, data: buf, durationMs, source: 'app', createdBy: actorName,
  });
  await domain.addEvent(ticketId, {
    type: 'audio', body: `تسجيل صوتي من ${actorName}`, actorType, actorId,
    actorName, attachmentId: att.id, visible,
  });
  await db.q('update tickets set updated_at = now() where id = $1', [ticketId]);
  const data = await domain.ticketWithDetails(ticketId);
  if (!data) return res.status(404).json({ error: 'not_found' });
  return res.status(201).json({ ticket: domain.serializeTicket(data.ticket, data.events, data.technician, data.messages) });
}

router.post('/admin/tickets/:id/audio', audioUploader, wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  await saveAudio(req, res, { actorType: 'admin', actorId: user.id, actorName: user.name, visible: false });
}));

router.post('/tech/tickets/:id/audio', audioUploader, wrap(async (req, res) => {
  const ctx = await techTicket(req, res);
  if (!ctx) return;
  await saveAudio(req, res, { actorType: 'technician', actorId: ctx.user.id, actorName: ctx.user.name, visible: false });
}));

// ================= إشعارات الموبايل =================
const TEST_DELAY_MAX = 45;

function sleep(ms) { return new Promise((resolve) => { setTimeout(resolve, ms); }); }

function tailOf(endpoint) {
  const parts = String(endpoint || '').split('/').filter(Boolean);
  return (parts.pop() || '').slice(-6);
}

router.get('/push/key', wrap(async (req, res) => {
  res.json({ key: push.publicKey(), configured: push.isConfigured() });
}));

// تشخيص للجهاز: هل الاشتراك محفوظ؟ آخر مرة السيرفر بعت فيها فعلاً؟
router.get('/push/status', auth.requireAny, wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const devices = await db.many(
    `select id, endpoint, user_agent, created_at, last_ok_at, last_error
       from push_subscriptions
      where role = $1 and subject_id = $2
      order by id desc limit 10`,
    [user.role, user.id]
  );
  const recent = await db.many(
    `select id, kind, title, sent_count, attempts, last_error, sent_at, send_after, created_at
       from notifications
      where target_role = $1 and target_id = $2
      order by id desc limit 5`,
    [user.role, user.id]
  );
  res.json({
    configured: push.isConfigured(),
    now: new Date().toISOString(),
    devices: devices.map((d) => ({
      id: d.id,
      tail: tailOf(d.endpoint),
      userAgent: d.user_agent || '',
      createdAt: d.created_at,
      lastOkAt: d.last_ok_at,
      lastError: d.last_error,
    })),
    recent,
  });
}));

router.post('/push/subscribe', auth.requireAny, wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const sub = req.body?.subscription || req.body;
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return bad(res, 'bad_subscription');
  const ua = String(req.headers['user-agent'] || '');
  const device = /Android/i.test(ua) ? 'أندرويد' : (/iPhone|iPad/i.test(ua) ? 'آيفون' : 'كمبيوتر');
  await db.q(
    `insert into push_subscriptions (role, subject_id, endpoint, p256dh, auth, user_agent, device, last_seen_at)
     values ($1, $2, $3, $4, $5, $6, $7, now())
     on conflict (endpoint) do update set role = excluded.role, subject_id = excluded.subject_id,
       p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent,
       device = excluded.device, last_seen_at = now()`,
    [user.role, user.id, sub.endpoint, sub.keys.p256dh, sub.keys.auth, ua.slice(0, 200), device]
  );
  res.status(201).json({ ok: true });
}));

router.post('/push/unsubscribe', auth.requireAny, wrap(async (req, res) => {
  const endpoint = req.body?.endpoint;
  if (endpoint) await db.q('delete from push_subscriptions where endpoint = $1', [endpoint]);
  res.json({ ok: true });
}));

// إشعار تجريبي. لو اتبعت بـ delaySeconds، بيتجدول فعلياً على السيرفر
// بعد المدة دي — عشان أيمن يقفل التطبيق ويشوف الإشعار وهو مقفول.
router.post('/push/test', auth.requireAny, wrap(async (req, res) => {
  const user = await auth.currentUser(req);
  const requested = Number(req.body?.delaySeconds);
  const delay = Number.isFinite(requested) ? Math.max(0, Math.min(TEST_DELAY_MAX, Math.round(requested))) : 0;

  const devices = await db.one(
    `select count(*)::int as n from push_subscriptions where role = $1 and subject_id = $2`,
    [user.role, user.id]
  );
  const count = (devices && devices.n) || 0;

  const note = await db.one(
    `insert into notifications (kind, target_role, target_id, title, body, url, send_after)
     values ('test', $1, $2, $3, $4, $5, now() + ($6 || ' seconds')::interval)
     returning id`,
    [user.role, user.id, 'تجربة إشعار', 'لو الإشعار ده وصلك والتطبيق مقفول، يبقى الإشعارات شغالة صح ✓', '/',
      String(delay)]
  );

  if (count === 0) {
    await db.q(`update notifications set sent_at = now(), last_error = 'no_subscribers' where id = $1`, [note.id]);
    return res.status(409).json({ ok: false, error: 'no_devices', devices: 0 });
  }

  const run = async () => {
    if (delay > 0) await sleep(delay * 1000);
    return push.dispatchPending({ ids: [note.id] });
  };

  if (process.env.VERCEL) {
    // على فيرسل الدالة بتتجمد بعد الرد، فبنقولها تفضل شغالة لحد ما الإشعار يتبعت.
    try {
      const { waitUntil } = require('@vercel/functions');
      waitUntil(run().catch((err) => console.error('[push] test send failed', err.message)));
    } catch (e) {
      await run();
    }
  } else if (delay > 0) {
    setTimeout(() => { run().catch((err) => console.error('[push] test send failed', err.message)); }, delay * 1000).unref?.();
  } else {
    await run();
  }

  res.json({ ok: true, scheduled: delay > 0, delaySeconds: delay, devices: count, notificationId: note.id });
}));

router.get('/health', wrap(async (req, res) => {
  await db.one('select 1 as ok');
  res.json({ ok: true, push: push.isConfigured(), whatsapp: wa.isConfigured() });
}));

module.exports = router;
