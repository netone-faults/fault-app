'use strict';
// حضور الفني: صفحته المفتوحة بتبعت نبضة، وآخر نبضة جديدة معناها إنه أونلاين.
//
// ليه نبضة مش اتصال مفتوح؟ السيرفر بيشتغل على استضافة بتشغّل الدالة عند الطلب بس
// (Netlify Functions)، فمفيش ويب سوكيت يفضل مفتوح. النبضة أبسط حاجة تشتغل هناك،
// والفرق بينها وبين اللحظة الحقيقية نص دقيقة على الأكثر.
const db = require('./db');

// النبضة كل ٣٠ ثانية والصفحة مفتوحة. الموبايل بيوقف مؤقتات التاب اللي في الخلفية
// (ساعات بالدقايق)، فالمدى ٤ دقايق عشان الفني ميبانش أوفلاين وهو لسه فاتح صفحته
// ومجرّد إنه لف على تاب تاني.
const WINDOW_SECONDS = 240;
const WINDOW_MS = WINDOW_SECONDS * 1000;

function deviceOf(userAgent) {
  const ua = String(userAgent || '');
  if (/Android/i.test(ua)) return 'أندرويد';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'آيفون';
  return 'كمبيوتر';
}

// حالة واحدة بتتقرا في الواجهة:
//   online  = صفحته مفتوحة دلوقتي، وعنده إشعارات مسجلة على موبايله
//   no_push = صفحته مفتوحة، بس الإشعارات مقفولة على موبايله (مش هيرن)
//   offline = صفحته مقفولة (مفيش نبضة جديدة)
function shape(row, devices) {
  const pushDevices = Number(devices || 0);
  const seenAt = row && row.last_seen_at ? new Date(row.last_seen_at) : null;
  const awayAt = row && row.away_at ? new Date(row.away_at) : null;
  const ageMs = seenAt ? Math.max(0, Date.now() - seenAt.getTime()) : null;
  // قفل الصفحة بعد آخر نبضة = أوفلاين على طول، من غير ما نستنى المدى يخلص.
  const left = Boolean(seenAt && awayAt && awayAt.getTime() >= seenAt.getTime());
  const pageOpen = Boolean(seenAt) && !left && ageMs <= WINDOW_MS;
  // مقفول الصفحة بس عنده إشعارات مسجلة = متاح: هيرن عادي زي ما يكون أونلاين.
  const state = pageOpen ? (pushDevices > 0 ? 'online' : 'no_push')
    : (pushDevices > 0 ? 'ready' : 'offline');
  return {
    state,
    online: pageOpen || pushDevices > 0,
    pageOpen,
    pushDevices,
    lastSeenAt: row ? row.last_seen_at : null,
    secondsAgo: ageMs === null ? null : Math.round(ageMs / 1000),
    device: (row && row.device) || null,
  };
}

async function readOne(technicianId) {
  return db.one('select * from tech_presence where technician_id = $1', [technicianId]);
}

async function pushDevices(technicianId) {
  const row = await db.one(
    `select count(*)::int as n from push_subscriptions where role = 'tech' and subject_id = $1`,
    [technicianId]
  );
  return (row && row.n) || 0;
}

// نبضة: الصفحة مفتوحة دلوقتي.
async function touch(technicianId, { userAgent = '' } = {}) {
  const id = Number(technicianId);
  await db.q(
    `insert into tech_presence (technician_id, last_seen_at, away_at, user_agent, device)
     values ($1, now(), null, $2, $3)
     on conflict (technician_id) do update
       set last_seen_at = now(), away_at = null,
           user_agent = excluded.user_agent, device = excluded.device
       -- نبضة جوه ٥ ثواني من اللي قبلها مش بنكتبها تاني (صفحة بتبعت بسرعة)،
       -- إلا لو الصفحة كانت متقفلة: ساعتها لازم النبضة تشيل علامة القفل.
       where tech_presence.last_seen_at < now() - interval '5 seconds'
          or tech_presence.away_at is not null`,
    [id, String(userAgent).slice(0, 200), deviceOf(userAgent)]
  );
  return shape(await readOne(id), await pushDevices(id));
}

// الصفحة اتقفلت أو الفني خرج: أوفلاين من غير استنى.
async function away(technicianId) {
  await db.q(
    `insert into tech_presence (technician_id, last_seen_at, away_at)
     values ($1, now(), now())
     on conflict (technician_id) do update set away_at = now()`,
    [Number(technicianId)]
  );
}

// حضور مجموعة فنيين باستعلامين بس (مش استعلام لكل واحد).
async function forTechnicians(ids = []) {
  const list = [...new Set((ids || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
  const out = new Map();
  if (!list.length) return out;
  const rows = await db.many(
    'select * from tech_presence where technician_id = any($1::bigint[])', [list]
  );
  const counts = await db.many(
    `select subject_id, count(*)::int as n from push_subscriptions
      where role = 'tech' and subject_id = any($1::bigint[])
      group by subject_id`,
    [list]
  );
  const byId = new Map(rows.map((r) => [Number(r.technician_id), r]));
  const devices = new Map(counts.map((c) => [Number(c.subject_id), Number(c.n)]));
  for (const id of list) out.set(id, shape(byId.get(id), devices.get(id)));
  return out;
}

async function forTechnician(technicianId) {
  const id = Number(technicianId);
  if (!Number.isFinite(id) || id <= 0) return shape(null, 0);
  const map = await forTechnicians([id]);
  return map.get(id) || shape(null, 0);
}

module.exports = { WINDOW_SECONDS, touch, away, forTechnicians, forTechnician, shape };
