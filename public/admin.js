'use strict';
(function () {
  const FA = window.FA;
  const { api, esc, fmtTime, timeAgo, PROBLEM, PROBLEM_ORDER, STATUS, STATUS_ORDER, chip, timeline, historyList, toast, chatThread, liveMessages, presenceBadge, presenceHint } = FA;
  const $ = (id) => document.getElementById(id);

  function meOf() {
    const u = state.user && (state.user.user || state.user);
    return { role: 'admin', id: u && u.id ? Number(u.id) : null };
  }

  const state = {
    user: null, tickets: [], stats: null, filter: 'new', q: '', technicians: [],
    admins: [], activity: [], settings: null, detail: null, inbox: [], thread: null,
    areas: [], seen: new Set(), seeded: false, ring: localStorage.getItem('fa-ring') !== 'off',
    alertTicket: null, timer: null, live: null,
  };

  // قيمة اختيار «منطقة تانية» في قوايم المنطقة.
  const NEW_AREA = '__new';
  // اختيار العطل العام الشامل: بيغطي كل المناطق.
  const ALL_AREAS = 'كل المناطق';

  // ---------------- الدخول ----------------
  // الإشعارات اللي بترن جوه التطبيق وهو مفتوح.
  const ALARM_KINDS = { new_ticket: true, tech_opened: true, tech_working: true, tech_fixed: true, staff_message: true };

  async function boot() {
    setRing(state.ring, true);
    try {
      const me = await api('/api/auth/me');
      if (me.user && me.user.role === 'admin') { state.user = me.user; return enterApp(); }
    } catch (e) { /* ignore */ }
    $('login-view').hidden = false;
  }

  function setRing(on, silent) {
    state.ring = on;
    localStorage.setItem('fa-ring', on ? 'on' : 'off');
    $('ring-toggle').setAttribute('aria-pressed', String(on));
    if (on && !silent) FA.arm();
  }

  $('ring-toggle').addEventListener('click', () => {
    setRing(!state.ring);
    if (state.ring) { FA.play((state.settings && state.settings.sounds.owner) || 'alarm'); }
    else { FA.stop(); }
  });

  $('l-submit').addEventListener('click', login);
  $('l-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });

  async function login() {
    const btn = $('l-submit');
    $('l-error').hidden = true;
    btn.disabled = true;
    try {
      const res = await api('/api/auth/login', {
        method: 'POST',
        body: { role: 'admin', username: $('l-user').value.trim(), password: $('l-pass').value },
      });
      state.user = res;
      // رد الدخول مش فيه الـid، فبنجيبه من /auth/me عشان نعرف تفاعلنا على الرسايل.
      try { const me = await api('/api/auth/me'); if (me.user) state.user = me.user; } catch (e) { /* ignore */ }
      await enterApp();
    } catch (err) {
      $('l-error').textContent = err.status === 401 ? 'اسم المستخدم أو الباسورد غلط.' : 'حصلت مشكلة. جرب تاني.';
      $('l-error').hidden = false;
    } finally { btn.disabled = false; }
  }

  $('logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    location.reload();
  });

  // ---------------- المناطق ----------------
  // قايمة المناطق بتيجي من السيرفر: راوترات الجسر + المناطق القديمة.
  async function loadAreas() {
    try {
      const data = await api('/api/admin/areas');
      state.areas = Array.isArray(data.areas) ? data.areas : [];
    } catch (e) { /* القايمة بتفضل زي ما هي */ }
    renderMassAreas();
  }

  function areaNames() {
    return (state.areas || []).map((a) => a.name).filter(Boolean);
  }

  function renderMassAreas(keep) {
    const sel = $('mass-area-pick');
    if (!sel) return;
    const cur = String(keep != null ? keep : (sel.value || '')).trim();
    const opts = (state.areas || []).map((a) => {
      const extra = a.router && a.subscribers ? ` — ${a.subscribers} مشترك` : '';
      return `<option value="${esc(a.name)}">${esc(a.name + extra)}</option>`;
    }).join('');
    sel.innerHTML = `<option value="">اختار المنطقة…</option>`
      + `<option value="${ALL_AREAS}">${ALL_AREAS} — عطل شامل لكل المشتركين</option>`
      + opts
      + `<option value="${NEW_AREA}">منطقة تانية (اكتب اسمها)</option>`;
    if (cur) sel.value = cur;
  }

  // قيمة خانة المنطقة في تفاصيل البلاغ (قايمة + «منطقة تانية»).
  function areaOptionsHtml(selected) {
    const cur = String(selected || '').trim();
    const names = areaNames();
    if (cur && !names.some((n) => n.toLowerCase() === cur.toLowerCase())) names.unshift(cur);
    const opts = names.map((n) => `<option value="${esc(n)}"${n.toLowerCase() === cur.toLowerCase() ? ' selected' : ''}>${esc(n)}</option>`).join('');
    const none = cur ? '' : ' selected';
    return `<option value=""${none}>اختار المنطقة…</option>${opts}`
      + `<option value="${NEW_AREA}">منطقة تانية (اكتب اسمها)</option>`;
  }

  function pickedArea(pickId, newId) {
    const pick = ($(pickId) && $(pickId).value) || '';
    if (pick === NEW_AREA) return (($(newId) && $(newId).value) || '').trim();
    return String(pick).trim();
  }

  async function enterApp() {
    $('login-view').hidden = true;
    $('app-view').hidden = false;
    $('whoami').textContent = state.user ? state.user.name : '';
    FA.registerWorker();
    // كل فتح: نأكد للسيرفر إن اشتراك الجهاز ده لسه شغال (لو اتجدد، بيتحدّث).
    FA.syncPush().then(() => renderPushState()).catch(() => {});
    navigator.serviceWorker?.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'fa-push') {
        const payload = event.data.payload || {};
        if (payload.kind === 'test') {
          pushNote = 'الإشعار وصل والتطبيق كان مفتوح ✓ — جرّبه تاني والتطبيق مقفول.';
          renderPushState().catch(() => {});
          toast('الإشعار وصل ✓');
        }
        // البلاغ الجديد وحركة الفني على البلاغ (فتح/بدأ الشغل/قفل) بترن بنفس صوت الإدارة.
        if (ALARM_KINDS[payload.kind] && state.ring) FA.play((state.settings && state.settings.sounds.owner) || 'alarm');
        // لو البلاغ اللي وصلت حركته مفتوح عندك دلوقتي: الحالة ولونها بيتغيّروا على طول.
        const techStatus = { tech_working: 'working', tech_fixed: 'fixed' }[payload.kind];
        if (techStatus && payload.ticketId && state.detail && Number(state.detail.id) === Number(payload.ticketId)) {
          paintStatus(techStatus);
        }
        // سطر جديد في سجل البلاغ (فتح/بدأ/قفل) — يتحدّث في مكانه من غير ريفريش.
        if (payload.kind && payload.kind.indexOf('tech_') === 0
          && payload.ticketId && state.detail && Number(state.detail.id) === Number(payload.ticketId)) {
          refreshHistory();
        }
        loadTickets(true);
        loadInbox(true);
      }
    });
    await Promise.all([loadSettings(), loadAreas(), loadTickets(), loadTeam(), loadInbox(true)]);
    loadCalls();
    refreshPresence().catch(() => {});
    startPolling();
    openFromUrl();
  }

  function startPolling() {
    clearInterval(state.timer);
    state.timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      // الحضور (وعدد الأونلاين فوق) بيتحدّث دايمًا، مهما كانت التابة المفتوحة.
      refreshPresence().catch(() => {});
      loadCalls();
      // صفحة الفريق مفتوحة: الحضور بس اللي بيتغيّر في مكانه، من غير ما القايمة
      // تترسم تاني (عشان لو بتعدّل بيانات فني مش يتقفل النموذج تحت إيدك).
      if (!$('tab-team').hidden) return;
      if ($('tab-tickets').hidden) return;
      loadTickets(true).catch(() => {});
    }, 15000);

    // رسايل الواتساب بتظهر لوحدها زي الشات من غير ما تعمل تحديث.
    clearInterval(state.inboxTimer);
    state.inboxTimer = setInterval(() => {
      if (document.visibilityState !== 'visible' || !state.user) return;
      if (!$('tab-inbox').hidden) loadInbox(true).catch(() => {});
      if (!$('tab-thread').hidden) refreshThread().catch(() => {});
    }, 7000);
  }

  // رجوع للتاب بعد ما كان في الخلفية: نحدّث الحضور على طول بدل ما نستنى الدورة الجاية.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.user) refreshPresence().catch(() => {});
  });

  // أونلاين / أوفلاين الفريق + شريحة العدد اللي فوق: طلب واحد للاتنين عشان
  // الرقم والشارات ما يختلفوش أبدًا.
  async function refreshPresence() {
    const data = await api('/api/admin/presence');
    const map = (data && data.presence) || {};
    Object.keys(map).forEach((id) => FA.paintPresence(id, map[id]));
    paintOnlineChip(map);
  }

  function onlineTitle(online, noPush) {
    let text = online === 0 ? 'مفيش فني أونلاين دلوقتي'
      : online === 1 ? 'فني واحد أونلاين دلوقتي'
      : online === 2 ? 'فنيين اتنين أونلاين دلوقتي'
      : online <= 10 ? `${online} فنيين أونلاين دلوقتي`
      : `${online} فني أونلاين دلوقتي`;
    if (noPush === 1) text += '. وفيه فني صفحته مفتوحة بس الإشعارات مقفولة على موبايله، مش هيرن';
    else if (noPush > 1) text += `. وفيه ${noPush} فنيين صفحتهم مفتوحة بس الإشعارات مقفولة على موبايلهم، مش هيرن`;
    return `${text}. اضغط تشوف الفريق.`;
  }

  // الشريحة الزرقا فوق: كام فني أونلاين دلوقتي (صفحته مفتوحة والإشعار هيوصله).
  function paintOnlineChip(map) {
    const chip = $('online-chip');
    if (!chip) return;
    const rows = Object.keys(map || {}).map((id) => map[id]).filter(Boolean);
    // الأونلاين = أي فني صفحته مفتوحة دلوقتي، حتى لو الإشعارات مقفولة على موبايله.
    // دول بيتحسبوا في النقطة الصفرا اللي جنب الرقم، مش بره الرقم.
    const online = rows.filter((p) => p.online || p.state === 'online' || p.state === 'no_push').length;
    const noPush = rows.filter((p) => p.state === 'no_push').length;
    $('online-num').textContent = String(online);
    chip.setAttribute('data-empty', online ? '0' : '1');
    const warn = $('online-warn');
    if (warn) warn.hidden = !noPush;
    const title = onlineTitle(online, noPush);
    chip.title = title;
    chip.setAttribute('aria-label', title);
  }

  $('online-chip').addEventListener('click', () => {
    showTab('team');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  // ---------------- طلبات المكالمة ----------------
  async function loadCalls() {
    const card = $('calls-card');
    const box = $('calls-list');
    if (!card || !box) return;
    try {
      const data = await api('/api/admin/call-requests');
      const calls = data.calls || [];
      if (!calls.length) { card.hidden = true; return; }
      card.hidden = false;
      box.innerHTML = calls.map((c) => `
        <div class="fa-card">
          <div class="fa-card-head">
            <div>
              <p class="fa-card-title">${esc(c.name || 'عميل')}</p>
              <p class="fa-card-sub is-ltr">${esc(c.phone)}</p>
            </div>
            <span class="fa-chip">${esc(timeShort(c.at))}</span>
          </div>
          ${c.ticketNumber ? `<p class="fa-hint">بلاغ ${esc(c.ticketNumber)}</p>` : ''}
          ${c.note ? `<p class="fa-hint">${esc(c.note)}</p>` : ''}
          <div class="fa-row">
            <a class="fa-btn fa-btn-sm" data-variant="primary" href="tel:+${esc(c.phone)}" data-call-dial="${c.id}">اتصل بيه</a>
            <button type="button" class="fa-btn fa-btn-sm" data-call-done="${c.id}">اتكلمت معاه</button>
          </div>
        </div>`).join('');
      box.querySelectorAll('[data-call-done]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            await api(`/api/admin/call-requests/${btn.dataset.callDone}/called`, { method: 'POST' });
            await loadCalls();
          } catch (e) { toast('مش قادر أسجّل المكالمة.'); btn.disabled = false; }
        });
      });
    } catch (e) { /* مش مشكلة: الكارت هيفضل مخفي */ }
  }
  $('calls-refresh').addEventListener('click', () => loadCalls());

  // ---------------- البلاغات ----------------
  const FILTERS = [['new', 'جديد'], ['open', 'الشغّال'], ['dispatched', 'تم الإرسال للفني'], ['working', 'جاري العمل'], ['archive', 'الأرشيف'], ['all', 'الكل']];

  function renderFilters() {
    $('filters').innerHTML = FILTERS.map(([key, label]) =>
      `<button type="button" class="fa-filter" data-filter="${key}" aria-pressed="${state.filter === key}">${esc(label)}</button>`
    ).join('');
    $('filters').querySelectorAll('[data-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.filter = btn.dataset.filter;
        // اختيار حالة بيلغي البحث، عشان الفلتر يشتغل زي ما هو مكتوب.
        if (state.q) {
          state.q = '';
          $('ticket-search').value = '';
          $('search-note').hidden = true;
        }
        renderFilters();
        loadTickets();
      });
    });
  }

  function renderStats() {
    const s = state.stats || {};
    const items = [['new', 'جديد'], ['dispatched', 'متبعت'], ['working', 'جاري'], ['fixed', 'متصلح']];
    $('stats').innerHTML = items.map(([key, label]) =>
      `<div class="fa-stat"><span class="fa-stat-num">${esc(s[key] || 0)}</span><span class="fa-stat-label">${esc(label)}</span></div>`
    ).join('');
  }

  function renderList() {
    const box = $('ticket-list');
    if (!state.tickets.length) {
      box.innerHTML = state.q
        ? '<p class="fa-empty">مفيش بلاغ بالبحث ده. جرّب رقم البلاغ نفسه أو جزء من الاسم.</p>'
        : '<p class="fa-empty">مفيش بلاغات في الحالة دي.</p>';
      return;
    }
    box.innerHTML = `<div class="fa-list">${state.tickets.map((t) => `
      <button type="button" class="fa-item is-${esc(t.status)}" data-id="${t.id}">
        <span class="fa-item-main">
          <span class="fa-item-title">بلاغ ${esc(t.number)} · ${esc(t.name)}</span>
          <span class="fa-item-meta">${esc(t.problemLabel)} · ${esc(fmtTime(t.createdAt))}${t.technicianName ? ` · ${esc(t.technicianName)}` : ''}${t.source === 'whatsapp' ? ' · واتساب' : ''}${t.source === 'auto' ? ' · تلقائي' : ''}${t.status === 'fixed' && t.closedAt ? ` · اتقفل ${esc(fmtTime(t.closedAt))}` : ''}</span>
        </span>
        ${chip(t.status)}
      </button>`).join('')}</div>`;
    box.querySelectorAll('[data-id]').forEach((btn) => {
      btn.addEventListener('click', () => openTicket(Number(btn.dataset.id)));
    });
  }

  async function loadTickets(silent) {
    // وقت البحث بندوّر في كل الحالات، عشان بلاغ قديم مقفول يطلع بالرقم بتاعه.
    const status = state.q ? 'all' : state.filter;
    const qs = `status=${encodeURIComponent(status)}${state.q ? `&q=${encodeURIComponent(state.q)}` : ''}`;
    const data = await api(`/api/admin/tickets?${qs}`);
    state.tickets = data.tickets;
    state.stats = data.stats;
    renderFilters();
    renderStats();
    renderList();
    setInboxBadge(data.inboxUnread);
    detectNew(data.tickets);
    if (!silent) $('new-banner').hidden = true;
  }

  function detectNew(tickets) {
    if (!state.seeded) {
      tickets.forEach((t) => state.seen.add(t.number));
      state.seeded = true;
      return;
    }
    const fresh = tickets.filter((t) => !state.seen.has(t.number));
    tickets.forEach((t) => state.seen.add(t.number));
    if (!fresh.length) return;
    const newest = fresh[0];
    state.alertTicket = newest;
    $('new-banner-title').textContent = `وصل بلاغ جديد رقم ${newest.number} — ${newest.name}`;
    $('new-banner').hidden = false;
    if (state.ring) {
      const sound = (state.settings && state.settings.sounds.owner) || 'alarm';
      FA.play(sound);
    }
  }

  $('new-banner-open').addEventListener('click', () => {
    if (state.alertTicket) openTicket(state.alertTicket.id);
    FA.stop();
    $('new-banner').hidden = true;
  });
  $('new-banner-stop').addEventListener('click', () => { FA.stop(); $('new-banner').hidden = true; });
  $('refresh').addEventListener('click', () => loadTickets().catch(() => toast('التحديث ماجاش. جرب تاني.')));

  // البحث: برقم البلاغ أو الاسم أو الموبايل — والبلاغ القديم المقفول بيتفتح بسجله.
  let searchTimer = null;
  $('ticket-search').addEventListener('input', () => {
    const value = $('ticket-search').value.trim();
    $('search-note').hidden = !value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.q = value;
      loadTickets(true).catch(() => toast('البحث ماجاش. جرب تاني.'));
    }, 250);
  });
  // فتح عطل عام
  const massOpenBtn = $('mass-open');
  if (massOpenBtn) {
    massOpenBtn.addEventListener('click', () => {
      $('mass-form').hidden = !$('mass-form').hidden;
      if (!$('mass-form').hidden) {
        loadAreas().catch(() => {});
        $('mass-area-pick').focus();
      }
    });
  }
  const massCancelBtn = $('mass-cancel');
  if (massCancelBtn) massCancelBtn.addEventListener('click', () => { $('mass-form').hidden = true; });
  const massCreateBtn = $('mass-create');
  if (massCreateBtn) {
    massCreateBtn.addEventListener('click', async () => {
      const area = pickedArea('mass-area-pick', 'mass-area-new');
      if (!area) { toast('اختار المنطقة الأول.'); return; }
      massCreateBtn.disabled = true;
      try {
        const data = await api('/api/admin/mass-outage', {
          method: 'POST', body: { area, note: $('mass-note').value.trim() },
        });
        toast(`اتفتح عطل عام رقم ${data.ticket.number} في ${area}`);
        $('mass-form').hidden = true;
        $('mass-area-new').value = '';
        $('mass-area-new-wrap').hidden = true;
        $('mass-note').value = '';
        renderMassAreas('');
        await loadAreas();
        await loadTickets(true);
        openTicket(data.ticket.id);
      } catch (e) { toast('ماحصلش. جرب تاني.'); } finally { massCreateBtn.disabled = false; }
    });
  }

  // لما يختار «منطقة تانية» في أي قايمة منطقة، بنوريه خانة الكتابة.
  document.addEventListener('change', (ev) => {
    const id = ev.target && ev.target.id;
    if (id === 'mass-area-pick') {
      const wrap = $('mass-area-new-wrap');
      if (wrap) {
        wrap.hidden = ev.target.value !== NEW_AREA;
        if (!wrap.hidden) $('mass-area-new').focus();
      }
      return;
    }
    if (id === 'd-area') {
      const wrap = $('d-area-new-wrap');
      if (wrap) {
        wrap.hidden = ev.target.value !== NEW_AREA;
        if (!wrap.hidden) $('d-area-new').focus();
      }
    }
  });

  document.addEventListener('click', async (ev) => {
    const as = ev.target.closest && ev.target.closest('#d-area-save');
    if (as && state.detail) {
      as.disabled = true;
      try {
        const data = await api(`/api/admin/tickets/${state.detail.id}/area`, {
          method: 'POST', body: { area: pickedArea('d-area', 'd-area-new') },
        });
        state.detail = Object.assign({}, state.detail, data.ticket);
        renderDetail(data.ticket);
        toast(data.linkedTo ? `اتربط بالعطل العام رقم ${data.linkedTo}` : 'المنطقة اتحفظت ✅');
        loadTickets(true).catch(() => {});
        loadAreas().catch(() => {});
      } catch (e) { toast('الحفظ ماجاش. جرب تاني.'); as.disabled = false; }
      return;
    }
    const bc = ev.target.closest && ev.target.closest('#d-broadcast');
    if (bc && state.detail) {
      bc.disabled = true;
      const note = $('d-broadcast-note');
      try {
        const info = await api(`/api/admin/tickets/${state.detail.id}/broadcast`);
        if (!info.remaining) { toast('مفيش حد فاضل يتبعتله على البلاغ ده.'); bc.disabled = false; return; }
        const t = info.template || {};
        const lines = [];
        if (t.preview) lines.push(`النص اللي هيتبعت:\n«${t.preview}»\n`);
        else lines.push(`القالب: ${t.name} (${t.lang}) — النص مش متاح للتأكيد.\n`);
        lines.push(info.scope === 'area'
          ? `هيتبعت لـ ${info.remaining} من مشتركين «${info.zone}» (المسجلين ${info.total}).`
          : `هيتبعت لـ ${info.remaining} من ${info.total} مشترك عندهم رقم واتساب.`);
        if (info.sent) lines.push(`اتبعت قبل كده لـ ${info.sent}، مش هيتبعتلهم تاني.`);
        if (info.failed) lines.push(`فشلت قبل كده لـ ${info.failed}، وهيتم إعادة المحاولة ليهم.`);
        if (t.known && t.exists === false) lines.push('⚠️ القالب ده مش موجود على حساب واتساب.');
        else if (t.approved === false) lines.push(`⚠️ القالب حالته ${t.status || 'مش معروف'}، ولازم APPROVED.`);
        else if (!t.known) lines.push('⚠️ مش قادر أتأكد إن القالب معتمد من ميتا.');
        if (info.remaining > info.cap) lines.push(`هيتبعت ${info.cap} في المرة، وتدوس تاني تكمل الباقي.`);
        lines.push('متأكد؟');
        if (!confirm(lines.join('\n'))) { bc.disabled = false; return; }
        const out = await api(`/api/admin/tickets/${state.detail.id}/broadcast`, {
          method: 'POST', body: { confirm: true },
        });
        const summary = `اتبعت ${out.sent}${out.failed ? ` · فشل ${out.failed}` : ''}${out.remaining ? ` · فاضل ${out.remaining}` : ' · خلصت'}`;
        toast(out.message ? `${summary} — ${out.message}` : summary);
        if (note) note.textContent = summary;
        loadTickets(true).catch(() => {});
      } catch (e) {
        const msg = (e && e.message) || 'الإرسال ماحصلش.';
        toast(msg);
        if (note) note.textContent = msg;
      }
      bc.disabled = false;
      return;
    }
    const vs = ev.target.closest && ev.target.closest('#d-visit-save');
    if (vs && state.detail) {
      const val = $('d-visit').value;
      vs.disabled = true;
      try {
        const payload = val ? new Date(val).toISOString() : '';
        const data = await api(`/api/admin/tickets/${state.detail.id}/visit`, { method: 'POST', body: { visitAt: payload } });
        state.detail = Object.assign({}, state.detail, data.ticket);
        renderDetail(data.ticket);
        toast(val ? 'الميعاد اتحفظ ✅' : 'الميعاد اتشال.');
      } catch (e) { toast('الحفظ ماجاش. جرب تاني.'); vs.disabled = false; }
      return;
    }
    const hb = ev.target.closest && ev.target.closest('#d-history');
    if (hb && state.detail) {
      const box = $('d-history-box');
      if (!box.hidden) { box.hidden = true; return; }
      hb.disabled = true;
      box.innerHTML = '<p class="fa-empty">بجيب…</p>';
      box.hidden = false;
      try {
        const data = await api(`/api/admin/customer/${encodeURIComponent(state.detail.phone)}`);
        const others = (data.tickets || []).filter((t) => String(t.number) !== String(state.detail.number));
        box.innerHTML = `<p class="fa-hint">إجمالي بلاغات الرقم ده: ${esc(data.count)}</p>` + (others.length
          ? `<div class="fa-list">${others.map((t) => `<button type="button" class="fa-item" data-open-number="${esc(t.number)}">
              <span class="fa-item-main">
                <span class="fa-item-title">بلاغ ${esc(t.number)} · ${esc(t.problemLabel)}</span>
                <span class="fa-item-meta">${esc(t.statusLabel)}${t.technicianName ? ' · ' + esc(t.technicianName) : ''}</span>
                <span class="fa-item-meta">${esc(fmtTime(t.createdAt))}</span>
              </span></button>`).join('')}</div>`
          : '<p class="fa-empty">مفيش بلاغات تانية للرقم ده.</p>');
        box.querySelectorAll('[data-open-number]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const t = state.tickets.find((x) => String(x.number) === String(btn.dataset.openNumber));
            if (t) openTicket(t.id);
          });
        });
      } catch (e) { box.innerHTML = '<p class="fa-empty">مش قادر أجيب السجل.</p>'; }
      finally { hb.disabled = false; }
      return;
    }
    const btn = ev.target.closest && ev.target.closest('#d-delete');
    if (!btn) return;
    if (!state.detail) return;
    if (!confirm(`هيتمسح البلاغ رقم ${state.detail.number} نهائي. متأكد؟`)) return;
    btn.disabled = true;
    try {
      await api(`/api/admin/tickets/${state.detail.id}/delete`, { method: 'POST' });
      toast('البلاغ اتمسح ✅');
      $('tab-ticket').hidden = true;
      $('tab-tickets').hidden = false;
      state.detail = null;
      await loadTickets(true);
    } catch (e) { toast('المسح ماجاش. جرب تاني.'); btn.disabled = false; }
  });

  $('back-to-list').addEventListener('click', () => {
    FA.stop();
    stopLive();
    $('tab-ticket').hidden = true;
    $('tab-tickets').hidden = false;
    state.detail = null;
    loadTickets(true).catch(() => {});
  });

  async function openTicket(id) {
    try {
      const data = await api(`/api/admin/tickets/${id}`);
      state.detail = data.ticket;
      state.detail.activity = data.activity || [];
      $('tab-tickets').hidden = true;
      $('tab-inbox').hidden = true;
      $('tab-thread').hidden = true;
      $('tab-team').hidden = true;
      $('tab-settings').hidden = true;
      $('tab-ticket').hidden = false;
      renderDetail(data.ticket);
      startLive(data.ticket);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      toast('مش قادر أفتح البلاغ. جرب تاني.');
    }
  }

  function stopLive() {
    if (state.live) { state.live.stop(); state.live = null; }
  }

  // محادثة البلاغ بتتحدث لوحدها، وأي رسالة جديدة من العميل بترن.
  function startLive(ticket) {
    stopLive();
    const lastOne = (ticket.messages || []).slice(-1)[0];
    state.live = liveMessages({
      url: `/api/admin/tickets/${ticket.id}/messages`,
      after: lastOne ? lastOne.id : 0,
      onNew: (fresh) => {
        if (!state.detail || state.detail.id !== ticket.id) return;
        state.detail.messages = [...(state.detail.messages || []), ...fresh];
        paintChat();
        // حركة الفني بتيجي كرسالة في الخيط، وبتضيف سطر في السجل — فبنجيب السجل الجديد.
        if (fresh.some((m) => String(m.kind || '').indexOf('tech_') === 0)) refreshHistory();
        const inbound = fresh.filter((m) => m.direction === 'in');
        if (inbound.length) {
          if (state.ring) FA.play((state.settings && state.settings.sounds.owner) || 'alarm');
          toast(`رسالة جديدة من ${inbound[0].authorName || 'العميل'}`);
          loadTickets(true).catch(() => {});
        }
      },
      onSync: (data) => {
        if (!state.detail || state.detail.id !== ticket.id) return;
        let changed = false;
        // حركة الإدارة بتيجي مع كل استطلاع، فلو أدمن تاني اشتغل على البلاغ بتظهر على طول.
        if (Array.isArray(data.activity)) {
          const before = (state.detail.activity || []).map((a) => a.id).join(',');
          const after = data.activity.map((a) => a.id).join(',');
          if (before !== after) { state.detail.activity = data.activity; changed = true; }
        }
        if (FA.applyReactions(state.detail.messages, data.reactions)) changed = true;
        if (changed) paintChat();
        // الفني المسؤول: «أونلاين» و«أوفلاين» بيتغيّروا هنا من غير ريفريش.
        if (data.techPresence && state.detail.technician) {
          state.detail.technician.presence = data.techPresence;
          FA.paintPresence(state.detail.technician.id, data.techPresence);
        }
      },
      onCatchup: (n) => {
        if (!state.detail || state.detail.id !== ticket.id) return;
        toast(n === 1 ? 'وصلت رسالة وانت مش على الصفحة.' : `وصل ${n} رسايل وانت مش على الصفحة.`);
      },
    });
  }

  // سجل البلاغ بيتحدّث في مكانه لما حركة جديدة توصل (فتح/بدأ الشغل/قفل)
  // من غير ما الصفحة كلها تترسم تاني، عشان اللي بيكتب رد ميتلغيش كلامه.
  async function refreshHistory() {
    if (!state.detail) return;
    const id = state.detail.id;
    try {
      const data = await api(`/api/admin/tickets/${id}`);
      if (!state.detail || Number(state.detail.id) !== Number(id)) return;
      const statusChanged = state.detail.status !== data.ticket.status;
      state.detail.status = data.ticket.status;
      state.detail.events = data.ticket.events;
      state.detail.history = data.ticket.history || [];
      if (statusChanged) paintStatus(data.ticket.status);
      const box = $('d-history');
      if (box) box.innerHTML = historyList(state.detail.history);
      const hint = $('d-history-hint');
      if (hint) {
        hint.textContent = state.detail.status === 'fixed'
          ? 'البلاغ مقفول، والسجل محفوظ بتاريخه ووقته.'
          : 'كل حركة على البلاغ بتاريخها ووقتها، ومين عملها.';
      }
    } catch (e) { /* السجل هيتحدّث مع أول فتح للبلاغ */ }
  }

  // حركة الإدارة على البلاغ (مين فتح، مين بعت، مين رد) بتتعرض بين الرسايل.
  function chatActivity() {
    return (state.detail && state.detail.activity) || [];
  }

  function paintChat() {
    const box = $('d-chat');
    if (!box || !state.detail) return;
    box.innerHTML = chatThread(state.detail.messages, {
      empty: 'لسه مفيش رسايل على البلاغ ده.',
      me: meOf(),
      activity: chatActivity(),
    });
  }

  // بعد أي حركة على البلاغ بنحدّث التفاصيل من غير ما نضيّع سطر حركة الإدارة اللي معانا.
  function setDetail(ticket) {
    state.detail = { ...ticket, activity: chatActivity() };
    renderDetail(state.detail);
  }

  // لون الحالة في البلاغ المفتوح بيتغيّر أول ما حركة الفني توصل (من غير ريفريش).
  function paintStatus(status) {
    if (!state.detail || !status) return;
    state.detail.status = status;
    const card = $('d-head-card');
    if (card) card.className = `fa-card fa-card-status is-${status}`;
    const chipEl = card && card.querySelector('.fa-chip');
    if (chipEl) {
      chipEl.className = `fa-chip fa-chip-${status}`;
      chipEl.textContent = (STATUS[status] || {}).label || status;
    }
    const bar = $('d-status');
    if (bar) {
      bar.querySelectorAll('[data-status]').forEach((btn) => {
        const on = btn.dataset.status === status;
        btn.setAttribute('aria-pressed', String(on));
        btn.disabled = on;
      });
    }
  }

  // نص حالة الرنة اللي تحت زرار «رن»: لسه بيرن، رد، قفل، ولا خلص وقتها.
  function ringHint(ticket) {
    const r = ticket && ticket.ring;
    if (!r) return 'الرنة بتخلّي موبايل الفني يرن زي مكالمة جاية لحد ما يفتح البلاغ.';
    if (r.answeredAt) return `الفني رد على الرنة ${timeAgo(r.answeredAt)}.`;
    if (r.dismissedAt) return `الفني قفل الرنة ${timeAgo(r.dismissedAt)}.`;
    if (r.expired) return 'الرنة الأخيرة خلص وقتها من غير رد.';
    return 'بيرن دلوقتي — الفني لسه ماردّش.';
  }

  // رسالة واتساب للعميل لما البلاغ يتقفل: اتبعتت ولا لسه. لو ماخرجتش،
  // فيه زرار يبعتها دلوقتي (بعد ما الواتساب يتوصل، مثلًا).
  function closeNoticeReason(code) {
    if (!code) return '';
    if (code === 'whatsapp_not_configured') return 'الواتساب مش متوصل على السيرفر';
    return 'الإرسال فشل';
  }

  function closeNoticeRow(ticket) {
    if (!ticket || ticket.status !== 'fixed') return '';
    const notice = ticket.closeNotice || {};
    if (notice.sentAt) {
      return `<p class="fa-hint" id="d-close-notice">رسالة واتساب بالقفل اتبعتت للعميل ${esc(fmtTime(notice.sentAt))}.</p>`;
    }
    const why = closeNoticeReason(notice.error);
    return `<div class="fa-row" id="d-close-notice">
        <button type="button" class="fa-btn fa-btn-sm" id="d-close-send">ابعت رسالة القفل للعميل</button>
        <span class="fa-hint">الرسالة دي لسه ماتبعتتش${why ? ` (${esc(why)})` : ''}. بتقول للعميل إن العطل اتصلّح.</span>
      </div>`;
  }

  // كلام الإقفال على الشاشة: بيقول الحقيقة — رسالة الواتساب اتبعتت ولا لأ وليه.
  function closeToast(status, notice) {
    if (status !== 'fixed') return 'الحالة اتحدثت.';
    if (!notice) return 'البلاغ اتقفل.';
    if (notice.ok) return 'البلاغ اتقفل، واتبعتت رسالة واتساب للعميل.';
    if (notice.reason === 'already_sent') return 'البلاغ مقفول، والرسالة كانت اتبعتت للعميل قبل كده.';
    if (notice.reason === 'whatsapp_not_configured') return 'البلاغ اتقفل. الواتساب مش متوصل، فالعميل مبلغش.';
    if (notice.reason === 'disabled') return 'البلاغ اتقفل (رسالة الواتساب متقفولة من الإعدادات).';
    return 'البلاغ اتقفل، بس رسالة الواتساب مابعتتش.';
  }

  // رقم الفني محفوظ أرقام بس (20 + الرقم)، فبنعرضه وبنطلبه بالشكل الدولي.
  function phoneLabel(phone) {
    const d = String(phone || '').replace(/[^0-9]/g, '');
    return d.startsWith('20') && d.length >= 11 ? `+${d}` : d;
  }

  // تحويل وقت الميعاد لصيغة خانة التاريخ (بتوقيت القاهرة).
  function visitInputValue(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(d).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}`;
  }

  function phoneHref(phone) {
    const d = String(phone || '').replace(/[^0-9]/g, '');
    if (!d) return '';
    return `tel:${d.startsWith('20') && d.length >= 11 ? `+${d}` : d}`;
  }
  function renderDetail(ticket) {
    const activity = (state.detail && state.detail.activity) || ticket.activity || [];
    const techOptions = state.technicians.filter((t) => t.active)
      .map((t) => `<option value="${t.id}" ${ticket.technician && ticket.technician.id === t.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('');
    const problemOptions = PROBLEM_ORDER.map((key) =>
      `<option value="${key}" ${ticket.problem === key ? 'selected' : ''}>${esc(PROBLEM[key].label)}</option>`).join('');
    const statusButtons = ['working', 'fixed'].map((key) =>
      `<button type="button" class="fa-statusbtn" data-status="${key}" aria-pressed="${ticket.status === key}" ${ticket.status === key ? 'disabled' : ''}>${esc(STATUS[key].label)}</button>`).join('');

    $('ticket-detail').innerHTML = `
      <div class="fa-card">
        <div class="fa-row" style="justify-content:space-between;align-items:center">
          <p class="fa-label" style="margin:0">سجل العميل</p>
          <button type="button" class="fa-btn fa-btn-sm" data-variant="ghost" id="d-history">بلاغاته السابقة</button>
        </div>
        <div id="d-history-box" hidden></div>
      </div>
      <div class="fa-card fa-card-status is-${esc(ticket.status)}" id="d-head-card">
        <div class="fa-card-head">
          <div>
            <p class="fa-kicker">بلاغ رقم</p>
            <p class="fa-ticketno">${esc(ticket.number)}</p>
            <p class="fa-card-sub">${esc(ticket.name)} · ${esc(ticket.problemLabel)} · ${esc(fmtTime(ticket.createdAt))}</p>
          </div>
          ${chip(ticket.status)}
        </div>
        <dl class="fa-facts">
          <div><dt>الموبايل</dt><dd><a href="tel:+${esc(ticket.phone)}">+${esc(ticket.phone)}</a></dd></div>
          <div><dt>رقم الخط أو الاشتراك</dt><dd>${esc(ticket.line || '—')}</dd></div>
          <div><dt>المصدر</dt><dd>${ticket.source === 'whatsapp' ? 'واتساب' : ticket.source === 'web' ? 'صفحة العميل' : ticket.source === 'auto' ? 'تلقائي من الراوتر' : 'يدوي'}</dd></div>
          <div><dt>الفني</dt><dd>${ticket.technician ? esc(ticket.technician.name) : 'لسه متعينش'}</dd></div>
        </dl>
        ${ticket.note ? `<p class="fa-quote">${esc(ticket.note)}</p>` : ''}
        <div class="fa-row">
          <a class="fa-btn fa-btn-sm" href="tel:+${esc(ticket.phone)}">اتصل بالعميل</a>
          <a class="fa-btn fa-btn-sm" href="${FA.waLink(ticket.phone)}" target="_blank" rel="noopener">واتساب</a>
        </div>
      </div>

      <!-- ===== رنة الفني + الاتصال بيه ===== -->
      <div class="fa-card" id="d-tech-card">
        <p class="fa-label">الفني المسؤول</p>
        ${ticket.technician ? `
          <p class="fa-card-sub">${esc(ticket.technician.name)} ${presenceBadge(ticket.technician.presence, ticket.technician.id)}${ticket.technician.phone ? ` · <a class="is-ltr" href="${esc(phoneHref(ticket.technician.phone))}">${esc(phoneLabel(ticket.technician.phone))}</a>` : ''}</p>
          <p class="fa-hint" data-presence-hint="${ticket.technician.id}">${esc(presenceHint(ticket.technician.presence))}</p>
          <div class="fa-row">
            <button type="button" class="fa-btn fa-btn-sm" data-variant="primary" id="d-ring">رن للفني</button>
            ${ticket.technician.phone ? `<a class="fa-btn fa-btn-sm" href="${esc(phoneHref(ticket.technician.phone))}">اتصل بالفني</a>` : ''}
          </div>
          <p class="fa-hint" id="d-ring-hint">${esc(ringHint(ticket))}</p>`
          : '<p class="fa-hint">البلاغ لسه متبعتش لفني. ابعته لفني الأول عشان تقدر ترن عليه.</p>'}
      </div>

      <div class="fa-card">
        <p class="fa-label">محادثة البلاغ</p>
        <div class="fa-chat" id="d-chat">${chatThread(ticket.messages, { empty: 'لسه مفيش رسايل على البلاغ ده.', me: meOf(), activity })}</div>
        <div class="fa-reply-bar" id="d-reply-bar" hidden></div>
        <textarea class="fa-input" id="d-msg" rows="2" placeholder="اكتب رسالتك…"></textarea>
        <div class="fa-row">
          <button type="button" class="fa-btn fa-btn-sm" data-variant="primary" id="d-msg-send">إرسال للعميل</button>
          <button type="button" class="fa-btn fa-btn-sm" data-variant="ghost" id="d-msg-send-tech">إرسال للفني</button>
          <span class="fa-hint" id="d-msg-hint"></span>
        </div>
        <p class="fa-hint">«للعميل» بتروح واتساب العميل، و«للفني» بتروح شات الفني المسؤول عن البلاغ.</p>
      </div>

      <div class="fa-card">
        <p class="fa-label">نوع العطل</p>
        <select class="fa-select" id="d-problem">${problemOptions}</select>

        <p class="fa-label">إرسال لفني</p>
        <select class="fa-select" id="d-tech">
          <option value="">اختار الفني…</option>
          ${techOptions}
        </select>
        <div class="fa-row">
          <button type="button" class="fa-btn fa-btn-sm" data-variant="primary" id="d-assign">إرسال للفني</button>
          <span class="fa-hint">${ticket.technician ? `متبعت لـ ${esc(ticket.technician.name)}` : 'لسه متبعتش لحد'}</span>
        </div>

        <p class="fa-label">الحالة</p>
        <div class="fa-statusbar" id="d-status">${statusButtons}</div>
        ${closeNoticeRow(ticket)}

        <div class="fa-row" style="margin-top:16px">
          <button type="button" class="fa-btn fa-btn-sm" data-variant="danger" id="d-delete">امسح البلاغ</button>
          <span class="fa-hint">مسح نهائي — مش بيرجع.</span>
        </div>

        <p class="fa-label">المنطقة / البرج</p>
        <div class="fa-row">
          <select class="fa-select" id="d-area">${areaOptionsHtml(ticket.area)}</select>
          <button type="button" class="fa-btn fa-btn-sm" id="d-area-save">حفظ</button>
        </div>
        <div class="fa-field" id="d-area-new-wrap" hidden>
          <input class="fa-input" id="d-area-new" placeholder="اسم المنطقة أو البرج" autocomplete="off">
        </div>
        <p class="fa-hint">${ticket.massId ? 'البلاغ ده متربط بعطل عام مفتوح.' : 'لما تحدد المنطقة، أي عطل عام في نفس المنطقة هيتلزق بيه أوتوماتيك.'}</p>
        ${ticket.problem === 'mass' ? `
        <p class="fa-label">رسالة واتساب جماعية</p>
        <div class="fa-row">
          <button type="button" class="fa-btn fa-btn-sm" data-variant="primary" id="d-broadcast">إرسال لكل المشتركين</button>
        </div>
        <p class="fa-hint" id="d-broadcast-note">هيعرضلك عدد المستلمين والنص قبل أي إرسال. مفيش أي رسالة بتتبعت لوحدها.</p>` : ''}

        <p class="fa-label">ميعاد زيارة الفني</p>
        <div class="fa-row">
          <input class="fa-input" type="datetime-local" id="d-visit" value="${visitInputValue(ticket.visitAt)}">
          <button type="button" class="fa-btn fa-btn-sm" id="d-visit-save">حفظ الميعاد</button>
        </div>
        <p class="fa-hint">${ticket.visitAt
          ? `هيتبعت للعميل تذكير واتساب قبل الميعاد بساعة.${ticket.visitReminderAt ? ' (اتبعت تذكير)' : ''}`
          : 'لو حددت ميعاد، العميل هياخد رسالة تذكير قبلها بساعة.'}</p>

        <p class="fa-label">ملاحظة داخلية (مش بتظهر للعميل)</p>
        <textarea class="fa-input" id="d-note" rows="2" placeholder="مثال: العميل مش بيرد"></textarea>
        <div class="fa-row">
          <button type="button" class="fa-btn fa-btn-sm" id="d-note-add">ضيف الملاحظة</button>
        </div>

        <p class="fa-label">تسجيل صوتي (ملاحظة بصوتك)</p>
        <div id="d-rec"></div>
      </div>

      <div class="fa-card" id="d-history-card">
        <p class="fa-label">سجل البلاغ</p>
        <p class="fa-hint" id="d-history-hint">${ticket.status === 'fixed'
          ? 'البلاغ مقفول، والسجل محفوظ بتاريخه ووقته.'
          : 'كل حركة على البلاغ بتاريخها ووقتها، ومين عملها.'}</p>
        <div id="d-history">${Array.isArray(ticket.history) && ticket.history.length
          ? historyList(ticket.history)
          : (Array.isArray(ticket.history) ? historyList([]) : timeline(ticket.events, { audio: true }))}</div>
      </div>`;

    // رد باقتباس + تفاعل على أي رسالة في الخيط.
    const replier = FA.makeReplier({ bar: $('d-reply-bar'), input: $('d-msg') });
    async function reactTo(messageId) {
      try {
        const data = await api(`/api/admin/tickets/${ticket.id}/messages/${messageId}/react`, { method: 'POST', body: { emoji: '👍' } });
        state.detail.messages = data.messages;
        paintChat();
      } catch (e) { toast('التفاعل ماحصلش. جرب تاني.'); }
    }
    FA.wireChatActions($('d-chat'), {
      onReact: (id) => reactTo(id),
      onReply: (id) => {
        const message = (state.detail.messages || []).find((m) => Number(m.id) === Number(id));
        if (message) replier.set({ id: Number(message.id), body: message.body, author: message.authorName });
      },
    });

    async function sendReply() {
      const box = $('d-msg');
      const body = box.value.trim();
      if (!body) { toast('اكتب الرد الأول.'); return; }
      const btn = $('d-msg-send');
      btn.disabled = true;
      try {
        const data = await api(`/api/admin/tickets/${ticket.id}/messages`, { method: 'POST', body: { body, replyToId: replier.id() } });
        state.detail.messages = data.messages;
        replier.clear();
        renderDetail(state.detail);
        // خلّي المؤقّت الحيّ يبدأ من آخر رسالة، عشان ردّي ميرجعش يتكرر في الخيط.
        if (state.live && data.messages && data.messages.length) state.live.setLast(data.messages[data.messages.length - 1].id);
        toast(data.delivered
          ? 'الرد اتبعت على واتساب.'
          : (data.whatsapp ? 'الرد اتسجل، بس الإرسال على واتساب فشل.' : 'الرد اتسجل. العميل هيشوفه في صفحة متابعة البلاغ.'));
      } catch (e) {
        btn.disabled = false;
        toast('الرد ماحصلش. جرب تاني.');
      }
    }

    $('d-msg-send').addEventListener('click', sendReply);

    async function sendToTech() {
      const box = $('d-msg');
      const body = box.value.trim();
      if (!body) { toast('اكتب الرسالة الأول.'); return; }
      if (!ticket.technician || !ticket.technician.id) { toast('البلاغ لسه متبعتش لفني.'); return; }
      const btn = $('d-msg-send-tech');
      btn.disabled = true;
      try {
        await api(`/api/admin/technicians/${ticket.technician.id}/chat`, { method: 'POST', body: { body } });
        box.value = '';
        replier.clear();
        toast(`وصلت لـ${ticket.technician.name || 'الفني'}.`);
      } catch (e) { toast('الرسالة مابعتتش. جرب تاني.'); }
      finally { btn.disabled = false; }
    }
    $('d-msg-send-tech').addEventListener('click', sendToTech);
    $('d-msg').addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) sendReply();
    });

    $('d-problem').addEventListener('change', async (event) => {
      try {
        const data = await api(`/api/admin/tickets/${ticket.id}`, { method: 'PATCH', body: { problem: event.target.value } });
        setDetail(data.ticket);
        loadTickets(true).catch(() => {});
        toast('نوع العطل اتحدث.');
      } catch (e) { toast('مش قادر أحدّث نوع العطل.'); }
    });

    $('d-assign').addEventListener('click', async () => {
      const techId = $('d-tech').value;
      if (!techId) { toast('اختار الفني الأول.'); return; }
      try {
        const data = await api(`/api/admin/tickets/${ticket.id}/assign`, { method: 'POST', body: { technicianId: Number(techId) } });
        setDetail(data.ticket);
        loadTickets(true).catch(() => {});
        toast('البلاغ اتبعت للفني، والعميل هيتبلغ على الواتساب لو متظبط.');
      } catch (e) { toast('الإرسال ماحصلش. جرب تاني.'); }
    });

    // رن للفني: موبايله يرن زي مكالمة جاية لحد ما يفتح البلاغ أو يقفل الرنة.
    const ringBtn = $('d-ring');
    if (ringBtn) {
      ringBtn.addEventListener('click', async () => {
        ringBtn.disabled = true;
        try {
          const data = await api(`/api/admin/tickets/${ticket.id}/ring`, { method: 'POST' });
          const messages = (state.detail && state.detail.messages) || [];
          state.detail = data.ticket;
          if (!state.detail.messages || !state.detail.messages.length) state.detail.messages = messages;
          renderDetail(state.detail);
          loadTickets(true).catch(() => {});
          toast(`رنة رايحة لـ ${data.ring.technician} دلوقتي.`);
        } catch (e) {
          ringBtn.disabled = false;
          toast(e.status === 400 ? 'ابعت البلاغ لفني الأول.' : 'الرنة ماحصلتش. جرب تاني.');
        }
      });
    }

    $('d-status').querySelectorAll('[data-status]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const data = await api(`/api/admin/tickets/${ticket.id}/status`, { method: 'POST', body: { status: btn.dataset.status } });
          setDetail(data.ticket);
          // رسالة القفل بتتسجل في المحادثة، فالتفاصيل اللي رجعت فيها الرسالة الجديدة.
          // بنقول للمتابع الحيّ إنه شافها، عشان مايحطهاش تاني في الخيط.
          const sent = data.ticket.messages || [];
          if (state.live && sent.length) state.live.setLast(sent[sent.length - 1].id);
          loadTickets(true).catch(() => {});
          toast(closeToast(btn.dataset.status, data.notice));
        } catch (e) { toast('مش قادر أغيّر الحالة.'); }
      });
    });

    const closeSend = $('d-close-send');
    if (closeSend) {
      closeSend.addEventListener('click', async () => {
        closeSend.disabled = true;
        try {
          const data = await api(`/api/admin/tickets/${ticket.id}/close-notice`, { method: 'POST' });
          setDetail(data.ticket);
          toast('الرسالة اتبعتت للعميل على واتساب.');
        } catch (e) {
          closeSend.disabled = false;
          const code = e.data && e.data.error;
          toast(code === 'whatsapp_not_configured'
            ? 'الواتساب لسه مش متوصل على السيرفر، فالرسالة مابعتتش.'
            : code === 'already_sent' ? 'الرسالة كانت اتبعتت للعميل قبل كده.' : 'الرسالة مابعتتش. جرب تاني.');
        }
      });
    }

    $('d-note-add').addEventListener('click', async () => {
      const body = $('d-note').value.trim();
      if (!body) { toast('اكتب الملاحظة الأول.'); return; }
      try {
        const data = await api(`/api/admin/tickets/${ticket.id}/note`, { method: 'POST', body: { body } });
        setDetail(data.ticket);
      } catch (e) { toast('الملاحظة ماحفظتش.'); }
    });

    FA.createRecorder($('d-rec'), {
      label: 'سجّل تعليق صوتي',
      onUpload: async (blob, durationMs) => {
        const data = await api(`/api/admin/tickets/${ticket.id}/audio`, {
          method: 'POST', raw: blob, contentType: blob.type || 'audio/webm',
          headers: { 'x-duration-ms': String(durationMs || 0) },
        });
        setDetail(data.ticket);
        toast('التسجيل اتحفظ.');
      },
    });
  }

  // ---------------- رسايل تانية ----------------
  function setInboxBadge(n) {
    const badge = $('inbox-badge');
    const count = Number(n || 0);
    badge.textContent = String(count);
    badge.hidden = count === 0;
  }

  let lastInboxUnread = null;
  async function loadInbox(silent) {
    const data = await api('/api/admin/inbox');
    state.inbox = data.threads;
    setInboxBadge(data.unread);
    // رسالة واتساب جديدة والتطبيق مفتوح: نرن بنفس صوت تنبيه الإدارة.
    const unread = Number(data.unread || 0);
    if (lastInboxUnread !== null && unread > lastInboxUnread && state.ring) {
      const sound = (state.settings && state.settings.sounds && state.settings.sounds.owner) || 'alarm';
      FA.play(sound);
    }
    lastInboxUnread = unread;
    if (!$('tab-inbox').hidden || !silent) renderInbox();
  }

  function renderInbox() {
    const box = $('inbox-list');
    if (!state.inbox.length) {
      box.innerHTML = '<p class="fa-empty">مفيش رسايل تانية دلوقتي. كل رسالة واتساب بتوصل هنا لو مش عطل.</p>';
      return;
    }
    box.innerHTML = `<div class="fa-list">${state.inbox.map((t) => `
      <button type="button" class="fa-item" data-phone="${esc(t.phone)}">
        <span class="fa-item-main">
          <span class="fa-item-title">${esc(t.name || 'عميل واتساب')} ${t.unread ? `<span class="fa-chip fa-chip-new">${esc(t.unread)}</span>` : ''}</span>
          <span class="fa-item-meta">${esc(t.last_type === 'audio' ? 'رسالة صوتية' : (t.last_body || 'مرفق'))}</span>
          <span class="fa-item-meta">${esc(timeAgo(t.last_at))}</span>
        </span>
        <span class="fa-hint is-ltr">${/^[A-Za-z]{2}\./.test(t.phone) ? esc(t.phone) : '+' + esc(t.phone)}</span>
      </button>`).join('')}</div>`;
    box.querySelectorAll('[data-phone]').forEach((btn) => {
      btn.addEventListener('click', () => openThread(btn.dataset.phone));
    });
  }

  // تحديث المحادثة المفتوحة من غير ما نمسح اللي بيكتبه.
  async function refreshThread() {
    if (!state.thread || !state.thread.phone) return;
    const phone = state.thread.phone;
    const box = $('reply-text');
    const draft = box ? box.value : '';
    const data = await api(`/api/admin/inbox/${encodeURIComponent(phone)}`);
    if (!state.thread || state.thread.phone !== phone) return;
    const before = (state.thread.messages || []).length;
    const after = (data.messages || []).length;
    if (after === before) return;
    state.thread = data;
    renderThread();
    if (box) box.value = draft;
  }

  async function openThread(phone) {
    try {
      const data = await api(`/api/admin/inbox/${encodeURIComponent(phone)}`);
      state.thread = data;
      $('tab-tickets').hidden = true;
      $('tab-ticket').hidden = true;
      $('tab-inbox').hidden = true;
      $('tab-team').hidden = true;
      $('tab-settings').hidden = true;
      $('tab-thread').hidden = false;
      renderThread();
    } catch (e) { toast('مش قادر أفتح المحادثة.'); }
  }

  function renderThread() {
    const thread = state.thread;
    const name = (thread.messages.find((m) => m.direction === 'in' && m.name) || {}).name || 'عميل واتساب';
    $('thread-head').innerHTML = `<div class="fa-card">
      <div class="fa-card-head">
        <div><p class="fa-card-title">${esc(name)}</p><p class="fa-card-sub is-ltr">${/^[A-Za-z]{2}\./.test(thread.phone) ? esc(thread.phone) : '+' + esc(thread.phone)}</p></div>
        <a class="fa-btn fa-btn-sm" href="${FA.waLink(thread.phone)}" target="_blank" rel="noopener">واتساب</a>
      </div></div>`;

    $('thread-body').innerHTML = thread.messages.length ? thread.messages.map((m) => {
      const inbound = m.direction === 'in';
      const text = m.type === 'audio' ? 'رسالة صوتية' : (m.body || (m.type === 'image' ? 'صورة' : `مرفق ${m.type}`));
      const actions = inbound && m.status === 'new' ? `<div class="fa-row" style="margin-top:8px">
          <button type="button" class="fa-btn fa-btn-sm" data-variant="primary" data-convert="${m.id}">حوّلها لبلاغ</button>
          <button type="button" class="fa-btn fa-btn-sm" data-variant="ghost" data-ignore="${m.id}">شيلها</button>
        </div>` : '';
      const audio = m.attachment_id ? `<audio class="fa-player" controls preload="none" src="/api/audio/${m.attachment_id}"></audio>` : '';
      const ticks = inbound ? '' : (m.status === 'read'
        ? '<span class="fa-ticks is-read" title="اتقريت">✓✓</span>'
        : m.status === 'delivered' ? '<span class="fa-ticks" title="وصلت">✓✓</span>'
        : m.status === 'failed' ? '<span class="fa-ticks is-failed" title="مابعتتش">!</span>'
        : '<span class="fa-ticks" title="اتبعتت">✓</span>');
      return `<div class="fa-card" style="${inbound ? '' : 'background:var(--ds-mint)'}">
        <p class="fa-kicker">${inbound ? 'من العميل' : 'منك'} · ${esc(fmtTime(m.created_at))} ${ticks}${m.status === 'converted' ? ' · اتحولت لبلاغ' : ''}</p>
        <p class="fa-note fa-msg" style="color:var(--ds-ink)">${esc(text)}</p>${audio}${actions}
      </div>`;
    }).join('') : '<p class="fa-empty">مفيش رسايل في المحادثة دي.</p>';

    $('thread-body').querySelectorAll('[data-convert]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const res = await api(`/api/admin/inbox/${btn.dataset.convert}/ticket`, { method: 'POST' });
          toast(`اتعمل بلاغ رقم ${res.ticket.number}.`);
          await loadInbox(true);
          openTicket(res.ticket.id);
        } catch (e) { toast('التحويل ماحصلش. جرب تاني.'); btn.disabled = false; }
      });
    });
    $('thread-body').querySelectorAll('[data-ignore]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/admin/inbox/${btn.dataset.ignore}/ignore`, { method: 'POST' });
          await openThread(thread.phone);
          await loadInbox(true);
        } catch (e) { toast('مش قادر أشيلها.'); }
      });
    });

    $('reply-hint').textContent = state.settings && state.settings.__waConfigured === false
      ? 'الواتساب مش متظبط على السيرفر، فالرد مش هيتبعت.' : '';
  }

  $('reply-send').addEventListener('click', async () => {
    const body = $('reply-text').value.trim();
    if (!body) { toast('اكتب الرد الأول.'); return; }
    const btn = $('reply-send');
    btn.disabled = true;
    try {
      await api(`/api/admin/inbox/${encodeURIComponent(state.thread.phone)}/reply`, { method: 'POST', body: { body } });
      $('reply-text').value = '';
      toast('الرد اتبعت.');
      await openThread(state.thread.phone);
      await loadInbox(true);
    } catch (err) {
      toast(err.data && err.data.error === 'whatsapp_not_configured'
        ? 'الواتساب مش متظبط على السيرفر.' : 'الرد مابعتش. جرب تاني.');
    } finally { btn.disabled = false; }
  });

  $('back-to-inbox').addEventListener('click', () => {
    $('tab-thread').hidden = true;
    $('tab-inbox').hidden = false;
    renderInbox();
  });

  // ---------------- المايكروتك ----------------
  let routerData = null;
  let routerFilter = 'all';

  function routerStamp(iso) {
    if (!iso) return 'لسه مفيش اتصال';
    try {
      return new Date(iso).toLocaleString('ar-EG', { day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' });
    } catch (e) { return ''; }
  }

  function renderRouterFilters() {
    const box = $('router-filters');
    if (!box) return;
    const routers = (routerData && routerData.routers) || [];
    if (routers.length < 2) { box.innerHTML = ''; return; }
    const items = [{ name: 'all', label: 'الكل' }].concat(routers.map((r) => ({ name: r.name, label: `${r.name} (${r.online}/${r.total})` })));
    box.innerHTML = items.map((it) => `<button type="button" class="fa-filter" data-router-filter="${esc(it.name)}" aria-pressed="${routerFilter === it.name}">${esc(it.label)}</button>`).join('');
    box.querySelectorAll('[data-router-filter]').forEach((btn) => {
      btn.addEventListener('click', () => { routerFilter = btn.dataset.routerFilter; renderRouterFilters(); renderRouterList(); });
    });
  }

  function renderRouterList() {
    const box = $('router-list');
    if (!box) return;
    const q = String(($('router-search') && $('router-search').value) || '').trim().toLowerCase();
    const all = ((routerData && routerData.subscribers) || [])
      .filter((r) => routerFilter === 'all' || r.router === routerFilter);
    const rows = all.filter((r) => !q
      || String(r.name || '').toLowerCase().includes(q)
      || String(r.username || '').toLowerCase().includes(q)
      || String(r.phone || '').includes(q));
    if (!rows.length) {
      box.innerHTML = `<p class="fa-empty">${all.length ? 'مفيش مشترك بالبحث ده.' : 'لسه مفيش بيانات. لازم الجهاز اللي في المكتب يشتغل الأول.'}</p>`;
      return;
    }
    box.innerHTML = `<div class="fa-list">${rows.slice(0, 400).map((r) => `<div class="fa-item">
      <span class="fa-item-main">
        <span class="fa-item-title">${esc(r.name || r.username)}</span>
        <span class="fa-item-meta is-ltr">${esc(r.username)}${r.phone ? ' · ' + esc(r.phone) : ''}${r.profile ? ' · ' + esc(r.profile) : ''}</span>
        <span class="fa-item-meta">${esc(r.router || '')}</span>
        <span class="fa-item-meta">${r.online ? (r.uptime ? 'متصل من ' + esc(r.uptime) : 'متصل') : (r.lastSeen ? 'آخر ظهور ' + esc(routerStamp(r.lastSeen)) : 'مش متصل')}</span>
      </span>
      <span class="fa-chip" data-online="${r.online ? '1' : '0'}" style="${r.online ? 'background:#ddf3e3;color:#14612f' : 'background:#fbe6e4;color:#8f2318'}">${r.online ? 'متصل' : 'واقع'}</span>
    </div>`).join('')}</div>`;
  }

  function routerSilentLabel(minutes) {
    if (minutes == null) return 'لسه مابعتش';
    if (minutes < 1) return 'بيقرا دلوقتي';
    if (minutes < 60) return `ساكت من ${minutes} دقيقة`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return `ساكت من ${hours} ساعة${rest ? ` و${rest} دقيقة` : ''}`;
  }

  // حالة كل راوتر: شغال ولا ساكت، وآخر قراءة جت إمتى، وكام مشترك متصل.
  function renderRouterStatus() {
    const box = $('router-status');
    if (!box) return;
    const routers = (routerData && routerData.routers) || [];
    if (!routers.length) {
      box.innerHTML = '<p class="fa-empty">لسه مفيش راوتر ابعت بيانات.</p>';
      return;
    }
    const limit = (routerData && routerData.silentMinutes) || 5;
    box.innerHTML = `<div class="fa-list">${routers.map((r) => `
      <div class="fa-item">
        <span class="fa-item-main">
          <span class="fa-item-title">${esc(r.name)}</span>
          <span class="fa-item-meta">${r.silent ? esc(routerSilentLabel(r.sinceMinutes)) : (r.at ? 'آخر قراءة ' + esc(routerStamp(r.at)) : 'لسه مابعتش')}</span>
          <span class="fa-item-meta">${esc(String(r.online))} متصل من ${esc(String(r.total))} مشترك</span>
        </span>
        <span class="fa-chip" style="${r.silent ? 'background:#fbe6e4;color:#8f2318' : 'background:#ddf3e3;color:#14612f'}">${r.silent ? 'ساكت' : 'شغال'}</span>
      </div>`).join('')}</div>
      <p class="fa-hint">الراوتر اللي يبقى ساكت أكتر من ${esc(String(limit))} دقايق بيتفتحله عطل عام لوحده${(routerData && routerData.autoEnabled === false) ? ' — والكشف التلقائي مقفول دلوقتي من الإعدادات' : ''}.</p>`;
  }

  async function loadRouter() {
    const data = await api('/api/admin/router');
    routerData = data;
    const tokenEl = $('router-token');
    if (tokenEl) tokenEl.textContent = data.token || 'لسه مفيش كود — دوس «كود جديد».';
    const stats = $('router-stats');
    if (stats) {
      stats.innerHTML = [
        ['متصل دلوقتي', data.online || 0],
        ['إجمالي المشتركين', data.total || 0],
        ['آخر تحديث', data.sync && data.sync.at ? routerStamp(data.sync.at) : '—'],
      ].map(([label, value]) => `<div class="fa-stat"><span class="fa-stat-num">${esc(value)}</span><span class="fa-stat-label">${esc(label)}</span></div>`).join('');
    }
    const state = $('router-state');
    if (state) {
      const at = data.sync && data.sync.at ? new Date(data.sync.at).getTime() : 0;
      const fresh = at && (Date.now() - at) < 5 * 60 * 1000;
      state.textContent = !at
        ? 'الجهاز اللي في المكتب لسه مابعتش حاجة. لما يشتغل، هتشوف المشتركين هنا.'
        : (fresh ? 'الجهاز متصل وشغال.' : 'آخر تحديث قديم — اتأكد إن الجهاز اللي في المكتب شغال.');
    }
    renderRouterFilters();
    renderRouterList();
    renderRouterStatus();
  }

  const routerSearch = $('router-search');
  if (routerSearch) routerSearch.addEventListener('input', renderRouterList);
  const routerRefresh = $('router-refresh');
  if (routerRefresh) routerRefresh.addEventListener('click', () => {
    loadRouter().then(() => toast('اتحدّث.')).catch(() => toast('مش قادر أجيب البيانات.'));
  });
  const routerCopy = $('router-token-copy');
  if (routerCopy) routerCopy.addEventListener('click', async () => {
    const token = (routerData && routerData.token) || '';
    if (!token) { toast('مفيش كود بعد.'); return; }
    try { await navigator.clipboard.writeText(token); toast('الكود اتنسخ.'); }
    catch (e) { toast('انسخه باليد من فوق.'); }
  });
  const routerNew = $('router-token-new');
  if (routerNew) routerNew.addEventListener('click', async () => {
    if (!window.confirm('كود جديد؟ الجهاز اللي في المكتب هيقف لحد ما تحطله الكود الجديد.')) return;
    routerNew.disabled = true;
    try {
      await api('/api/admin/router/token', { method: 'POST' });
      await loadRouter();
      toast('بقى فيه كود جديد.');
    } catch (e) { toast('ماجاش. جرب تاني.'); }
    finally { routerNew.disabled = false; }
  });

  // ---------------- تقرير اليوم ----------------
  const AR_MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
  function monthLabel(ym) {
    const txt = String(ym || '');
    const month = Number(txt.slice(5, 7));
    if (!month) return 'الشهر ده';
    return `${AR_MONTHS[month - 1] || ''} ${txt.slice(0, 4)}`.trim();
  }

  function periodLabel(iso) {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleDateString('ar-EG', { day: 'numeric', month: 'long' });
    } catch (e) { return ''; }
  }

  async function loadReport() {
    const data = await api('/api/admin/report/today');
    const s = data.stats || {};
    $('report-stats').innerHTML = [
      ['جديد النهاردة', s.newToday || 0],
      ['اتقفل النهاردة', s.closedToday || 0],
      ['لسه مفتوح', s.openNow || 0],
      ['متوسط الإغلاق', s.avgTodayMin != null ? `${s.avgTodayMin} د` : '—'],
    ].map(([label, value]) => `<div class="fa-stat"><span class="fa-stat-num">${esc(value)}</span><span class="fa-stat-label">${esc(label)}</span></div>`).join('');

    const list = (rows, empty) => (rows.length
      ? `<div class="fa-list">${rows.join('')}</div>`
      : `<p class="fa-empty">${esc(empty)}</p>`);

    const newRows = (data.todayTickets || []).map((t) => `<div class="fa-item">
        <span class="fa-item-main">
          <span class="fa-item-title">بلاغ ${esc(t.number)} · ${esc(t.name)}</span>
          <span class="fa-item-meta">${esc(t.problemLabel)}${t.area ? ' · ' + esc(t.area) : ''}${t.technicianName ? ' · ' + esc(t.technicianName) : ''}</span>
          <span class="fa-item-meta">${esc(fmtTime(t.createdAt))}</span>
        </span>
        <span>${chip(t.status)}</span>
      </div>`);

    const closedRows = (data.closedToday || []).map((t) => `<div class="fa-item">
        <span class="fa-item-main">
          <span class="fa-item-title">بلاغ ${esc(t.number)} · ${esc(t.name)}</span>
          <span class="fa-item-meta">${t.technicianName ? esc(t.technicianName) : 'الإدارة'}</span>
        </span>
        <span class="fa-hint">${esc(fmtTime(t.closedAt))}</span>
      </div>`);

    const techRows = (data.techs || []).map((t) => `<div class="fa-item">
        <span class="fa-item-main">
          <span class="fa-item-title">${esc(t.name)}</span>
          <span class="fa-item-meta">قفل ${esc(t.closed_week || 0)} بلاغ في آخر أسبوع · متوسط ${t.avg_min != null ? esc(t.avg_min) + ' دقيقة' : '—'}</span>
        </span>
        <span class="fa-hint">${t.open_now ? esc(t.open_now) + ' مفتوح' : 'مفيش مفتوح'}</span>
      </div>`);

    const month = data.month || {};
    const monthRows = (month.techs || []).map((t) => `<div class="fa-item">
        <span class="fa-item-main">
          <span class="fa-item-title">${esc(t.name)}</span>
          <span class="fa-item-meta">استلم ${esc(t.gotMonth)} بلاغ · متوسط الإغلاق ${t.avgMinMonth != null ? esc(t.avgMinMonth) + ' دقيقة' : '—'}</span>
        </span>
        <span class="fa-month-num">${esc(t.closedMonth)}<span class="fa-month-unit">عطل</span></span>
      </div>`);

    const archiveRows = (data.archives || []).map((a) => {
      const perTech = (a.techs || []).filter((t) => t.closedMonth > 0)
        .map((t) => `${t.name} ${t.closedMonth}`).join(' · ');
      return `<div class="fa-item">
        <span class="fa-item-main">
          <span class="fa-item-title">من ${esc(periodLabel(a.startedAt))} لـ ${esc(periodLabel(a.endedAt))}</span>
          <span class="fa-item-meta">${perTech ? esc(perTech) : 'مفيش فنيين'}</span>
        </span>
        <span class="fa-month-num">${esc(a.closed)}<span class="fa-month-unit">عطل</span></span>
      </div>`;
    });

    $('report-body').innerHTML = `
      <div class="fa-section">
        <div class="fa-section-head"><h2>بلاغات النهاردة</h2></div>
        ${list(newRows, 'مفيش بلاغات النهاردة.')}
      </div>
      <div class="fa-section">
        <div class="fa-section-head"><h2>اتقفلت النهاردة</h2></div>
        ${list(closedRows, 'مفيش حاجة اتقفلت النهاردة.')}
      </div>
      <div class="fa-section">
        <div class="fa-section-head"><h2>حساب الشهر — ${esc(monthLabel(month.label))}</h2></div>
        <p class="fa-hint">${esc(month.closed || 0)} عطل اتقفل · ${esc(month.newTickets || 0)} بلاغ جديد${month.resetAt ? ` · العدّ من ${esc(periodLabel(month.startAt))}` : ''}.</p>
        ${list(monthRows, 'مفيش فنيين.')}
      </div>
      <div class="fa-section">
        <div class="fa-section-head"><h2>الفريق (آخر أسبوع)</h2></div>
        ${list(techRows, 'مفيش فنيين.')}
      </div>
      <div class="fa-section">
        <div class="fa-section-head"><h2>أرشيف الحساب</h2></div>
        ${list(archiveRows, 'لسه مفيش فترة اتقفلت. لما تصفّر العدادات، الحساب القديم بيتحفظ هنا.')}
      </div>`;
  }

  const reportResetBtn = $('report-reset');
  if (reportResetBtn) {
    reportResetBtn.addEventListener('click', async () => {
      if (!window.confirm('تصفير العدادات؟ الحساب الحالي هيتحفظ في الأرشيف، والعدّ الجديد يبدأ من دلوقتي.')) return;
      reportResetBtn.disabled = true;
      try {
        await api('/api/admin/report/reset', { method: 'POST' });
        await loadReport();
        toast('اتصفّرت، والحساب القديم اتحفظ في الأرشيف.');
      } catch (e) { toast('التصفير ماجاش. جرب تاني.'); }
      finally { reportResetBtn.disabled = false; }
    });
  }

  const reportRefreshBtn = $('report-refresh');
  if (reportRefreshBtn) {
    reportRefreshBtn.addEventListener('click', () => {
      loadReport().then(() => toast('التقرير اتحدّث.')).catch(() => toast('مش قادر أجيب التقرير.'));
    });
  }

  // ---------------- الفريق ----------------
  async function loadTeam() {
    const data = await api('/api/admin/technicians');
    state.technicians = data.technicians;
    // نفس شريحة العدد فوق بتتحدّث من هنا كمان: الفنيين المفعّلين بس (زي
    // /admin/presence بالظبط)، عشان الرقم ما يختلفش عن الشارات.
    const map = {};
    (data.technicians || []).forEach((t) => { if (t.active) map[t.id] = t.presence; });
    paintOnlineChip(map);
    renderTeam();
  }

  function renderTeam() {
    const box = $('team-list');
    if (!state.technicians.length) {
      box.innerHTML = '<p class="fa-empty">لسه مفيش فنيين. ضيف أول واحد من تحت.</p>';
      return;
    }
    box.innerHTML = state.technicians.map((t) => `
      <div class="fa-card">
        <div class="fa-card-head">
          <div>
            <p class="fa-card-title">${esc(t.name)} ${presenceBadge(t.presence, t.id)}</p>
            <p class="fa-card-sub is-ltr">${esc(t.username)} · ${esc(t.phone || '')}</p>
          </div>
          <button type="button" class="fa-switch" data-active="${t.id}" aria-pressed="${t.active}" title="مفعّل؟">
            <span class="fa-switch-knob"></span>
          </button>
        </div>
        <p class="fa-hint" data-presence-hint="${t.id}">${esc(presenceHint(t.presence))}</p>
        <p class="fa-hint">شغال على ${esc(t.open_tickets)} بلاغ مفتوح</p>
        <div class="fa-row">
          <button type="button" class="fa-btn fa-btn-sm" data-variant="primary" data-ring="${t.id}">رن للفني</button>
          <button type="button" class="fa-btn fa-btn-sm" data-chat="${t.id}">شات</button>
          ${t.phone ? `<a class="fa-btn fa-btn-sm" href="tel:${esc(t.phone)}">اتصل بالفني</a>` : ''}
          <button type="button" class="fa-btn fa-btn-sm" data-enter="${t.id}">دخول كفني</button>
          <button type="button" class="fa-btn fa-btn-sm" data-edit="${t.id}">تعديل</button>
          <button type="button" class="fa-btn fa-btn-sm" data-reset="${t.id}">باسورد جديد</button>
        </div>
        <div data-chatbox="${t.id}" hidden>
          <p class="fa-label">شات مع ${esc(t.name)}</p>
          <div class="fa-chat" data-chatlist="${t.id}"><p class="fa-chat-empty">بيحمّل…</p></div>
          <textarea class="fa-input" rows="2" data-chatinput="${t.id}" placeholder="اكتب رسالة للفني…"></textarea>
          <div class="fa-row">
            <button type="button" class="fa-btn fa-btn-sm" data-variant="primary" data-chatsend="${t.id}">إرسال للفني</button>
          </div>
          <p class="fa-label">آخر ردوده على العملاء</p>
          <div class="fa-list" data-chatactivity="${t.id}"><p class="fa-empty">لسه مفيش ردود.</p></div>
        </div>
        <div data-editbox="${t.id}" hidden>
          <div class="fa-field">
            <label class="fa-label">الاسم</label>
            <input class="fa-input" data-e-name="${t.id}" value="${esc(t.name)}">
          </div>
          <div class="fa-field">
            <label class="fa-label">رقم الموبايل</label>
            <input class="fa-input is-ltr" type="tel" inputmode="tel" data-e-phone="${t.id}" value="${esc(t.phone || '')}">
          </div>
          <div class="fa-field">
            <label class="fa-label">اسم المستخدم</label>
            <input class="fa-input is-ltr" data-e-user="${t.id}" value="${esc(t.username)}">
          </div>
          <div class="fa-field">
            <label class="fa-label">باسورد جديد (سيبه فاضي لو مش عايز تغيّره)</label>
            <input class="fa-input is-ltr" type="text" data-e-pass="${t.id}">
          </div>
          <div class="fa-stack">
            <button type="button" class="fa-btn fa-btn-sm" data-variant="primary" data-e-save="${t.id}">حفظ التعديل</button>
          </div>
        </div>
      </div>`).join('');

    box.querySelectorAll('[data-active]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const tech = state.technicians.find((t) => String(t.id) === btn.dataset.active);
        try {
          await api(`/api/admin/technicians/${tech.id}`, { method: 'PATCH', body: { active: !tech.active } });
          await loadTeam();
          toast(tech.active ? 'الفني اتوقف.' : 'الفني اتفعّل.');
        } catch (e) { toast('مش قادر أغيّر حالة الفني.'); }
      });
    });
    box.querySelectorAll('[data-enter]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const tech = state.technicians.find((t) => String(t.id) === btn.dataset.enter);
        btn.disabled = true;
        try {
          await api(`/api/admin/technicians/${tech.id}/enter`, { method: 'POST' });
          location.href = '/tech';
        } catch (e) {
          toast('مش قادر أدخل صفحة الفني.');
          btn.disabled = false;
        }
      });
    });
    // رنة من تاب الفريق: نفس رنة البلاغ، بس من غير بلاغ.
    box.querySelectorAll('[data-ring]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const tech = state.technicians.find((t) => String(t.id) === btn.dataset.ring);
        btn.disabled = true;
        try {
          await api(`/api/admin/technicians/${tech.id}/ring`, { method: 'POST' });
          toast(`بيرن على ${tech.name} دلوقتي.`);
        } catch (e) {
          toast(e.status === 400 ? 'الفني متوقف، مش هيرن.' : 'مش قادر أرن على الفني.');
        } finally { btn.disabled = false; }
      });
    });
    // شات مباشر مع الفني + آخر ردوده على العملاء (متابعة أسلوبه).
    const staffBubbles = (messages, meRole) => {
      if (!messages || !messages.length) return '<p class="fa-chat-empty">لسه مفيش رسايل. اكتب أول رسالة.</p>';
      return messages.map((m) => `<div class="fa-bubble fa-bubble-${m.fromRole === meRole ? 'out' : 'in'}">
        <p class="fa-bubble-body">${esc(m.body)}</p>
        <p class="fa-bubble-meta">${esc(m.authorName || (m.fromRole === 'admin' ? 'الإدارة' : 'الفني'))} · ${esc(fmtTime(m.at))}</p>
      </div>`).join('');
    };
    async function loadStaffChat(id) {
      const list = box.querySelector(`[data-chatlist="${id}"]`);
      const act = box.querySelector(`[data-chatactivity="${id}"]`);
      try {
        const data = await api(`/api/admin/technicians/${id}/chat`);
        if (list) list.innerHTML = staffBubbles(data.messages, 'admin');
        if (act) {
          act.innerHTML = (data.activity || []).length
            ? data.activity.map((a) => `<div class="fa-row" style="justify-content:space-between">
                <span class="fa-hint">بلاغ ${esc(a.ticketNumber)}</span>
                <span class="fa-hint">${esc(fmtTime(a.at))}</span>
              </div><p class="fa-hint">${esc(a.body)}</p>`).join('')
            : '<p class="fa-empty">لسه مفيش ردود على العملاء.</p>';
        }
        if (list) list.scrollTop = list.scrollHeight;
      } catch (e) {
        if (list) list.innerHTML = '<p class="fa-chat-empty">مش قادر أجيب الشات.</p>';
      }
    }
    box.querySelectorAll('[data-chat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const panel = box.querySelector(`[data-chatbox="${btn.dataset.chat}"]`);
        if (!panel) return;
        panel.hidden = !panel.hidden;
        if (!panel.hidden) loadStaffChat(btn.dataset.chat);
      });
    });
    box.querySelectorAll('[data-chatsend]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.chatsend;
        const input = box.querySelector(`[data-chatinput="${id}"]`);
        const body = input.value.trim();
        if (!body) { toast('اكتب الرسالة الأول.'); return; }
        btn.disabled = true;
        try {
          await api(`/api/admin/technicians/${id}/chat`, { method: 'POST', body: { body } });
          input.value = '';
          await loadStaffChat(id);
        } catch (e) { toast('الرسالة مابعتتش. جرب تاني.'); }
        finally { btn.disabled = false; }
      });
    });
    box.querySelectorAll('[data-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const panel = box.querySelector(`[data-editbox="${btn.dataset.edit}"]`);
        if (panel) panel.hidden = !panel.hidden;
      });
    });
    box.querySelectorAll('[data-e-save]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.eSave;
        const q = (attr) => box.querySelector(`[${attr}="${id}"]`);
        btn.disabled = true;
        try {
          const body = {
            name: q('data-e-name').value.trim(),
            phone: q('data-e-phone').value.trim(),
            username: q('data-e-user').value.trim(),
          };
          const pass = q('data-e-pass').value.trim();
          if (pass) body.password = pass;
          await api(`/api/admin/technicians/${id}`, { method: 'PATCH', body });
          await loadTeam();
          toast('بيانات الفني اتحفظت.');
        } catch (e) {
          toast(e.status === 409 ? 'اسم المستخدم ده مستخدم بالفعل.' : 'مش قادر أحفظ بيانات الفني.');
          btn.disabled = false;
        }
      });
    });
    box.querySelectorAll('[data-reset]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const tech = state.technicians.find((t) => String(t.id) === btn.dataset.reset);
        const password = window.prompt(`باسورد جديد لـ ${tech.name} (6 حروف على الأقل):`);
        if (!password) return;
        try {
          await api(`/api/admin/technicians/${tech.id}`, { method: 'PATCH', body: { password } });
          toast('الباسورد اتغير. قوله للفني.');
        } catch (e) { toast('مش قادر أغيّر الباسورد.'); }
      });
    });
  }

  $('add-tech').addEventListener('click', async () => {
    $('n-error').hidden = true;
    try {
      await api('/api/admin/technicians', {
        method: 'POST',
        body: {
          name: $('n-name').value.trim(), phone: $('n-phone').value.trim(),
          username: $('n-user').value.trim(), password: $('n-pass').value,
        },
      });
      ['n-name', 'n-phone', 'n-user', 'n-pass'].forEach((id) => { $(id).value = ''; });
      await loadTeam();
      toast('الفني اتضاف.');
    } catch (err) {
      const map = {
        missing_name: 'اكتب اسم الفني.', missing_username: 'اكتب اسم المستخدم.',
        weak_password: 'الباسورد لازم 6 حروف على الأقل.', username_taken: 'اسم المستخدم ده متاخد.',
      };
      $('n-error').textContent = map[err.data && err.data.error] || 'الفني ماضافش. جرب تاني.';
      $('n-error').hidden = false;
    }
  });

  // ---------------- الإعدادات ----------------
  const SOUND_OPTIONS = {
    owner: [['alarm', 'صفارة صاعدة طويلة (الافتراضي)'], ['siren', 'سارينة متقطعة'], ['beeps', 'تلات صفارات قصيرة']],
    tech: [['alarm', 'صفارة صاعدة طويلة (زي الإدارة، الافتراضي)'], ['siren', 'سارينة متقطعة'], ['beeps', 'تلات صفارات قصيرة'], ['ping', 'تين قصير'], ['pulse', 'نبض سريع']],
    closed: [['chime', 'نغمة الإقفال (الافتراضي)'], ['ding', 'دينج واحدة'], ['soft', 'نغمتين هاديين']],
  };
  const SOUND_LABEL = { owner: 'بلاغ جديد عند الإدارة', tech: 'بلاغ جديد عند الفني', closed: 'إقفال عطل' };

  async function loadSettings() {
    const data = await api('/api/admin/settings');
    state.settings = data.settings;
    state.settings.__waConfigured = data.whatsappConfigured;
    $('biz-name').textContent = data.settings.business_name || 'لوحة الإدارة';
    $('s-biz').value = data.settings.business_name || '';
    $('s-phone').value = data.settings.admin_phone || '';
    $('s-reply').value = data.settings.auto_reply || '';
    $('s-welcome').value = data.settings.welcome_message || '';
    $('s-bc-template').value = data.settings.broadcast_template || '';
    $('s-bc-lang').value = data.settings.broadcast_lang || 'ar';
    $('s-auto-fault').checked = data.settings.auto_fault_enabled !== false;
    $('s-auto-minutes').value = data.settings.auto_fault_minutes || 10;
    $('s-router-silent').value = data.settings.router_silent_minutes || 5;
    $('s-close-notice').checked = data.settings.notify_whatsapp_on_close !== false;
    $('wa-state').textContent = data.whatsappConfigured
      ? 'الواتساب متظبط على السيرفر ✓' : 'الواتساب مش متظبط على السيرفر — ضيف المتغيرات في .env.';
    renderSounds();
    renderPushState();
  }

  function renderSounds() {
    const sounds = (state.settings && state.settings.sounds) || {};
    $('sound-rows').innerHTML = Object.keys(SOUND_OPTIONS).map((kind) => `
      <div class="fa-soundrow">
        <div class="fa-soundtext">
          <p class="fa-soundtitle">${esc(SOUND_LABEL[kind])}</p>
          <select class="fa-select" data-sound="${kind}">
            ${SOUND_OPTIONS[kind].map(([id, label]) => `<option value="${id}" ${sounds[kind] === id ? 'selected' : ''}>${esc(label)}</option>`).join('')}
          </select>
        </div>
        <button type="button" class="fa-btn fa-btn-sm" data-preview="${kind}">جرّب</button>
      </div>`).join('');

    $('sound-rows').querySelectorAll('[data-preview]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const kind = btn.dataset.preview;
        const select = $('sound-rows').querySelector(`[data-sound="${kind}"]`);
        FA.arm();
        FA.play(select.value);
      });
    });
    $('sound-rows').querySelectorAll('[data-sound]').forEach((select) => {
      select.addEventListener('change', async () => {
        try {
          const data = await api('/api/admin/settings', { method: 'PATCH', body: { sounds: { [select.dataset.sound]: select.value } } });
          state.settings = { ...data.settings, __waConfigured: state.settings.__waConfigured };
          FA.play(select.value);
          toast('الصوت اتحفظ.');
        } catch (e) { toast('مش قادر أحفظ الصوت.'); }
      });
    });
  }

  let pushNote = '';
  let pushTimer = null;

  function timeShort(iso) {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleString('ar-EG-u-nu-latn', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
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
        hint.textContent = 'لو الإشعار ماوصلش، بص على «إزاي أخلي الإشعار يرن بصوت؟» تحت.';
        return;
      }
      hint.textContent = `اقفل التطبيق دلوقتي — الإشعار هيوصل بعد ${left} ثانية.`;
    }, 1000);
  }

  async function renderPushState() {
    const el = $('push-state');
    const hint = $('push-hint');
    const detail = $('push-detail');
    const installWrap = $('push-install-wrap');
    const help = $('push-help');
    if (!FA.pushSupported()) {
      el.textContent = 'المتصفح ده مش بيدعم إشعارات الموبايل. على الآيفون لازم تضيف الصفحة للشاشة الرئيسية الأول.';
      installWrap.hidden = true;
      detail.hidden = true;
      help.hidden = true;
      return;
    }
    const st = await FA.pushStatus();
    installWrap.hidden = !FA.installAvailable();
    help.hidden = st.state !== 'on' && st.state !== 'stale';
    if (st.state === 'on') {
      el.textContent = st.standalone
        ? 'الإشعارات شغالة والتطبيق مثبّت على الشاشة ✓'
        : 'الإشعارات شغالة، بس التطبيق مش مثبّت على الشاشة. ثبّته عشان الإشعار يوصل وهو مقفول.';
    } else if (st.state === 'stale') {
      el.textContent = 'الاشتراك محتاج يتجدد. اضغط «شغّل إشعارات الموبايل» مرة واحدة.';
    } else if (st.state === 'blocked') {
      el.textContent = 'المتصفح رافض الإشعارات. دوس على علامة القفل جنب اللينك ← «الإشعارات» ← «السماح».';
    } else {
      el.textContent = 'الإشعارات مقفولة على الجهاز ده. اضغط «شغّل إشعارات الموبايل».';
    }
    if (FA.isIos() && !st.standalone) {
      hint.textContent = 'على الآيفون: «مشاركة» ← «إضافة إلى الشاشة الرئيسية»، وبعدها افتح التطبيق من الأيقونة وشغّل الإشعارات.';
      hint.hidden = false;
    } else if (pushNote) {
      hint.textContent = pushNote;
      hint.hidden = false;
    } else {
      hint.hidden = true;
    }
    // تشخيص من السيرفر: الاشتراك محفوظ؟ آخر إرسال قبلته خدمة الإشعارات؟
    try {
      const s = await FA.pushServerStatus();
      const dev = (s.devices || [])[0];
      const last = (s.recent || [])[0];
      const bits = [];
      if (dev) {
        bits.push(dev.lastOkAt
          ? `آخر إرسال قبلته خدمة الإشعارات: ${timeShort(dev.lastOkAt)}`
          : 'الجهاز مسجل، ولسه مفيش إرسال مقبول');
      } else {
        bits.push('مفيش جهاز مسجل على السيرفر');
      }
      if (last) {
        if (last.sent_count > 0) bits.push(`آخر إشعار اتبعت ${timeShort(last.sent_at || last.created_at)} ✓`);
        else if (last.sent_at) bits.push(`آخر إشعار فشل ${timeShort(last.sent_at)}${last.last_error ? ` — ${last.last_error}` : ''}`);
        else bits.push('فيه إشعار لسه مستني الإرسال');
      }
      detail.textContent = bits.join(' · ');
      detail.hidden = !bits.length;
    } catch (e) { detail.hidden = true; }
  }

  $('push-enable').addEventListener('click', async () => {
    try {
      FA.arm();
      await FA.enablePush();
      pushNote = '';
      await renderPushState();
      toast('الإشعارات اتفعّلت على الجهاز ده.');
    } catch (err) {
      const map = {
        push_unsupported: 'المتصفح ده مش بيدعم الإشعارات.',
        push_not_configured: 'مفاتيح الإشعارات مش متظبطة على السيرفر (VAPID).',
        permission_denied: 'المتصفح رفض الإشعارات. اسمح بيها من إعدادات الموقع.',
      };
      toast(map[err.message] || 'الإشعارات ماتفعّلتش.');
    }
  });

  $('push-disable').addEventListener('click', async () => {
    await FA.disablePush();
    pushNote = '';
    await renderPushState();
    toast('الإشعارات اتقفلت على الجهاز ده.');
  });

  $('push-test').addEventListener('click', async () => {
    try {
      FA.arm();
      const res = await FA.pushTest(20);
      if (!res.devices) {
        pushNote = 'مفيش جهاز مسجل. اضغط «شغّل إشعارات الموبايل» الأول.';
        await renderPushState();
        toast('مفيش جهاز مسجل للإشعارات.');
        return;
      }
      toast('هيوصل بعد ٢٠ ثانية — اقفل التطبيق دلوقتي.');
      countdown(20);
    } catch (e) {
      pushNote = 'مفيش جهاز مسجل للإشعارات. شغّل الإشعارات الأول.';
      await renderPushState();
      toast('مفيش جهاز مسجل للإشعارات.');
    }
  });

  $('push-install').addEventListener('click', async () => {
    const ok = await FA.promptInstall();
    toast(ok ? 'التطبيق بيتثبّت…' : 'التثبيت ماحصلش. جرّب من قائمة المتصفح «إضافة إلى الشاشة الرئيسية».');
    await renderPushState();
  });

  $('save-settings').addEventListener('click', async () => {
    try {
      const data = await api('/api/admin/settings', {
        method: 'PATCH',
        body: { business_name: $('s-biz').value.trim(), admin_phone: $('s-phone').value.trim(), auto_reply: $('s-reply').value.trim(), welcome_message: $('s-welcome').value.trim(), notify_whatsapp_on_close: $('s-close-notice').checked, broadcast_template: $('s-bc-template').value.trim(), broadcast_lang: $('s-bc-lang').value.trim() || 'ar', auto_fault_enabled: $('s-auto-fault').checked, auto_fault_minutes: Number($('s-auto-minutes').value) || 10, router_silent_minutes: Number($('s-router-silent').value) || 5 },
      });
      state.settings = { ...data.settings, __waConfigured: state.settings.__waConfigured };
      $('biz-name').textContent = data.settings.business_name || 'لوحة الإدارة';
      toast('البيانات اتحفظت.');
    } catch (e) { toast('مش قادر أحفظ البيانات.'); }
  });

  // ---------------- الإدارة (أكتر من أدمن) ----------------
  async function loadAdmins() {
    const data = await api('/api/admin/admins');
    state.admins = data.admins || [];
    renderAdmins();
  }

  function renderAdmins() {
    const box = $('admin-list');
    const list = state.admins || [];
    const onlyOne = list.length <= 1;
    if (!list.length) {
      box.innerHTML = '<p class="fa-empty">مفيش حسابات إدارة.</p>';
      return;
    }
    box.innerHTML = list.map((a) => `
      <div class="fa-card">
        <div class="fa-card-head">
          <div>
            <p class="fa-card-title">${esc(a.name)}${a.isMe ? ' <span class="fa-chip fa-chip-fixed">انت</span>' : ''}</p>
            <p class="fa-card-sub is-ltr">${esc(a.username)}</p>
          </div>
        </div>
        <p class="fa-hint">اتضاف ${esc(timeShort(a.createdAt))}${a.activeSessions ? ` · ${a.activeSessions === 1 ? 'داخل على جهاز واحد' : `داخل على ${esc(a.activeSessions)} أجهزة`}` : ''}</p>
        <div class="fa-row">
          <button type="button" class="fa-btn fa-btn-sm" data-admin-pass="${a.id}">باسورد جديد</button>
          <button type="button" class="fa-btn fa-btn-sm" data-variant="danger" data-admin-remove="${a.id}" ${onlyOne ? 'disabled' : ''}>${a.isMe ? 'شيل حسابي' : 'شيل الأدمن'}</button>
        </div>
      </div>`).join('');

    box.querySelectorAll('[data-admin-remove]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const admin = list.find((a) => String(a.id) === btn.dataset.adminRemove);
        if (!admin) return;
        const ok = window.confirm(admin.isMe
          ? 'تشيل حسابك انت؟ مش هتقدر تدخل اللوحة تاني بيه.'
          : `تشيل ${admin.name}؟ مش هيدخل اللوحة تاني.`);
        if (!ok) return;
        btn.disabled = true;
        try {
          const res = await api(`/api/admin/admins/${admin.id}`, { method: 'DELETE' });
          if (res.self) { location.reload(); return; }
          await loadAdmins();
          loadActivity().catch(() => {});
          toast('الأدمن اتشال.');
        } catch (err) {
          toast(err.data && err.data.error === 'last_admin'
            ? 'مينفعش تشيل آخر أدمن — لازم يفضل أدمن واحد على الأقل.'
            : 'مش قادر أشيل الأدمن.');
          btn.disabled = false;
        }
      });
    });

    box.querySelectorAll('[data-admin-pass]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const admin = list.find((a) => String(a.id) === btn.dataset.adminPass);
        if (!admin) return;
        const password = window.prompt(`باسورد جديد لـ ${admin.name} (6 حروف على الأقل):`);
        if (!password) return;
        try {
          await api(`/api/admin/admins/${admin.id}`, { method: 'PATCH', body: { password } });
          await loadAdmins();
          toast('الباسورد اتغير. قوله للأدمن.');
        } catch (e) {
          toast(e.data && e.data.error === 'weak_password'
            ? 'الباسورد لازم 6 حروف على الأقل.'
            : 'مش قادر أغيّر الباسورد.');
        }
      });
    });
  }

  $('add-admin').addEventListener('click', async () => {
    const btn = $('add-admin');
    $('a-error').hidden = true;
    btn.disabled = true;
    try {
      await api('/api/admin/admins', {
        method: 'POST',
        body: {
          name: $('a-name').value.trim(),
          username: $('a-user').value.trim(),
          password: $('a-pass').value,
        },
      });
      ['a-name', 'a-user', 'a-pass'].forEach((id) => { $(id).value = ''; });
      await loadAdmins();
      loadActivity().catch(() => {});
      toast('الأدمن اتضاف. قوله اسم الدخول والباسورد.');
    } catch (err) {
      const map = {
        missing_name: 'اكتب الاسم.',
        missing_username: 'اكتب اسم الدخول.',
        weak_password: 'الباسورد لازم 6 حروف على الأقل.',
        username_taken: 'اسم الدخول ده متاخد — جرّب اسم تاني.',
      };
      $('a-error').textContent = map[err.data && err.data.error] || 'الأدمن ماضافش. جرب تاني.';
      $('a-error').hidden = false;
    } finally { btn.disabled = false; }
  });

  // ---------------- سجل حركة الإدارة ----------------
  // رقم البلاغ ← id (من اللستة المحمّلة، أو من أول حركة نفسها).
  state.byNumber = (number) => {
    const t = (state.tickets || []).find((x) => String(x.number) === String(number));
    if (t) return t.id;
    const row = (state.activity || []).find((a) => String(a.ticketNumber) === String(number));
    return row && row.ticketId ? row.ticketId : null;
  };

  async function loadActivity() {
    const data = await api('/api/admin/activity?limit=60');
    state.activity = data.activity || [];
    renderActivity();
  }

  // الحركة معروضة بلاغ بلاغ: كل بلاغ سطر واحد، تدوس عليه يفتح كل حركاته.
  function renderActivity() {
    const box = $('activity-list');
    const rows = state.activity || [];
    if (!rows.length) {
      box.innerHTML = '<p class="fa-empty">لسه مفيش حركة.</p>';
      return;
    }
    const groups = new Map();
    const loose = [];
    rows.forEach((a) => {
      if (a.ticketNumber) {
        if (!groups.has(a.ticketNumber)) groups.set(a.ticketNumber, []);
        groups.get(a.ticketNumber).push(a);
      } else loose.push(a);
    });
    const groupCards = [...groups.entries()].map(([number, list]) => {
      const last = list[0];
      return `<div class="fa-card" data-act-ticket="${esc(number)}">
        <div class="fa-card-head">
          <div>
            <p class="fa-card-title">بلاغ ${esc(number)}${last.ticketName ? ` · ${esc(last.ticketName)}` : ''}</p>
            <p class="fa-card-sub">${esc(last.label)} · ${esc(last.adminName)} · ${esc(timeShort(last.at))}</p>
          </div>
          <span class="fa-chip">${list.length} حركة</span>
        </div>
        <div class="fa-stack">
          <button type="button" class="fa-btn fa-btn-sm" data-act-open="${esc(number)}">كل تحركاته</button>
        </div>
        <div class="fa-card" data-act-body="${esc(number)}" hidden></div>
      </div>`;
    }).join('');

    const looseCards = loose.length ? `<div class="fa-section">
      <h2>حركات من غير بلاغ</h2>
      <div class="fa-card"><ul class="fa-timeline">${loose.map((a) => `
        <li class="fa-tl-item">
          <span class="fa-tl-status">${esc(a.adminName)}</span>
          <span class="fa-tl-time">${esc(a.label)} · ${esc(timeShort(a.at))}</span>
          ${a.detail ? `<span class="fa-tl-body">${esc(a.detail)}</span>` : ''}
        </li>`).join('')}</ul></div>
    </div>` : '';

    box.innerHTML = groupCards + looseCards;

    const tl = (list) => `<ul class="fa-timeline">${list.map((a) => `
      <li class="fa-tl-item">
        <span class="fa-tl-status">${esc(a.adminName)}${a.role === 'tech' ? ' <span class="fa-chip">فني</span>' : ''}</span>
        <span class="fa-tl-time">${esc(a.label)} · ${esc(timeShort(a.at))}</span>
        ${a.detail ? `<span class="fa-tl-body">${esc(a.detail)}</span>` : ''}
      </li>`).join('')}</ul>`;

    box.querySelectorAll('[data-act-open]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const number = btn.dataset.actOpen;
        const body = box.querySelector(`[data-act-body="${number}"]`);
        if (!body) return;
        if (!body.hidden) { body.hidden = true; btn.textContent = 'كل تحركاته'; return; }
        body.hidden = false;
        btn.textContent = 'اقفل';
        body.innerHTML = '<p class="fa-empty">بيحمّل…</p>';
        try {
          const data = await api(`/api/admin/tickets/${state.byNumber(number)}/activity`);
          body.innerHTML = tl(data.activity || []);
        } catch (e) {
          body.innerHTML = '<p class="fa-empty">مش قادر أجيب حركة البلاغ.</p>';
        }
      });
    });
  }

  $('activity-refresh').addEventListener('click', () => {
    loadActivity().then(() => toast('السجل اتحدّث.')).catch(() => toast('مش قادر أجيب السجل.'));
  });

  // ---------------- تابات ----------------
  const TABS = ['tickets', 'inbox', 'team', 'router', 'report', 'settings'];
  function showTab(name) {
    stopLive();
    TABS.forEach((tab) => { $(`tab-${tab}`).hidden = tab !== name; });
    $('tab-ticket').hidden = true;
    $('tab-thread').hidden = true;
    document.querySelectorAll('.fa-nav [data-tab]').forEach((btn) => {
      if (btn.dataset.tab === name) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    if (name === 'tickets') loadTickets(true).catch(() => {});
    if (name === 'inbox') loadInbox(false).catch(() => {});
    if (name === 'team') loadTeam().catch(() => {});
    if (name === 'router') loadRouter().catch(() => {});
    if (name === 'report') loadReport().catch(() => {});
    if (name === 'settings') {
      loadSettings().catch(() => {});
      loadAdmins().catch(() => {});
      loadActivity().catch(() => {});
    }
  }
  document.querySelectorAll('.fa-nav [data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => showTab(btn.dataset.tab));
  });

  async function clearData(what, btn, message) {
    if (!confirm(message)) return;
    btn.disabled = true;
    try {
      await api('/api/admin/test-data/clear', { method: 'POST', body: { what } });
      toast('اتمسح ✅');
      await Promise.all([loadTickets(true).catch(() => {}), loadInbox(true).catch(() => {})]);
    } catch (e) { toast('المسح ماجاش. جرب تاني.'); } finally { btn.disabled = false; }
  }

  const clearAllBtn = $('clear-all-tickets');
  if (clearAllBtn) {
    clearAllBtn.addEventListener('click', () => clearData('tickets', clearAllBtn,
      'هيتمسح كل البلاغات نهائي (رسايل الواتساب هتفضل). متأكد؟'));
  }
  const clearTicketsBtn = $('clear-tickets-only');
  if (clearTicketsBtn) {
    clearTicketsBtn.addEventListener('click', () => clearData('tickets', clearTicketsBtn,
      'هيتمسح كل البلاغات نهائي (رسايل الواتساب هتفضل). متأكد؟'));
  }
  const refreshInboxBtn = $('refresh-inbox');
  if (refreshInboxBtn) {
    refreshInboxBtn.addEventListener('click', () => {
      loadInbox(false).then(() => toast('اتحدّث.')).catch(() => toast('مش قادر أجيب الرسايل.'));
    });
  }
  const clearWaInboxBtn = $('clear-wa-inbox');
  if (clearWaInboxBtn) {
    clearWaInboxBtn.addEventListener('click', () => clearData('whatsapp', clearWaInboxBtn,
      'هتتمسح كل رسايل الواتساب نهائي (البلاغات هتفضل). متأكد؟'));
  }

  const clearWaBtn = $('clear-wa-only');
  if (clearWaBtn) {
    clearWaBtn.addEventListener('click', () => clearData('whatsapp', clearWaBtn,
      'هتتمسح كل رسايل الواتساب نهائي (البلاغات هتفضل). متأكد؟'));
  }

  function openFromUrl() {
    const params = new URLSearchParams(location.search);
    if (params.get('inbox')) { showTab('inbox'); return; }
    const number = params.get('t');
    if (!number) return;
    const ticket = state.tickets.find((t) => String(t.number) === String(number));
    if (ticket) openTicket(ticket.id);
  }

  boot();
})();
