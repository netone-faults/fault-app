'use strict';
(function () {
  const { api, esc, fmtTime, timeAgo, PROBLEM, PROBLEM_ORDER, STATUS, chip, timeline, toast, chatThread, liveMessages } = window.FA;
  const $ = (id) => document.getElementById(id);
  // العميل هو صاحب البلاغ: مفيش حساب، فالتفاعل بيتميّز بدور «customer».
  function meOf() { return { role: 'customer', id: null }; }
  let live = null;
  let thread = [];
  // البلاغ المفتوح اللي العميل اتصدم بيه وهو بيبعت بلاغ جديد.
  let lastOpen = null;

  // ---------- التابات ----------
  function showTab(name) {
    const tab = name === 'track' ? 'track' : 'report';
    $('view-report').hidden = tab !== 'report';
    $('view-track').hidden = tab !== 'track';
    document.querySelectorAll('.fa-nav a').forEach((a) => {
      if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    if (tab === 'track') renderSaved();
  }

  function currentTab() {
    return location.hash.replace('#', '') === 'track' ? 'track' : 'report';
  }

  window.addEventListener('hashchange', () => showTab(currentTab()));

  // ---------- «كلمني»: طلب مكالمة من غير أي رد آلي ----------
  function callPhone() {
    const name = ($('c-name').value || '').trim();
    const phone = ($('c-phone').value || '').trim();
    const err = $('c-error');
    err.hidden = true;
    if (!/^01[0-9]{9}$/.test(phone.replace(/\D/g, ''))) {
      err.textContent = 'اكتب رقم موبايل صح (11 رقم يبدأ بـ 01).';
      err.hidden = false;
      return;
    }
    $('c-call').disabled = true;
    fetch('/api/public/call-request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ name, phone }),
    })
      .then((res) => res.json().then((data) => ({ ok: res.ok, data })))
      .then(({ ok, data }) => {
        if (!ok) throw new Error((data && data.error) || 'failed');
        $('c-done').hidden = false;
        $('c-call').disabled = true;
        $('c-call').textContent = 'وصلنا طلبك ✓';
      })
      .catch(() => {
        err.textContent = 'مابعتناش. جرب تاني أو كلمنا على الواتساب.';
        err.hidden = false;
        $('c-call').disabled = false;
      });
  }

  $('c-call').addEventListener('click', callPhone);
  // الرقم اللي بيكتبه في نموذج البلاغ بيتنقل لخانة المكالمة لو فاضية.
  $('f-phone').addEventListener('input', () => {
    if (!$('c-phone').value.trim()) $('c-phone').value = $('f-phone').value.trim();
  });

  // زرار «اتصل بينا» بيظهر لو رقم الشغل متسجل.
  fetch('/api/public/biz', { credentials: 'same-origin' })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      const phone = data && data.phone ? String(data.phone) : '';
      if (!phone) return;
      const dial = $('c-dial');
      dial.href = `tel:+${phone}`;
      dial.hidden = false;
      // نفس الزرار في صفحة المتابعة، عشان العميل يلاقيه وهو بيتابع بلاغه.
      const tdial = $('t-dial');
      if (tdial) {
        tdial.href = `tel:+${phone}`;
        $('track-call').hidden = false;
      }
    })
    .catch(() => {});

  // ---------- اختيار نوع العطل ----------
  let problem = null;
  const options = $('f-problem');
  PROBLEM_ORDER.forEach((key) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fa-option';
    btn.setAttribute('aria-pressed', 'false');
    btn.dataset.key = key;
    btn.innerHTML = `<span class="fa-dot" aria-hidden="true"></span>
      <span class="fa-option-text"><span class="fa-option-label">${esc(PROBLEM[key].label)}</span>
      <span class="fa-option-hint">${esc(PROBLEM[key].hint)}</span></span>`;
    btn.addEventListener('click', () => {
      problem = key;
      options.querySelectorAll('.fa-option').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.key === key)));
      $('e-problem').hidden = true;
    });
    options.appendChild(btn);
  });

  // ---------- الصورة ----------
  let photo = null;
  $('f-photo').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast('الصورة كبيرة. خد صورة أصغر من 5 ميجا.'); return; }
    const reader = new FileReader();
    reader.onload = () => {
      photo = { mime: file.type || 'image/jpeg', data: String(reader.result).split(',')[1] || '' };
      $('photo-img').src = String(reader.result);
      $('photo-preview').hidden = false;
      $('photo-label').textContent = 'غيّر الصورة';
    };
    reader.readAsDataURL(file);
  });
  $('photo-clear').addEventListener('click', () => {
    photo = null;
    $('photo-preview').hidden = true;
    $('photo-label').textContent = 'اختار صورة';
    $('f-photo').value = '';
  });

  // ---------- إرسال البلاغ ----------
  function setError(field, message) {
    const el = $(`e-${field}`);
    if (!el) return;
    el.textContent = message || '';
    el.hidden = !message;
  }

  function clearErrors() {
    ['name', 'phone', 'line', 'problem'].forEach((f) => setError(f, ''));
  }

  function validate() {
    const name = $('f-name').value.trim();
    const phone = $('f-phone').value.replace(/[^0-9]/g, '');
    const line = $('f-line').value.trim();
    let ok = true;
    if (!name) { setError('name', 'اكتب اسمك.'); ok = false; }
    if (!phone) { setError('phone', 'اكتب رقم الموبايل.'); ok = false; }
    else if (!/^01[0-9]{9}$/.test(phone)) { setError('phone', 'الرقم لازم يكون 11 رقم ويبدأ بـ 01.'); ok = false; }
    if (!line) { setError('line', 'اكتب رقم الخط أو الاشتراك.'); ok = false; }
    if (!problem) { setError('problem', 'اختار نوع العطل.'); ok = false; }
    return ok;
  }

  // إذن التنبيهات بيتطلب في نفس الضغطة اللي بيبعت بيها البلاغ،
  // عشان العميل ميعملش خطوة زيادة ولا يكتب رقمه تاني.
  async function askForAlerts() {
    try {
      if (!FA.pushSupported()) return false;
      if (Notification.permission === 'granted') return true;
      if (Notification.permission === 'denied') return false;
      const answer = await Notification.requestPermission();
      return answer === 'granted';
    } catch (e) { return false; }
  }

  const submitBtn = $('submit-report');

  // حالات البلاغ المفتوح بكلام العميل، مش بكلام لوحة الإدارة.
  const OPEN_STATE = {
    new: 'لسه مفتوح ومحدش بدأ فيه.',
    dispatched: 'تم إرساله للفني.',
    working: 'جاري العمل عليه.',
  };

  // العميل عنده بلاغ لسه مفتوح على نفس الرقم: بنوريه البلاغ بدل ما يتعمل واحد مكرر.
  function showExisting(ticket, phone) {
    lastOpen = ticket;
    // بنحفظ رقمه ورقم الموبايل على الجهاز، عشان صفحة المتابعة تشغّل الإشعارات
    // على البلاغ ده من غير ما يكتب الرقم تاني.
    rememberNumber(ticket.number);
    try { localStorage.setItem('fa-phone-' + ticket.number, phone); } catch (e) { /* ignore */ }
    $('existing-number').textContent = String(ticket.number);
    $('existing-chip').innerHTML = chip(ticket.status);
    $('existing-state').textContent = OPEN_STATE[ticket.status] || 'لسه مفتوح.';
    $('existing-when').textContent = ticket.createdAt
      ? `اتبلّغت بيه ${fmtTime(ticket.createdAt)} (${timeAgo(ticket.createdAt)}).`
      : '';
    $('existing-problem').textContent = ticket.problemLabel ? `نوع العطل: ${ticket.problemLabel}` : '';
    $('existing-confirm').hidden = true;
    $('report-form-wrap').hidden = true;
    $('report-done').hidden = true;
    $('report-existing').hidden = false;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // «دي مشكلة تانية»: خطوة تأكيد صغيرة، وبعدها البلاغ بيتبعت مع force.
  async function sendReport({ force = false } = {}) {
    clearErrors();
    if (!validate()) return;
    const phoneEntered = $('f-phone').value.trim();
    const alertsOn = await askForAlerts();
    submitBtn.disabled = true;
    submitBtn.textContent = 'بيبعت…';
    try {
      const result = await api('/api/public/tickets', {
        method: 'POST',
        body: {
          name: $('f-name').value.trim(),
          phone: phoneEntered,
          line: $('f-line').value.trim(),
          problem,
          note: $('f-note').value.trim(),
          photo,
          force,
        },
      });
      rememberNumber(result.number);
      try { localStorage.setItem('fa-phone-' + result.number, phoneEntered); } catch (e) { /* ignore */ }
      if (alertsOn) FA.subscribeTicketPush({ number: result.number, phone: phoneEntered }).catch(() => {});
      showDone(result.number, result.reply, alertsOn);
    } catch (err) {
      if (err.status === 409 && err.data && err.data.ticket) {
        // عنده بلاغ لسه مفتوح: مفيش بلاغ جديد، وبنوريه اللي عنده.
        showExisting(err.data.ticket, phoneEntered);
      } else if (err.data && err.data.errors) {
        Object.keys(err.data.errors).forEach((field) => setError(field, err.data.errors[field]));
      } else if (err.status === 429) {
        toast('حاولت كتير في وقت قصير. استنى شوية وجرب تاني.');
      } else {
        toast('حصلت مشكلة وإحنا بنبعت البلاغ. جرب تاني.');
      }
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'ابعت البلاغ';
    }
  }

  submitBtn.addEventListener('click', () => sendReport());

  // تابع البلاغ اللي عنده: بنفتح صفحة المتابعة على رقمه على طول.
  $('existing-follow').addEventListener('click', () => {
    if (!lastOpen) return;
    $('t-number').value = String(lastOpen.number);
    location.hash = '#track';
    lookup();
  });

  $('existing-new').addEventListener('click', () => {
    $('existing-confirm').hidden = false;
  });
  $('existing-confirm-no').addEventListener('click', () => {
    $('existing-confirm').hidden = true;
  });
  $('existing-confirm-yes').addEventListener('click', () => {
    $('existing-confirm').hidden = true;
    $('report-existing').hidden = true;
    $('report-form-wrap').hidden = false;
    sendReport({ force: true });
  });

  function showDone(number, reply, alertsOn) {
    $('done-number').textContent = number;
    const replyEl = $('done-reply');
    const text = String(reply || '').trim();
    replyEl.textContent = text;
    replyEl.hidden = !text;
    $('done-facts').innerHTML = `
      <div><dt>الاسم</dt><dd>${esc($('f-name').value.trim())}</dd></div>
      <div><dt>نوع العطل</dt><dd>${esc((PROBLEM[problem] || {}).label || '')}</dd></div>
      <div><dt>رقم الخط أو الاشتراك</dt><dd>${esc($('f-line').value.trim())}</dd></div>
      <div><dt>وقت البلاغ</dt><dd>${esc(fmtTime(new Date()))}</dd></div>`;
    const alertsEl = $('done-alerts');
    if (alertsEl) {
      alertsEl.textContent = alertsOn
        ? 'تمام — هنبعتلك تنبيه على الموبايل أول ما الشغل يرد عليك، حتى لو قافل الصفحة.'
        : 'لو عايز يوصلك تنبيه على الموبايل لما الشغل يرد، شغّله من صفحة متابعة البلاغ.';
      alertsEl.hidden = false;
    }
    $('report-form-wrap').hidden = true;
    $('report-existing').hidden = true;
    $('report-done').hidden = false;
    $('done-track').onclick = () => {
      $('t-number').value = String(number);
      location.hash = '#track';
      lookup();
    };
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  $('done-again').addEventListener('click', () => {
    $('report-done').hidden = true;
    $('report-existing').hidden = true;
    lastOpen = null;
    $('report-form-wrap').hidden = false;
    ['f-name', 'f-phone', 'f-line', 'f-note'].forEach((id) => { $(id).value = ''; });
    problem = null;
    photo = null;
    $('photo-preview').hidden = true;
    $('photo-label').textContent = 'اختار صورة';
    options.querySelectorAll('.fa-option').forEach((b) => b.setAttribute('aria-pressed', 'false'));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  // ---------- المتابعة ----------
  function rememberNumber(number) {
    try {
      const list = JSON.parse(localStorage.getItem('fa-numbers') || '[]');
      if (!list.includes(number)) list.unshift(number);
      localStorage.setItem('fa-numbers', JSON.stringify(list.slice(0, 20)));
    } catch (e) { /* ignore */ }
  }

  function renderSaved() {
    let list = [];
    try { list = JSON.parse(localStorage.getItem('fa-numbers') || '[]'); } catch (e) { list = []; }
    $('saved-wrap').hidden = list.length === 0;
    $('saved-list').innerHTML = list.map((n) => `<button type="button" class="fa-item" data-number="${esc(n)}">
      <span class="fa-item-main"><span class="fa-item-title">بلاغ ${esc(n)}</span>
      <span class="fa-item-meta">اضغط تشوف حالته</span></span></button>`).join('');
    $('saved-list').querySelectorAll('[data-number]').forEach((btn) => {
      btn.addEventListener('click', () => { $('t-number').value = btn.dataset.number; lookup(); });
    });
  }

  function ticketCard(ticket) {
    const rows = [
      ['نوع العطل', ticket.problemLabel],
      ['وقت البلاغ', fmtTime(ticket.createdAt)],
      ['المسؤول', ticket.technicianName || 'لسه متعينش'],
    ];
    return `<div class="fa-card">
      <div class="fa-card-head">
        <div><p class="fa-kicker">بلاغ رقم</p><p class="fa-ticketno">${esc(ticket.number)}</p></div>
        ${chip(ticket.status)}
      </div>
      <dl class="fa-facts">${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
      ${timeline(ticket.events)}
      <div class="fa-chat-block">
        <p class="fa-label">محادثة البلاغ</p>
        <div class="fa-chat" id="c-chat">${chatThread(ticket.messages, { empty: 'لسه مفيش رسايل.', perspective: 'customer', me: meOf() })}</div>
        ${ticket.status === 'fixed'
          ? '<p class="fa-note">البلاغ ده اتقفل. لو المشكلة رجعت، كلمنا على نفس الرقم أو ابعت بلاغ جديد.</p>'
          : `<div class="fa-reply-bar" id="c-reply-bar" hidden></div>
        <textarea class="fa-input" id="c-msg" rows="2" placeholder="اكتب رسالتك…"></textarea>
        <div class="fa-row">
          <button type="button" class="fa-btn fa-btn-sm" data-variant="primary" id="c-msg-send">ابعت</button>
          <span class="fa-hint" id="c-msg-hint"></span>
        </div>`}
      </div>
      <div class="fa-chat-block" id="c-push-block">
        <p class="fa-label">إشعارات الموبايل</p>
        <p class="fa-hint">خلّي موبايلك يرن أول ما الشغل يرد عليك، حتى لو الصفحة مقفولة.</p>
        <input class="fa-input is-ltr" id="c-push-phone" type="tel" inputmode="tel" placeholder="رقم الموبايل اللي بلّغت بيه">
        <div class="fa-row">
          <button type="button" class="fa-btn fa-btn-sm" data-variant="primary" id="c-push-on">شغّل الإشعارات</button>
          <button type="button" class="fa-btn fa-btn-sm" id="c-push-test" hidden>جرّب إشعار</button>
          <span class="fa-hint" id="c-push-hint"></span>
        </div>
      </div>
    </div>`;
  }

  // ردود الشغل بتظهر لوحدها من غير ما العميل يعمل refresh.
  function startLive(number, messages) {
    if (live) { live.stop(); live = null; }
    thread = messages.slice();
    const lastOne = thread.slice(-1)[0];
    live = liveMessages({
      url: `/api/public/tickets/${number}/messages`,
      after: lastOne ? lastOne.id : 0,
      onNew: (fresh) => {
        thread = thread.concat(fresh);
        const box = $('c-chat');
        if (box) box.innerHTML = chatThread(thread, { empty: 'لسه مفيش رسايل.', perspective: 'customer', me: meOf() });
        if (fresh.some((m) => m.direction === 'out')) {
          // العميل بيسمع صوت خفيف + تنبيه لما الشغل يرد عليه، من غير ما يحدّث الصفحة.
          FA.play('chime');
          toast('وصلتك رسالة جديدة من الشغل.');
        }
      },
      onSync: (data) => {
        if (FA.applyReactions(thread, data.reactions)) {
          const box = $('c-chat');
          if (box) box.innerHTML = chatThread(thread, { empty: 'لسه مفيش رسايل.', perspective: 'customer', me: meOf() });
        }
      },
      onCatchup: (n) => {
        toast(n === 1 ? 'وصلتك رسالة من الشغل وانت مش على الصفحة.' : `وصلتك ${n} رسايل من الشغل وانت مش على الصفحة.`);
      },
    });
  }

  // العميل بيكتب في المحادثة من صفحة المتابعة.
  function wireChat(number) {
    const btn = $('c-msg-send');
    const box = $('c-msg');
    const hint = $('c-msg-hint');
    if (!btn || !box) return;
    const replier = FA.makeReplier({ bar: $('c-reply-bar'), input: box });
    async function reactTo(messageId) {
      try {
        const data = await api(`/api/public/tickets/${number}/messages/${messageId}/react`, { method: 'POST', body: { emoji: '👍' } });
        thread = data.messages.slice();
        const chat = $('c-chat');
        if (chat) chat.innerHTML = chatThread(thread, { empty: 'لسه مفيش رسايل.', perspective: 'customer', me: meOf() });
      } catch (e) { toast('التفاعل ماحصلش. جرب تاني.'); }
    }
    FA.wireChatActions($('c-chat'), {
      onReact: (id) => reactTo(id),
      onReply: (id) => {
        const message = thread.find((m) => Number(m.id) === Number(id));
        if (message) replier.set({ id: Number(message.id), body: message.body, author: message.authorName });
      },
    });
    async function send() {
      const body = box.value.trim();
      if (!body) { hint.textContent = 'اكتب رسالتك الأول.'; return; }
      btn.disabled = true;
      hint.textContent = 'بيتبعت…';
      try {
        const data = await api(`/api/public/tickets/${number}/messages`, { method: 'POST', body: { body, replyToId: replier.id() } });
        thread = data.messages.slice();
        replier.clear();
        $('c-chat').innerHTML = chatThread(thread, { empty: 'لسه مفيش رسايل.', perspective: 'customer', me: meOf() });
        if (live) live.setLast(thread.slice(-1)[0] ? thread.slice(-1)[0].id : 0);
        box.value = '';
        hint.textContent = 'وصلت. هيرد عليك في أقرب وقت.';
      } catch (err) {
        hint.textContent = err.status === 409 ? 'البلاغ ده اتقفل. كلمنا على الرقم.' : 'الرسالة مابعتتش. جرب تاني.';
      } finally {
        btn.disabled = false;
      }
    }
    btn.addEventListener('click', send);
    box.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) send();
    });
  }

  // العميل بيشغّل الإشعارات بضغطة واحدة، وبيتأكد إنه شغال بتجربة حقيقية.
  function wirePush(number) {
    const btn = $('c-push-on');
    const testBtn = $('c-push-test');
    const phone = $('c-push-phone');
    const hint = $('c-push-hint');
    const block = $('c-push-block');
    if (!btn || !phone) return;
    const perm = 'Notification' in window ? Notification.permission : 'unsupported';
    const hideCard = () => { if (block) block.hidden = true; };

    // المتصفح مش بيدعم الإشعارات: الكارت ملوش لازمة.
    if (!FA.pushSupported()) { hideCard(); return; }

    // الإذن مرفوض من إعدادات المتصفح: الزرار مش هيعرف يعمل حاجة، فبنقول له الحل.
    if (perm === 'denied') {
      btn.hidden = true;
      phone.hidden = true;
      hint.textContent = 'الإشعارات مرفوضة من إعدادات المتصفح. لو عايز يوصلك تنبيه، سمح بالإشعارات للموقع من إعدادات كروم.';
      return;
    }

    // الإفتراضي: العميل مش بيعمل حاجة. لو الإذن متسمح والرقم محفوظ من وقت البلاغ،
    // بنسجّل الجهاز في السكات والكارت بيختفي.
    let saved = null;
    try { saved = localStorage.getItem('fa-phone-' + number); } catch (e) { saved = null; }
    if (saved && perm === 'granted') {
      phone.value = saved;
      FA.subscribeTicketPush({ number, phone: saved }).then(() => {
        hideCard();
      }).catch(() => { /* لو فشلت، الكارت بيفضل ظاهر */ });
    }
    btn.addEventListener('click', async () => {
      const value = phone.value.replace(/[^0-9]/g, '');
      if (value.length < 8) { hint.textContent = 'اكتب رقم الموبايل اللي بلّغت بيه.'; return; }
      btn.disabled = true;
      hint.textContent = 'بنجهّز الإشعارات…';
      try {
        await FA.subscribeTicketPush({ number, phone: value });
        try { localStorage.setItem('fa-phone-' + number, value); } catch (e) { /* ignore */ }
        hint.textContent = 'الإشعارات شغالة على الموبايل ده ✓';
        btn.hidden = true;
        if (testBtn) testBtn.hidden = false;
      } catch (err) {
        btn.disabled = false;
        hint.textContent = err.status === 403
          ? 'الرقم ده مش رقم البلاغ. اكتب نفس الرقم اللي بلّغت بيه.'
          : (err.message === 'permission_denied'
            ? 'الإشعارات مرفوضة من إعدادات المتصفح. افتحها وسمح بالإشعارات وجرب تاني.'
            : 'الإشعارات ماشتغلتش. جرب تاني.');
      }
    });
    if (testBtn) {
      testBtn.addEventListener('click', async () => {
        const value = phone.value.replace(/[^0-9]/g, '');
        testBtn.disabled = true;
        try {
          const res = await FA.ticketPushTest(number, value, 15);
          hint.textContent = `هنبعت إشعار بعد ${res.delaySeconds} ثانية — اقفل الصفحة واستنى.`;
          setTimeout(() => { testBtn.disabled = false; }, 20000);
        } catch (e) {
          testBtn.disabled = false;
          hint.textContent = 'التجربة مابعتتش. جرب تاني.';
        }
      });
    }
  }

  async function lookup() {
    const raw = $('t-number').value.replace(/[^0-9]/g, '');
    const errEl = $('t-error');
    const box = $('track-result');
    errEl.hidden = true;
    box.innerHTML = '';
    if (!raw) { errEl.textContent = 'اكتب رقم البلاغ الأول.'; errEl.hidden = false; return; }
    try {
      const data = await api(`/api/public/tickets/${raw}`);
      box.innerHTML = ticketCard(data.ticket);
      wireChat(raw);
      wirePush(raw);
      startLive(raw, data.ticket.messages || []);
    } catch (err) {
      if (err.status === 404) {
        errEl.textContent = 'مفيش بلاغ بالرقم ده. اتأكد من الرقم وجرب تاني.';
      } else if (err.status === 429) {
        errEl.textContent = 'حاولت كتير في وقت قصير. استنى دقيقة وجرب تاني.';
      } else {
        errEl.textContent = 'حصلت مشكلة في الشبكة. جرب تاني.';
      }
      errEl.hidden = false;
    }
  }

  $('lookup').addEventListener('click', lookup);
  $('t-number').addEventListener('keydown', (event) => { if (event.key === 'Enter') lookup(); });

  // ---------- فتح من لينك واتساب: ?n=1041#track ----------
  const params = new URLSearchParams(location.search);
  if (params.get('n')) {
    $('t-number').value = params.get('n');
    showTab('track');
    lookup();
  } else {
    showTab(currentTab());
  }
})();
