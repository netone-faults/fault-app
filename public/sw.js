'use strict';
/* Service Worker: بيستقبل إشعارات الموبايل ويوريها حتى لو الصفحة مقفولة.
   الطريق: السيرفر بيبعت Web Push ← جوجل بتوصلها للموبايل ← الموبايل بيفوّق الـ
   service worker ده حتى لو مفيش صفحة مفتوحة ← هنا بنطلع الإشعار.
   الصوت والاهتزاز بتاع الإشعار بيتحكموا من إعدادات أندرويد (قناة إشعارات التطبيق). */

const VERSION = 'v5';
const DEFAULT_TAG = 'fault-app';

self.addEventListener('install', () => { self.skipWaiting(); });

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    await self.clients.claim();
  })());
});

// وجود المستمع ده بيخلّي كروم يعتبر الصفحة تطبيق قابل للتثبيت.
// مش بيعترض ولا بيغيّر أي طلب.
self.addEventListener('fetch', () => { /* pass-through */ });

function parsePush(event) {
  if (!event.data) return {};
  try { return event.data.json() || {}; } catch (e) {
    try { return { body: event.data.text() }; } catch (e2) { return {}; }
  }
}

function b64ToBytes(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = self.atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

// الإعجاب إشعار هادي: بيوصّل التحديث في نفس اللحظة من غير صوت ولا رنة،
// والتاج بتاعه لوحده عشان ميمسحش إشعار رسالة لسه مااتقريتش.
const QUIET_KINDS = { ticket_reaction: true };
function isQuiet(data) { return Boolean(data && (data.quiet || QUIET_KINDS[data.kind])); }

// رنة الإدارة للفني: إشعار بيفضل على الشاشة (requireInteraction) وبيعمل اهتزاز،
// وبيفتح التطبيق على شاشة الرنة. لو التطبيق مفتوح، الصفحة نفسها هي اللي بتشغّل
// الصفارة في لوب — الـ service worker مش مسموح له يشغّل صوت مستمر، والمتصفح
// بيقفل الـ worker بعد ثواني من غير صفحة مفتوحة.
const RING_KINDS = { ticket_ring: true };

function ringIdFrom(url) {
  try { return new URL(url || '/', self.location.origin).searchParams.get('ring'); } catch (e) { return null; }
}

async function showRing(data) {
  const url = data.url || '/';
  await self.registration.showNotification(data.title || 'رنة من الإدارة', {
    body: data.body || 'افتح التطبيق ترد على الرنة.',
    tag: `ring-${data.ticketId || 'x'}`,
    renotify: true,
    requireInteraction: true,
    vibrate: [900, 400, 900, 400, 900],
    silent: false,
    lang: 'ar',
    dir: 'rtl',
    icon: '/icon-192.png',
    badge: '/badge-96.png',
    timestamp: Date.now(),
    data: { url, kind: 'ticket_ring', ticketId: data.ticketId || null, ringId: ringIdFrom(url) },
    actions: [{ action: 'open', title: 'رد' }, { action: 'done', title: 'إغلاق' }],
  });
}

async function showPush(data) {
  const title = data.title || 'بلاغ جديد';
  const quiet = isQuiet(data);
  const tag = quiet
    ? `react-${data.ticketId || 'x'}`
    : (data.tag || (data.ticketId ? `ticket-${data.ticketId}` : DEFAULT_TAG));
  if (!quiet) {
    // لو فيه صفحة مفتوحة: خلّيها ترن بالصوت المخصص بتاعها كمان.
    try {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      clients.forEach((client) => {
        try { client.postMessage({ type: 'fa-push', payload: data }); } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
  }

  if (RING_KINDS[data.kind]) {
    await showRing(data);
    return;
  }

  if (quiet) {
    await self.registration.showNotification(title, {
      body: data.body || '',
      tag,
      renotify: false,
      requireInteraction: false,
      silent: true,
      lang: 'ar',
      dir: 'rtl',
      icon: '/icon-192.png',
      badge: '/badge-96.png',
      timestamp: Date.now(),
      data: { url: data.url || '/', kind: data.kind || 'fault', ticketId: data.ticketId || null },
    });
    return;
  }

  await self.registration.showNotification(title, {
    body: data.body || '',
    tag,
    renotify: true,
    requireInteraction: true,
    vibrate: [500, 200, 500, 200, 900],
    silent: false,
    lang: 'ar',
    dir: 'rtl',
    icon: '/icon-192.png',
    badge: '/badge-96.png',
    timestamp: Date.now(),
    data: { url: data.url || '/', kind: data.kind || 'fault', ticketId: data.ticketId || null },
    actions: [{ action: 'open', title: 'افتح' }, { action: 'done', title: 'تم' }],
  });
}

self.addEventListener('push', (event) => {
  const data = parsePush(event);
  // الصفحة المفتوحة تعرف فورًا إن فيه رسالة جديدة، من غير ما تستنى الاستطلاع الجاي.
  event.waitUntil((async () => {
    try {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      clients.forEach((client) => {
        try { client.postMessage({ type: 'push', ticketId: data.ticketId || null, kind: data.kind || null }); } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
  })());
  event.waitUntil(showPush(data).catch((err) => {
    // لو الإشعار فشل لأي سبب، منسيبش الحدث من غير إشعار خالص.
    return self.registration.showNotification(data.title || 'بلاغ جديد', {
      body: data.body || 'افتح التطبيق تشوف التفاصيل.',
      tag: DEFAULT_TAG,
      dir: 'rtl',
      lang: 'ar',
      icon: '/icon-192.png',
    }).catch(() => {});
  }));
});

self.addEventListener('notificationclick', (event) => {
  const action = event.action;
  event.notification.close();
  const data = event.notification.data || {};
  if (action === 'done') {
    // «إغلاق» على إشعار الرنة: الرنة بتتقفل عند السيرفر كمان، مش على الشاشة بس.
    if (data.kind === 'ticket_ring' && data.ringId) {
      event.waitUntil(fetch(`/api/tech/rings/${data.ringId}/dismiss`, {
        method: 'POST', credentials: 'include',
      }).catch(() => {}));
    }
    return;
  }
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('focus' in client) {
        try { await client.focus(); } catch (e) { /* ignore */ }
        if ('navigate' in client) { try { await client.navigate(url); } catch (e) { /* ignore */ } }
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(url);
  })());
});

// كروم بيسأل هنا لما يجدّد الاشتراك (تحديث المتصفح، مسح بيانات، إلخ).
// من غير المعالجة دي، الاشتراك بيبوظ والإشعارات بتقف من غير ما حد يعرف.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      let sub = event.newSubscription;
      if (!sub) {
        let key = event.oldSubscription && event.oldSubscription.options
          && event.oldSubscription.options.applicationServerKey;
        if (!key) {
          const res = await fetch('/api/push/key', { credentials: 'include' });
          const body = await res.json();
          key = body && body.key ? b64ToBytes(body.key) : null;
        }
        if (!key) return;
        sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      }
      await fetch('/api/push/subscribe', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: sub.toJSON() }),
      });
    } catch (e) { /* ignore */ }
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'fa-skip-waiting') self.skipWaiting();
});

