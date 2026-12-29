'use strict';
/* هوية الشغل في كل الصفحات:
   1) لون التطبيق — بيتحفظ على الجهاز ده بس (localStorage) وبيتطبق قبل ما الصفحة تترسم.
      الافتراضي: الأخضر الغامق.
   2) شعار الشغل — بيتحفظ على السيرفر، فبيبان عند الكل. الإدارة بترفعه من الإعدادات. */
(function () {
  // ================= اللون =================
  var KEY = 'fa-theme';
  var DEFAULT = 'green';
  var THEMES = {
    green: { label: 'أخضر غامق', hint: 'شكل نت وان الأساسي', meta: '#0f3d34' },
    red: { label: 'أحمر', hint: 'نفس الشكل بلون أحمر', meta: '#7d1712' },
  };
  var ORDER = ['green', 'red'];

  function read() {
    try {
      var saved = localStorage.getItem(KEY);
      if (saved && THEMES[saved]) return saved;
    } catch (e) { /* التخزين مقفول */ }
    return DEFAULT;
  }

  function apply(name) {
    var theme = THEMES[name] ? name : DEFAULT;
    document.documentElement.setAttribute('data-theme', theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEMES[theme].meta);
    return theme;
  }

  function save(name) {
    try { localStorage.setItem(KEY, name); } catch (e) { /* التخزين مقفول */ }
  }

  function current() {
    return document.documentElement.getAttribute('data-theme') || DEFAULT;
  }

  function sync(box) {
    var now = current();
    var buttons = box.querySelectorAll('[data-theme-choice]');
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].setAttribute('aria-pressed', buttons[i].getAttribute('data-theme-choice') === now ? 'true' : 'false');
    }
  }

  // الاختيار ممكن يكون في أكتر من مكان في نفس الصفحة (فوق في الهيدر وفي الإعدادات)،
  // فلازم يتزامنوا كلهم مع بعض.
  function syncAll() {
    var boxes = document.querySelectorAll('[data-theme-options], [data-theme-mini]');
    for (var i = 0; i < boxes.length; i += 1) sync(boxes[i]);
  }

  function option(name) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fa-option';
    btn.setAttribute('data-theme-choice', name);

    var swatch = document.createElement('span');
    swatch.className = 'fa-swatch fa-swatch-' + name;
    swatch.setAttribute('aria-hidden', 'true');

    var text = document.createElement('span');
    text.className = 'fa-option-text';
    var label = document.createElement('span');
    label.className = 'fa-option-label';
    label.textContent = THEMES[name].label;
    var hint = document.createElement('span');
    hint.className = 'fa-option-hint';
    hint.textContent = THEMES[name].hint;
    text.appendChild(label);
    text.appendChild(hint);

    btn.appendChild(swatch);
    btn.appendChild(text);
    btn.addEventListener('click', function () {
      save(apply(name));
      syncAll();
    });
    return btn;
  }

  // فوق في الهيدر: دايرة صغيرة لكل لون، دوسة واحدة وبس.
  function miniOption(name) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fa-swatchbtn fa-swatchbtn-' + name;
    btn.setAttribute('data-theme-choice', name);
    btn.setAttribute('aria-pressed', 'false');
    btn.setAttribute('aria-label', THEMES[name].label);
    btn.title = THEMES[name].label;
    btn.addEventListener('click', function () {
      save(apply(name));
      syncAll();
    });
    return btn;
  }

  function renderMinis() {
    var boxes = document.querySelectorAll('[data-theme-mini]');
    for (var i = 0; i < boxes.length; i += 1) {
      var box = boxes[i];
      if (box.getAttribute('data-ready')) continue;
      box.setAttribute('data-ready', '1');
      for (var j = 0; j < ORDER.length; j += 1) box.appendChild(miniOption(ORDER[j]));
    }
  }

  function renderPickers() {
    var boxes = document.querySelectorAll('[data-theme-options]');
    for (var i = 0; i < boxes.length; i += 1) {
      var box = boxes[i];
      if (!box.getAttribute('data-ready')) {
        box.setAttribute('data-ready', '1');
        for (var j = 0; j < ORDER.length; j += 1) box.appendChild(option(ORDER[j]));
      }
      sync(box);
      var wrap = box.closest('[data-theme-picker]');
      if (wrap) wrap.hidden = false;
    }
  }

  apply(read());

  // ================= الشعار =================
  var LOGO_KEY = 'fa-logo';
  var MAX_SIDE = 256;         // أقصى طول للضلع بعد التصغير (الشعار في الهيدر 46px)
  var MAX_CHARS = 32 * 1024;  // الهدف: صورة صغيرة ترفع بسرعة على نت الموبايل
  var HARD_MAX_CHARS = 380 * 1024; // نفس حد السيرفر، لو التصغير مش كفاية
  var SAVE_TIMEOUT_MS = 20000; // أقصى وقت للمحاولة الواحدة قبل ما نقول إنها فشلت
  var SAVE_TRIES = 2;          // محاولة + إعادة واحدة لو النت قطع

  function cachedLogo() {
    try { return localStorage.getItem(LOGO_KEY) || ''; } catch (e) { return ''; }
  }

  function cacheLogo(url) {
    try {
      if (url) localStorage.setItem(LOGO_KEY, url);
      else localStorage.removeItem(LOGO_KEY);
    } catch (e) { /* التخزين مقفول أو اتملى */ }
  }

  function applyLogo(url) {
    var brands = document.querySelectorAll('.fa-brand');
    for (var i = 0; i < brands.length; i += 1) {
      var brand = brands[i];
      var img = brand.querySelector('.fa-logo');
      if (!url) {
        if (img && img.parentNode) img.parentNode.removeChild(img);
        continue;
      }
      if (!img) {
        img = document.createElement('img');
        img.className = 'fa-logo';
        img.alt = '';
        brand.insertBefore(img, brand.firstChild);
      }
      if (img.getAttribute('src') !== url) img.setAttribute('src', url);
    }
  }

  // ================= رفع الشعار (الإدارة) =================
  // بنصغّر الصورة وبنرمّزها بأصغر صيغة تنفع (webp ثم jpeg ثم png) عشان الرفع
  // على نت الموبايل يخلص بسرعة. الهدف ٣٢ كيلو، ولو مش عارفين نوصل له بنرجّع
  // أصغر حاجة طلعت (السيرفر بيقبل لحد ٣٨٠ كيلو).
  function shrink(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('read_failed')); };
      reader.onload = function () {
        var image = new Image();
        image.onerror = function () { reject(new Error('image_failed')); };
        image.onload = function () {
          try {
            var srcW = image.width || image.naturalWidth || 1;
            var srcH = image.height || image.naturalHeight || 1;
            var scale = Math.min(1, MAX_SIDE / Math.max(srcW, srcH));
            var w = Math.max(1, Math.round(srcW * scale));
            var h = Math.max(1, Math.round(srcH * scale));
            resolve(encode(image, w, h));
          } catch (e) {
            reject(new Error('encode_failed'));
          }
        };
        image.src = String(reader.result);
      };
      reader.readAsDataURL(file);
    });
  }

  function draw(image, w, h, background) {
    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');
    if (background) {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.drawImage(image, 0, 0, w, h);
    return canvas;
  }

  function encode(image, w, h) {
    var clear = draw(image, w, h, null);     // webp بيسيب الشفافية زي ما هي
    var flat = draw(image, w, h, '#ffffff'); // jpeg ملهوش شفافية، فخلفية بيضا
    var tries = [
      [clear, 'image/webp', 0.85],
      [clear, 'image/webp', 0.7],
      [flat, 'image/jpeg', 0.85],
      [flat, 'image/jpeg', 0.65],
      [flat, 'image/jpeg', 0.5],
      [clear, 'image/png', undefined],
    ];
    var smallest = '';
    for (var i = 0; i < tries.length; i += 1) {
      var url = '';
      try {
        url = tries[i][0].toDataURL(tries[i][1], tries[i][2]);
      } catch (e) { continue; }
      // المتصفح اللي مش بيعرف الصيغة بيرجّع png، فمش بنعتبرها نجحت
      if (!url || url.indexOf('data:' + tries[i][1]) !== 0) continue;
      if (!smallest || url.length < smallest.length) smallest = url;
      if (url.length <= MAX_CHARS) return url;
    }
    if (smallest && smallest.length <= HARD_MAX_CHARS) return smallest;
    throw new Error('too_big');
  }

  function initLogoPicker() {
    var wrap = document.querySelector('[data-logo-picker]');
    if (!wrap) return null;
    var preview = wrap.querySelector('[data-logo-preview]');
    var img = wrap.querySelector('[data-logo-img]');
    var state = wrap.querySelector('[data-logo-state]');
    var remove = wrap.querySelector('[data-logo-remove]');
    var file = wrap.querySelector('[data-logo-file]');
    var error = wrap.querySelector('[data-logo-error]');
    var saved = cachedLogo();
    var busy = false;

    function show(url) {
      if (url) {
        img.setAttribute('src', url);
        preview.hidden = false;
        remove.hidden = false;
        state.textContent = 'الشعار ده ظاهر فوق في كل الصفحات.';
      } else {
        img.removeAttribute('src');
        preview.hidden = true;
        remove.hidden = true;
        state.textContent = 'مفيش شعار مرفوع. الهيدر زي ما هو دلوقتي.';
      }
    }

    // الرفع نفسه: مهلة محددة ومحاولة تانية، عشان الشاشة متفضلش على
    // «بيتحفظ…» للأبد لو النت قطع أو السيرفر اتأخر (ده اللي حصل فعلًا).
    function send(url) {
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = null;
      if (ctrl) timer = setTimeout(function () { ctrl.abort(); }, SAVE_TIMEOUT_MS);
      var opts = {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logo: url }),
      };
      if (ctrl) opts.signal = ctrl.signal;
      return fetch('/api/admin/settings', opts).then(function (res) {
        return res.json().then(function (data) {
          return { ok: res.ok, status: res.status, data: data || {} };
        }, function () {
          return { ok: false, status: res.status, data: {} };
        });
      }).then(function (out) {
        if (timer) clearTimeout(timer);
        return out;
      }, function (err) {
        if (timer) clearTimeout(timer);
        throw err;
      });
    }

    function saveMessage(err) {
      var code = (err && err.code) || '';
      if (code === 'logo_too_big') return 'الصورة كبيرة أوي على السيرفر. جرّب صورة أصغر.';
      if (code === 'bad_logo') return 'الصورة دي مش مقبولة. جرّب صورة PNG أو JPG.';
      if (code === 'too_big') return 'الصورة كبيرة أوي. جرّب صورة أصغر.';
      if (code === 'image_failed' || code === 'read_failed') return 'مش عارف أقرا الصورة دي. جرّب صورة تانية.';
      if (err && err.name === 'AbortError') return 'الرفع اتأخر والنت قطع. جرّب تاني لما الشبكة تبقى أحسن.';
      return 'مش عارف أحفظ الشعار دلوقتي. جرّب تاني.';
    }

    function put(url) {
      if (busy) return;
      busy = true;
      error.hidden = true;
      state.textContent = 'بيتحفظ…';

      function attempt(n) {
        return send(url).then(function (out) {
          if (out.ok) return out;
          var err = new Error((out.data && out.data.error) || 'save_failed');
          err.code = err.message;
          err.status = out.status;
          throw err;
        }).catch(function (err) {
          // النت اللي بيقطع أو السيرفر اللي بيرد 500: محاولة تانية على طول.
          // لكن لو المحاولة نفسها اتأخرت لحد المهلة، إعادة تانية مش هتفيد،
          // فبنقول للعميل على طول بدل ما نخليه يستنى ضعف الوقت.
          var again = err.name !== 'AbortError' && (!err.status || err.status >= 500);
          if (n < SAVE_TRIES && again) return attempt(n + 1);
          throw err;
        });
      }

      attempt(1).then(function (out) {
        busy = false;
        saved = (out.data && out.data.settings && out.data.settings.logo) || '';
        cacheLogo(saved);
        applyLogo(saved);
        show(saved);
      }).catch(function (err) {
        // فشل: الشعار القديم بيفضل زي ما هو، والرسالة بتقول إيه اللي حصل.
        busy = false;
        show(saved);
        error.textContent = saveMessage(err);
        error.hidden = false;
      });
    }

    file.addEventListener('change', function () {
      var picked = file.files && file.files[0];
      if (!picked) return;
      error.hidden = true;
      if (!/^image\//.test(picked.type || '')) {
        error.textContent = 'اختار صورة (PNG أو JPG).';
        error.hidden = false;
        file.value = '';
        return;
      }
      state.textContent = 'بنجهّز الصورة…';
      shrink(picked).then(function (dataUrl) {
        show(dataUrl);
        put(dataUrl);
      }).catch(function (err) {
        show(saved);
        error.textContent = saveMessage(err);
        error.hidden = false;
      }).then(function () { file.value = ''; });
    });

    remove.addEventListener('click', function () { put(null); });

    show(saved);
    wrap.hidden = false;
    return { show: show, setSaved: function (url) { saved = url || ''; show(saved); } };
  }

  // ================= التشغيل =================
  function loadBranding() {
    var picker = initLogoPicker();
    var cached = cachedLogo();
    if (cached) applyLogo(cached);
    fetch('/api/public/biz', { credentials: 'same-origin' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (!data) return;
        var logo = typeof data.logo === 'string' ? data.logo : '';
        if (logo !== cached) {
          cacheLogo(logo);
          applyLogo(logo);
        }
        if (picker) picker.setSaved(logo);
      })
      .catch(function () { /* أوفلاين: الشعار المحفوظ على الجهاز كفاية */ });
  }

  function start() {
    renderPickers();
    renderMinis();
    syncAll();
    loadBranding();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }

  // للاستخدام من أي صفحة لو احتاجت تغيّر اللون من كود.
  window.FA_THEME = {
    get: current,
    set: function (name) {
      save(apply(name));
      renderPickers();
      renderMinis();
      syncAll();
    },
  };
})();
