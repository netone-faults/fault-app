#!/usr/bin/env node
'use strict';
// إعداد أول مرة: بيسأل على بيانات الراوتر والكود، ويكتب config.json، وبعدها بيشغّل الجسر.
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function ask(question, fallback) {
  return new Promise((resolve) => {
    rl.question(question + (fallback ? ' [' + fallback + ']: ' : ': '), (answer) => {
      const v = String(answer || '').trim();
      resolve(v || fallback || '');
    });
  });
}

// باسورد من غير ما يبان على الشاشة
function askHidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(question + ': ');
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    if (stdin.isTTY) stdin.setRawMode(true);
    let value = '';
    const onData = (buf) => {
      const str = buf.toString('utf8');
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          if (stdin.isTTY) stdin.setRawMode(!!wasRaw);
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') { process.stdout.write('\n'); process.exit(0); }
        if (ch === '\u007f' || ch === '\b') { value = value.slice(0, -1); continue; }
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function main() {
  console.log('');
  console.log('=== إعداد جسر المايكروتك ===');
  console.log('هنضيف الراوترات واحد واحد. سيبه فاضي واضغط Enter لما تخلص.');
  console.log('');
  const appUrl = await ask('عنوان البرنامج', 'https://fault-app-pi.vercel.app');
  const token = await ask('كود الربط من صفحة «المايكروتك» في البرنامج');
  const every = await ask('كل كام ثانية يقرأ من الراوترات', '60');
  console.log('');
  const routers = [];
  for (;;) {
    const name = await ask('اسم المنطقة أو الراوتر رقم ' + (routers.length + 1) + ' (Enter لو خلصت)');
    if (!name) break;
    const host = await ask('عنوانه (IP أو DDNS)');
    if (!host) break;
    const user = await ask('اسم المستخدم', 'admin');
    const pass = await askHidden('الباسورد (مش هيبان)');
    routers.push({ name, host, port: 8728, user, pass });
    console.log('  ✓ اتضاف ' + name);
    console.log('');
  }
  if (!routers.length) {
    console.log('مفيش راوترات. شغّل setup.js تاني لما يكون عندك بيانات.');
    process.exit(1);
  }
  const cfg = { appUrl, token, everySeconds: Number(every) || 60, routers };
  fs.writeFileSync(path.join(__dirname, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
  console.log('');
  console.log('تم حفظ ' + routers.length + ' راوتر. بنشغّل الجسر… (سيب الشاشة مفتوحة)');
  console.log('');
  rl.close();
  require('./router-bridge.js');
}

main().catch((e) => { console.error('حصلت مشكلة: ' + (e && e.message ? e.message : e)); process.exit(1); });
