'use strict';
// Web Push: إشعار بيوصل على الموبايل حتى لو الشاشة مقفولة أو الصفحة مقفولة.
//
// مهم للاستضافة المجانية: مفيش polling دوري على قاعدة البيانات. الإرسال بيبدأ
// لما يحصل حدث (بلاغ جديد، رد، تغيير حالة، إشعار تجريبي)، ومع أول تشغيل للسيرفر
// بنحاول نبعت أي إشعار لسه مستني. كده قاعدة البيانات بتنام وهي مش شغالة.
const webpush = require('web-push');
const db = require('./db');

let configured = false;
let vapid = null;
let debounceTimer = null;
let retryCount = 0;

// مفاتيح VAPID: من البيئة لو موجودة، وإلا بنولدها أول مرة ونحفظها في قاعدة البيانات.
async function loadOrCreateKeys() {
  const row = await db.one(`select value from settings where key = 'app'`);
  const current = (row && row.value) || {};
  if (current.vapid && current.vapid.publicKey && current.vapid.privateKey) return current.vapid;
  const generated = webpush.generateVAPIDKeys();
  // على الاستضافة اللي بتشتغل بالطلب ممكن نسختين يولدوا في نفس اللحظة.
  // أول واحد بيحفظ، والتاني بيقرا المفاتيح المحفوظة وبيستخدمها بدل بتاعته.
  const saved = await db.one(
    `insert into settings (key, value) values ('app', jsonb_build_object('vapid', $1::jsonb))
     on conflict (key) do update
       set value = case when settings.value ? 'vapid' then settings.value
                        else settings.value || jsonb_build_object('vapid', $1::jsonb) end,
           updated_at = now()
     returning value`,
    [JSON.stringify(generated)]
  );
  const stored = saved && saved.value && saved.value.vapid;
  if (stored && stored.publicKey && stored.privateKey) {
    if (stored.publicKey !== generated.publicKey) console.log('[push] used the VAPID keys already stored in the database');
    else console.log('[push] generated VAPID keys and saved them in the database');
    return stored;
  }
  return generated;
}

async function init() {
  if (configured) return true;
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  try {
    if (pub && priv) {
      vapid = { publicKey: pub, privateKey: priv };
    } else {
      vapid = await loadOrCreateKeys();
    }
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', vapid.publicKey, vapid.privateKey);
    configured = true;
  } catch (err) {
    console.error('[push] VAPID setup failed:', err.message);
    configured = false;
  }
  return configured;
}

function isConfigured() {
  return configured;
}

function publicKey() {
  return (vapid && vapid.publicKey) || process.env.VAPID_PUBLIC_KEY || null;
}

// الإرسال الفعلي. بيبعت كل إشعار مستني (أو إشعارات محددة بالـ id)،
// وبيعيد المحاولة لو الخطأ مؤقت، وبيمسح الاشتراكات الميتة.
const MAX_ATTEMPTS = 6;

async function dispatchPending({ limit = 50, ids = null } = {}) {
  if (!configured && !(await init())) return { sent: 0, skipped: 'not_configured' };
  const pending = ids && ids.length
    ? await db.many(
        `select * from notifications
          where sent_at is null and send_after <= now() and id = any($1::bigint[])
          order by id asc`, [ids]
      )
    : await db.many(
        `select * from notifications
          where sent_at is null and send_after <= now()
          order by id asc limit $1`, [limit]
      );
  let sent = 0;
  let failed = 0;
  for (const note of pending) {
    // تذكير الفني بيتبعت بس لو البلاغ لسه مستني (الفني مابدأش الشغل ولا قفل).
    if (note.kind === 'tech_reminder' && note.ticket_id) {
      const t = await db.one('select status, technician_id from tickets where id = $1', [note.ticket_id]);
      // التذكير بيفضل ييجي لحد ما البلاغ يتقفل.
      if (!t || t.status === 'fixed' || !t.technician_id) {
        await db.q(`update notifications set sent_at = now(), last_error = 'skipped_handled' where id = $1`, [note.id]);
        continue;
      }
      // بنجدول التذكير اللي بعده (كل ٢٠ دقيقة) طالما البلاغ لسه مفتوح.
      try {
        const c = await db.one(
          `select count(*)::int as n from notifications where kind = 'tech_reminder' and ticket_id = $1`,
          [note.ticket_id]
        );
        if (!c || c.n < 72) {
          const prev = await db.one(
            `select title, body, url, sound from notifications where kind = 'tech_reminder' and ticket_id = $1 order by id desc limit 1`,
            [note.ticket_id]
          );
          await db.q(
            `insert into notifications (kind, ticket_id, target_role, target_id, title, body, url, sound, send_after)
             values ('tech_reminder', $1, 'tech', $2, $3, $4, $5, $6, now() + interval '20 minutes')`,
            [note.ticket_id, t.technician_id, prev?.title || 'تذكير ببلاغ لسه مفتوح', prev?.body || null,
              prev?.url || null, prev?.sound || null]
          );
        }
      } catch (err) { console.error('[reminders] reschedule failed', err.message); }
    }
    // العميل مالوش حساب، فاشتراكه مربوط بالبلاغ نفسه مش بمستخدم.
    const table = note.target_role === 'customer' ? 'ticket_subscriptions' : 'push_subscriptions';
    const subs = note.target_role === 'customer'
      ? await db.many('select * from ticket_subscriptions where ticket_id = $1', [note.target_id])
      : await db.many(
          `select * from push_subscriptions
            where role = $1 and ($2::bigint is null or subject_id = $2)`,
          [note.target_role, note.target_id]
        );
    let delivered = 0;
    let lastError = null;
    let retryable = false;
    const payload = JSON.stringify({
      title: note.title,
      body: note.body || '',
      url: note.url || '/',
      kind: note.kind,
      ticketId: note.ticket_id,
      sound: note.sound || null,
      // الإعجاب إشعار هادي: بيوصّل التحديث على طول من غير صوت ولا رنة.
      quiet: note.kind === 'ticket_reaction',
      // تاج لكل إشعار لوحده: التاج المشترك بين إشعارات نفس البلاغ بيخلّي الموبايل
      // يستبدل اللي قبله في صمت (من غير صوت ولا اهتزاز)، فالحركة الجديدة زي
      // «بدأت الشغل» كانت بتحصل من غير ما الإدارة تحس بيها. كل إشعار بتاجه = كل حركة بترن.
      tag: `fa-${note.id}`,
    });
    for (const sub of subs) {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload,
          { TTL: 1800, urgency: 'high' }
        );
        delivered += 1;
        sent += 1;
        await db.q(`update ${table} set last_ok_at = now(), last_error = null where id = $1`, [sub.id]);
      } catch (err) {
        lastError = `${err.statusCode || ''} ${err.message}`.trim();
        if (err.statusCode === 404 || err.statusCode === 410) {
          // الاشتراك ميت (التطبيق اتشال أو بيانات المتصفح اتمسحت).
          await db.q(`delete from ${table} where id = $1`, [sub.id]);
        } else {
          retryable = true;
          await db.q(`update ${table} set last_error = $2 where id = $1`, [sub.id, lastError]);
        }
      }
    }
    if (delivered === 0) failed += 1;
    const attempts = Number(note.attempts || 0) + 1;
    const giveUp = attempts >= MAX_ATTEMPTS || subs.length === 0 || !retryable;
    const done = delivered > 0 || giveUp;
    await db.q(
      `update notifications
          set attempts = $2,
              sent_count = $3,
              delivered_count = $3,
              last_error = $4,
              sent_at = case when $5 then now() else sent_at end
        where id = $1`,
      [note.id, attempts, delivered,
        delivered === 0 ? (lastError || (subs.length === 0 ? 'no_subscribers' : 'failed')) : null,
        done]
    );
  }
  return { sent, failed, checked: pending.length };
}

// بيتنادى بعد أي حدث بيغيّر حاجة. مجمّع (debounce) عشان الطلبات المتتالية متعملش شغل زيادة.
function notifyPending({ delayMs = 400, limit = 50 } = {}) {
  if (debounceTimer) return;
  debounceTimer = setTimeout(async () => {
    debounceTimer = null;
    try {
      const result = await dispatchPending({ limit });
      const more = result.checked >= limit;
      if (more && retryCount < 5) {
        retryCount += 1;
        notifyPending({ delayMs: 2000 * retryCount, limit });
        return;
      }
      retryCount = 0;
    } catch (err) {
      console.error('[push] dispatch failed', err.message);
      if (retryCount < 3) {
        retryCount += 1;
        notifyPending({ delayMs: 5000 * retryCount, limit });
        return;
      }
      retryCount = 0;
    }
  }, delayMs);
  debounceTimer.unref?.();
}

// أول ما السيرفر يقوم: نبعت اللي فات. ده كمان بيغطي أي إشعار اتأخر والسيرفر كان نايم.
function startCatchup(delayMs = 1500) {
  notifyPending({ delayMs });
}

// توافق مع الكود القديم: interval اختياري، والافتراضي إنه مقفول.
function startDispatcher(intervalMs = Number(process.env.PUSH_SWEEP_MS || 0)) {
  if (!intervalMs || intervalMs <= 0) return null;
  return setInterval(() => { notifyPending({ delayMs: 0 }); }, intervalMs).unref?.();
}

function stopDispatcher() {
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
}

module.exports = {
  init, configure: init, isConfigured, publicKey,
  dispatchPending, notifyPending, startCatchup, startDispatcher, stopDispatcher,
};
