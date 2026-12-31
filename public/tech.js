'use strict';
(function () {
  const FA = window.FA;
  const { api, esc, fmtTime, PROBLEM, STATUS, chip, timeline, toast, chatThread, liveMessages } = FA;
  const $ = (id) => document.getElementById(id);
  let livePoll = null;
  let unreadTotal = null;

  function meOf() {
    const u = state.me && (state.me.user || state.me);
    return { role: 'tech', id: u && u.id ? Number(u.id) : null };
  }

  // كلام الإقفال على شاشة الفني: بيقول هل العميل اتبلغ على واتساب ولا لأ.
  function closeToast(notice) {
    if (notice && notice.ok) return 'البلاغ اتقفل، والعميل اتبلغ على واتساب.';
    if (notice && notice.reason === 'already_sent') return 'البلاغ اتقفل (العميل كان اتبلغ قبل كده).';
    if (notice && notice.reason === 'whatsapp_not_configured') return 'البلاغ اتقفل. الواتساب مش متوصل، فالعميل مبلغش.';
    return 'البلاغ اتقفل.';
  }

  const state = { me: null, tickets: [], filter: 'open', detail: null, ring: localStorage.getItem('fa-ring') !== 'off', seen: new Set(), seeded: false, timer: null, sound: 'alarm', impersonating: false, presence: null };
  const ring = () => FA.play(state.sound || 'alarm');

  // ===== رنة من الإدارة: موبايل الفني يرن زي مكالمة جاية =====
  // الإدارة بتدوس «رن» في البلاغ ← السيرفر بيسجل رنة (ticket_rings) وبيبعت إشعار
  // بنفس مسار الإشعارات. اللي بيحصل على الموبايل:
  // - التطبيق مفتوح: شاشة رنة + الصفارة في لوب لحد ما الفني يدوس «رد» أو «إغلاق».
  // - التطبيق مقفول: الإشعار نفسه بيظهر ويفضل على الشاشة، وأول ما الفني يفتحه
  //   بنسأل السيرفر عن أي رنة لسه مفتوحة ونكمّل بيها (الصفارة واللوب).
  const RING = { info: null, loop: null, vibe: null, expiry: null };

  function ringAlarmOnce() {
    try { return FA.play('alarm'); } catch (e) { return false; }
  }

  function ringLoopStop() {
    if (RING.loop) { clearTimeout(RING.loop); RING.loop = null; }
    if (RING.vibe) { clearTimeout(RING.vibe); RING.vibe = null; }
    try { if (navigator.vibrate) navigator.vibrate(0); } catch (e) { /* ignore */ }
    FA.stop();
  }

  function ringLoopStart() {
    ringLoopStop();
    const step = () => {
      if (!RING.info) return;
      ringAlarmOnce();
      // الصفارة نفسها حوالي ١٢ ثانية، فبنعيدها قبل ما تخلص عشان الرنة تفضل شغالة.
      RING.loop = setTimeout(step, 11000);
    };
    step();
    const buzz = () => {
      if (!RING.info) return;
      try { if (navigator.vibrate) navigator.vibrate([900, 500, 900, 500, 900]); } catch (e) { /* ignore */ }
      RING.vibe = setTimeout(buzz, 4200);
    };
    buzz();
  }

  function ringStop() {
    ringLoopStop();
    if (RING.expiry) { clearTimeout(RING.expiry); RING.expiry = null; }
    RING.info = null;
    const view = $('ring-view');
    if (view) view.hidden = true;
    document.body.classList.remove('fa-ring-on');
  }

  function ringShow(info) {
    if (!info) return;
    if (RING.info && Number(RING.info.id) === Number(info.id)) return;
    RING.info = info;
    $('ring-title').textContent = info.adminName ? `${info.adminName} بيدق عليك` : 'الإدارة بتدق عليك';
    // رنة من تاب «الفريق» مش مرتبطة ببلاغ: بنقولها صريحة بدل ما نعرض «بلاغ null».
    const hasTicket = Boolean(info.ticketNumber);
    $('ring-sub').textContent = hasTicket
      ? `بلاغ ${info.ticketNumber} · ${info.customerName}` + (info.problemLabel ? ` · ${info.problemLabel}` : '')
      : 'رنة من الإدارة، مش مرتبطة ببلاغ.';
    $('ring-hint').textContent = hasTicket
      ? 'دوس «رد» عشان تفتح البلاغ، والرنة بتقف لوحدها.'
      : 'دوس «رد» عشان تقفل الرنة.';
    $('ring-view').hidden = false;
    document.body.classList.add('fa-ring-on');
    // الصوت لازم لمسة الأول على الآيفون؛ اللمسة اللي جابت الفني هنا بتكفي في العادة.
    FA.arm();
    ringLoopStart();
    if (RING.expiry) clearTimeout(RING.expiry);
    const ringId = Number(info.id);
    const ms = Math.max(3000, new Date(info.expiresAt).getTime() - Date.now());
    RING.expiry = setTimeout(() => {
      // وقت الرنة خلص: السيرفر مش هيعتبرها مفتوحة تاني، فمنسيبش الصفارة شغالة للأبد.
      if (!RING.info || Number(RING.info.id) !== ringId) return;
      $('ring-hint').textContent = 'الرنة خلص وقتها. البلاغ لسه موجود في اللستة.';
      setTimeout(() => { if (RING.info && Number(RING.info.id) === ringId) ringStop(); }, 4000);
    }, ms);
  }

  // الرنة بتتقفل عند الفني والسيرفر يعرف، عشان لو فتح التطبيق تاني مترنش من جديد.
  function ringClose(action) {
    const info = RING.info;
    ringStop();
    if (info) api(`/api/tech/rings/${info.id}/${action}`, { method: 'POST' }).catch(() => {});
    return info;
  }

  $('ring-answer').addEventListener('click', () => {
    const info = ringClose('answer');
    if (info && info.ticketId) openTicket(info.ticketId);
  });
  $('ring-dismiss').addEventListener('click', () => { ringClose('dismiss'); });
  // أي لمسة على شاشة الرنة بتفتح الصوت لو المتصفح كان ممنّعه.
  $('ring-view').addEventListener('pointerdown', () => {
    if (!RING.info) return;
    FA.arm();
    ringLoopStart();
  }, { passive: true });

  async function checkPendingRing() {
    if ($('app-view').hidden) return;
    try {
      const data = await api('/api/tech/rings/pending');
      if (data && data.ring) ringShow(data.ring);
      else if (RING.info) ringStop();
    } catch (e) { /* الشبكة قطعت: منقفلش رنة شغالة بسببها */ }
  }

  async function boot() {
    $('ring-toggle').setAttribute('aria-pressed', String(state.ring));
    try {
      const me = await api('/api/auth/me');
      if (me.user && me.user.role === 'tech') { state.me = me.user; return enterApp(); }
    } catch (e) { /* ignore */ }
    $('login-view').hidden = false;
  }

  $('ring-toggle').addEventListener('click', () => {
    state.ring = !state.ring;
    localStorage.setItem('fa-ring', state.ring ? 'on' : 'off');
    $('ring-toggle').setAttribute('aria-pressed', String(state.ring));
    if (state.ring) { FA.arm(); ring(); } else FA.stop();
  });

  $('l-submit').addEventListener('click', login);
  $('l-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });

  async function login() {
    const btn = $('l-submit');
    $('l-error').hidden = true;
    btn.disabled = true;
    try {
      const res = await api('/api/auth/login', {
        method: 'POST', body: { role: 'tech', username: $('l-user').value.trim(), password: $('l-pass').value },
      });
      state.me = res;
      try { const me = await api('/api/auth/me'); if (me.user) state.me = me.user; } catch (e) { /* ignore */ }
      await enterApp();
    } catch (err) {
      $('l-error').textContent = err.status === 401 ? 'اسم المستخدم أو الباسورد غلط.' : 'حصلت مشكلة. جرب تاني.';
      $('l-error').hidden = false;
    } finally { btn.disabled = false; }
  }

  let pushNote = '';
  let pushTimer = null;

  function timeShort(iso) {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleString('ar-EG', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch (e) { return ''; }
  }

  function countdown(seconds) {
    const hint = $('push-hint');
    let left = seconds;
    hint.hidden = false;
    hint.textContent = `اقفل التطبيق دلوقتي — الإشعار هيوصل بعد ${left} ثانية.`;
    clearInterval(pushTimer);
    pushTimer = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(pushTimer);
        hint.textContent = 'لو الإشعار ماوصلش، شوف إعدادات الإشعارات والبطارية في الموبايل.';
        return;
      }
      hint.textContent = `اقفل التطبيق دلوقتي — الإشعار هيوصل بعد ${left} ثانية.`;
    }, 1000);
  }

  async function renderPush() {
    const card = $('push-card');
    const el = $('push-state');
    const btn = $('push-enable');
    const hint = $('push-hint');
    const detail = $('push-detail');
    const installWrap = $('push-install-wrap');
    card.hidden = false;
    if (FA.isIos() && !FA.standalone()) {
      btn.hidden = true;
      installWrap.hidden = true;
      el.textContent = 'عشان الإشعارات تشتغل على الآيفون، ضيف الصفحة للشاشة الرئيسية الأول.';
      hint.textContent = 'من سفاري: زر المشاركة ← «إضافة إلى الشاشة الرئيسية»، وبعدها افتحها من الأيقونة وشغّل الإشعارات.';
      hint.hidden = false;
      return;
    }
    if (!FA.pushSupported()) {
      btn.hidden = true;
      installWrap.hidden = true;
      hint.hidden = true;
      el.textContent = 'المتصفح ده مش بيدعم إشعارات الموبايل. افتح الصفحة من كروم.';
      return;
    }
    const st = await FA.pushStatus();
    btn.hidden = false;
    installWrap.hidden = !FA.installAvailable();
    if (st.state === 'on') {
      el.textContent = st.standalone
        ? 'الإشعارات شغالة والتطبيق مثبّت ✓ البلاغ الجديد هيوصلك حتى لو التطبيق مقفول.'
        : 'الإشعارات شغالة ✓ بس ثبّت التطبيق على الشاشة عشان الإشعار يوصل وهو مقفول.';
      btn.textContent = 'قفل الإشعارات';
      btn.dataset.mode = 'off';
    } else if (st.state === 'stale') {
      el.textContent = 'الاشتراك محتاج يتجدد. اضغط «شغّل إشعارات الموبايل» مرة.';
      btn.textContent = 'شغّل إشعارات الموبايل';
      btn.dataset.mode = 'on';
    } else if (st.state === 'blocked') {
      btn.hidden = true;
      el.textContent = 'الإشعارات مقفولة من المتصفح. دوس على علامة القفل جنب اللينك ← «الإشعارات» ← «السماح».';
    } else {
      el.textContent = 'شغّلها عشان البلاغ الجديد يوصلك بنغمة الموبايل زي أي إشعار عادي، والتطبيق مقفول.';
      btn.textContent = 'شغّل إشعارات الموبايل';
      btn.dataset.mode = 'on';
    }
    if (pushNote) {
      hint.textContent = pushNote;
      hint.hidden = false;
    } else {
      hint.hidden = true;
    }
    try {
      const s = await FA.pushServerStatus();
      const dev = (s.devices || [])[0];
      const last = (s.recent || [])[0];
      const bits = [];
      bits.push(dev
        ? (dev.lastOkAt ? `آخر إرسال قبلته خدمة الإشعارات: ${timeShort(dev.lastOkAt)}` : 'الجهاز مسجل، ولسه مفيش إرسال مقبول')
        : 'مفيش جهاز مسجل على السيرفر');
      if (last) {
        if (last.sent_count > 0) bits.push(`آخر إشعار اتبعت ${timeShort(last.sent_at || last.created_at)} ✓`);
        else if (last.sent_at) bits.push(`آخر إشعار فشل${last.last_error ? ` — ${last.last_error}` : ''}`);
      }
      detail.textContent = bits.join(' · ');
      detail.hidden = false;
    } catch (e) { detail.hidden = true; }
  }

  async function loadImpSettings() {
    try {
      const data = await api('/api/admin/technicians');
      const tech = (data.technicians || []).find((t) => Number(t.id) === Number(state.me.id));
      if (!tech) return;
      $('i-name').value = tech.name || '';
      $('i-phone').value = tech.phone || '';
      $('i-user').value = tech.username || '';
      $('imp-settings').hidden = false;
    } catch (e) { /* ignore */ }
  }

  $('i-save').addEventListener('click', async () => {
    const btn = $('i-save');
    btn.disabled = true;
    $('i-note').textContent = '';
    try {
      const body = { name: $('i-name').value.trim(), phone: $('i-phone').value.trim(), username: $('i-user').value.trim() };
      if ($('i-pass').value.trim()) body.password = $('i-pass').value.trim();
      await api(`/api/admin/technicians/${state.me.id}`, { method: 'PATCH', body });
      $('i-pass').value = '';
      $('me-name').textContent = body.name || state.me.name;
      $('imp-name').textContent = body.name || state.me.name;
      $('i-note').textContent = 'اتحفظ ✓';
      toast('إعدادات الفني اتحفظت.');
    } catch (err) {
      $('i-note').textContent = err.status === 409 ? 'اسم المستخدم ده مستخدم بالفعل.' : 'مش قادر أحفظ.';
    } finally { btn.disabled = false; }
  });

  $('imp-back').addEventListener('click', async () => {
    try {
      await api('/api/auth/back-to-admin', { method: 'POST' });
      location.href = '/admin';
    } catch (e) { toast('مش قادر أرجع للإدارة.'); }
  });

  $('push-enable').addEventListener('click', async () => {
    const btn = $('push-enable');
    btn.disabled = true;
    try {
      if (btn.dataset.mode === 'off') { await FA.disablePush(); toast('الإشعارات اتقفلت.'); }
      else { await FA.enablePush(); toast('الإشعارات شغالة.'); }
      await renderPush();
    } catch (err) {
      toast(err.message === 'permission_denied' ? 'لازم توافق على الإشعارات من المتصفح.' : 'مش قادر أشغّل الإشعارات.');
    } finally { btn.disabled = false; }
  });

  $('push-test').addEventListener('click', async () => {
    try {
      FA.arm();
      const res = await FA.pushTest(20);
      if (!res.devices) {
        pushNote = 'مفيش جهاز مسجل. اضغط «شغّل إشعارات الموبايل» الأول.';
        await renderPush();
        toast('مفيش جهاز مسجل للإشعارات.');
        return;
      }
      toast('هيوصل بعد ٢٠ ثانية — اقفل التطبيق دلوقتي.');
      countdown(20);
    } catch (e) {
      pushNote = 'مفيش جهاز مسجل للإشعارات.';
      await renderPush();
      toast('مفيش جهاز مسجل للإشعارات.');
    }
  });

  $('push-install').addEventListener('click', async () => {
    const ok = await FA.promptInstall();
    toast(ok ? 'التطبيق بيتثبّت…' : 'التثبيت ماحصلش. جرّب من قائمة المتصفح «إضافة إلى الشاشة الرئيسية».');
    await renderPush();
  });

  $('logout').addEventListener('click', async () => {
    presenceAway();
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    location.reload();
  });

  // ===== شات مباشر مع الإدارة (مش مربوط ببلاغ) =====
  function staffBubbles(messages) {
    if (!messages || !messages.length) return '<p class="fa-chat-empty">لسه مفيش رسايل. اكتب أول رسالة للإدارة.</p>';
    return messages.map((m) => `<div class="fa-bubble fa-bubble-${m.fromRole === 'tech' ? 'out' : 'in'}">
      <p class="fa-bubble-body">${esc(m.body)}</p>
      <p class="fa-bubble-meta">${esc(m.authorName || (m.fromRole === 'admin' ? 'الإدارة' : 'الفني'))} · ${esc(fmtTime(m.at))}</p>
    </div>`).join('');
  }

  async function loadStaffChat() {
    try {
      const data = await api('/api/tech/chat');
      const list = $('staff-chat-list');
      if (list) { list.innerHTML = staffBubbles(data.messages); list.scrollTop = list.scrollHeight; }
    } catch (e) { /* الشبكة قطعت: نحاول تاني بعدين */ }
  }

  async function sendStaffChat() {
    const input = $('staff-chat-input');
    const body = input.value.trim();
    if (!body) { toast('اكتب الرسالة الأول.'); return; }
    const btn = $('staff-chat-send');
    btn.disabled = true;
    try {
      await api('/api/tech/chat', { method: 'POST', body: { body } });
      input.value = '';
      await loadStaffChat();
      toast('وصلت للإدارة.');
    } catch (e) { toast('الرسالة مابعتتش. جرب تاني.'); }
    finally { btn.disabled = false; }
  }

  $('staff-chat-send').addEventListener('click', sendStaffChat);
  $('staff-chat-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) sendStaffChat();
  });

  // ===== الحضور: الإدارة بتشوف «أونلاين» طول ما الصفحة دي مفتوحة =====
  // نبضة كل نص دقيقة. الصفحة اللي في الخلفية المتصفح بيبطّأ مؤقتها لحد دقيقة
  // تقريبًا، فالسيرفر بيعتبره أونلاين لو آخر نبضة في آخر ٩٠ ثانية. وأول ما
  // الصفحة تقفل بنقوله على طول بدل ما نستنى النبضة تقدم.
  const PRESENCE_MS = 30000;
  let presenceTimer = null;

  async function presencePing() {
    try {
      const data = await api('/api/tech/presence', { method: 'POST', body: {} });
      state.presence = (data && data.presence) || null;
    } catch (e) { /* الشبكة قطعت — النبضة الجاية بتحاول تاني */ }
  }

  function presenceStart() {
    presenceStop();
    presencePing();
    presenceTimer = setInterval(presencePing, PRESENCE_MS);
  }

  function presenceStop() {
    if (presenceTimer) { clearInterval(presenceTimer); presenceTimer = null; }
  }

  function presenceAway() {
    presenceStop();
    // sendBeacon بيشتغل حتى لو الصفحة بتتقفل، وبياخد الكوكي معاه لأنه نفس الموقع.
    try { navigator.sendBeacon && navigator.sendBeacon('/api/tech/presence/away'); } catch (e) { /* ignore */ }
  }

  // الصفحة لما تروح للخلفية (أو المستخدم يلف على تاب تاني) مش معناها إنه خرج،
  // فمش بنعلّمه أوفلاين. الخروج الحقيقي هو «خروج» أو إن النبضات تقف أكتر من ٤ دقايق.
  window.addEventListener('pageshow', () => { presenceStart(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') presencePing();
  });

  async function enterApp() {
    $('login-view').hidden = true;
    $('app-view').hidden = false;
    $('me-name').textContent = state.me.name;
    try {
      const me = await api('/api/auth/me');
      if (me && me.techSound) state.sound = me.techSound;
      state.impersonating = !!(me && me.impersonating);
    } catch (e) { /* ignore */ }
    if (state.impersonating) { $('imp-banner').hidden = false; $('imp-name').textContent = state.me.name; await loadImpSettings(); }
    FA.registerWorker();
    presenceStart();
    FA.syncPush().then(() => renderPush()).catch(() => {});
    navigator.serviceWorker?.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'fa-push') {
        const payload = event.data.payload || {};
        if (payload.kind === 'test') {
          pushNote = 'الإشعار وصل والتطبيق كان مفتوح ✓ — جرّبه تاني والتطبيق مقفول.';
          renderPush().catch(() => {});
          toast('الإشعار وصل ✓');
        }
        if (state.ring && !payload.quiet) ring();
        loadTickets(true);
        // رنة من الإدارة: بنجيب تفاصيلها من السيرفر ونعرض شاشة الرنة.
        if (payload.kind === 'ticket_ring') checkPendingRing().catch(() => {});
      }
    });
    await renderPush();
    await loadTickets();
    await loadStaffChat();
    // رنة كانت مستنية والتطبيق كان مقفول؟ نكمّلها دلوقتي.
    await checkPendingRing();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        presencePing();
        checkPendingRing().catch(() => {});
      }
    });
    state.timer = setInterval(() => {
      checkPendingRing().catch(() => {});
      if (document.visibilityState === 'visible' && !$('tab-list').hidden) loadTickets(true).catch(() => {});
    }, 20000);
    const params = new URLSearchParams(location.search);
    const number = params.get('t');
    // جاي من إشعار الرنة: شاشة الرنة تظهر الأول، والبلاغ بيتفتح لما يدوس «رد».
    if (params.get('ring')) {
      await checkPendingRing();
      if (RING.info) return;
    }
    if (number) {
      const t = state.tickets.find((x) => String(x.number) === String(number));
      if (t) openTicket(t.id);
    }
  }

  async function loadTickets(silent) {
    const data = await api('/api/tech/tickets?status=all');
    state.tickets = data.tickets;
    renderList();
    detectNew(data.tickets);
  }

  function detectNew(tickets) {
    const totalUnread = tickets.reduce((sum, t) => sum + Number(t.unreadMessages || 0), 0);
    const moreMessages = unreadTotal !== null && totalUnread > unreadTotal;
    unreadTotal = totalUnread;
    if (!state.seeded) { tickets.forEach((t) => state.seen.add(t.number)); state.seeded = true; if (moreMessages && state.ring) ring(); return; }
    const fresh = tickets.filter((t) => !state.seen.has(t.number) && t.status !== 'fixed');
    tickets.forEach((t) => state.seen.add(t.number));
    if ((fresh.length || moreMessages) && state.ring) ring();
  }

  function renderList() {
    const open = state.tickets.filter((t) => t.status !== 'fixed');
    const done = state.tickets.filter((t) => t.status === 'fixed');
    const list = state.filter === 'done' ? done : open;
    $('list-title').textContent = state.filter === 'done' ? 'خلصتها' : 'شغال عليها';
    document.querySelectorAll('.fa-nav [data-tab]').forEach((btn) => {
      if (btn.dataset.tab === state.filter) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    const box = $('ticket-list');
    if (!list.length) {
      box.innerHTML = `<p class="fa-empty">${state.filter === 'done' ? 'لسه مفيش بلاغات مقفولة.' : 'مفيش بلاغات مفتوحة دلوقتي.'}</p>`;
      return;
    }
    box.innerHTML = `<div class="fa-list">${list.map((t) => `
      <button type="button" class="fa-item" data-id="${t.id}">
        <span class="fa-item-main">
          <span class="fa-item-title">بلاغ ${esc(t.number)} · ${esc(t.name)}</span>
          <span class="fa-item-meta">${esc(t.problemLabel)} · ${esc(fmtTime(t.createdAt))}</span>
        </span>
        ${chip(t.status)}
      </button>`).join('')}</div>`;
    box.querySelectorAll('[data-id]').forEach((btn) => btn.addEventListener('click', () => openTicket(Number(btn.dataset.id))));
  }

  document.querySelectorAll('.fa-nav [data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => { state.filter = btn.dataset.tab; renderList(); });
  });
  $('refresh').addEventListener('click', () => loadTickets().catch(() => toast('التحديث ماجاش.')));
  $('back-to-list').addEventListener('click', () => {
    $('tab-ticket').hidden = true;
    stopLive();
    $('tab-list').hidden = false;
    loadTickets(true).catch(() => {});
  });

  function stopLive() {
    if (livePoll) { livePoll.stop(); livePoll = null; }
  }

  // المحادثة بتتحدث لوحدها، وأي رسالة جديدة من العميل بترن عند الفني.
  function startLive(ticket) {
    stopLive();
    const lastOne = (ticket.messages || []).slice(-1)[0];
    livePoll = liveMessages({
      url: `/api/tech/tickets/${ticket.id}/messages`,
      after: lastOne ? lastOne.id : 0,
      onNew: (fresh) => {
        if (!state.detail || state.detail.id !== ticket.id) return;
        state.detail.messages = [...(state.detail.messages || []), ...fresh];
        const box = $('t-chat');
        if (box) box.innerHTML = chatThread(state.detail.messages, { empty: 'لسه مفيش رسايل على البلاغ ده.', me: meOf() });
        if (fresh.some((m) => m.direction === 'in')) {
          if (state.ring) ring();
          toast('رسالة جديدة من العميل.');
        }
      },
      onSync: (data) => {
        if (!state.detail || state.detail.id !== ticket.id) return;
        if (FA.applyReactions(state.detail.messages, data.reactions)) {
          const box = $('t-chat');
          if (box) box.innerHTML = chatThread(state.detail.messages, { empty: 'لسه مفيش رسايل على البلاغ ده.', me: meOf() });
        }
      },
      onCatchup: (n) => {
        if (!state.detail || state.detail.id !== ticket.id) return;
        toast(n === 1 ? 'وصلت رسالة وانت مش على الصفحة.' : `وصل ${n} رسايل وانت مش على الصفحة.`);
      },
    });
  }

  async function openTicket(id) {
    try {
      const data = await api(`/api/tech/tickets/${id}`);
      state.detail = data.ticket;
      // فتح البلاغ معناه «رد» على الرنة لو كانت شغالة عليه.
      if (RING.info && Number(RING.info.ticketId) === Number(id)) ringClose('answer');
      $('tab-list').hidden = true;
      $('tab-ticket').hidden = false;
      renderDetail(data.ticket);
      startLive(data.ticket);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      // الإدارة تعرف إن الفني فتح البلاغ (إشعار برنة + سطر في المحادثة).
      // السيرفر بيبعتها مرة واحدة بس لكل فني، فإعادة الفتح مش بترن تاني.
      api(`/api/tech/tickets/${id}/open`, { method: 'POST' }).catch(() => {});
    } catch (e) { toast('مش قادر أفتح البلاغ.'); }
  }

  document.addEventListener('click', async (ev) => {
    const hb = ev.target.closest && ev.target.closest('#t-history');
    if (!hb || !state.detail) return;
    const box = $('t-history-box');
    if (!box.hidden) { box.hidden = true; return; }
    hb.disabled = true;
    box.innerHTML = '<p class="fa-empty">بجيب…</p>';
    box.hidden = false;
    try {
      const data = await api(`/api/tech/customer/${encodeURIComponent(state.detail.phone)}`);
      const others = (data.tickets || []).filter((t) => String(t.number) !== String(state.detail.number));
      box.innerHTML = `<p class="fa-hint">إجمالي بلاغات الرقم ده: ${esc(data.count)}</p>` + (others.length
        ? `<div class="fa-list">${others.map((t) => `<div class="fa-item">
            <span class="fa-item-main">
              <span class="fa-item-title">بلاغ ${esc(t.number)} · ${esc(t.problemLabel)}</span>
              <span class="fa-item-meta">${esc(t.statusLabel)}</span>
              <span class="fa-item-meta">${esc(fmtTime(t.createdAt))}</span>
            </span></div>`).join('')}</div>`
        : '<p class="fa-empty">مفيش بلاغات تانية للرقم ده.</p>');
    } catch (e) { box.innerHTML = '<p class="fa-empty">مش قادر أجيب السجل.</p>'; }
    finally { hb.disabled = false; }
  });

  function renderDetail(ticket) {
    const statusButtons = [['working', 'بدأت الشغل'], ['fixed', 'قفلت العطل']].map(([key, label]) =>
      `<button type="button" class="fa-statusbtn" data-status="${key}" aria-pressed="${ticket.status === key}" ${ticket.status === key ? 'disabled' : ''}>${esc(label)}</button>`
    ).join('');

    $('ticket-detail').innerHTML = `
      <div class="fa-card fa-card-status is-${esc(ticket.status)}">
        <div class="fa-card-head">
          <div>
            <p class="fa-kicker">بلاغ رقم</p>
            <p class="fa-ticketno">${esc(ticket.number)}</p>
            <p class="fa-card-sub">${esc(ticket.name)} · ${esc(fmtTime(ticket.createdAt))}</p>
          </div>
          ${chip(ticket.status)}
        </div>
        <dl class="fa-facts">
          <div><dt>الموبايل</dt><dd><a href="tel:+${esc(ticket.phone)}">+${esc(ticket.phone)}</a></dd></div>
          <div><dt>رقم الخط أو الاشتراك</dt><dd>${esc(ticket.line || '—')}</dd></div>
          <div><dt>نوع العطل</dt><dd>${esc(ticket.problemLabel)}</dd></div>
          <div><dt>وقت البلاغ</dt><dd>${esc(fmtTime(ticket.createdAt))}</dd></div>
          ${ticket.visitAt ? `<div><dt>ميعاد الزيارة</dt><dd>${esc(fmtTime(ticket.visitAt))}</dd></div>` : ''}
        </dl>
        ${ticket.note ? `<p class="fa-quote">${esc(ticket.note)}</p>` : ''}
        <div class="fa-row">
          <a class="fa-btn fa-btn-sm" href="tel:+${esc(ticket.phone)}">اتصل بالعميل</a>
          <a class="fa-btn fa-btn-sm" href="${FA.waLink(ticket.phone)}" target="_blank" rel="noopener">واتساب</a>
        </div>
        <div class="fa-row" style="justify-content:space-between;align-items:center;margin-top:12px">
          <span class="fa-hint">العميل ده بلّغ قبل كده؟</span>
          <button type="button" class="fa-btn fa-btn-sm" data-variant="ghost" id="t-history">بلاغاته السابقة</button>
        </div>
        <div id="t-history-box" hidden></div>
      </div>

      <div class="fa-card">
        <p class="fa-label">الحالة</p>
        <div class="fa-statusbar" id="d-status">${statusButtons}</div>

        <p class="fa-label">محادثة البلاغ</p>
        <div class="fa-chat fa-chat--bounded" id="t-chat">${chatThread(ticket.messages, { empty: 'لسه مفيش رسايل على البلاغ ده.', me: meOf() })}</div>
        <div class="fa-reply-bar" id="t-reply-bar" hidden></div>
        <textarea class="fa-input" id="t-msg" rows="2" placeholder="اكتب رسالتك…"></textarea>
        <div class="fa-row">
          <button type="button" class="fa-btn fa-btn-sm" data-variant="primary" id="t-msg-send">إرسال للعميل</button>
          <button type="button" class="fa-btn fa-btn-sm" data-variant="ghost" id="t-msg-send-admin">إرسال للإدارة</button>
        </div>
        <p class="fa-hint">«للعميل» بتروح واتساب العميل، و«للإدارة» بتروح للمدير بس.</p>

        <p class="fa-label">ملاحظة (بتظهر للعميل في صفحة المتابعة)</p>
        <textarea class="fa-input" id="d-note" rows="2" placeholder="مثال: اتغير الراوتر، أو محتاج كابل جديد"></textarea>
        <div class="fa-row">
          <button type="button" class="fa-btn fa-btn-sm" id="d-note-add">ضيف الملاحظة</button>
        </div>

        <p class="fa-label">تسجيل صوتي</p>
        <div id="d-rec"></div>
      </div>

      <div class="fa-card">
        <button type="button" class="fa-btn fa-btn-sm" data-variant="ghost" id="t-log-toggle" aria-expanded="false">سجل البلاغ</button>
        <div id="t-log" hidden>${timeline(ticket.events, { audio: true })}</div>
      </div>`;

    $('d-status').querySelectorAll('[data-status]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const status = btn.dataset.status;
        if (status === 'fixed' && !window.confirm('أكيد قفلت العطل؟')) return;
        try {
          const data = await api(`/api/tech/tickets/${ticket.id}/status`, { method: 'POST', body: { status } });
          // رد الحالة مش فيه الرسايل، فبنحافظ على المحادثة اللي على الشاشة
          // (والسطر الجديد بتاع الحالة بيوصل مع الاستطلاع).
          const messages = (state.detail && state.detail.messages) || [];
          state.detail = data.ticket;
          state.detail.messages = messages;
          renderDetail(data.ticket);
          toast(status === 'fixed' ? closeToast(data.notice) : 'تمام، الحالة بقت جاري العمل.');
        } catch (e) { toast('مش قادر أغيّر الحالة.'); }
      });
    });

    const replier = FA.makeReplier({ bar: $('t-reply-bar'), input: $('t-msg') });
    async function reactTo(messageId) {
      try {
        const data = await api(`/api/tech/tickets/${ticket.id}/messages/${messageId}/react`, { method: 'POST', body: { emoji: '👍' } });
        state.detail.messages = data.messages;
        const chat = $('t-chat');
        if (chat) chat.innerHTML = chatThread(state.detail.messages, { empty: 'لسه مفيش رسايل على البلاغ ده.', me: meOf() });
      } catch (e) { toast('التفاعل ماحصلش. جرب تاني.'); }
    }
    FA.wireChatActions($('t-chat'), {
      onReact: (id) => reactTo(id),
      onReply: (id) => {
        const message = (state.detail.messages || []).find((m) => Number(m.id) === Number(id));
        if (message) replier.set({ id: Number(message.id), body: message.body, author: message.authorName });
      },
    });

    async function sendChat() {
      const box = $('t-msg');
      const body = box.value.trim();
      if (!body) { toast('اكتب الرد الأول.'); return; }
      const btn = $('t-msg-send');
      btn.disabled = true;
      try {
        const data = await api(`/api/tech/tickets/${ticket.id}/messages`, { method: 'POST', body: { body, replyToId: replier.id() } });
        state.detail.messages = data.messages;
        replier.clear();
        renderDetail(state.detail);
        // خلّي المؤقّت الحيّ يبدأ من آخر رسالة، عشان ردي ميتكررش.
        if (livePoll && data.messages && data.messages.length) livePoll.setLast(data.messages[data.messages.length - 1].id);
        toast(data.delivered
          ? 'الرد اتبعت على واتساب.'
          : (data.waError
            ? `الرد اتسجل على البلاغ، بس واتساب رفض الإرسال: ${String(data.waError).slice(0, 120)}`
            : (data.whatsapp ? 'الرد اتسجل، بس الإرسال على واتساب فشل.' : 'الرد اتسجل. العميل هيشوفه في صفحة متابعة البلاغ.')));
      } catch (e) { btn.disabled = false; toast('الرد ماحصلش. جرب تاني.'); }
    }

    $('t-msg-send').addEventListener('click', sendChat);
    $('t-msg').addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) sendChat();
    });

    async function sendToAdmin() {
      const box = $('t-msg');
      const body = box.value.trim();
      if (!body) { toast('اكتب الرسالة الأول.'); return; }
      const btn = $('t-msg-send-admin');
      btn.disabled = true;
      try {
        await api('/api/tech/chat', { method: 'POST', body: { body } });
        box.value = '';
        loadStaffChat();
        toast('وصلت للإدارة.');
      } catch (e) { toast('الرسالة مابعتتش. جرب تاني.'); }
      finally { btn.disabled = false; }
    }
    $('t-msg-send-admin').addEventListener('click', sendToAdmin);

    $('d-note-add').addEventListener('click', async () => {
      const body = $('d-note').value.trim();
      if (!body) { toast('اكتب الملاحظة الأول.'); return; }
      try {
        const data = await api(`/api/tech/tickets/${ticket.id}/note`, { method: 'POST', body: { body } });
        state.detail = data.ticket;
        renderDetail(data.ticket);
        toast('الملاحظة اتسجلت.');
      } catch (e) { toast('الملاحظة ماحفظتش.'); }
    });

    const logBtn = $('t-log-toggle');
    if (logBtn) {
      logBtn.addEventListener('click', () => {
        const box = $('t-log');
        const open = box.hidden;
        box.hidden = !open;
        logBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        logBtn.textContent = open ? 'سجل البلاغ (قفل)' : 'سجل البلاغ';
      });
    }

    FA.createRecorder($('d-rec'), {
      label: 'سجّل ملاحظة صوتية',
      onUpload: async (blob, durationMs) => {
        const data = await api(`/api/tech/tickets/${ticket.id}/audio`, {
          method: 'POST', raw: blob, contentType: blob.type || 'audio/webm',
          headers: { 'x-duration-ms': String(durationMs || 0) },
        });
        state.detail = data.ticket;
        renderDetail(data.ticket);
        toast('التسجيل اتحفظ.');
      },
    });
  }

  boot();
})();
