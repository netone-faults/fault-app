'use strict';
const path = require('path');
const express = require('express');
const db = require('./db');
const domain = require('./domain');
const auth = require('./auth');
const push = require('./push');
const wa = require('./whatsapp');
const routes = require('./routes');

function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });

  app.use(express.json({
    limit: '8mb',
    verify: (req, res, buf) => { req.rawBody = buf; },
  }));

  // ---- WhatsApp Cloud API webhook ----
  app.get('/webhook/whatsapp', (req, res) => {
    const check = wa.verifyChallenge(req.query);
    if (!check.ok) return res.status(403).send('forbidden');
    res.type('text/plain').send(check.challenge);
  });

  // تشخيص محمي بمسار عشوائي: آخر خطأ إرسال واتساب (من غير نص الرسايل).
  app.get('/webhook/whatsapp/diag-9f3a7c21b5', async (req, res) => {
    try {
      const rows = await db.many(
        `select direction, status, error, created_at from wa_messages
          where error is not null order by id desc limit 5`
      );
      const diag = await db.one(`select value from settings where key = 'wa_diag'`);
      const raw = await db.one(`select value from settings where key = 'wa_raw'`);
      const inbox = await db.many(`select phone, status, count(*)::int as n from wa_inbox group by 1,2 order by 1`);
      const msgs = await db.many(`select phone, direction, status, count(*)::int as n, max(created_at) as last from wa_messages group by 1,2,3 order by 5 desc`);
      res.json({ errors: rows, diag: (diag && diag.value) || null, inbox, msgs, raw: (raw && raw.value) || null });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post('/webhook/whatsapp', async (req, res) => {
    const sig = wa.verifySignature(req.rawBody || Buffer.from(''), req.headers['x-hub-signature-256']);
    if (!sig.ok) {
      console.warn('[wa] webhook signature mismatch');
      return res.status(401).send('bad signature');
    }
    try {
      try {
        await db.q(`insert into settings (key, value) values ('wa_raw', $1::jsonb)
                    on conflict (key) do update set value = $1::jsonb, updated_at = now()`,
                   [JSON.stringify({ at: new Date().toISOString(), body: String(req.rawBody || '').slice(0, 1500) })]);
      } catch (e) { /* ignore */ }
      const results = await wa.handleWebhook(req.body);
      console.log('[wa] webhook processed', JSON.stringify(results));
      res.status(200).send('EVENT_RECEIVED');
    } catch (err) {
      console.error('[wa] webhook error', err.message);
      res.status(500).send('error');
    }
  });

  // فحص صحة خفيف: مش بيلمس قاعدة البيانات، فقاعدة البيانات تفضل نايمة.
  app.get('/healthz', (req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()) }));

  // أي طلب تاني بيستنى لحد ما الترحيلات وحساب الإدارة يخلصوا (مرة واحدة).
  app.use((req, res, next) => { ensureReady().then(() => next()).catch(next); });

  // بعد أي طلب بيغيّر حاجة (بلاغ، رد، حالة، إشعار تجريبي) ابعت الإشعارات المستنية.
  // نبضة حضور الفني بتتبعت كل نص دقيقة ومبتعملش إشعارات، فمش محتاجة تشغّل الإرسال.
  const NO_DISPATCH = /^$/;
  app.use((req, res, next) => {
    if (!NO_DISPATCH.test(req.path)) {
      res.on('finish', () => {
        if (res.statusCode >= 400) return;
        // على Vercel الدالة بتتجمد بعد الرد، فبنستخدم waitUntil عشان الإرسال يكمّل.
        if (process.env.VERCEL) {
          try {
            const { waitUntil } = require('@vercel/functions');
            waitUntil(push.dispatchPending().catch(() => {}));
            return;
          } catch (_) { /* مش موجودة؟ نكمل بالطريقة العادية */ }
        }
        push.notifyPending();
      });
    }
    next();
  });

  app.use('/api', routes);

  const publicDir = path.join(__dirname, '..', 'public');
  app.use(express.static(publicDir, {
    extensions: ['html'],
    setHeaders(res, filePath) {
      if (filePath.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
    },
  }));

  app.get('/', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));
  app.get('/track', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));
  app.get('/admin', (req, res) => res.sendFile(path.join(publicDir, 'admin.html')));
  app.get('/tech', (req, res) => res.sendFile(path.join(publicDir, 'tech.html')));

  app.use('/api', (req, res) => res.status(404).json({ error: 'not_found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error('[error]', req.method, req.path, err.message);
    if (res.headersSent) return;
    res.status(500).json({ error: 'server_error' });
  });

  return app;
}

async function ensureAdmin() {
  const existing = await db.one('select count(*)::int as n from admins');
  if (existing.n > 0) return;
  const username = process.env.ADMIN_USERNAME || 'admin';
  const password = process.env.ADMIN_PASSWORD;
  if (!password) {
    console.warn('[seed] مفيش ADMIN_PASSWORD في البيئة، ومفيش حساب إدارة. ضيف ADMIN_PASSWORD وشغّل السيرفر تاني.');
    return;
  }
  await db.q(
    'insert into admins (username, name, password_hash) values ($1, $2, $3) on conflict (username) do nothing',
    [username, process.env.ADMIN_NAME || 'صاحب الشغل', auth.hashPassword(password)]
  );
  console.log(`[seed] created admin "${username}"`);
}

// كل الشغل اللي لازم يتم مرة واحدة قبل أي طلب (ترحيلات + حساب الإدارة + الإشعارات).
// على السيرفر العادي بيتنادى من start()، وعلى الاستضافة اللي بتشتغل بالطلب بيتنادى
// من أول طلب (Netlify function).
let readyPromise = null;
function ensureReady() {
  if (!readyPromise) {
    readyPromise = (async () => {
      await db.migrate();
      await ensureAdmin();
      await domain.getSettings();
      await push.init();
      push.startCatchup();
    })().catch((err) => { readyPromise = null; throw err; });
  }
  return readyPromise;
}

async function start() {
  await ensureReady();
  const port = Number(process.env.PORT || 3000);
  const app = createApp();
  const server = app.listen(port, () => {
    console.log(`[server] fault app on http://localhost:${port}`);
    console.log(`[server] whatsapp ${wa.isConfigured() ? 'configured' : 'not configured'} · push ${push.isConfigured() ? 'configured' : 'not configured'}`);
  });
  const shutdown = async () => {
    push.stopDispatcher();
    server.close(() => {});
    await db.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return server;
}

if (require.main === module) {
  start().catch((err) => { console.error(err); process.exit(1); });
}

module.exports = { createApp, start, ensureReady };
