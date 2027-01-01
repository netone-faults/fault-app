#!/usr/bin/env node
'use strict';
/*
 * لوحة جسر المايكروتك.
 * بتشغّل صفحة على الجهاز (127.0.0.1:8099) فيها: حالة الجسر، الراوترات، وآخر الرسائل.
 * والجسر نفسه بيشتغل كعملية منفصلة، فاللوحة تفضل شغالة وتقدر تشوف أي مشكلة من غير الشاشة السودة.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const VERSION = '4';
const PORT = 8099;
const CONFIG_PATH = path.join(__dirname, 'config.json');
const PAGE_PATH = path.join(__dirname, 'setup.html');
const BRIDGE_PATH = path.join(__dirname, 'router-bridge.js');

let child = null;
let lines = [];
let startedAt = null;

function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) { return null; }
}

function log(line) {
  const text = String(line || '').trimEnd();
  if (!text) return;
  lines.push(text);
  if (lines.length > 300) lines.shift();
  console.log(text);
}

function startBridge() {
  if (child) return;
  const cfg = readConfig();
  if (!cfg) { log('مفيش إعدادات لسه — املأ الراوترات ودوس حفظ.'); return; }
  child = spawn(process.execPath, [BRIDGE_PATH], {
    cwd: __dirname,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, BRIDGE_CHILD: '1' },
  });
  startedAt = new Date().toISOString();
  const onData = (buf) => buf.toString('utf8').split(/\r?\n/).forEach((l) => { if (l.trim()) log(l); });
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (code, signal) => {
    log('الجسر وقف (code=' + code + (signal ? ', ' + signal : '') + ')');
    child = null;
  });
}

function stopBridge() {
  if (!child) return Promise.resolve();
  const dying = child;
  child = null;
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    dying.once('exit', finish);
    try { dying.kill(); } catch (e) { finish(); }
    setTimeout(() => { try { dying.kill('SIGKILL'); } catch (e) {} finish(); }, 2500);
  });
}

async function checkApp(appUrl) {
  try {
    const base = String(appUrl || 'https://fault-app-pi.vercel.app').replace(/\/+$/, '');
    const res = await fetch(base + '/api/public/router/ping', { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, ...(await res.json()) };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function openBrowser(url) {
  const cmd = process.platform === 'win32'
    ? `start "" "${url}"`
    : (process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`);
  require('child_process').exec(cmd, () => {});
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) {
    fs.readFile(PAGE_PATH, (err, buf) => {
      if (err) { res.writeHead(500); res.end('setup.html is missing'); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(buf);
    });
    return;
  }
  if (req.method === 'GET' && req.url === '/api/status') {
    const cfg = readConfig();
    checkApp(cfg && cfg.appUrl).then((app) => {
      sendJson(res, 200, {
        version: VERSION,
        running: !!child,
        startedAt,
        routers: cfg && Array.isArray(cfg.routers) ? cfg.routers.length : 0,
        app,
        lines: lines.slice(-40),
      });
    });
    return;
  }
  if (req.method === 'GET' && req.url === '/api/current') {
    sendJson(res, 200, readConfig() || {});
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
      log('اتحفظ ' + cfg.routers.length + ' راوتر — بنعيد التشغيل.');
      sendJson(res, 200, { ok: true, count: cfg.routers.length });
      stopBridge().then(() => setTimeout(startBridge, 200));
    });
    return;
  }
  if (req.method === 'POST' && req.url === '/api/restart') {
    sendJson(res, 200, { ok: true });
    stopBridge().then(() => setTimeout(startBridge, 200));
    return;
  }
  if (req.method === 'POST' && req.url === '/api/stop') {
    stopBridge();
    sendJson(res, 200, { ok: true });
    return;
  }
  res.writeHead(404); res.end('not found');
});

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.log('اللوحة شغالة بالفعل — بفتحها في المتصفح.');
    openBrowser('http://127.0.0.1:' + PORT + '/');
    process.exit(0);
  }
  console.error('مشكلة في اللوحة: ' + e.message);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + PORT + '/';
  console.log('');
  console.log('لوحة الجسر v' + VERSION + ' فتحت: ' + url);
  console.log('سيب الشاشة دي مفتوحة، واشتغل من الصفحة.');
  console.log('');
  openBrowser(url);
  if (readConfig()) startBridge();
});

process.on('SIGINT', () => { stopBridge(); process.exit(0); });
