#!/usr/bin/env node
'use strict';
/*
 * إعداد جسر المايكروتك من المتصفح.
 * بيشغّل صفحة صغيرة على الجهاز نفسه، تفتح لوحدها، تملأ فيها الراوترات وتدوس حفظ،
 * وبعدها بيكتب config.json ويبدأ يشتغل على طول.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const PORT = 8099;
const CONFIG_PATH = path.join(__dirname, 'config.json');
const PAGE_PATH = path.join(__dirname, 'setup.html');

function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) { return {}; }
}

function openBrowser(url) {
  const cmd = process.platform === 'win32'
    ? `start "" "${url}"`
    : (process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`);
  exec(cmd, () => {});
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function startSetup() {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) {
      fs.readFile(PAGE_PATH, (err, buf) => {
        if (err) { res.writeHead(500); res.end('setup.html مش موجود جنب الملفات'); return; }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(buf);
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/api/current') {
      sendJson(res, 200, readConfig());
      return;
    }
    if (req.method === 'POST' && req.url === '/api/save') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
      req.on('end', () => {
        let data;
        try { data = JSON.parse(body); } catch (e) { sendJson(res, 400, { error: 'بيانات غير مفهومة' }); return; }
        const routers = Array.isArray(data.routers) ? data.routers.filter((r) => r && r.host) : [];
        if (!data.token) { sendJson(res, 400, { error: 'كود الربط ناقص' }); return; }
        if (!routers.length) { sendJson(res, 400, { error: 'ضيف راوتر واحد على الأقل' }); return; }
        const cfg = {
          appUrl: data.appUrl || 'https://fault-app-pi.vercel.app',
          token: String(data.token),
          everySeconds: Number(data.everySeconds) || 60,
          routers: routers.map((r, i) => ({
            name: String(r.name || r.host || ('راوتر ' + (i + 1))).slice(0, 80),
            host: String(r.host).trim(),
            port: Number(r.port) || 8728,
            user: String(r.user || 'admin').trim(),
            pass: String(r.pass || ''),
          })),
        };
        try {
          fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
        } catch (e) {
          sendJson(res, 500, { error: 'مش قادر أكتب الملف: ' + e.message });
          return;
        }
        sendJson(res, 200, { ok: true, count: cfg.routers.length });
        setTimeout(() => {
          server.close();
          console.log('');
          console.log('تم حفظ ' + cfg.routers.length + ' راوتر. بنشغّل الجسر…');
          require('./router-bridge.js');
        }, 400);
      });
      return;
    }
    res.writeHead(404); res.end('not found');
  });

  server.on('error', (e) => {
    console.error('مش قادر أفتح صفحة الإعداد: ' + e.message);
    console.error('اقفل أي برنامج تاني على البورت ' + PORT + ' وجرب تاني.');
    process.exit(1);
  });

  server.listen(PORT, '127.0.0.1', () => {
    const url = 'http://127.0.0.1:' + PORT + '/';
    console.log('');
    console.log('صفحة الإعداد فتحت في المتصفح: ' + url);
    console.log('لو مفتحتش لوحدها، افتح الرابط ده في المتصفح.');
    console.log('');
    openBrowser(url);
  });
}

startSetup();
