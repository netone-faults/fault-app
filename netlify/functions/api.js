'use strict';
// نفس تطبيق Express، شغال كـ Netlify Function.
// الملف ده بس بيلفّ createApp() — مفيش أي منطق تاني هنا.
const serverless = require('serverless-http');
const { createApp } = require('../../src/server');

const app = createApp();
const run = serverless(app);

// Netlify بيبعت الطلب على مسار الدالة، والمستخدم طالب مسار تاني (بعد الـ redirect).
// بنرجّع المسار الأصلي عشان Express يلاقي الـ routes الصح.
module.exports.handler = async (event, context) => {
  if (event.rawUrl) {
    try {
      const url = new URL(event.rawUrl);
      event.path = url.pathname;
      event.rawQuery = url.search.replace(/^\?/, '');
      event.queryStringParameters = Object.fromEntries(url.searchParams.entries());
    } catch (_) { /* سيب المسار زي ما هو */ }
  }
  return run(event, context);
};
