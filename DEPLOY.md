# النشر على استضافة مجانية من غير كارت

المسار الفعلي: **Neon** (قاعدة بيانات) + **Vercel** (استضافة). الاتنين مجانيين ومن غير كارت.
مسار Netlify موجود كبديل (شغال، بس النطاق `*.netlify.app` محجوب عند مشغّلي الإنترنت في مصر).
مسار Render متوقف: بيطلب كارت.

## المسار الفعلي: Vercel + Neon

الريبو فيه `vercel.json` و`api/index.js`: نفس تطبيق Express بيتشغّل كـ Vercel Function واحدة،
والملفات الثابتة من `public/` بتتقدم من الشبكة.

إعدادات الاستيراد: Framework Preset = **Other** · Root Directory = `.` · Build Command = فاضي ·
Output Directory = `public` · Install Command = `npm install` · Node = **22.x**.
(كل الإعدادات دي موجودة في `vercel.json`، فالفورم بيمتلا لوحده.)

### قاعدة البيانات

تكامل Neon في Vercel بيحط `DATABASE_URL` (ممرّر) و`DATABASE_URL_UNPOOLED` (مباشر).
الكود بيفضّل **المباشر** لأن الترحيلات بتستخدم `pg_advisory_lock` (قفل جلسة) وده مش مضمون مع الـ pooler.
الترتيب: `DATABASE_URL_UNPOOLED` → `POSTGRES_URL_NON_POOLING` → `DATABASE_URL` → `POSTGRES_URL`.

الجداول بتتعمل لوحدها أول طلب (`ensureReady` في `src/server.js` بينده `db.migrate()` مرة واحدة لكل نسخة،
وبيطبّق `src/migrations/*.sql` ويسجلها في `schema_migrations`).

### المتغيرات

| المتغير | لازم؟ | القيمة |
| --- | --- | --- |
| `DATABASE_URL` / `DATABASE_URL_UNPOOLED` | أيوه (واحد منهم) | بيتحطوا أوتوماتيك من تكامل Neon |
| `ADMIN_PASSWORD` | أيوه عمليًا | باسورد قوي — بيتقرا أول تشغيل بس لما مفيش حساب إدارة |
| `WA_VERIFY_TOKEN` | أيوه | كلمة تختارها، ونفسها في Meta → Webhook |
| `WA_APP_SECRET` | أيوه | Meta → App settings → Basic |
| `WA_TOKEN` | أيوه | توكن System user دائم |
| `WA_PHONE_NUMBER_ID` | أيوه | 1506498885882804 |
| `ADMIN_USERNAME` | اختياري | افتراضي `admin` |
| `ADMIN_NAME` | اختياري | افتراضي «صاحب الشغل» |
| `COOKIE_SECURE` | اختياري | على Vercel الكوكي Secure أوتوماتيك من `x-forwarded-proto` |
| `WA_GRAPH_VERSION` | اختياري | افتراضي `v25.0` |
| `PUBLIC_BASE_URL` | اختياري | افتراضي `https://` + `VERCEL_PROJECT_PRODUCTION_URL` |

مفاتيح VAPID مش محتاجة أي متغير: بتتولد أول تشغيل وتتحفظ في جدول `settings`، والكتابة متأمّنة ضد
نسختين بيتولّدوا في نفس اللحظة (اللي يحفظ الأول هو اللي بيفضل).

### الفرق عن سيرفر عادي

- مفيش ملفات على الديسك: كل حاجة في قاعدة البيانات، فالسكون مش بيضيع حاجة.
- مفيش عملية طويلة: الإشعارات بتتبعت بعد الرد عن طريق `waitUntil` من `@vercel/functions`،
  وأول ما النسخة تقوم بتعمل محاولة إرسال لأي إشعار لسه مستني.
- الترحيلات لازم تتحط في حزمة الدالة (`includeFiles` في `vercel.json`) لأنها بتتقرا من الديسك.
- `req.url` بيتحفظ زي ما هو بعد الـ rewrites، فـ Express بيشوف نفس المسارات.
- الـ rate limit بتاع تسجيل الدخول في الذاكرة، فبيتصفّر مع كل نسخة جديدة (تخفيف بسيط، مش مشكلة عملية).

## المسار البديل: Netlify
مسار Render موجود تحت كمرجع، بس متوقف عمليًا: Render بقت بتطلب كارت (+ تفويض دولار) لإنشاء خدمة مجانية
على الحسابات الجديدة.

## Netlify + Neon

الريبو فيه `netlify.toml` و`netlify/functions/api.js` جاهزين: نفس تطبيق Express بيلفّه `serverless-http`،
والملفات الثابتة (`public/`) بتتقدم من الـ CDN، و`/api/*` و`/webhook/*` بيروحوا للـ function.

الخطوات: Netlify ← Add new site ← Import an existing project ← GitHub ← اختار `netone-faults/fault-app`
← Build command `npm ci` ← Publish directory `public` ← Deploy. وبعدها Site configuration ←
Environment variables: نفس المتغيرات الستة تحت.

الفرق عن سيرفر عادي:
- الترحيلات وحساب الإدارة بيتعملوا مرة واحدة في أول طلب لكل نسخة (`ensureReady` في `src/server.js`).
- مفيش keep-warm ولا سكون ١٥ دقيقة؛ كل طلب بيصحّي الدالة (١–٣ ثواني في أسوأ حالة).
- `/healthz` مش بيلمس قاعدة البيانات، فـ Neon بيفضل نايم وهي مش مستخدمة.
- `serverless-http` بيوصل الـ body الخام زي ما هو، فالتوقيع بتاع واتساب بيتحقق عادي (متجرّب).

## مسار Render (متوقف: بيطلب كارت)

## ليه Render وNeon تحديدًا

- **Render** عندها خطة Free لـ Web Service بـ $0 (512MB RAM، أقل من CPU واحدة)، والتسجيل مش بيطلب كارت.
- **Neon** خطة Free: مشروع مجاني، 1GB تخزين، 100 ساعة-حوسبة شهريًا، ومن غير كارت.
- **Render Postgres المجاني مرفوض**: بينتهي بعد 30 يوم وبيتمسح بعدها. عشان كده قاعدة البيانات على Neon.
- البدائل اللي اتفحصت: Koyeb بقت "Free 5h" بس (مش كفاية)، Fly.io بيطلب كارت، Railway ملهاش خطة مجانية دائمة.

## المتغيرات على Render

| المتغير | القيمة | من فين |
| --- | --- | --- |
| `DATABASE_URL` | رابط Neon كامل | Neon → Connect → Connection string (فيه `sslmode=require` و`channel_binding=require` — سيبهم زي ما هما) |
| `WA_TOKEN` | توكن دائم من System User | Meta → Business settings → System users → Generate token |
| `WA_PHONE_NUMBER_ID` | `1506498885882804` (الرقم التجريبي) | Meta → WhatsApp → API Setup |
| `WA_APP_SECRET` | App secret | Meta → App settings → Basic |
| `WA_VERIFY_TOKEN` | كلمة تختارها انت | نفس الكلمة تتحط في Meta → WhatsApp → Configuration → Webhook |
| `ADMIN_USERNAME` | `admin` | — |
| `ADMIN_PASSWORD` | باسورد قوي | تختاره بنفسك (أول تشغيل بيعمل الحساب) |
| `ADMIN_NAME` | `أيمن` | — |
| `COOKIE_SECURE` | `1` | — |
| `WA_GRAPH_VERSION` | `v25.0` | صالحة لحد يوليو 2028 |

مش محتاج تحط `PORT` (Render بيحدده) ولا `PUBLIC_BASE_URL` (السيرفر بياخده من `RENDER_EXTERNAL_URL`)
ولا مفاتيح VAPID (بتتولد أول تشغيل وتتحفظ في قاعدة البيانات).

## إعدادات الخدمة على Render

- Build Command: `npm ci`
- Start Command: `node src/server.js`
- Health Check Path: `/healthz`
- Plan: Free، Region: Frankfurt (قريب من Neon في فرانكفورت)
- Node: مثبت في `.nvmrc` (`22`)

## إبقاء السيرفر صاحي

Render بتوقف الخدمة المجانية بعد 15 دقيقة من غير أي طلب، وبتقوم تاني في حوالي دقيقة.
الحل: مونيتور مجاني (UptimeRobot، خطة Free، من غير كارت) على `https://<اللينك>/healthz` كل 5 دقايق.

`/healthz` مش بيلمس قاعدة البيانات، فقاعدة Neon بتفضل نايمة وهي مش محتاجة، وده اللي بيخلي الخطة المجانية تكفي.

اللي ممكن يحصل برضه:

- أول طلب بعد سكون ممكن يتأخر 30–60 ثانية (الخدمة بتقوم). واتساب بيعيد المحاولة، والرسايل مش بتضيع، بس البلاغ ممكن يتأخر دقيقة.
- ساعات Render المجانية 750 ساعة شهريًا لكل حساب. خدمة صاحية 24/7 بتاكل حوالي 730–744 ساعة، يعني قريبة من الحد. لو Render حذّرت من الحد، اقفل المونيتور بالليل.
- ملفات محلية مفيش: كل حاجة في قاعدة البيانات (المرفقات والتسجيلات بتتخزن كـ bytea)، فالسكون مش بيضيع حاجة.
- الإشعارات (Web Push) مش بتتبعت بسيرفر خارجي: السيرفر بيبعت على طول لما يحصل حدث، ولو كان نايم بيبعت أول ما يقوم.

## الرقم التجريبي بتاع ميتا

الرقم `+1 555 203 7001` بيبعت ويستقبل بس مع **٥ أرقام** تضيفهم وتأكدهم في API Setup.
أي رسالة لرقم مش في القايمة بترجع خطأ `131030`. العملاء مش هيقدروا يبعتوا عليه.
لما ننزل على رقمه الحقيقي `01040003383`: لازم الرقم يتسجل على الـ API، وميتا بتطلب طريقة دفع للرسايل المدفوعة،
والرقم لازم يتحذف منه واتساب العادي وقت التسجيل.

## التحديث

أي push على الريبو بتعيد النشر لوحدها. الترحيلات (`src/migrations/*.sql`) بتشتغل لوحدها أول ما السيرفر يقوم.
