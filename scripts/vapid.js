'use strict';
// يولّد مفاتيح VAPID اللازمة لإشعارات الموبايل.
const webpush = require('web-push');
const keys = webpush.generateVAPIDKeys();
console.log('حط السطرين دول في .env (أو في متغيرات البيئة على السيرفر):\n');
console.log(`VAPID_PUBLIC_KEY=${keys.publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${keys.privateKey}`);
console.log('VAPID_SUBJECT=mailto:you@example.com');
