'use strict';
// تغيير باسورد الإدارة:  npm run admin:pass -- admin "الباسورد-الجديد"
const db = require('../src/db');
const auth = require('../src/auth');

async function main() {
  const [username, password] = process.argv.slice(2);
  if (!username || !password || password.length < 8) {
    console.error('الاستخدام: npm run admin:pass -- <اسم المستخدم> <باسورد 8 حروف على الأقل>');
    process.exit(1);
  }
  const row = await db.one('select id from admins where lower(username) = lower($1)', [username]);
  if (!row) { console.error('مفيش حساب إدارة بالاسم ده.'); process.exit(1); }
  await db.q('update admins set password_hash = $2 where id = $1', [row.id, auth.hashPassword(password)]);
  await db.q('delete from sessions where role = $1 and subject_id = $2', ['admin', row.id]);
  console.log('الباسورد اتغير. أي جلسة قديمة اتقفلت.');
  await db.close();
}

main().catch((err) => { console.error(err.message); process.exit(1); });
