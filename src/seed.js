'use strict';
// بيانات تجريبية للتشغيل المحلي بس: فنيين + بلاغات.
const db = require('./db');
const auth = require('./auth');
const domain = require('./domain');

async function main() {
  await db.migrate();
  const count = await db.one('select count(*)::int as n from technicians');
  if (count.n === 0) {
    for (const t of [
      { name: 'محمود عبد الله', phone: '01001234567', username: 'mahmoud', password: 'tech1234' },
      { name: 'سامي فؤاد', phone: '01122334455', username: 'samy', password: 'tech1234' },
      { name: 'كريم منصور', phone: '01233445566', username: 'karim', password: 'tech1234' },
    ]) {
      await db.q(
        'insert into technicians (name, phone, username, password_hash) values ($1, $2, $3, $4)',
        [t.name, domain.normalizePhone(t.phone), t.username, auth.hashPassword(t.password)]
      );
    }
    console.log('[seed] technicians created (password: tech1234)');
  }
  const tickets = await db.one('select count(*)::int as n from tickets');
  if (tickets.n === 0) {
    const samples = [
      { name: 'أحمد سيد', phone: '01012345678', line: '2345678', problem: 'outage', note: 'النت واقف من الصبح، ولمبة الراوتر الحمرا منورة ومش بتطفى.' },
      { name: 'هدى إبراهيم', phone: '01198765432', line: '9876543', problem: 'slow', note: 'السرعة بقت ضعيفة بالليل، والفيديو بيقف كتير.' },
      { name: 'شركة النور', phone: '01234567890', line: '1122334', problem: 'router', note: 'الراوتر بيفصل كل شوية ويرجع لوحده.' },
    ];
    for (const s of samples) {
      await domain.createTicket({ ...s, source: 'admin', actorType: 'admin', actorName: 'seed' });
    }
    console.log('[seed] sample tickets created');
  }
  await db.close();
}

main().catch((err) => { console.error(err); process.exit(1); });
