'use strict';
// WhatsApp Cloud API: استقبال رسائل العملاء وتحويلها لبلاغات، والرد عليهم.
const crypto = require('crypto');
const db = require('./db');
const domain = require('./domain');

// بنقراها وقت الاستخدام مش وقت التحميل، عشان الاختبارات والإعدادات تتغير من غير restart.
function graphBase() { return process.env.WA_GRAPH_BASE || 'https://graph.facebook.com'; }
function graphVersion() { return process.env.WA_GRAPH_VERSION || 'v25.0'; }

// لينك الموقع العام: PUBLIC_BASE_URL لو موجود، وإلا دومين Vercel للإنتاج، وإلا Render.
function publicBaseUrl() {
  const explicit = process.env.PUBLIC_BASE_URL;
  if (explicit) return explicit.replace(/\/$/, '');
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`.replace(/\/$/, '');
  if (process.env.RENDER_EXTERNAL_URL) return process.env.RENDER_EXTERNAL_URL.replace(/\/$/, '');
  return '';
}

function cfg() {
  return {
    token: process.env.WA_TOKEN || '',
    phoneNumberId: process.env.WA_PHONE_NUMBER_ID || '',
    appSecret: process.env.WA_APP_SECRET || '',
    verifyToken: process.env.WA_VERIFY_TOKEN || '',
    appUrl: publicBaseUrl(),
  };
}

function isConfigured() {
  const c = cfg();
  return Boolean(c.token && c.phoneNumberId);
}

function verifyChallenge(query) {
  const c = cfg();
  if (!c.verifyToken) return { ok: false, reason: 'no_verify_token' };
  if (query['hub.mode'] !== 'subscribe') return { ok: false, reason: 'bad_mode' };
  if (query['hub.verify_token'] !== c.verifyToken) return { ok: false, reason: 'bad_token' };
  return { ok: true, challenge: query['hub.challenge'] || '' };
}

function verifySignature(rawBody, signatureHeader) {
  const c = cfg();
  if (!c.appSecret) return { ok: true, skipped: true }; // للتطوير المحلي بس
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return { ok: false };
  const expected = crypto.createHmac('sha256', c.appSecret).update(rawBody).digest('hex');
  const given = signatureHeader.slice('sha256='.length);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given, 'utf8');
  return { ok: a.length === b.length && crypto.timingSafeEqual(a, b) };
}

async function graphFetch(pathOrUrl, options = {}) {
  const c = cfg();
  const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : `${graphBase()}/${graphVersion()}/${pathOrUrl}`;
  const res = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${c.token}`, ...(options.headers || {}) },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`graph ${res.status}: ${text.slice(0, 300)}`);
  }
  return res;
}

async function sendText(to, body, meta = {}) {
  const c = cfg();
  const intl = domain.normalizePhone(to);
  if (!isConfigured()) {
    await db.q(
      `insert into wa_messages (direction, phone, type, body, ticket_id, status, error)
       values ('out', $1, 'text', $2, $3, 'skipped', 'whatsapp_not_configured')`,
      [intl, body, meta.ticketId || null]
    ).catch(() => {});
    return { skipped: true };
  }
  try {
    const res = await graphFetch(`${c.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        type: 'text',
        text: { body, preview_url: false },
      }, /^[A-Za-z]{2}\./.test(intl) ? { recipient: intl } : { to: intl })),
    });
    const json = await res.json().catch(() => ({}));
    await db.q(
      `insert into wa_messages (wa_message_id, direction, phone, type, body, ticket_id, status)
       values ($1, 'out', $2, 'text', $3, $4, 'sent') on conflict (wa_message_id) do nothing`,
      [json?.messages?.[0]?.id || null, intl, body, meta.ticketId || null]
    );
    return { ok: true, id: json?.messages?.[0]?.id || null };
  } catch (err) {
    await db.q(
      `insert into wa_messages (direction, phone, type, body, ticket_id, status, error)
       values ('out', $1, 'text', $2, $3, 'failed', $4) on conflict (wa_message_id) do nothing`,
      [intl, body, meta.ticketId || null, err.message.slice(0, 500)]
    ).catch(() => {});
    console.error('[wa] send failed', err.message);
    return { error: err.message };
  }
}

// رسالة قالب (لازم تكون معتمدة من ميتا) — بتستخدم للرسايل اللي النشاط بيبدأها.
async function sendTemplate(to, { name, lang = 'ar', params = [], meta = {} } = {}) {
  const c = cfg();
  const intl = domain.normalizePhone(to);
  if (!isConfigured() || !intl || !name) return { skipped: true };
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    type: 'template',
    template: {
      name,
      language: { code: lang },
      components: params.length
        ? [{ type: 'body', parameters: params.map((t) => ({ type: 'text', text: String(t) })) }]
        : [],
    },
  };
  if (/^[A-Za-z]{2}\./.test(intl)) payload.recipient = intl; else payload.to = intl;
  try {
    const res = await graphFetch(`${c.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json().catch(() => ({}));
    await db.q(
      `insert into wa_messages (wa_message_id, direction, phone, type, body, ticket_id, status)
       values ($1, 'out', $2, 'template', $3, $4, 'sent') on conflict (wa_message_id) do nothing`,
      [json?.messages?.[0]?.id || null, intl, `قالب: ${name}`, meta.ticketId || null]
    );
    return { ok: true, id: json?.messages?.[0]?.id || null };
  } catch (err) {
    await db.q(
      `insert into wa_messages (direction, phone, type, body, ticket_id, status, error)
       values ('out', $1, 'template', $2, $3, 'failed', $4) on conflict (wa_message_id) do nothing`,
      [intl, `قالب: ${name}`, meta.ticketId || null, err.message.slice(0, 500)]
    ).catch(() => {});
    return { error: err.message };
  }
}

async function downloadMedia(mediaId) {
  const meta = await (await graphFetch(mediaId)).json();
  const res = await graphFetch(meta.url);
  const buf = Buffer.from(await res.arrayBuffer());
  return { buffer: buf, mime: meta.mime_type || res.headers.get('content-type') || 'application/octet-stream' };
}

function ticketUrl(number) {
  const base = cfg().appUrl;
  return base ? `${base}/?n=${number}#track` : '';
}

async function notifyTicketReceived(ticket) {
  const link = ticketUrl(ticket.number);
  const settings = await domain.getSettings();
  const custom = String(settings.auto_reply || '').trim();
  const lines = [
    custom || `تم استلام بلاغك يا ${ticket.name}.`,
    `رقم البلاغ: ${ticket.number}`,
    'احفظ الرقم ده، بيه تقدر تتابع حالة البلاغ في أي وقت.',
  ];
  if (link) lines.push(`متابعة البلاغ: ${link}`);
  const text = lines.join('\n');
  const sent = await sendText(ticket.phone, text, { ticketId: ticket.id });
  await domain.addMessage(ticket.id, {
    direction: 'out', channel: 'whatsapp', authorType: 'system',
    authorName: (await domain.getSettings()).business_name || null, body: text,
    waMessageId: sent && sent.id ? sent.id : null,
  }).catch(() => {});
  return sent;
}

async function notifyAssigned(ticket, tech) {
  const lines = [
    `بلاغ رقم ${ticket.number}: المسؤول ${tech.name} هيتواصل معاك على الرقم ده.`,
    tech.phone ? `رقم المسؤول: ${tech.phone}` : '',
  ].filter(Boolean);
  const text = lines.join('\n');
  const sent = await sendText(ticket.phone, text, { ticketId: ticket.id });
  await domain.addMessage(ticket.id, {
    direction: 'out', channel: 'whatsapp', authorType: 'system', authorName: null,
    body: text, waMessageId: sent && sent.id ? sent.id : null,
  }).catch(() => {});
  return sent;
}

// آخر واحد قفل البلاغ: فني ولا إدارة. منه بنعرف اسم الفني اللي يتحط في الرسالة.
async function closerOf(ticketId) {
  return db.one(
    `select actor_type, actor_name from ticket_events
      where ticket_id = $1 and type = 'status' and status = 'fixed'
      order by created_at desc, id desc limit 1`,
    [ticketId]
  );
}

function closeNoticeText(ticket, closer) {
  const techName = closer && closer.actor_type === 'technician' ? closer.actor_name : null;
  return [
    `تم إصلاح العطل بتاع بلاغ رقم ${ticket.number}.`,
    techName ? `المسؤول: ${techName}` : '',
    'لو المشكلة رجعت تاني، رد على الرسالة دي وهنعملك بلاغ جديد على طول.',
  ].filter(Boolean).join('\n');
}

// رسالة القفل للعميل: مرة واحدة بس لكل بلاغ، وعلى رقم صاحب البلاغ هو.
// الحجز في قاعدة البيانات هو اللي بيمنع التكرار: لو اتنين قفلوا البلاغ في نفس
// اللحظة (أو ضغطوا الزرار مرتين) واحد بس بياخد الحجز، والتاني بيرجع
// already_sent ومش بيتبعت حاجة. لو الإرسال فشل أو الواتساب مش متوصل، الحجز
// بيتفك والسبب بيتسجل، عشان الرسالة تتحاول تاني بعدين من غير ما تتكرر.
async function notifyFixed(ticket) {
  const settings = await domain.getSettings();
  if (settings.notify_whatsapp_on_close === false) {
    return { skipped: true, reason: 'disabled' };
  }

  const claim = await db.one(
    `update tickets set fixed_notice_claimed_at = now()
      where id = $1 and fixed_notice_sent_at is null
        and (fixed_notice_claimed_at is null or fixed_notice_claimed_at < now() - interval '5 minutes')
      returning id`,
    [ticket.id]
  );
  if (!claim) {
    const row = await db.one('select fixed_notice_sent_at from tickets where id = $1', [ticket.id]);
    return { skipped: true, reason: row && row.fixed_notice_sent_at ? 'already_sent' : 'in_progress' };
  }

  const closer = await closerOf(ticket.id);
  const text = closeNoticeText(ticket, closer);
  const sent = await sendText(ticket.phone, text, { ticketId: ticket.id });

  if (sent && sent.ok) {
    await db.q(
      `update tickets set fixed_notice_sent_at = now(), fixed_notice_claimed_at = null, fixed_notice_error = null
        where id = $1`,
      [ticket.id]
    );
    // الرسالة بتتسجل في محادثة البلاغ بالقناة اللي خرجت عليها فعلًا (واتساب).
    await domain.addMessage(ticket.id, {
      direction: 'out', channel: 'whatsapp', authorType: 'system',
      authorName: settings.business_name || null, body: text,
      waMessageId: sent.id || null,
    }).catch(() => {});
    return { ok: true, id: sent.id || null, text };
  }

  const reason = sent && sent.skipped ? 'whatsapp_not_configured' : String((sent && sent.error) || 'send_failed');
  await db.q(
    `update tickets set fixed_notice_claimed_at = null, fixed_notice_error = $2 where id = $1`,
    [ticket.id, reason.slice(0, 500)]
  ).catch(() => {});
  // سطر في السجل للإدارة بس، عشان مايفكرش إن العميل اتبلغ وهو مااتبعتش له حاجة.
  await domain.addEvent(ticket.id, {
    type: 'note',
    body: `رسالة واتساب للعميل بالقفل مابعتتش — ${reason === 'whatsapp_not_configured' ? 'الواتساب مش متوصل على السيرفر' : reason}`,
    actorType: 'system', visible: false,
  }).catch(() => {});
  return { skipped: Boolean(sent && sent.skipped), reason };
}

async function findOpenTicket(phone) {
  return db.one(
    `select * from tickets
      where phone = $1 and status <> 'fixed' and created_at > now() - interval '7 days'
      order by created_at desc limit 1`,
    [domain.normalizePhone(phone)]
  );
}

// كلمات بتدل إن الرسالة بلاغ عطل حقيقي (قوية: لوحدها كفاية).
const FAULT_STRONG = [
  'عطل', 'أعطال', 'اعطال', 'مش شغال', 'مششغال', 'واقف', 'وقفت', 'قاطع', 'انقطاع', 'مقطوع',
  'بطيء', 'بطئ', 'بطء', 'بيفصل', 'فاصل', 'مش راضي', 'ضعيف', 'مش بيفتح', 'صيانة', 'مش لاقي شبكة',
];

// كلمات ضعيفة: ذكرها لوحدها مش دليل على عطل (زي «النت عندكم بيقطع بكرة؟»).
const FAULT_WEAK = ['نت', 'انترنت', 'إنترنت', 'راوتر', 'شبكة', 'واي فاي', 'wifi', 'wi-fi', 'سرعة', 'كابل', 'سلك', 'لمبة', 'لمبات', 'ديسي', 'فني'];

const GREETING_ONLY = /^(السلام عليكم|سلام عليكم|سلام|صباح الخير|صباح النور|مساء الخير|مساء النور|هاي|هلا|اهلا|أهلا|شكرا|شكرًا|متشكر|تسلم|تسلم ايدك|تمام|اوك|أوك|ok|okay|thanks|thank you|hi|hello)[\s.!،,؟?]*$/i;

// التصنيف متعمد إنه متحفظ: أي رسالة مش واضح إنها عطل بتروح «رسايل تانية»،
// والإدارة بتحوّلها لبلاغ بضغطة. الأفضل رسالة تتنقل بالغلط من بلاغ وهمي.
function looksLikeFault(text, type) {
  if (['audio', 'voice', 'image', 'document'].includes(type)) return true;
  const t = String(text || '').trim();
  if (!t) return false;
  if (GREETING_ONLY.test(t)) return false;
  const lower = t.toLowerCase();
  if (FAULT_STRONG.some((w) => lower.includes(w.toLowerCase()))) return true;
  // كلمة ضعيفة واحدة مش كفاية: لازم جملة وصفية قصيرة فيها مشكلة، مش سؤال.
  const weak = FAULT_WEAK.some((w) => lower.includes(w.toLowerCase()));
  const isQuestion = /[?؟]|\b(امتى|إمتى|ليه|هل|كام|فين|هو)\b/.test(t);
  return weak && !isQuestion && t.length <= 80;
}

function isGreeting(text) {
  return GREETING_ONLY.test(String(text || '').trim());
}

async function statusQuery(phone, text) {
  const m = String(text || '').match(/(?:حال[هة]|بلاغ|status)\D{0,10}(\d{3,8})/i);
  if (!m) return null;
  const ticket = await db.one('select * from tickets where number = $1 and phone = $2', [Number(m[1]), domain.normalizePhone(phone)]);
  if (!ticket) return { reply: `مفيش بلاغ بالرقم ${m[1]} على الرقم ده. اتأكد من الرقم أو ابعت بلاغ جديد.` };
  const tech = ticket.technician_id
    ? await db.one('select name from technicians where id = $1', [ticket.technician_id])
    : null;
  const label = domain.STATUS_LABEL[ticket.status];
  const parts = [`بلاغ رقم ${ticket.number}: ${label}.`];
  if (tech && ticket.status !== 'new') parts.push(`المسؤول: ${tech.name}.`);
  parts.push(`آخر تحديث: ${domain.formatTime(ticket.updated_at)}`);
  return { reply: parts.join('\n'), ticket };
}

// يحفظ مرفق (صوت/صورة/ملف) على بلاغ أو على رسالة في صندوق "رسايل تانية".
async function storeMedia({ ticketId = null, inboxId = null, media, type, name, durationSeconds = null }) {
  const { buffer, mime } = await downloadMedia(media.id);
  const kind = ['audio', 'voice'].includes(type) ? 'audio' : type === 'image' ? 'image' : 'document';
  const att = await domain.addAttachment({
    ticketId, inboxId, kind, mime, data: buffer,
    durationMs: durationSeconds ? Math.round(durationSeconds * 1000) : null,
    source: 'whatsapp', createdBy: name,
  });
  if (ticketId) {
    await domain.addEvent(ticketId, {
      type: kind === 'audio' ? 'audio' : kind === 'image' ? 'photo' : 'note',
      body: kind === 'audio' ? 'رسالة صوتية من العميل على واتساب' : `مرفق من العميل (${kind})`,
      actorType: 'whatsapp', actorName: name, attachmentId: att.id,
    });
  }
  return att;
}

// يعالج رسالة واردة واحدة.
// بترجع: {ticketId} لو اتحولت لبلاغ، {appended:true} لو اتضافت على بلاغ مفتوح،
// أو {inboxId} لو اتحفظت في "رسايل تانية".
async function ingestMessage(message, contact) {
  // لو العميل عنده اسم مستخدم على واتساب، ميتا ممكن تبعت from_user_id بدل الرقم.
  const from = domain.normalizePhone(message.from || message.from_user_id || '');
  // رسالة من غير رقم = مش عميل (تحديث حالة أو حمولة ناقصة). منسجلهاش.
  if (!from) return { skipped: 'no_phone' };
  const waId = message.id;
  if (waId) {
    const existing = await db.one('select id from wa_messages where wa_message_id = $1', [waId]);
    if (existing) return { duplicate: true };
  }

  const type = message.type || 'text';
  let text = '';
  if (type === 'text') text = message.text?.body || '';
  else if (type === 'button') text = message.button?.text || '';
  else if (type === 'interactive') text = message.interactive?.button_reply?.title || message.interactive?.list_reply?.title || '';
  else text = message[type]?.caption || '';

  const profileName = contact?.profile?.name || '';
  const name = profileName || 'عميل واتساب';
  const media = message.audio || message.voice || message.image || message.document || null;
  const mediaId = media?.id || null;

  await db.q(
    `insert into wa_messages (wa_message_id, direction, phone, type, body, media_id, status)
     values ($1, 'in', $2, $3, $4, $5, 'received') on conflict (wa_message_id) do nothing`,
    [waId || null, from, type, text, mediaId]
  );

  const query = await statusQuery(from, text);
  if (query) {
    await sendText(from, query.reply, { ticketId: query.ticket?.id });
    return { statusReply: true, ticketId: query.ticket?.id || null };
  }

  // فيه بلاغ مفتوح لنفس الرقم؟ الرسالة بتتضاف عليه.
  const open = await findOpenTicket(from);
  if (open) {
    await domain.addEvent(open.id, {
      type: 'whatsapp', body: text || `مرفق ${type}`, actorType: 'whatsapp', actorName: name,
    });
    await domain.addMessage(open.id, {
      direction: 'in', channel: 'whatsapp', authorType: 'customer', authorName: name,
      body: text || `مرفق ${type}`, waMessageId: waId || null,
    }).catch((err) => console.error('[wa] thread append failed', err.message));
    await db.q('update tickets set updated_at = now() where id = $1', [open.id]);
    if (mediaId) {
      try { await storeMedia({ ticketId: open.id, media, type, name, durationSeconds: media?.duration }); }
      catch (err) { console.error('[wa] media download failed', err.message); }
    }
    return { ticketId: open.id, appended: true };
  }

  // مش بلاغ؟ يروح "رسايل تانية" وميزحمش قائمة البلاغات.
  if (!looksLikeFault(text, type)) {
    const row = await db.one(
      `insert into wa_inbox (wa_message_id, phone, name, type, body, media_id)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [waId || null, from, name, type, text || null, mediaId]
    );
    // إشعار للإدارة على الموبايل (صوت) إن فيه رسالة واتساب جديدة مش بلاغ.
    try {
      const st = await domain.getSettings();
      await db.q(
        `insert into notifications (kind, target_role, title, body, url, sound)
         values ('whatsapp_inbox', 'admin', $1, $2, $3, $4)`,
        [`رسالة واتساب من ${name}`, String(text || `مرفق ${type}`).slice(0, 140), '/admin.html?inbox=1', (st.sounds && st.sounds.owner) || null]
      );
    } catch (err) { console.error('[wa] inbox notification failed', err.message); }
    if (mediaId) {
      try {
        const att = await storeMedia({ inboxId: row.id, media, type, name, durationSeconds: media?.duration });
        await db.q('update wa_inbox set attachment_id = $2 where id = $1', [row.id, att.id]);
      } catch (err) {
        console.error('[wa] media download failed', err.message);
      }
    }
    // أول مرة العميل يكلّمنا (مش بلاغ): نرحّب بيه ونبعتله لينك التطبيق.
    // مرة واحدة كل ٢٤ ساعة عشان مايبقاش سبام لو بعت كذا رسالة ورا بعض.
    const welcomed = await db.one(
      `select 1 from wa_messages
        where phone = $1 and direction = 'out' and created_at > now() - interval '24 hours' limit 1`,
      [from]
    );
    if (!welcomed) {
      const settings = await domain.getSettings();
      const welcome = String(settings.welcome_message || '').trim();
      if (welcome) {
        const link = String(cfg().appUrl || '').replace(/\/$/, '');
        const body = welcome.replace(/\{link\}/g, link);
        if (body) await sendText(from, body, {});
      }
    }
    return { inboxId: Number(row.id), greeting: isGreeting(text) };
  }

  // بلاغ جديد
  const ticket = await domain.createTicket({
    name, phone: from, line: null, problem: 'other',
    note: text || (type === 'audio' || type === 'voice' ? 'رسالة صوتية على واتساب' : `مرفق ${type}`),
    source: 'whatsapp', actorType: 'whatsapp', actorName: name, createdViaWhatsApp: true,
  });
  await domain.addMessage(ticket.id, {
    direction: 'in', channel: 'whatsapp', authorType: 'customer', authorName: name,
    body: text || `مرفق ${type}`, waMessageId: waId || null,
  }).catch((err) => console.error('[wa] thread append failed', err.message));
  // لو فيه عطل عام في نفس المنطقة: نربطه ونقول للعميل.
  const mass = await domain.linkToMassOutage(ticket).catch(() => null);
  if (mass) {
    const msg = mass.area === domain.ALL_AREAS
      ? `فيه عطل عام في الشبكة كلها وفريقنا شغال عليه. رقم بلاغك ${ticket.number}.`
      : `فيه عطل عام في منطقتك (${mass.area}) وفريقنا شغال عليه. رقم بلاغك ${ticket.number}.`;
    await sendText(from, msg, { ticketId: ticket.id }).catch(() => {});
    await domain.addMessage(ticket.id, {
      direction: 'out', channel: 'whatsapp', authorType: 'system', authorName: null, body: msg,
    }).catch(() => {});
  }
  if (mediaId) {
    try { await storeMedia({ ticketId: ticket.id, media, type, name, durationSeconds: media?.duration }); }
    catch (err) { console.error('[wa] media download failed', err.message); }
  }
  await notifyTicketReceived(ticket);
  return { ticketId: ticket.id, ticketNumber: ticket.number, created: true };
}

async function handleWebhook(payload) {
  const results = [];
  const entries = payload?.entry || [];
  for (const entry of entries) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      const contacts = value.contacts || [];
      // تحديثات حالة الرسايل اللي بعتناها: sent / delivered / read.
      for (const st of value.statuses || []) {
        if (!st || !st.id) continue;
        const next = String(st.status || '');
        if (!['sent', 'delivered', 'read', 'failed'].includes(next)) continue;
        try {
          await db.q(
            `update wa_messages set status = $2
              where wa_message_id = $1
                and (case $2 when 'read' then 3 when 'delivered' then 2 when 'sent' then 1 else 0 end)
                  > (case status when 'read' then 3 when 'delivered' then 2 when 'sent' then 1 else 0 end)`,
            [st.id, next]
          );
        } catch (err) { console.error('[wa] status update failed', err.message); }
      }
      for (const message of value.messages || []) {
        const contact = contacts.find((c) => {
          const a = domain.normalizePhone(c.wa_id || c.user_id || '');
          const b = domain.normalizePhone(message.from || message.from_user_id || '');
          return a && a === b;
        });
        try {
          results.push(await ingestMessage(message, contact));
        } catch (err) {
          console.error('[wa] ingest failed', err.message);
          results.push({ error: err.message });
        }
      }
    }
  }
  return results;
}

// ===== صندوق "رسايل تانية" =====

async function inboxThreads({ limit = 100 } = {}) {
  return db.many(
    `select phone,
            max(created_at) as last_at,
            (array_agg(coalesce(name, 'عميل واتساب') order by created_at desc))[1] as name,
            count(*) filter (where status = 'new')::int as unread,
            count(*)::int as total,
            (array_agg(body order by created_at desc))[1] as last_body,
            (array_agg(type order by created_at desc))[1] as last_type,
            (array_agg(id order by created_at desc))[1] as last_id
       from wa_inbox
      where status <> 'ignored' and phone <> ''
      group by phone
      order by last_at desc
      limit $1`,
    [limit]
  );
}

async function inboxThread(phone) {
  const intl = domain.normalizePhone(phone);
  const incoming = await db.many(
    `select 'in' as direction, id, type, body, created_at, status, ticket_id, attachment_id, name
       from wa_inbox where phone = $1 order by created_at asc limit 200`,
    [intl]
  );
  const outgoing = await db.many(
    `select 'out' as direction, id, type, body, created_at, status, ticket_id, null::bigint as attachment_id, null as name
       from wa_messages where phone = $1 and direction = 'out' order by created_at asc limit 200`,
    [intl]
  );
  const messages = [...incoming, ...outgoing].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  return { phone: intl, messages };
}

async function ignoreInbox(id) {
  await db.q(`update wa_inbox set status = 'ignored', handled_at = now() where id = $1`, [id]);
}

async function replyTo(phone, body) {
  const intl = domain.normalizePhone(phone);
  if (!intl) return { error: 'no_phone' };
  const open = await findOpenTicket(intl);
  const res = await sendText(intl, body, { ticketId: open?.id });
  // المحادثة تفضل ظاهرة بعد الرد، بس تتعلّم إنها اترد عليها.
  // لو قاعدة البيانات لسه على الحالة القديمة، بنسجّل الوقت بس — المهم إنها ما تختفيش.
  await db.q(`update wa_inbox set status = 'handled', handled_at = now() where phone = $1 and status = 'new'`, [intl])
    .catch(async () => {
      await db.q(`update wa_inbox set handled_at = now() where phone = $1 and status = 'new'`, [intl]).catch(() => {});
    });
  return res;
}

// تحويل رسالة من "رسايل تانية" لبلاغ بضغطة.
async function convertInboxToTicket(id, actor = {}) {
  const msg = await db.one('select * from wa_inbox where id = $1', [id]);
  if (!msg) return { error: 'not_found' };
  if (msg.ticket_id) {
    const existing = await domain.getTicketById(msg.ticket_id);
    if (existing) return { ticket: existing, already: true };
  }
  const ticket = await domain.createTicket({
    name: msg.name || 'عميل واتساب',
    phone: msg.phone,
    line: null,
    problem: 'other',
    note: msg.body || (msg.type === 'audio' ? 'رسالة صوتية على واتساب' : `مرفق ${msg.type}`),
    source: 'whatsapp',
    actorType: 'whatsapp',
    actorName: msg.name || 'عميل واتساب',
    createdViaWhatsApp: true,
  });
  // نقل المرفقات من الرسالة للبلاغ
  const moved = await db.many(
    `update attachments set ticket_id = $1, wa_inbox_id = null where wa_inbox_id = $2 returning id, kind`,
    [ticket.id, msg.id]
  );
  for (const att of moved) {
    await domain.addEvent(ticket.id, {
      type: att.kind === 'audio' ? 'audio' : att.kind === 'image' ? 'photo' : 'note',
      body: att.kind === 'audio' ? 'رسالة صوتية من العميل على واتساب' : 'مرفق من العميل',
      actorType: 'whatsapp', actorName: msg.name || 'عميل واتساب', attachmentId: att.id,
    });
  }
  await db.q(
    `update wa_inbox set status = 'converted', ticket_id = $1, handled_at = now() where id = $2`,
    [ticket.id, msg.id]
  );
  if (actor.actorName) {
    await domain.addEvent(ticket.id, {
      type: 'note', body: `اتحوّلت لبلاغ من «رسايل تانية» بواسطة ${actor.actorName}`,
      actorType: 'admin', actorId: actor.actorId || null, actorName: actor.actorName, visible: false,
    });
  }
  await notifyTicketReceived(ticket);
  return { ticket };
}

// تفاصيل قالب معتمد من ميتا: موجود؟ معتمد؟ وفيه كام متغير في نصه.
// known:false معناه إننا مقدرناش نسأل ميتا (مفيش WA_WABA_ID أو الطلب فشل).
async function templateInfo(name, lang = 'ar') {
  const waba = process.env.WA_WABA_ID || '';
  if (!name || !waba || !isConfigured()) return { known: false };
  try {
    const res = await graphFetch(
      `${waba}/message_templates?fields=name,status,language,components&name=${encodeURIComponent(name)}`
    );
    const json = await res.json().catch(() => ({}));
    const list = Array.isArray(json.data) ? json.data.filter((t) => t.name === name) : [];
    if (!list.length) return { known: true, exists: false };
    const wanted = String(lang || 'ar').toLowerCase();
    const match = list.find((t) => String(t.language || '').toLowerCase().startsWith(wanted)) || list[0];
    const comps = Array.isArray(match.components) ? match.components : [];
    const body = (comps.find((c) => String(c.type || '').toUpperCase() === 'BODY') || {}).text || '';
    const vars = (body.match(/\{\{\s*\d+\s*\}\}/g) || []).length;
    return {
      known: true,
      exists: true,
      status: String(match.status || '').toUpperCase(),
      language: match.language || null,
      body,
      vars,
    };
  } catch (err) {
    return { known: false, error: err.message };
  }
}

// ترجمة أخطاء ميتا لأسباب مفهومة، عشان الزرار مايفضلش ساكت لما الإرسال يفشل.
function explainError(message) {
  const msg = String(message || '');
  const code = (msg.match(/"code"\s*:\s*(\d+)/) || [])[1];
  if (/whatsapp_not_configured/.test(msg)) return 'الواتساب مش متظبط على السيرفر.';
  if (code === '131042' || code === '131044' || code === '131045') {
    return 'حساب واتساب مفيهوش وسيلة دفع، فميتا بترفض تبعت الرسايل دي. لازم تضيف كارت من Meta Business Settings ← WhatsApp Manager ← Billing.';
  }
  if (code === '132001' || code === '132000' || code === '132005' || code === '132007') {
    return 'القالب مش موجود أو مش معتمد على حساب واتساب، أو المتغيرات مش متطابقة. لازم القالب يتعمل ويتعتمد من ميتا الأول.';
  }
  if (code === '131030') return 'الرقم اللي بتبعت منه في وضع التجربة، فلازم المستلم يتضاف في قايمة الأرقام المسموحة الأول.';
  if (code === '131047') return 'فات ٢٤ ساعة على آخر رسالة من العميل، والرسالة الحرة مش مسموحة — لازم قالب معتمد.';
  if (code === '131026') return 'الرقم مش متاح على واتساب.';
  if (code === '130429' || code === '131056') return 'ميتا وقفت الإرسال مؤقتًا لأن الرسايل كتيرة في وقت قصير. استنى شوية وجرب تاني.';
  if (code === '190' || code === '102') return 'توكن الواتساب مش شغال — محتاج يتجدد على السيرفر.';
  return msg.replace(/^graph \d+:\s*/, '').slice(0, 200) || 'فشل غير معروف من واتساب.';
}

module.exports = {
  isConfigured, verifyChallenge, verifySignature, handleWebhook, ingestMessage, sendTemplate,
  sendText, downloadMedia, notifyTicketReceived, notifyAssigned, notifyFixed,
  templateInfo, explainError,
  looksLikeFault, isGreeting,
  inboxThreads, inboxThread, ignoreInbox, replyTo, convertInboxToTicket,
};
