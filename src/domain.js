'use strict';
// منطق البلاغات المشترك بين الـ API وواتساب.
const db = require('./db');
const presence = require('./presence');

const PROBLEM_LABEL = {
  mass: 'عطل عام',
  outage: 'انقطاع كامل',
  slow: 'بطء في السرعة',
  router: 'مشكلة في الراوتر',
  other: 'حاجة تانية',
};

const STATUS_LABEL = {
  new: 'جديد',
  dispatched: 'تم الإرسال للفني',
  working: 'جاري العمل',
  fixed: 'تم الإصلاح',
};

const STATUS_ORDER = ['new', 'dispatched', 'working', 'fixed'];

const DEFAULT_SETTINGS = {
  business_name: 'بلاغات النت',
  admin_phone: '',
  alert_enabled: true,
  sounds: { owner: 'alarm', tech: 'alarm', closed: 'chime' },
  notify_whatsapp_on_new: true,
  // رسالة واتساب للعميل لما بلاغه يتقفل («العطل اتصلّح»).
  notify_whatsapp_on_close: true,
  auto_reply: 'تم استلام العطل، هيتم التواصل معاك في أقرب وقت.',
  // رسالة ترحيب على واتساب لأي عميل يكلّم لأول مرة (مش بلاغ).
  // {link} بتتحول للينك التطبيق وقت الإرسال.
  welcome_message: 'أهلاً بيك في نت وان 👋\nلو عندك عطل في النت، ابعته من هنا في ثانيتين وهيطلعلك رقم بلاغ تتابع بيه لحد ما يتحل:\n{link}\nولو عندك أي سؤال تاني، اكتبه هنا وهنرد عليك.',
  // الرسالة الجماعية لكل المشتركين: قالب معتمد من ميتا (اسمه ولغته).
  broadcast_template: 'netone_mass_outage',
  broadcast_lang: 'ar',
  // كشف تلقائي: بلاغ بيتفتح لوحده لما مشترك يبقى نازل أكتر من المدة دي.
  auto_fault_enabled: false,
  auto_fault_minutes: 10,
  // الراوتر اللي يبطّل يبعت خالص (كهربا أو كابل) بعد المدة دي بيتفتحله عطل عام.
  router_silent_minutes: 5,
};

// يحوّل أي شكل رقم مصري لصيغة E.164 بدون + (201012345678)
function normalizePhone(input) {
  const raw = String(input || '').trim();
  // معرّف مستخدم واتساب (BSUID) زي EG.2180928446124374 — بنسيبه زي ما هو.
  if (/^[A-Za-z]{2}\.[A-Za-z0-9]+$/.test(raw)) return raw;
  let digits = raw.replace(/[^0-9]/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('20')) return digits;
  if (digits.startsWith('0')) return `20${digits.slice(1)}`;
  if (digits.length === 10) return `20${digits}`;
  return digits;
}

function isValidEgyptPhone(input) {
  const intl = normalizePhone(input);
  return /^201[0-9]{9}$/.test(intl);
}

const CAIRO = 'Africa/Cairo';

function formatTime(date) {
  const d = date instanceof Date ? date : new Date(date);
  try {
    return new Intl.DateTimeFormat('ar-EG', {
      timeZone: CAIRO, day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(d);
  } catch (_) {
    return d.toISOString();
  }
}

async function getSettings() {
  const row = await db.one('select value from settings where key = $1', ['app']);
  const saved = row ? row.value : {};
  const merged = {
    ...DEFAULT_SETTINGS,
    ...saved,
    sounds: { ...DEFAULT_SETTINGS.sounds, ...(saved.sounds || {}) },
  };
  // النغمة القديمة للفني كانت قصيرة وواطية؛ بنرقّيها لصفارة الإدارة زي ما اتطلب.
  if (merged.sounds.tech === 'tech') merged.sounds.tech = 'alarm';
  return merged;
}

async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch, sounds: { ...current.sounds, ...(patch.sounds || {}) } };
  await db.q(
    `insert into settings (key, value) values ('app', $1::jsonb)
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [JSON.stringify(next)]
  );
  return next;
}

// شعار الشغل: متخزّن في صف لوحده في settings عشان قراءة الإعدادات متشيلوش كل مرة.
async function getLogo() {
  const row = await db.one('select value from settings where key = $1', ['logo']);
  const data = row && row.value ? row.value.data : null;
  return typeof data === 'string' && data ? data : null;
}

async function saveLogo(dataUrl) {
  if (!dataUrl) {
    await db.q('delete from settings where key = $1', ['logo']);
    return null;
  }
  await db.q(
    `insert into settings (key, value) values ('logo', $1::jsonb)
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [JSON.stringify({ data: dataUrl })]
  );
  return dataUrl;
}

// ===== حسابات الإدارة =====
// الأدمن مش حساب واحد: كلهم بيدخلوا من نفس شاشة الدخول، وكلهم بيشوفوا نفس البلاغات
// ونفس الإشعارات. اللي بيتغير بينهم هو الاسم والباسورد اللي بيدخلوا بيه.
async function listAdmins() {
  return db.many(
    `select a.id, a.name, a.username, a.created_at,
            (select count(*)::int from sessions s
              where s.role = 'admin' and s.subject_id = a.id and s.expires_at > now()) as active_sessions
       from admins a
      order by a.id asc`
  );
}

async function addAdmin({ name, username, passwordHash, createdBy = null }) {
  const r = await db.q(
    `insert into admins (name, username, password_hash, created_by) values ($1, $2, $3, $4)
     returning id, name, username, created_at`,
    [name, username, passwordHash, createdBy]
  );
  return r.rows[0];
}

// تعديل الاسم أو اسم الدخول أو الباسورد. أي حاجة مش مبعوتة بتفضل زي ما هي.
async function updateAdmin(id, { name, username, passwordHash } = {}) {
  const r = await db.q(
    `update admins
        set name = coalesce($2, name),
            username = coalesce($3, username),
            password_hash = coalesce($4, password_hash)
      where id = $1
      returning id, name, username, created_at`,
    [id, name || null, username || null, passwordHash || null]
  );
  return r.rows[0] || null;
}

// إزالة أدمن: آخر أدمن في الشغل ميتشالش أبدًا (وبكده الأدمن الوحيد مش بيشيل نفسه).
// معاه بيتمسح كل دخوله واشتراكات إشعاراته، وسجل حركته بيفضل باسمه.
async function removeAdmin(id) {
  return db.tx(async (client) => {
    const rows = (await client.query('select id, name, username from admins order by id asc for update')).rows;
    const target = rows.find((r) => Number(r.id) === Number(id));
    if (!target) return { error: 'not_found' };
    if (rows.length <= 1) return { error: 'last_admin' };
    await client.query(`delete from sessions where role = 'admin' and subject_id = $1`, [target.id]);
    await client.query(`delete from push_subscriptions where role = 'admin' and subject_id = $1`, [target.id]);
    await client.query('delete from admins where id = $1', [target.id]);
    return { removed: { id: Number(target.id), name: target.name, username: target.username }, remaining: rows.length - 1 };
  });
}

// ===== سجل حركة الإدارة =====
// كل حركة أدمن على بلاغ بتتسجل باسمه، عشان صاحب الشغل يعرف مين فتح ومين بعت ومين قفل.
const ACTIVITY_LABEL = {
  opened: 'فتح البلاغ',
  assigned: 'بعت البلاغ لفني',
  replied: 'رد على العميل',
  status: 'غيّر الحالة',
  closed: 'قفل البلاغ',
  close_notice: 'بعت رسالة القفل للعميل',
  note: 'كتب ملاحظة داخلية',
  edit: 'عدّل بيانات البلاغ',
  admin_added: 'ضاف أدمن',
  admin_removed: 'شال أدمن',
  tech_status: 'المسؤول غيّر حالة البلاغ',
  tech_note: 'المسؤول كتب ملاحظة',
  tech_audio: 'المسؤول سجّل صوت',
  tech_act: 'المسؤول حرّك البلاغ',
  event: 'حركة على البلاغ',
};

async function logActivity({ adminId = null, adminName, ticketId = null, ticketNumber = null, action, detail = null }) {
  try {
    await db.q(
      `insert into admin_activity (admin_id, admin_name, ticket_id, ticket_number, action, detail)
       values ($1, $2, $3, $4, $5, $6)`,
      [adminId, adminName || 'أدمن', ticketId, ticketNumber, action, detail]
    );
  } catch (err) {
    // السجل مش أهم من الحركة نفسها: لو فشل بنكمّل ونكتب في اللوج بس.
    console.error('[activity] log failed', err.message);
  }
}

// «فتح البلاغ» بيتكرر كتير (كل مرة يفتحه)، فبنكتبه مرة واحدة كل نص ساعة لكل أدمن.
async function logOpened({ adminId, adminName, ticketId, ticketNumber, windowMinutes = 30 }) {
  try {
    await db.q(
      `insert into admin_activity (admin_id, admin_name, ticket_id, ticket_number, action)
       select $1, $2, $3, $4, 'opened'
        where not exists (
          select 1 from admin_activity
           where admin_id = $1 and ticket_id = $3 and action = 'opened'
             and created_at > now() - ($5 || ' minutes')::interval)`,
      [adminId, adminName || 'أدمن', ticketId, ticketNumber, String(windowMinutes)]
    );
  } catch (err) {
    console.error('[activity] open log failed', err.message);
  }
}

async function listActivity({ limit = 50, ticketId = null } = {}) {
  if (ticketId) {
    return db.many(
      `select * from admin_activity where ticket_id = $1 order by created_at asc, id asc limit $2`,
      [ticketId, limit]
    );
  }
  return db.many('select * from admin_activity order by created_at desc, id desc limit $1', [limit]);
}

// سجل الحركة للكل: الإدارة والفنيين مع بعض، الأحدث الأول.
async function listActivityAll({ limit = 60 } = {}) {
  const adminRows = await db.many(
    `select a.*, t.name as ticket_name from admin_activity a
       left join tickets t on t.id = a.ticket_id
      order by a.created_at desc, a.id desc limit $1`, [limit]
  );
  const techRows = await db.many(
    `select e.id, e.type, e.status, e.body, e.actor_name, e.created_at, t.number, t.id as ticket_id, t.name as ticket_name
       from ticket_events e join tickets t on t.id = e.ticket_id
      where e.actor_type = 'technician'
      order by e.created_at desc, e.id desc limit $1`, [limit]
  );
  const techAction = (r) => (r.type === 'status' ? 'tech_status'
    : r.type === 'note' ? 'tech_note'
    : r.type === 'audio' ? 'tech_audio' : 'tech_act');
  const merged = [
    ...adminRows.map((r) => ({ ...r, role: 'admin' })),
    ...techRows.map((r) => ({
      id: r.id,
      admin_name: r.actor_name || 'فني',
      action: techAction(r),
      detail: r.type === 'status' ? (STATUS_LABEL[r.status] || r.status || null) : (r.body || null),
      ticket_id: r.ticket_id,
      ticket_number: r.number,
      ticket_name: r.ticket_name || null,
      created_at: r.created_at,
      role: 'tech',
    })),
  ];
  merged.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  return merged.slice(0, limit);
}

// كل حركة بلاغ واحد: الإدارة + الفنيين + العميل، الأقدم الأول.
async function listActivityForTicket(ticketId, { limit = 200 } = {}) {
  const adminRows = await db.many(
    'select * from admin_activity where ticket_id = $1 order by created_at asc, id asc limit $2',
    [ticketId, limit]
  );
  const eventRows = await db.many(
    `select e.id, e.type, e.status, e.body, e.actor_type, e.actor_name, e.created_at
       from ticket_events e where e.ticket_id = $1
      order by e.created_at asc, e.id asc limit $2`, [ticketId, limit]
  );
  const rows = [
    ...adminRows.map((r) => ({ ...r, role: 'admin' })),
    ...eventRows.map((r) => ({
      id: r.id,
      admin_name: r.actor_name || (r.actor_type === 'customer' ? 'العميل' : r.actor_type === 'technician' ? 'فني' : 'النظام'),
      action: r.actor_type === 'technician' ? (r.type === 'status' ? 'tech_status' : r.type === 'note' ? 'tech_note' : r.type === 'audio' ? 'tech_audio' : 'tech_act') : 'event',
      detail: r.type === 'status' ? (STATUS_LABEL[r.status] || r.status || null) : (r.body || null),
      ticket_number: null,
      created_at: r.created_at,
      role: r.actor_type === 'technician' ? 'tech' : r.actor_type,
    })),
  ];
  rows.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  return rows.slice(0, limit);
}

function serializeActivity(rows = []) {
  return rows.map((r) => ({
    id: Number(r.id),
    adminName: r.admin_name,
    action: r.action,
    label: ACTIVITY_LABEL[r.action] || r.action,
    detail: r.detail || null,
    ticketId: r.ticket_id ? Number(r.ticket_id) : null,
    ticketNumber: r.ticket_number == null ? null : Number(r.ticket_number),
    ticketName: r.ticket_name || null,
    role: r.role || 'admin',
    at: r.created_at,
  }));
}

async function ensureCustomer(client, phone, name) {
  const intl = normalizePhone(phone);
  if (!intl) return null;
  const row = await client.query(
    `insert into customers (phone, name) values ($1, $2)
     on conflict (phone) do update set name = coalesce(nullif(excluded.name, ''), customers.name)
     returning id`,
    [intl, name || null]
  );
  return Number(row.rows[0].id);
}

async function addNotification(client, { kind, ticketId, role, targetId, title, body, url, sound }) {
  await client.query(
    `insert into notifications (kind, ticket_id, target_role, target_id, title, body, url, sound)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [kind, ticketId, role, targetId || null, title, body || null, url || null, sound || null]
  );
}

async function createTicket(input) {
  const {
    name, phone, line, problem, note, source = 'web', customerId = null,
    actorType = 'customer', actorName = null, createdViaWhatsApp = false, area = null,
  } = input;
  const settings = await getSettings();
  return db.tx(async (client) => {
    const intl = normalizePhone(phone);
    let custId = customerId;
    if (!custId) custId = await ensureCustomer(client, intl, name);
    // المنطقة: اللي جاية مع البلاغ، وإلا المحفوظة للعميل من بلاغ قديم،
    // وإلا اسم الراوتر اللي الرقم ده مسجّل عليه في جسر المايكروتك —
    // كده عطل عام على راوتر بيلقط مشتركينه من غير ما حد يكتب حاجة.
    let zone = area ? String(area).trim().slice(0, 60) : null;
    if (!zone) {
      const known = await client.query('select area from customers where id = $1', [custId]);
      zone = (known.rows[0] && known.rows[0].area) || null;
    }
    if (!zone) {
      const viaRouter = await routerNamesForPhone(intl, (sql, params) => client.query(sql, params))
        .catch(() => []);
      if (viaRouter.length) zone = String(viaRouter[0]).slice(0, 60);
    }
    if (zone) {
      await client.query(
        `update customers set area = $2 where id = $1 and coalesce(area, '') <> $2`,
        [custId, zone]
      ).catch(() => {});
    }
    const inserted = await client.query(
      `insert into tickets (customer_id, name, phone, line_no, problem, note, status, source, area)
       values ($1, $2, $3, $4, $5, $6, 'new', $7, $8)
       returning *`,
      [custId, String(name || '').trim() || 'عميل', intl, line || null, problem || 'other', note || null, source, zone]
    );
    const ticket = inserted.rows[0];
    await client.query(
      `insert into ticket_events (ticket_id, type, status, body, actor_type, actor_name, visible_to_customer)
       values ($1, 'created', 'new', $2, $3, $4, true)`,
      // رسالة واتساب بتتسجل في حدث لوحدها، فمش بنكرر نصها في حدث الإنشاء.
      [ticket.id, createdViaWhatsApp ? null : (note || null), actorType, actorName || name || null]
    );
    if (createdViaWhatsApp) {
      await client.query(
        `insert into ticket_events (ticket_id, type, body, actor_type, actor_name, visible_to_customer)
         values ($1, 'whatsapp', $2, 'whatsapp', $3, true)`,
        [ticket.id, note || null, name || null]
      );
    }
    // الرد التلقائي (من الإعدادات) بيبقى أول رسالة في المحادثة.
    // على واتساب الرسالة الفعلية اللي اتبعتت هي اللي بتتسجل (في whatsapp.js)، فمبنكررهاش هنا.
    const autoReply = String(settings.auto_reply || '').trim();
    // البلاغ التلقائي مالوش رسالة «استلمنا عطلك» — العميل مابلّغش أصلًا.
    if (autoReply && !createdViaWhatsApp && source !== 'auto') {
      await client.query(
        `insert into ticket_messages (ticket_id, direction, channel, author_type, author_name, body)
         values ($1, 'out', $2, 'system', $3, $4)`,
        [ticket.id, createdViaWhatsApp ? 'whatsapp' : 'system', settings.business_name || 'الشغل', autoReply]
      );
    }
    if (settings.notify_whatsapp_on_new !== false) {
      const label = PROBLEM_LABEL[problem] || PROBLEM_LABEL.other;
      const from = source === 'whatsapp' ? ' · واتساب' : '';
      await addNotification(client, {
        kind: 'new_ticket',
        ticketId: ticket.id,
        role: 'admin',
        title: `بلاغ جديد رقم ${ticket.number}`,
        body: `${ticket.name} · ${label}${from}`,
        url: `/admin.html?t=${ticket.number}`,
        sound: settings.sounds.owner,
      });
    }
    return ticket;
  });
}

async function addEvent(ticketId, event) {
  const {
    type, status = null, body = null, actorType = 'system', actorId = null,
    actorName = null, attachmentId = null, visible = true,
  } = event;
  const r = await db.q(
    `insert into ticket_events (ticket_id, type, status, body, actor_type, actor_id, actor_name, attachment_id, visible_to_customer)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning *`,
    [ticketId, type, status, body, actorType, actorId, actorName, attachmentId, visible]
  );
  return r.rows[0];
}

// ===== محادثة البلاغ =====
// direction: in = من العميل، out = من الشغل. channel: app | whatsapp | system.
async function addMessage(ticketId, {
  direction, channel = 'app', authorType = 'customer', authorName = null,
  body, waMessageId = null, attachmentId = null, replyToId = null, client = null, kind = null,
}) {
  const text = String(body || '').trim();
  if (!text) return null;
  const run = client ? (q, params) => client.query(q, params) : (q, params) => db.q(q, params);
  let parent = null;
  if (replyToId) {
    const row = await run('select id from ticket_messages where id = $1 and ticket_id = $2', [replyToId, ticketId]);
    parent = row.rows && row.rows[0] ? Number(row.rows[0].id) : null;
  }
  const r = await run(
    `insert into ticket_messages (ticket_id, direction, channel, author_type, author_name, body, wa_message_id, attachment_id, reply_to_id, kind)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict do nothing
     returning *`,
    [ticketId, direction, channel, authorType, authorName, text, waMessageId, attachmentId, parent, kind]
  );
  await run('update tickets set updated_at = now() where id = $1', [ticketId]);
  return r.rows[0] || null;
}

async function listMessages(ticketId, { after = 0 } = {}) {
  const rows = await db.many(
    `select m.*, a.kind as attachment_kind, a.mime as attachment_mime,
            r.body as reply_body, r.author_name as reply_author
       from ticket_messages m
       left join attachments a on a.id = m.attachment_id
       left join ticket_messages r on r.id = m.reply_to_id
      where m.ticket_id = $1 and m.id > $2
      order by m.created_at asc, m.id asc`,
    [ticketId, Number(after) || 0]
  );
  if (!rows.length) return rows;
  const reactions = await db.many(
    `select message_id, actor_role, actor_id, emoji from message_reactions where message_id = any($1::bigint[])`,
    [rows.map((r) => Number(r.id))]
  );
  const byMessage = new Map();
  reactions.forEach((r) => {
    const key = Number(r.message_id);
    if (!byMessage.has(key)) byMessage.set(key, []);
    byMessage.get(key).push({ role: r.actor_role, actorId: Number(r.actor_id), emoji: r.emoji });
  });
  rows.forEach((r) => { r.reactions = byMessage.get(Number(r.id)) || []; });
  return rows;
}

// كل تفاعلات البلاغ — بترجع مع كل استطلاع عشان الطرف التاني يشوفها من غير refresh.
async function listReactions(ticketId) {
  return db.many(
    `select r.id, r.message_id, r.actor_role, r.actor_id, r.emoji
       from message_reactions r
       join ticket_messages m on m.id = r.message_id
      where m.ticket_id = $1
      order by r.id asc`,
    [ticketId]
  );
}

function serializeReactions(rows) {
  return (rows || []).map((r) => ({
    messageId: Number(r.message_id),
    role: r.actor_role,
    actorId: Number(r.actor_id),
    emoji: r.emoji,
  }));
}

// تفاعل واحد لكل شخص على كل رسالة: نفس الرمز تاني = بيتشال، رمز مختلف = بيتبدل.
async function toggleReaction(ticketId, messageId, { role, actorId, emoji = '👍' }) {
  const msg = await db.one('select id from ticket_messages where id = $1 and ticket_id = $2', [Number(messageId), ticketId]);
  if (!msg) return { ok: false, reason: 'not_found' };
  const existing = await db.one(
    'select id, emoji from message_reactions where message_id = $1 and actor_role = $2 and actor_id = $3',
    [Number(messageId), role, actorId]
  );
  if (existing && existing.emoji === emoji) {
    await db.q('delete from message_reactions where id = $1', [existing.id]);
    return { ok: true, removed: true };
  }
  if (existing) {
    await db.q('update message_reactions set emoji = $2 where id = $1', [existing.id, emoji]);
    return { ok: true, changed: true };
  }
  await db.q(
    `insert into message_reactions (message_id, actor_role, actor_id, emoji) values ($1, $2, $3, $4)
     on conflict (message_id, actor_role, actor_id) do update set emoji = excluded.emoji`,
    [Number(messageId), role, actorId, emoji]
  );
  return { ok: true, added: true };
}

// العميل فتح صفحة المتابعة → رسايل الإدارة تبقى مقروءة عنده.
async function markMessagesRead(ticketId, side) {
  const col = side === 'customer' ? 'read_by_customer_at' : 'read_by_business_at';
  await db.q(
    `update ticket_messages set ${col} = now() where ticket_id = $1 and ${col} is null and direction = $2`,
    [ticketId, side === 'customer' ? 'out' : 'in']
  );
}

function serializeMessage(m) {
  return {
    id: Number(m.id),
    direction: m.direction,
    channel: m.channel,
    authorType: m.author_type,
    authorName: m.author_name,
    // نوع الحركة (tech_opened / tech_working / tech_fixed) عشان المحادثة تلوّنها.
    kind: m.kind || null,
    body: m.body,
    at: m.created_at,
    readByBusiness: Boolean(m.read_by_business_at),
    readByCustomer: Boolean(m.read_by_customer_at),
    attachment: m.attachment_id
      ? { id: Number(m.attachment_id), kind: m.attachment_kind, mime: m.attachment_mime }
      : null,
    replyTo: m.reply_body
      ? { id: Number(m.reply_to_id), body: String(m.reply_body).slice(0, 120), author: m.reply_author || null }
      : null,
    reactions: (m.reactions || []).map((r) => ({ role: r.role, actorId: r.actorId, emoji: r.emoji })),
  };
}

async function addAttachment({ ticketId = null, inboxId = null, kind, mime, data, durationMs = null, source = 'app', createdBy = null }) {
  const r = await db.q(
    `insert into attachments (ticket_id, wa_inbox_id, kind, mime, byte_size, duration_ms, data, source, created_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id, kind, mime, byte_size, duration_ms, created_at`,
    [ticketId, inboxId, kind, mime, data.length, durationMs, data, source, createdBy]
  );
  return r.rows[0];
}

async function getTicketByNumber(number) {
  return db.one('select * from tickets where number = $1', [Number(number)]);
}

async function getTicketById(id) {
  return db.one('select * from tickets where id = $1', [Number(id)]);
}

async function ticketWithDetails(id) {
  const ticket = await getTicketById(id);
  if (!ticket) return null;
  const events = await db.many(
    `select e.*, a.kind as attachment_kind, a.mime as attachment_mime, a.duration_ms as attachment_duration
       from ticket_events e
       left join attachments a on a.id = e.attachment_id
      where e.ticket_id = $1 order by e.created_at asc, e.id asc`,
    [id]
  );
  const tech = ticket.technician_id
    ? await db.one('select id, name, phone from technicians where id = $1', [ticket.technician_id])
    : null;
  // أونلاين / أوفلاين الفني المسؤول بتيجي مع تفاصيل البلاغ، فكارت «الفني المسؤول»
  // بيعرضها من غير طلب تاني.
  if (tech) tech.presence = await presence.forTechnician(tech.id);
  // المحادثة بتيجي مع التفاصيل عشان السجل يقرا منها حركة «فتح البلاغ» بتاعة الفني.
  const messages = await listMessages(id);
  return { ticket, events, technician: tech, messages };
}

// ===== سجل البلاغ =====
// كل سطر: الوقت، اللي حصل، ومين عمله. المصدر الأساسي أحداث البلاغ (ticket_events)،
// ومعاها سطر «فتح البلاغ» اللي الفني بيسيبه في المحادثة — الحركة دي مش بتتسجل كحدث
// (اتسجلت زمان كرسالة بس)، فبناخدها من الرسايل عشان البلاغات القديمة يبقى سجلها كامل.
// مفيش حدث بيتشال ولا بيتعدّل، فالسجل بيفضل موجود بعد ما البلاغ يتقفل.
const HISTORY_EVENT_LABEL = {
  created: 'اتفتح البلاغ',
  assign: 'اتبعت للفني',
  note: 'ملاحظة',
  audio: 'تسجيل صوتي',
  photo: 'صورة',
  whatsapp: 'رسالة واتساب',
};

const HISTORY_STATUS_LABEL = {
  new: 'رجع جديد',
  dispatched: 'اتبعت للفني',
  working: 'بدأ الشغل',
  fixed: 'اتقفل — تم الإصلاح',
};

const HISTORY_MESSAGE_LABEL = { tech_opened: 'فتح البلاغ' };

function buildHistory(events = [], messages = []) {
  const rows = [];
  (events || []).forEach((e) => {
    let label;
    let tone = null;
    if (e.type === 'status') {
      label = HISTORY_STATUS_LABEL[e.status] || STATUS_LABEL[e.status] || 'تغيير الحالة';
      tone = e.status || null;
    } else {
      label = HISTORY_EVENT_LABEL[e.type] || 'تحديث';
      tone = e.type === 'created' ? 'new' : (e.type === 'assign' ? 'dispatched' : null);
    }
    rows.push({
      at: e.created_at,
      kind: e.type,
      status: e.status || null,
      tone,
      label,
      who: e.actor_name || null,
      note: e.body && e.body !== label ? e.body : null,
      attachment: e.attachment_id ? { id: Number(e.attachment_id), kind: e.attachment_kind || null } : null,
    });
  });
  (messages || []).forEach((m) => {
    const label = HISTORY_MESSAGE_LABEL[m.kind];
    if (!label) return;
    rows.push({
      at: m.created_at,
      kind: m.kind,
      status: null,
      tone: 'opened',
      label,
      who: m.author_name || null,
      note: null,
      attachment: null,
    });
  });
  rows.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  return rows;
}

// أحدث بلاغ لسه مفتوح على نفس رقم الموبايل (أي حاجة غير «تم الإصلاح»).
// العميل اللي بيبلّغ تاني وهو عنده بلاغ مفتوح بيشوف البلاغ ده بدل ما يتعمل واحد مكرر.
async function findOpenTicketByPhone(phone) {
  const intl = normalizePhone(phone);
  if (!intl) return null;
  return db.one(
    `select t.*, tech.name as technician_name
       from tickets t left join technicians tech on tech.id = t.technician_id
      where t.phone = $1 and t.status <> 'fixed'
      order by t.created_at desc limit 1`,
    [intl]
  );
}

function serializeTicket(ticket, events = [], technician = null, messages = []) {
  return {
    id: Number(ticket.id),
    number: ticket.number,
    name: ticket.name,
    phone: ticket.phone,
    line: ticket.line_no,
    problem: ticket.problem,
    problemLabel: PROBLEM_LABEL[ticket.problem] || PROBLEM_LABEL.other,
    note: ticket.note,
    status: ticket.status,
    statusLabel: STATUS_LABEL[ticket.status],
    source: ticket.source,
    createdAt: ticket.created_at,
    updatedAt: ticket.updated_at,
    dispatchedAt: ticket.dispatched_at,
    closedAt: ticket.closed_at,
    area: ticket.area || null,
    massId: ticket.mass_id ? Number(ticket.mass_id) : null,
    visitAt: ticket.visit_at || null,
    visitReminderAt: ticket.visit_reminder_at || null,
    technician: technician ? {
      id: Number(technician.id), name: technician.name, phone: technician.phone,
      presence: technician.presence || null,
    } : null,
    messages: messages.map(serializeMessage),
    // رسالة واتساب بالقفل: اتبعتت امتى، ولو ماخرجتش ليه — عشان الإدارة تشوف
    // الحقيقة وتقدر تبعتها بزرار لو الواتساب اتوصل بعد ما البلاغ اتقفل.
    closeNotice: ticket.status === 'fixed' ? {
      sentAt: ticket.fixed_notice_sent_at || null,
      error: ticket.fixed_notice_error || null,
    } : null,
    // سجل البلاغ كامل بتاريخه ووقته — بيفضل موجود بعد القفل.
    history: buildHistory(events, messages),
    events: events.map((e) => ({
      id: Number(e.id),
      type: e.type,
      status: e.status,
      statusLabel: e.status ? STATUS_LABEL[e.status] : null,
      body: e.body,
      actorType: e.actor_type,
      actorName: e.actor_name,
      at: e.created_at,
      visibleToCustomer: e.visible_to_customer,
      attachment: e.attachment_id ? {
        id: Number(e.attachment_id), kind: e.attachment_kind, mime: e.attachment_mime, durationMs: e.attachment_duration,
      } : null,
    })),
  };
}

function serializePublicTicket(ticket, events = [], technician = null, messages = []) {
  return {
    number: ticket.number,
    name: ticket.name,
    problem: ticket.problem,
    problemLabel: PROBLEM_LABEL[ticket.problem] || PROBLEM_LABEL.other,
    status: ticket.status,
    statusLabel: STATUS_LABEL[ticket.status],
    createdAt: ticket.created_at,
    technicianName: technician ? technician.name : null,
    messages: messages.map(serializeMessage),
    events: events
      .filter((e) => e.visible_to_customer)
      // لو البلاغ اتحول من فني لفني، العميل يشوف آخر إرسال بس.
      .filter((e, i, arr) => e.type !== 'assign' || arr.filter((x) => x.type === 'assign').slice(-1)[0] === e)
      .map((e) => ({
        status: e.status,
        statusLabel: e.status ? STATUS_LABEL[e.status] : null,
        type: e.type,
        body: e.body,
        actorName: e.actor_name,
        at: e.created_at,
        attachment: e.attachment_id ? { id: Number(e.attachment_id), kind: e.attachment_kind } : null,
      })),
  };
}

// يغيّر الحالة ويضيف حدث + إشعارات حسب الحالة.
async function changeStatus(ticketId, status, { actorType, actorId, actorName, note = null, visible = true }) {
  const settings = await getSettings();
  return db.tx(async (client) => {
    const current = (await client.query('select * from tickets where id = $1 for update', [ticketId])).rows[0];
    if (!current) return null;
    const updated = (await client.query(
      `update tickets set status = $2, updated_at = now(),
              closed_at = case when $2 = 'fixed' then now() else closed_at end,
              dispatched_at = case when $2 = 'dispatched' and dispatched_at is null then now() else dispatched_at end
        where id = $1 returning *`,
      [ticketId, status]
    )).rows[0];
    await client.query(
      `insert into ticket_events (ticket_id, type, status, body, actor_type, actor_id, actor_name, visible_to_customer)
       values ($1, 'status', $2, $3, $4, $5, $6, $7)`,
      [ticketId, status, note, actorType, actorId || null, actorName || null, visible]
    );
    // الفني لما يقفل البلاغ، إشعار الإدارة بيتبعت من مسار «حركة الفني» في routes.js
    // (مع سطر في المحادثة)، عشان الإدارة تترن مرة واحدة مش مرتين.
    if (status === 'fixed' && current.status !== 'fixed' && actorType !== 'technician') {
      await addNotification(client, {
        kind: 'ticket_closed',
        ticketId,
        role: 'admin',
        title: `اتقفل بلاغ رقم ${updated.number}`,
        body: `${updated.name}${actorName ? ` · ${actorName}` : ''}`,
        url: `/admin.html?t=${updated.number}`,
        sound: settings.sounds.closed,
      });
    }
    return updated;
  });
}

async function assignTicket(ticketId, technicianId, { actorId, actorName }) {
  const settings = await getSettings();
  return db.tx(async (client) => {
    const tech = (await client.query('select * from technicians where id = $1 and active = true', [technicianId])).rows[0];
    if (!tech) return { error: 'technician_not_found' };
    const current = (await client.query('select * from tickets where id = $1 for update', [ticketId])).rows[0];
    if (!current) return { error: 'ticket_not_found' };
    const updated = (await client.query(
      `update tickets set technician_id = $2, status = 'dispatched', dispatched_at = coalesce(dispatched_at, now()), updated_at = now()
        where id = $1 returning *`,
      [ticketId, technicianId]
    )).rows[0];
    await client.query(
      `insert into ticket_events (ticket_id, type, status, body, actor_type, actor_id, actor_name, visible_to_customer)
       values ($1, 'assign', 'dispatched', $2, 'admin', $3, $4, true)`,
      [ticketId, `اتبعت لـ ${tech.name}`, actorId || null, actorName || null]
    );
    await addNotification(client, {
      kind: 'tech_new_ticket',
      ticketId,
      role: 'tech',
      targetId: Number(tech.id),
      title: `بلاغ جديد ليك رقم ${updated.number}`,
      body: `${updated.name} · ${PROBLEM_LABEL[updated.problem] || ''}`,
      url: `/tech.html?t=${updated.number}`,
      sound: settings.sounds.tech,
    });
    return { ticket: updated, technician: tech };
  });
}

async function listTickets({ status = null, technicianId = null, limit = 100, q = null } = {}) {
  const params = [];
  const where = [];
  if (status === 'open') where.push(`t.status <> 'fixed'`);
  else if (status === 'archive') where.push(`t.status = 'fixed'`);
  else if (status && status !== 'all') { params.push(status); where.push(`t.status = $${params.length}`); }
  if (technicianId) { params.push(technicianId); where.push(`t.technician_id = $${params.length}`); }
  // بحث برقم البلاغ أو اسم العميل أو رقم الموبايل — عشان البلاغات القديمة تتفتح
  // بالسجل بتاعها من غير ما تلف في القايمة كلها.
  const term = String(q || '').trim();
  if (term) {
    params.push(`%${term}%`);
    const like = `$${params.length}`;
    params.push(term.replace(/[^0-9]/g, ''));
    const digits = `$${params.length}`;
    where.push(`(t.number::text like ${like} or t.name ilike ${like}
      or (length(${digits}) > 2 and (t.phone like '%' || ${digits} || '%' or t.line_no like ${like})))`);
  }
  params.push(limit);
  const rows = await db.many(
    `select t.*, tech.name as technician_name, tech.phone as technician_phone
       from tickets t left join technicians tech on tech.id = t.technician_id
      ${where.length ? `where ${where.join(' and ')}` : ''}
      order by t.created_at desc limit $${params.length}`,
    params
  );
  return rows.map((row) => ({
    ...serializeTicket(row, [], row.technician_id
      ? { id: row.technician_id, name: row.technician_name, phone: row.technician_phone }
      : null),
    technicianName: row.technician_name || null,
  }));
}

// أسماء المناطق اللي بتظهر في القوايم: أسماء الراوترات اللي الجسر بيبعتها
// (زي mime-59) + أي منطقة اتكتبت قبل كده في بلاغ أو في بيانات عميل.
async function listAreaOptions() {
  const rows = await db.many(
    `select min(trim(name)) as name,
            bool_or(kind = 'router') as is_router,
            max(subs) as subscribers
       from (
         select router as name, 'router' as kind, count(*)::int as subs
           from router_subscribers
          where coalesce(trim(router), '') <> ''
          group by router
         union all
         select area as name, 'area' as kind, 0 as subs from tickets where coalesce(trim(area), '') <> ''
         union all
         select area as name, 'area' as kind, 0 as subs from customers where coalesce(trim(area), '') <> ''
       ) s
      group by lower(trim(name))
      order by 1`
  );
  return rows
    .filter((r) => String(r.name || '').trim() !== ALL_AREAS)
    .map((r) => ({
      name: r.name,
      router: !!r.is_router,
      subscribers: Number(r.subscribers) || 0,
    }));
}

// نفس رقم الموبايل بأشكاله: دولي 20…، محلي 0…، وصيغة 00…
function phoneVariants(input) {
  const intl = normalizePhone(input);
  if (!/^20[0-9]{10}$/.test(intl)) return [];
  return [intl, `0${intl.slice(2)}`, `00${intl}`, intl.slice(2)];
}

// الراوترات اللي المشترك ده مسجّل عليها — الرقم بييجي من تعليق الاشتراك في المايكروتك.
async function routerNamesForPhone(phone, run) {
  const variants = phoneVariants(phone);
  if (!variants.length) return [];
  const sql = `select distinct router from router_subscribers
                where coalesce(trim(router), '') <> ''
                  and regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') = any($1::text[])`;
  const rows = run ? (await run(sql, [variants])).rows : await db.many(sql, [variants]);
  return rows.map((r) => r.router);
}

// أو باسم الاشتراك نفسه لو العميل كتبه في خانة الخط.
async function routerNamesForUsername(username) {
  const u = String(username || '').trim();
  if (!u) return [];
  const rows = await db.many(
    `select distinct router from router_subscribers
      where coalesce(trim(router), '') <> '' and lower(username) = lower($1)`,
    [u]
  );
  return rows.map((r) => r.router);
}

// كل الأسماء اللي البلاغ ده بيتنسب ليها: منطقته المكتوبة، وراوترات رقمه،
// وراوتر اسم اشتراكه — عشان عطل عام على راوتر يلقط مشتركينه لوحده.
async function ticketZones(ticket) {
  if (!ticket) return [];
  const zones = new Set();
  const push = (v) => { const z = String(v || '').trim(); if (z) zones.add(z); };
  push(ticket.area);
  for (const r of await routerNamesForPhone(ticket.phone).catch(() => [])) push(r);
  for (const r of await routerNamesForUsername(ticket.line_no || ticket.line).catch(() => [])) push(r);
  return [...zones];
}

// عطل عام شامل: بيغطي كل المناطق، وأي بلاغ من أي راوتر بيتلزق بيه.
const ALL_AREAS = 'كل المناطق';

// لو فيه عطل عام مفتوح في أي اسم من أسماء المنطقة دي، البلاغ الجديد بيتلزق بيه.
// عطل عام في منطقة معينة بيكسب دايمًا، وعطل «كل المناطق» بيبقى الاحتياطي.
async function findOpenMassOutage(areas) {
  const zones = (Array.isArray(areas) ? areas : [areas])
    .map((a) => String(a || '').trim().toLowerCase())
    .filter(Boolean);
  if (zones.length) {
    const specific = await db.one(
      `select * from tickets
        where problem = 'mass' and status <> 'fixed' and lower(trim(area)) = any($1::text[])
        order by created_at desc limit 1`,
      [zones]
    );
    if (specific) return specific;
  }
  return db.one(
    `select * from tickets
      where problem = 'mass' and status <> 'fixed' and lower(trim(area)) = lower($1)
      order by created_at desc limit 1`,
    [ALL_AREAS]
  );
}

async function linkToMassOutage(ticket) {
  if (!ticket || ticket.problem === 'mass') return null;
  const mass = await findOpenMassOutage(await ticketZones(ticket));
  if (!mass) return null;
  await db.q('update tickets set mass_id = $2, updated_at = now() where id = $1', [ticket.id, mass.id]);
  await db.q(
    `insert into ticket_events (ticket_id, type, body, actor_type, actor_name, visible_to_customer)
     values ($1, 'note', $2, 'system', null, false)`,
    [ticket.id, `اتربط بعطل عام رقم ${mass.number} (${mass.area})`]
  ).catch(() => {});
  return mass;
}

// ===== بلاغات تلقائية من قراءة الراوتر =====
// المشترك اللي نازل أكتر من المدة المحددة في الإعدادات بيتفتحله بلاغ لوحده.
// قواعد مهمة:
// - بلاغ واحد لكل واقعة: مبنفتحش تاني طول ما فيه بلاغ مفتوح لنفس المشترك.
// - المشترك اللي يرجع أونلاين بنكتبها على البلاغ — ومش بنقفله لوحدنا.
// - المشترك اللي نازل من أكتر من AUTO_FAULT_RECENT_HOURS مبنلمسوش: ده مش عطل جديد،
//   وأول تشغيل للخاصية ميفتحش بلاغات لكل خط قديم مقفول.
// - لو نص مشتركين راوتر نزلوا مع بعض: عطل عام واحد بدل عشرات البلاغات.
const AUTO_FAULT_RECENT_HOURS = 2;
const AUTO_FAULT_PER_PASS = 5; // أقصى عدد بلاغات فردية في الدورة الواحدة
const AUTO_FAULT_STORM_MIN = 5; // أقل عدد نازلين عشان يبقى عطل عام
const AUTO_FAULT_STORM_SHARE = 0.3; // أو ٣٠٪ من مشتركين الراوتر

async function autoFaultCheck(routerName) {
  const settings = await getSettings();
  if (settings.auto_fault_enabled === false) return { skipped: 'disabled' };
  const router = String(routerName || '').trim();
  if (!router) return { skipped: 'no_router' };
  const minutes = Math.max(1, Math.min(240, Number(settings.auto_fault_minutes) || 10));

  const subs = await db.many(
    `select username, name, phone, online, last_seen from router_subscribers where router = $1`,
    [router]
  );
  if (!subs.length) return { skipped: 'no_subscribers' };

  const byUser = new Map(subs.map((s) => [s.username, s]));
  const usernames = subs.map((s) => s.username);
  const phones = [...new Set(subs.map((s) => normalizePhone(s.phone)).filter(Boolean))];

  // كل البلاغات المفتوحة على مشتركين الراوتر ده (باليوزرنيم أو بالموبايل).
  const openRows = await db.many(
    `select id, number, phone, line_no, source from tickets
      where status <> 'fixed'
        and (line_no = any($1::text[]) or phone = any($2::text[]))`,
    [usernames, phones]
  );
  const openByUser = new Set(openRows.filter((t) => t.line_no).map((t) => t.line_no));
  const openByPhone = new Set(openRows.map((t) => t.phone).filter(Boolean));

  // اللي رجعوا أونلاين: ملاحظة على البلاغ التلقائي المفتوح (مرة واحدة).
  let backOnline = 0;
  for (const t of openRows) {
    if (t.source !== 'auto' || !t.line_no) continue;
    const sub = byUser.get(t.line_no);
    if (!sub || !sub.online) continue;
    const already = await db.one(
      `select id from ticket_events
        where ticket_id = $1 and type = 'note' and body like 'رجع أونلاين%' limit 1`,
      [t.id]
    );
    if (already) continue;
    await addEvent(t.id, {
      type: 'note',
      body: `رجع أونلاين — المشترك ${t.line_no} بقى متصل تاني. البلاغ سايبه مفتوح لحد ما تقرر تقفله.`,
      actorType: 'system',
      visible: false,
    });
    backOnline += 1;
  }

  const nowMs = Date.now();
  const thresholdMs = minutes * 60 * 1000;
  const recentMs = AUTO_FAULT_RECENT_HOURS * 60 * 60 * 1000;
  const eligible = subs.filter((s) => {
    if (s.online) return false;
    if (!s.last_seen) return false; // عمرنا ماشفناه أونلاين — مش عارفين نازل من إمتى
    const seen = new Date(s.last_seen).getTime();
    if (!seen) return false;
    const offlineFor = nowMs - seen;
    if (offlineFor < thresholdMs) return false;
    if (offlineFor > recentMs) return false;
    if (openByUser.has(s.username)) return false;
    const phone = normalizePhone(s.phone);
    if (phone && openByPhone.has(phone)) return false;
    return true;
  });

  const result = { router, subscribers: subs.length, eligible: eligible.length, opened: 0, backOnline, massOpened: false };
  if (!eligible.length) return result;

  // فيه عطل عام مفتوح على الراوتر؟ البلاغات الفردية بتبقى ضوضاء — العطل العام بيغطيهم.
  const openMass = await db.one(
    `select id, number from tickets
      where problem = 'mass' and status <> 'fixed' and lower(trim(area)) = lower($1)
      limit 1`,
    [router]
  );
  if (openMass) {
    result.coveredByMass = openMass.number;
    return result;
  }

  const share = eligible.length / subs.length;
  if (eligible.length >= AUTO_FAULT_STORM_MIN && share >= AUTO_FAULT_STORM_SHARE) {
    const ticket = await createTicket({
      name: `عطل عام — ${router}`,
      phone: '000000000000',
      line: null,
      problem: 'mass',
      note: `${eligible.length} من ${subs.length} مشترك على الراوتر «${router}» نزلوا في نفس الوقت — عطل عام اتفتح تلقائي من قراءة الراوتر.`,
      source: 'admin',
      actorType: 'system',
      actorName: null,
      area: router,
    });
    result.massOpened = true;
    result.massNumber = ticket.number;
    return result;
  }

  for (const sub of eligible.slice(0, AUTO_FAULT_PER_PASS)) {
    const phone = normalizePhone(sub.phone);
    const ticket = await createTicket({
      name: sub.name || sub.username,
      phone: phone && isValidEgyptPhone(phone) ? phone : '',
      line: sub.username,
      problem: 'outage',
      note: `اتفتح تلقائي: المشترك ${sub.username} على الراوتر «${router}» نازل من حوالي ${minutes} دقيقة.`,
      source: 'auto',
      actorType: 'system',
      actorName: null,
      area: router,
    });
    result.opened += 1;
    result.lastNumber = ticket.number;
  }
  return result;
}

// ===== راوتر ساكت خالص =====
// الراوتر اللي يبطّل يبعت خالص (كهربا أو كابل) مابيتحدثش، فمفيش بلاغ بيتفتح من المشتركين.
// بنفتحله عطل عام واحد، وبنقفله لوحده بس لو مكانش حد لمسه.
const ROUTER_SILENT_RECENT_HOURS = 24;

// البلاغ ده حد لمسه؟ فني، رسالة، ولا حركة إدارة؟
async function routerTicketUntouched(ticket) {
  if (!ticket || ticket.status !== 'new' || ticket.technician_id) return false;
  const msgs = await db.one(`select count(*)::int as n from ticket_messages where ticket_id = $1`, [ticket.id]);
  if (msgs && msgs.n) return false;
  const acts = await db.one(
    `select count(*)::int as n from ticket_events
      where ticket_id = $1 and actor_type in ('admin', 'tech', 'technician')`,
    [ticket.id]
  );
  return !(acts && acts.n);
}

async function closeRouterTicket(id) {
  const updated = await db.one(
    `update tickets set status = 'fixed', closed_at = now(), updated_at = now()
      where id = $1 and status <> 'fixed' returning *`,
    [id]
  );
  if (!updated) return null;
  await addEvent(id, {
    type: 'status',
    status: 'fixed',
    body: 'اتقفل تلقائي: الراوتر رجع يبعت، والبلاغ مكانش مفتوح عند حد.',
    actorType: 'system',
    visible: false,
  });
  const settings = await getSettings();
  await db.q(
    `insert into notifications (kind, ticket_id, target_role, title, body, url, sound)
     values ('ticket_closed', $1, 'admin', $2, $3, $4, $5)`,
    [id, `اتقفل بلاغ رقم ${updated.number}`, `${updated.name} · إقفال تلقائي`, `/admin.html?t=${updated.number}`, settings.sounds.closed]
  ).catch(() => {});
  return updated;
}

async function routerSilentCheck() {
  const settings = await getSettings();
  if (settings.auto_fault_enabled === false) return { skipped: 'disabled' };
  const minutes = Math.max(1, Math.min(240, Number(settings.router_silent_minutes) || 5));
  const row = await db.one(`select value from settings where key = 'router_sync'`);
  const map = (row && row.value && row.value.routers) || {};
  const names = Object.keys(map);
  if (!names.length) return { skipped: 'no_routers' };

  const counts = await db.many(`select router, count(*)::int as total from router_subscribers group by router`);
  const totals = new Map(counts.map((r) => [r.router, r.total]));
  const now = Date.now();
  const result = { thresholdMinutes: minutes, checked: names.length, opened: [], noted: [], closed: [] };

  for (const name of names) {
    const at = map[name] && map[name].at ? Date.parse(map[name].at) : 0;
    const silentMs = at ? now - at : 0;
    const silent = Boolean(at) && silentMs > minutes * 60 * 1000;
    const open = await db.one(
      `select * from tickets
        where problem = 'mass' and source = 'auto' and status <> 'fixed'
          and lower(trim(area)) = lower($1)
        order by id desc limit 1`,
      [name]
    );

    if (!silent) {
      if (!open) continue;
      const noted = await db.one(
        `select id from ticket_events
          where ticket_id = $1 and type = 'note' and body like 'الراوتر رجع%' limit 1`,
        [open.id]
      );
      if (!noted) {
        await addEvent(open.id, {
          type: 'note',
          body: `الراوتر رجع يبعت تاني (${formatTime(map[name].at)}) — البلاغ سايبه لحد ما تقرر تقفله.`,
          actorType: 'system',
          visible: false,
        });
        result.noted.push(open.number);
      }
      if (await routerTicketUntouched(open)) {
        await closeRouterTicket(open.id);
        result.closed.push(open.number);
      }
      continue;
    }

    if (open) continue; // بلاغ واحد لكل واقعة
    if (silentMs > ROUTER_SILENT_RECENT_HOURS * 60 * 60 * 1000) continue; // راوتر قديم أو متشال
    if (!(totals.get(name) > 0)) continue; // مفيش مشتركين مسجلين عليه

    const mins = Math.max(1, Math.round(silentMs / 60000));
    const ticket = await createTicket({
      name: `عطل عام — ${name}`,
      phone: '000000000000',
      line: null,
      problem: 'mass',
      note: `الراوتر «${name}» ساكت من ${mins} دقيقة — مفيش أي قراءة واصلة منه. العطل العام ده اتفتح تلقائي.`,
      source: 'auto',
      actorType: 'system',
      actorName: null,
      area: name,
    });
    result.opened.push(ticket.number);
  }
  return result;
}

module.exports = {
  PROBLEM_LABEL, STATUS_LABEL, STATUS_ORDER, DEFAULT_SETTINGS, ALL_AREAS,
  normalizePhone, isValidEgyptPhone, formatTime,
  getSettings, saveSettings, getLogo, saveLogo, ensureCustomer,
  listAdmins, addAdmin, updateAdmin, removeAdmin,
  ACTIVITY_LABEL, logActivity, logOpened, listActivity, serializeActivity,
  createTicket, findOpenMassOutage, linkToMassOutage, listAreaOptions, ticketZones, autoFaultCheck, routerSilentCheck, addEvent, addAttachment, addNotification,
  getTicketByNumber, getTicketById, ticketWithDetails, findOpenTicketByPhone, buildHistory,
  addMessage, listMessages, markMessagesRead, serializeMessage, listActivityAll, listActivityForTicket,
  serializeTicket, serializePublicTicket, changeStatus, assignTicket, listTickets,
  toggleReaction, listReactions, serializeReactions,
};
