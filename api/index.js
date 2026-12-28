'use strict';
// نقطة دخول Vercel: نفس تطبيق Express من غير أي منطق زيادة.
// vercel.json بيوجّه /api/* و/webhook/* و/healthz هنا، وVercel بيحافظ على المسار الأصلي في req.url.
const { createApp } = require('../src/server');

module.exports = createApp();
