'use strict';
/* أدوات مشتركة للصفحات التلاتة: نداءات الـ API، تنسيق الوقت، الأصوات، إشعارات الموبايل. */
window.FA = (function () {
  const PROBLEM = {
    outage: { label: 'انقطاع كامل', hint: 'النت واقف خالص' },
    slow: { label: 'بطء في السرعة', hint: 'شغال بس بطيء' },
    router: { label: 'مشكلة في الراوتر', hint: 'بيفصل أو لمباته غريبة' },
    other: { label: 'حاجة تانية', hint: 'مش من دول' },
  };
  const PROBLEM_ORDER = ['outage', 'slow', 'router', 'other'];
  const STATUS = {
    new: { label: 'جديد' },
    dispatched: { label: 'تم الإرسال للفني' },
    working: { label: 'جاري العمل' },
    fixed: { label: 'تم الإصلاح' },
  };
  const STATUS_ORDER = ['new', 'dispatched', 'working', 'fixed'];

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtTime(value) {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('ar-EG-u-nu-latn', {
        timeZone: 'Africa/Cairo', day: 'numeric', month: 'long',
        hour: 'numeric', minute: '2-digit', hour12: true,
      }).format(d);
    } catch (e) {
      return d.toLocaleString();
    }
  }

  function timeAgo(value) {
    const diff = Date.now() - new Date(value).getTime();
    const mins = Math.round(diff / 60000);
    if (mins < 1) return 'دلوقتي';
    if (mins < 60) return `من ${mins} دقيقة`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `من ${hours} ساعة`;
    const days = Math.round(hours / 24);
    return `من ${days} يوم`;
  }

  async function api(path, options = {}) {
    const opts = { method: options.method || 'GET', headers: {}, credentials: 'same-origin' };
    if (options.raw !== undefined) {
      opts.body = options.raw;
      opts.headers['Content-Type'] = options.contentType || 'application/octet-stream';
      Object.assign(opts.headers, options.headers || {});
    } else if (options.body !== undefined) {
      opts.body = JSON.stringify(options.body);
      opts.headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(path, opts);
    let data = null;
    const text = await res.text();
    if (text) { try { data = JSON.parse(text); } catch (e) { data = { raw: text }; } }
    if (!res.ok) {
      const err = new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data || {};
  }

  let toastTimer = null;
  function toast(message) {
    let el = document.querySelector('.fa-toast');
    if (!el) { el = document.createElement('div'); el.className = 'fa-toast'; document.body.appendChild(el); }
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
  }

  // ================= أصوات التنبيه =================
  let ctx = null;
  let stopCurrent = null;

  function audioCtx() {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    if (!ctx) ctx = new Ctor();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }

  function arm() {
    const c = audioCtx();
    if (!c) return false;
    try {
      const b = c.createBuffer(1, 1, 22050);
      const src = c.createBufferSource();
      src.buffer = b;
      src.connect(c.destination);
      src.start(0);
    } catch (e) { /* ignore */ }
    return true;
  }

  function stop() {
    if (!stopCurrent) return;
    try { stopCurrent(); } catch (e) { /* ignore */ }
    stopCurrent = null;
  }

  function beep(c, { at, freq, dur, type = 'sine', gain = 0.25, endFreq = null }) {
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, at);
    if (endFreq) osc.frequency.linearRampToValueAtTime(endFreq, at + dur);
    g.gain.setValueAtTime(0.0001, at);
    g.gain.linearRampToValueAtTime(gain, at + 0.02);
    g.gain.setValueAtTime(gain, at + Math.max(0.05, dur - 0.05));
    g.gain.linearRampToValueAtTime(0.0001, at + dur);
    osc.connect(g).connect(c.destination);
    osc.start(at);
    osc.stop(at + dur + 0.05);
    return osc;
  }

  function play(name) {
    const c = audioCtx();
    if (!c) return false;
    stop();
    const now = c.currentTime + 0.05;
    const nodes = [];
    try {
      if (name === 'alarm') {
        // صفارة صاعدة طويلة (زي النسخة التجريبية)
        const gain = c.createGain();
        const filter = c.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.value = 2800;
        gain.gain.setValueAtTime(0.0001, now);
        filter.connect(gain).connect(c.destination);
        const high = c.createOscillator(); high.type = 'sawtooth';
        const low = c.createOscillator(); low.type = 'square';
        const hg = c.createGain(); hg.gain.value = 1;
        const lg = c.createGain(); lg.gain.value = 0.45;
        high.connect(hg).connect(filter);
        low.connect(lg).connect(filter);
        const cycle = 0.62;
        const cycles = Math.ceil(12 / cycle);
        for (let i = 0; i < cycles; i += 1) {
          const t = now + i * cycle;
          high.frequency.setValueAtTime(520, t);
          high.frequency.linearRampToValueAtTime(1180, t + 0.42);
          low.frequency.setValueAtTime(260, t);
          low.frequency.linearRampToValueAtTime(590, t + 0.42);
          gain.gain.setValueAtTime(0.0001, t);
          gain.gain.linearRampToValueAtTime(0.5, t + 0.04);
          gain.gain.setValueAtTime(0.5, t + 0.44);
          gain.gain.linearRampToValueAtTime(0.0001, t + 0.52);
        }
        high.start(now); low.start(now);
        high.stop(now + 12.2); low.stop(now + 12.2);
        nodes.push(high, low);
        stopCurrent = () => {
          try {
            const t = c.currentTime;
            gain.gain.cancelScheduledValues(t);
            gain.gain.setValueAtTime(gain.gain.value, t);
            gain.gain.linearRampToValueAtTime(0.0001, t + 0.08);
            high.stop(t + 0.12); low.stop(t + 0.12);
          } catch (e) { /* ignore */ }
        };
        return true;
      }
      if (name === 'siren') {
        for (let i = 0; i < 12; i += 1) {
          nodes.push(beep(c, { at: now + i * 0.42, freq: i % 2 ? 1046 : 740, dur: 0.34, type: 'square', gain: 0.16 }));
        }
      } else if (name === 'beeps') {
        for (let i = 0; i < 3; i += 1) {
          nodes.push(beep(c, { at: now + i * 0.32, freq: 880, dur: 0.18, type: 'square', gain: 0.18 }));
        }
      } else if (name === 'tech') {
        nodes.push(beep(c, { at: now, freq: 660, dur: 0.16, type: 'sine', gain: 0.25 }));
        nodes.push(beep(c, { at: now + 0.18, freq: 880, dur: 0.2, type: 'sine', gain: 0.25 }));
      } else if (name === 'ping') {
        nodes.push(beep(c, { at: now, freq: 1200, dur: 0.12, type: 'sine', gain: 0.22 }));
      } else if (name === 'pulse') {
        for (let i = 0; i < 6; i += 1) {
          nodes.push(beep(c, { at: now + i * 0.16, freq: 520, dur: 0.08, type: 'triangle', gain: 0.2 }));
        }
      } else if (name === 'chime') {
        nodes.push(beep(c, { at: now, freq: 880, dur: 0.3, type: 'sine', gain: 0.22 }));
        nodes.push(beep(c, { at: now + 0.26, freq: 660, dur: 0.34, type: 'sine', gain: 0.22 }));
      } else if (name === 'ding') {
        nodes.push(beep(c, { at: now, freq: 1046, dur: 0.45, type: 'sine', gain: 0.2 }));
      } else if (name === 'soft') {
        nodes.push(beep(c, { at: now, freq: 523, dur: 0.32, type: 'sine', gain: 0.15 }));
        nodes.push(beep(c, { at: now + 0.3, freq: 784, dur: 0.36, type: 'sine', gain: 0.15 }));
      } else {
        nodes.push(beep(c, { at: now, freq: 880, dur: 0.2, type: 'sine', gain: 0.2 }));
      }
      stopCurrent = () => {
        nodes.forEach((n) => { try { n.stop(); } catch (e) { /* ignore */ } });
      };
      setTimeout(() => { stopCurrent = null; }, 13000);
      return true;
    } catch (e) {
      return false;
    }
  }

  // ================= تسجيل صوتي =================
  function createRecorder(container, { onUpload, label = 'سجّل صوت' } = {}) {
    container.innerHTML = `<div class="fa-rec">
      <button type="button" class="fa-btn fa-btn-sm" data-rec-start>${esc(label)}</button>
      <button type="button" class="fa-btn fa-btn-sm" data-variant="danger" data-rec-stop hidden>وقّف التسجيل</button>
      <span class="fa-rec-dot" data-rec-dot hidden></span>
      <span class="fa-hint" data-rec-time></span>
      <button type="button" class="fa-btn fa-btn-sm" data-variant="primary" data-rec-send hidden>ابعت التسجيل</button>
      <button type="button" class="fa-btn fa-btn-sm" data-variant="ghost" data-rec-cancel hidden>امسح</button>
    </div>`;
    const startBtn = container.querySelector('[data-rec-start]');
    const stopBtn = container.querySelector('[data-rec-stop]');
    const sendBtn = container.querySelector('[data-rec-send]');
    const cancelBtn = container.querySelector('[data-rec-cancel]');
    const dot = container.querySelector('[data-rec-dot]');
    const timeEl = container.querySelector('[data-rec-time]');
    let recorder = null;
    let chunks = [];
    let startedAt = 0;
    let blob = null;
    let durationMs = 0;
    let ticker = null;

    function reset() {
      blob = null; chunks = []; durationMs = 0;
      sendBtn.hidden = true; cancelBtn.hidden = true; stopBtn.hidden = true; startBtn.hidden = false;
      dot.hidden = true; timeEl.textContent = '';
      clearInterval(ticker);
    }

    startBtn.addEventListener('click', async () => {
      if (!navigator.mediaDevices || !window.MediaRecorder) {
        toast('المتصفح ده مش بيدعم التسجيل الصوتي. تقدر تكتب ملاحظة بدل التسجيل.');
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
          : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
        recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
        chunks = [];
        recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
        recorder.onstop = () => {
          stream.getTracks().forEach((t) => t.stop());
          blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
          durationMs = Date.now() - startedAt;
          stopBtn.hidden = true; dot.hidden = true; startBtn.hidden = true;
          sendBtn.hidden = false; cancelBtn.hidden = false;
          timeEl.textContent = `جاهز للإرسال (${Math.round(durationMs / 1000)} ثانية)`;
          clearInterval(ticker);
        };
        recorder.start();
        startedAt = Date.now();
        startBtn.hidden = true; stopBtn.hidden = false; dot.hidden = false;
        ticker = setInterval(() => {
          const secs = Math.round((Date.now() - startedAt) / 1000);
          timeEl.textContent = `بنسجل… ${secs} ثانية`;
        }, 500);
      } catch (err) {
        toast('مش قادر أشغّل المايك. اسمح بالمايك من إعدادات المتصفح وجرب تاني.');
      }
    });

    stopBtn.addEventListener('click', () => { if (recorder && recorder.state === 'recording') recorder.stop(); });
    cancelBtn.addEventListener('click', reset);
    sendBtn.addEventListener('click', async () => {
      if (!blob) return;
      sendBtn.disabled = true;
      sendBtn.textContent = 'بيبعت…';
      try {
        await onUpload(blob, durationMs);
        reset();
      } catch (err) {
        toast('التسجيل مابعتش. جرب تاني.');
      } finally {
        sendBtn.disabled = false;
        sendBtn.textContent = 'ابعت التسجيل';
      }
    });
    return { reset };
  }

  // ================= إشعارات الموبايل (Web Push) =================
  // الإشعار الحقيقي بييجي من السيرفر عن طريق خدمة الإشعارات بتاعة المتصفح،
  // فبيوصل والتطبيق مقفول. اللي بيحصل هنا: نطلب الإذن، نعمل اشتراك،
  // ونحفظه على السيرفر. ولو الاشتراك قديم أو باظ بنعمله من جديد.
  let installEvent = null;
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installEvent = event;
  });

  function pushSupported() {
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  }

  function isIos() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function standalone() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = window.atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  }

  function bytesEqual(a, b) {
    if (!a || !b) return false;
    const x = new Uint8Array(a);
    const y = new Uint8Array(b);
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return false;
    return true;
  }

  // مفتاح السيرفر اتغيّر؟ معناها الاشتراك القديم مش هيعرف يستقبل حاجة.
  function subscriptionMatchesKey(sub, keyB64) {
    try {
      const key = sub.options && sub.options.applicationServerKey;
      if (!key) return true;
      return bytesEqual(key, urlBase64ToUint8Array(keyB64));
    } catch (e) { return true; }
  }

  async function registerWorker() {
    if (!('serviceWorker' in navigator)) return null;
    try {
      const reg = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
      try { await reg.update(); } catch (e) { /* ignore */ }
      return reg;
    } catch (e) { return null; }
  }

  async function currentSubscription() {
    if (!('serviceWorker' in navigator)) return null;
    const reg = await navigator.serviceWorker.getRegistration('/sw.js');
    if (!reg) return null;
    try { return await reg.pushManager.getSubscription(); } catch (e) { return null; }
  }

  function endpointTail(sub) {
    if (!sub || !sub.endpoint) return null;
    const id = String(sub.endpoint).split('/').filter(Boolean).pop() || '';
    return id.slice(-6);
  }

  async function pushStatus() {
    const base = {
      supported: pushSupported(),
      permission: 'Notification' in window ? Notification.permission : 'unsupported',
      standalone: standalone(),
      installable: !!installEvent,
      state: 'unsupported',
      subscription: null,
      endpointTail: null,
      serverKey: false,
    };
    if (!pushSupported()) return base;
    let serverKey = false;
    let key = null;
    try {
      const data = await api('/api/push/key');
      key = data && data.key ? data.key : null;
      serverKey = !!key;
    } catch (e) { /* ignore */ }
    const sub = await currentSubscription();
    const stale = !!(sub && key && !subscriptionMatchesKey(sub, key));
    let state = 'off';
    if (sub && stale) state = 'stale';
    else if (sub) state = 'on';
    else if (Notification.permission === 'denied') state = 'blocked';
    return { ...base, state, subscription: sub, endpointTail: endpointTail(sub), serverKey, stale };
  }

  async function saveSubscription(sub) {
    await api('/api/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
  }

  // بيتنادى مع كل فتح للتطبيق: بيخلّي السيرفر عنده آخر اشتراك للجهاز ده.
  // ولو الاشتراك باظ أو اتجدد أو بقى بمفتاح قديم، بيعمله من جديد لوحده
  // (بس لو الإذن متسمح أصلاً — مش بنسأل من غير ما حد يلمس حاجة).
  async function syncPush() {
    if (!pushSupported() || Notification.permission !== 'granted') return null;
    const data = await api('/api/push/key').catch(() => null);
    const key = data && data.key;
    if (!key) return null;
    let sub = await currentSubscription();
    if (sub && !subscriptionMatchesKey(sub, key)) {
      try { await sub.unsubscribe(); } catch (e) { /* ignore */ }
      sub = null;
    }
    if (!sub) {
      try { return await enablePush(); } catch (e) { return null; }
    }
    try { await saveSubscription(sub); } catch (e) { return null; }
    return sub;
  }

  async function enablePush() {
    if (!pushSupported()) throw new Error('push_unsupported');
    const data = await api('/api/push/key');
    const key = data && data.key;
    if (!key) throw new Error('push_not_configured');
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') throw new Error('permission_denied');
    await registerWorker();
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    // اشتراك قديم بمفتاح قديم = ميت. بنشيله ونعمل واحد جديد.
    if (sub && !subscriptionMatchesKey(sub, key)) {
      try { await sub.unsubscribe(); } catch (e) { /* ignore */ }
      sub = null;
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key) });
    }
    await saveSubscription(sub);
    return sub;
  }

  async function disablePush() {
    const sub = await currentSubscription();
    if (sub) {
      await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
  }

  // إشعار تجريبي بيتبعت من السيرفر بعد شوية ثواني، عشان يتأكد إنه بيوصل
  // والتطبيق مقفول فعلاً (مش مجرد صفحة مفتوحة بترن).
  async function pushTest(delaySeconds) {
    return api('/api/push/test', { method: 'POST', body: { delaySeconds } });
  }

  async function pushServerStatus() {
    return api('/api/push/status');
  }

  // اشتراك جهاز العميل ببلاغ معيّن (مالوش حساب): بنمرر رقم البلاغ والرقم اللي بلّغ بيه،
  // والسيرفر بيرفض لو الرقم مش رقم البلاغ.
  async function subscribeTicketPush({ number, phone }) {
    if (!pushSupported()) throw new Error('push_unsupported');
    const data = await api('/api/push/key');
    const key = data && data.key;
    if (!key) throw new Error('push_not_configured');
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') throw new Error('permission_denied');
    await registerWorker();
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (sub && !subscriptionMatchesKey(sub, key)) {
      try { await sub.unsubscribe(); } catch (e) { /* ignore */ }
      sub = null;
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key) });
    }
    await api(`/api/public/tickets/${number}/push`, { method: 'POST', body: { phone, subscription: sub.toJSON() } });
    return sub;
  }

  function ticketPushStatus(number, phone) {
    return api(`/api/public/tickets/${number}/push?phone=${encodeURIComponent(phone || '')}`);
  }

  function ticketPushTest(number, phone, delaySeconds = 15) {
    return api(`/api/public/tickets/${number}/push/test`, { method: 'POST', body: { phone, delaySeconds } });
  }

  function installAvailable() {
    return !!installEvent;
  }

  async function promptInstall() {
    if (!installEvent) return false;
    try {
      installEvent.prompt();
      const choice = await installEvent.userChoice;
      installEvent = null;
      return !!(choice && choice.outcome === 'accepted');
    } catch (e) {
      return false;
    }
  }

  // ================= مكوّنات صغيرة =================
  function chip(status) {
    return `<span class="fa-chip fa-chip-${esc(status)}">${esc((STATUS[status] || {}).label || status)}</span>`;
  }

  function timeline(events, { audio = false } = {}) {    if (!events || !events.length) return '';
    return `<ul class="fa-timeline">${events.map((e) => {
      const label = e.statusLabel || (e.type === 'note' ? 'ملاحظة' : e.type === 'audio' ? 'تسجيل صوتي' : e.type === 'whatsapp' ? 'رسالة واتساب' : e.type === 'assign' ? 'إرسال لفني' : e.type === 'photo' ? 'صورة' : 'تحديث');
      const who = e.actorName ? ` · ${esc(e.actorName)}` : '';
      const body = e.body && e.body !== label ? `<span class="fa-tl-body">${esc(e.body)}</span>` : '';
      const player = audio && e.attachment && e.attachment.kind === 'audio'
        ? `<audio class="fa-player" controls preload="none" src="/api/audio/${e.attachment.id}"></audio>` : '';
      return `<li class="fa-tl-item"><span class="fa-tl-status">${esc(label)}</span>
        <span class="fa-tl-time">${esc(fmtTime(e.at))}${who}</span>${body}${player}</li>`;
    }).join('')}</ul>`;
  }

  // تاريخ ووقت كامل (بالسنة) — لسجل البلاغ، عشان بلاغ قديم يبان تاريخه صح.
  function fmtFull(value) {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('ar-EG-u-nu-latn', {
        timeZone: 'Africa/Cairo', day: 'numeric', month: 'long', year: 'numeric',
        hour: 'numeric', minute: '2-digit', hour12: true,
      }).format(d);
    } catch (e) {
      return d.toLocaleString();
    }
  }

  // سجل البلاغ: كل حركة بسطر، بتاريخها ووقتها ومين عملها.
  function historyList(rows, { audio = true } = {}) {
    if (!rows || !rows.length) return '<p class="fa-hint">لسه مفيش حركة على البلاغ.</p>';
    return `<ul class="fa-history">${rows.map((r) => {
      const player = audio && r.attachment && r.attachment.kind === 'audio'
        ? `<audio class="fa-player" controls preload="none" src="/api/audio/${r.attachment.id}"></audio>` : '';
      return `<li class="fa-hist-item${r.tone ? ` is-${esc(r.tone)}` : ''}">
        <span class="fa-hist-dot" aria-hidden="true"></span>
        <span class="fa-hist-label">${esc(r.label)}</span>
        <span class="fa-hist-time">${esc(fmtFull(r.at))}</span>
        ${r.who ? `<span class="fa-hist-who">${esc(r.who)}</span>` : ''}
        ${r.note ? `<span class="fa-hist-note">${esc(r.note)}</span>` : ''}
        ${player}</li>`;
    }).join('')}</ul>`;
  }

  function waLink(phone) {
    const digits = String(phone || '').replace(/[^0-9]/g, '');
    return `https://wa.me/${digits}`;
  }

  // أول لمسة على الصفحة بتفتح الصوت، عشان التنبيه يشتغل من غير ما حد يلمس إعدادات الصوت.
  ['pointerdown', 'touchstart', 'keydown'].forEach((ev) => {
    window.addEventListener(ev, () => { try { arm(); } catch (e) { /* ignore */ } }, { passive: true });
  });

  // محادثة البلاغ: رسايل العميل وردود الشغل في نفس الخيط.
  // perspective: business = انت الشغل، customer = انت العميل. رسايلك انت بتبقى في ناحية «out».
  // activity: حركة الإدارة (فتح، إرسال لفني، رد، إقفال) — سطور صغيرة في مكانها بالوقت.
  // بتيجي فاضية في صفحة العميل والفني، فشكلهم ما بيتغيرش.
  // سطور حركة الفني في المحادثة بتاخد لون حالتها (فتح / بدأ الشغل / قفل).
  const LINE_TONE = { tech_opened: 'opened', tech_working: 'working', tech_fixed: 'fixed' };

  function chatThread(messages, { empty = 'لسه مفيش رسايل.', perspective = 'business', me = null, activity = [] } = {}) {
    const list = messages || [];
    const acts = activity || [];
    if (!list.length && !acts.length) return `<p class="fa-chat-empty">${esc(empty)}</p>`;
    const bubble = (m) => {
      const mine = perspective === 'customer' ? m.direction === 'in' : m.direction === 'out';
      const who = m.authorName || (m.direction === 'in' ? 'العميل' : 'الشغل');
      const chan = m.channel === 'whatsapp' ? ' · واتساب' : m.channel === 'system' ? ' · رد تلقائي' : '';
      const tone = LINE_TONE[m.kind];
      const toneClass = tone ? ` fa-line-${tone}` : '';
      const reactions = m.reactions || [];
      const liked = me
        ? reactions.some((r) => r.role === me.role && (me.id == null || Number(r.actorId) === Number(me.id)))
        : false;
      const quote = m.replyTo
        ? `<p class="fa-quote">رد على ${esc(m.replyTo.author || 'رسالة')}: ${esc(m.replyTo.body)}</p>`
        : '';
      return `<div class="fa-bubble fa-bubble-${mine ? 'out' : 'in'}${toneClass}" data-msg="${Number(m.id)}">
        ${quote}
        <p class="fa-bubble-body">${esc(m.body)}</p>
        <p class="fa-bubble-meta">${esc(who)} · ${esc(fmtTime(m.at))}${esc(chan)}</p>
        <div class="fa-msg-actions">
          <button type="button" class="fa-react${liked ? ' is-on' : ''}" data-react="${Number(m.id)}" aria-pressed="${liked}">👍${reactions.length ? ' ' + reactions.length : ''}</button>
          <button type="button" class="fa-reply" data-reply="${Number(m.id)}">رد</button>
        </div>
      </div>`;
    };
    const actLine = (a) => `<div class="fa-act" data-act="${Number(a.id) || 0}">
      <span class="fa-act-name">${esc(a.adminName || 'أدمن')}</span> ${esc(a.label || '')}${a.detail ? ` · ${esc(a.detail)}` : ''} · ${esc(fmtTime(a.at))}
    </div>`;
    const items = list.map((m) => ({ at: Date.parse(m.at) || 0, rank: 1, html: bubble(m) }));
    acts.forEach((a) => items.push({ at: Date.parse(a.at) || 0, rank: 0, html: actLine(a) }));
    items.sort((x, y) => (x.at - y.at) || (x.rank - y.rank));
    return items.map((item) => item.html).join('');
  }

  // التفاعلات بتيجي مع كل استطلاع كخريطة كاملة، فبنطبّقها على الرسايل اللي عندنا
  // أصلاً (الرسالة القديمة ممكن حد يعمل عليها إعجاب بعدين). بترجع true لو فيه تغيير.
  function applyReactions(messages, reactions) {
    if (!Array.isArray(messages) || !Array.isArray(reactions)) return false;
    const byMessage = new Map();
    reactions.forEach((r) => {
      const key = Number(r.messageId);
      if (!byMessage.has(key)) byMessage.set(key, []);
      byMessage.get(key).push({ role: r.role, actorId: Number(r.actorId), emoji: r.emoji });
    });
    const sig = (list) => (list || []).map((x) => `${x.role}:${x.actorId}:${x.emoji}`).sort().join(',');
    let changed = false;
    messages.forEach((m) => {
      const next = byMessage.get(Number(m.id)) || [];
      if (sig(m.reactions) !== sig(next)) {
        m.reactions = next;
        changed = true;
      }
    });
    return changed;
  }

  // ضغطة على 👍 أو «رد» جوه الخيط (تفويض واحد بدل ما نربط كل رسالة لوحدها).
  function wireChatActions(box, { onReact, onReply } = {}) {
    if (!box) return;
    box.addEventListener('click', (event) => {
      const react = event.target.closest('[data-react]');
      if (react && onReact) { onReact(Number(react.dataset.react)); return; }
      const reply = event.target.closest('[data-reply]');
      if (reply && onReply) onReply(Number(reply.dataset.reply));
    });
  }

  // شريط «بترد على…» فوق خانة الكتابة.
  function makeReplier({ bar, input } = {}) {
    let current = null;
    function clear() {
      current = null;
      if (bar) { bar.hidden = true; bar.innerHTML = ''; }
    }
    function set(message) {
      current = message;
      if (bar) {
        bar.hidden = false;
        bar.innerHTML = `<span>بترد على ${esc(message.author || 'رسالة')}: ${esc(String(message.body || '').slice(0, 60))}</span>`
          + '<button type="button" data-cancel-reply>إلغاء</button>';
        const cancel = bar.querySelector('[data-cancel-reply]');
        if (cancel) cancel.addEventListener('click', clear);
      }
      if (input && input.focus) input.focus();
    }
    return { set, clear, current: () => current, id: () => (current ? Number(current.id) : null) };
  }

  // تحديث حيّ من غير refresh: بيسأل عن الرسايل الجديدة بس (مش الخيط كله).
  // بيقف خالص والتاب مش ظاهر، وبيبطّأ لو مفيش حركة، عشان ميزحمش السيرفر.
  // بيتابع المحادثة لوحدها. التاب المخفي بيفضل بيسأل بس على مهله (مش بيقف خالص)،
  // وأول ما يرجع ظاهر بيلحق فورًا ويقول اللي فاته.
  function liveMessages({ url, after = 0, onNew, onSync, onCatchup, activeMs = 3000, idleMs = 10000, hiddenMs = 20000 }) {
    let last = Number(after) || 0;
    let timer = null;
    let stopped = false;
    let quiet = 0;
    let missed = 0;
    const join = () => (url.includes('?') ? '&' : '?');
    function schedule(ms) { clearTimeout(timer); if (!stopped) timer = setTimeout(tick, ms); }
    async function tick() {
      if (stopped) return;
      const hidden = document.visibilityState === 'hidden';
      try {
        const data = await api(`${url}${join()}after=${last}`);
        const fresh = (data && data.messages) || [];
        if (onSync) onSync(data || {});
        if (fresh.length) {
          last = fresh[fresh.length - 1].id;
          quiet = 0;
          if (hidden) missed += fresh.length;
          if (onNew) onNew(fresh);
        } else { quiet += 1; }
      } catch (e) { quiet += 1; }
      // الصفحة الظاهرة تسأل كل ٣ ثواني على طول. التباطؤ بيرجع بس بعد دقيقة ونص
      // من غير أي حركة، والمخفي بيسأل على مهله لأن الإشعار بيصحّيه على طول.
      schedule(hidden ? hiddenMs : (quiet > 30 ? idleMs : activeMs));
    }
    function onVisible() {
      if (stopped || document.visibilityState !== 'visible') return;
      clearTimeout(timer);
      const caught = missed;
      missed = 0;
      if (caught && onCatchup) onCatchup(caught);
      tick();
    }
    // لما إشعار يوصّل للجهاز، الصفحة المفتوحة تسحب الجديد على طول.
    function onSwMessage(event) {
      if (stopped) return;
      if (!event.data || event.data.type !== 'push') return;
      clearTimeout(timer);
      tick();
    }
    document.addEventListener('visibilitychange', onVisible);
    if (navigator.serviceWorker && navigator.serviceWorker.addEventListener) {
      navigator.serviceWorker.addEventListener('message', onSwMessage);
    }
    tick();
    return {
      setLast(id) { const n = Number(id); if (n > last) last = n; },
      stop() {
        stopped = true;
        clearTimeout(timer);
        document.removeEventListener('visibilitychange', onVisible);
        if (navigator.serviceWorker && navigator.serviceWorker.removeEventListener) {
          navigator.serviceWorker.removeEventListener('message', onSwMessage);
        }
      },
    };
  }

  // ================= حضور الفني: أونلاين / أوفلاين =================
  // «أونلاين» يعني صفحته مفتوحة دلوقتي والإشعار هيوصله. ولو صفحته مفتوحة بس
  // الإشعارات مقفولة على موبايله، بنقولها صريحة بدل ما نعرضه أونلاين وهو مش هيرن.
  // ===== مؤشر الاتصال بالسيرفر: متصل / مش متصل =====
  let connTimer = null;
  function setConn(ok) {
    const chip = document.getElementById('conn-chip');
    const word = document.getElementById('conn-word');
    if (!chip || !word) return;
    chip.dataset.state = ok ? 'on' : 'off';
    word.textContent = ok ? 'متصل' : 'مش متصل';
    chip.title = ok ? 'متصل بالسيرفر' : 'مفيش اتصال بالسيرفر — شوف النت';
  }
  async function pingServer() {
    try {
      const res = await fetch('/healthz', { cache: 'no-store' });
      setConn(res.ok);
    } catch (e) { setConn(false); }
  }
  function startConnWatch() {
    if (!document.getElementById('conn-chip')) return;
    clearInterval(connTimer);
    pingServer();
    connTimer = setInterval(pingServer, 20000);
    window.addEventListener('online', pingServer);
    window.addEventListener('offline', () => setConn(false));
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startConnWatch);
  else startConnWatch();

  function presenceInfo(p) {
    const state = (p && p.state) || 'offline';
    const devices = Number((p && p.pushDevices) || 0);
    if (state === 'online') {
      return {
        cls: 'is-online', label: 'أونلاين',
        hint: 'صفحته مفتوحة دلوقتي، والإشعار هيوصله على موبايله.',
      };
    }
    if (state === 'ready') {
      return {
        cls: 'is-online', label: 'متاح',
        hint: 'التطبيق مقفول عنده دلوقتي، بس الإشعارات مسجلة على موبايله — هيرن عادي.',
      };
    }
    if (state === 'no_push') {
      return {
        cls: 'is-warn', label: 'أونلاين · بدون إشعارات',
        hint: 'صفحته مفتوحة، بس الإشعارات مقفولة على موبايله — مش هيرن.',
      };
    }
    const seenAt = p && p.lastSeenAt;
    const pushLine = devices > 0 ? 'والإشعارات متسجلة على موبايله' : 'ومفيش إشعارات على موبايله';
    // «قفل صفحته دلوقتي» أوضح من «آخر ظهور دلوقتي» لما يكون لسه قافلها.
    const head = !seenAt ? 'لسه مفتحش صفحته'
      : (Number(p.secondsAgo) <= 120 ? 'قفل صفحته دلوقتي' : `صفحته مقفولة، آخر ظهور ${timeAgo(seenAt)}`);
    return { cls: 'is-offline', label: 'أوفلاين', hint: `${head}، ${pushLine}.` };
  }

  function presenceHint(p) {
    return presenceInfo(p).hint;
  }

  // نقطة ملوّنة + الكلمة. الـid بيربط الشارة بالفني عشان تتحدّث في مكانها
  // من غير ما الصفحة كلها تترسم تاني.
  function presenceBadge(p, id) {
    const info = presenceInfo(p);
    const attr = id === undefined || id === null ? '' : ` data-presence="${esc(id)}"`;
    return `<span class="fa-presence ${info.cls}"${attr} title="${esc(info.hint)}">`
      + '<span class="fa-presence-dot" aria-hidden="true"></span>'
      + `<span class="fa-presence-word">${esc(info.label)}</span></span>`;
  }

  // تحديث الشارة والجملة اللي تحتها في مكانهم (القايمة أو كارت الفني).
  function paintPresence(id, p) {
    if (id === undefined || id === null) return;
    const info = presenceInfo(p);
    document.querySelectorAll(`[data-presence="${id}"]`).forEach((el) => {
      el.className = `fa-presence ${info.cls}`;
      el.title = info.hint;
      const word = el.querySelector('.fa-presence-word');
      if (word) word.textContent = info.label;
    });
    document.querySelectorAll(`[data-presence-hint="${id}"]`).forEach((el) => {
      el.textContent = info.hint;
    });
  }

  return {
    PROBLEM, PROBLEM_ORDER, STATUS, STATUS_ORDER,
    esc, fmtTime, timeAgo, api, toast,
    arm, play, stop, createRecorder,
    pushSupported, pushStatus, enablePush, disablePush, registerWorker, isIos, standalone,
    syncPush, pushTest, pushServerStatus, endpointTail, installAvailable, promptInstall,
    subscribeTicketPush, ticketPushStatus, ticketPushTest,
    chip, timeline, historyList, fmtFull, waLink, chatThread, liveMessages, wireChatActions, makeReplier, applyReactions,
    presenceInfo, presenceHint, presenceBadge, paintPresence,
  };
})();
