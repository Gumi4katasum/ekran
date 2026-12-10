/*
 * Екрани — плеър за телевизора.
 * Написан на стар JavaScript (ES5) нарочно: браузърите на телевизорите и приставките често са остарели.
 */
(function () {
  'use strict';

  var CFG = window.EKRAN_CONFIG;
  var TOKEN_KEY = 'ekran.deviceToken';
  var PAIR_POLL_MS = 3000;            // колко често телевизорът пита "сдвоен ли съм"
  var CONTENT_POLL_MS = 30000;        // колко често проверява за промени в плейлиста
  var RETRY_MS = 5000;                // повторен опит при липса на интернет
  var RELOAD_MS = 6 * 60 * 60 * 1000; // презарежда страницата на 6 часа (срещу натрупана памет)
  var FADE_MS = 800;
  var VIDEO_MAX_MS = 15 * 60 * 1000;  // предпазител, ако видео "забие"

  // ---------- помощни ----------

  var memoryStore = {};
  function store(key, value) {
    try {
      if (value === undefined) { return window.localStorage.getItem(key); }
      if (value === null) { window.localStorage.removeItem(key); } else { window.localStorage.setItem(key, value); }
    } catch (e) {
      if (value === undefined) { return memoryStore[key] || null; }
      if (value === null) { delete memoryStore[key]; } else { memoryStore[key] = value; }
    }
    return null;
  }

  function $(id) { return document.getElementById(id); }
  function show(id) { $(id).className = $(id).className.replace(/\s*hidden/g, ''); }
  function hide(id) { if ($(id).className.indexOf('hidden') < 0) { $(id).className += ' hidden'; } }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) { n.className = cls; }
    if (text !== undefined && text !== null) { n.appendChild(document.createTextNode(String(text))); }
    return n;
  }

  function rpc(name, args, cb) {
    var xhr = new XMLHttpRequest();
    var done = false;
    function finish(err, data) { if (!done) { done = true; cb(err, data); } }
    xhr.open('POST', CFG.supabaseUrl + '/rest/v1/rpc/' + name, true);
    xhr.setRequestHeader('apikey', CFG.supabaseKey);
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.timeout = 15000;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) { return; }
      if (xhr.status >= 200 && xhr.status < 300) {
        var data = null;
        try { data = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch (e) { return finish(new Error('bad json')); }
        finish(null, data);
      } else {
        finish(new Error('HTTP ' + xhr.status));
      }
    };
    xhr.ontimeout = function () { finish(new Error('timeout')); };
    xhr.onerror = function () { finish(new Error('network')); };
    xhr.send(JSON.stringify(args || {}));
  }

  function publicUrl(path) {
    var parts = String(path).split('/');
    for (var i = 0; i < parts.length; i++) { parts[i] = encodeURIComponent(parts[i]); }
    return CFG.supabaseUrl + '/storage/v1/object/public/' + CFG.bucket + '/' + parts.join('/');
  }

  function youtubeId(url) {
    var m = String(url || '').match(/(?:youtu\.be\/|v=|\/embed\/|\/shorts\/|\/live\/)([A-Za-z0-9_-]{11})/);
    return m ? m[1] : null;
  }

  function safeHttpUrl(url) {
    var u = String(url || '');
    return (/^https?:\/\//i).test(u) ? u : null;
  }

  // ---------- мрежов индикатор ----------

  var lastOk = Date.now();
  function markOk() { lastOk = Date.now(); hide('net'); }
  function markFail() { if (Date.now() - lastOk > 60000) { show('net'); } }

  // ---------- сдвояване ----------

  var pairTimer = null;
  var pairSecret = null;
  var pairExpiresAt = 0;

  function formatCode(code) { return code.substr(0, 3) + ' ' + code.substr(3); }

  function startPairing() {
    stopPlayer();
    hide('stage'); hide('empty'); show('pair');
    $('pairCode').textContent = '······';
    $('pairSmall').textContent = 'Свързване…';
    clearTimeout(pairTimer);
    rpc('ekran_pairing_start', {}, function (err, rows) {
      if (err || !rows || !rows.length) {
        markFail();
        $('pairSmall').textContent = 'Няма връзка. Опитвам отново…';
        pairTimer = setTimeout(startPairing, RETRY_MS);
        return;
      }
      markOk();
      pairSecret = rows[0].claim_secret;
      pairExpiresAt = Date.now() + 9.5 * 60 * 1000;
      $('pairCode').textContent = formatCode(rows[0].code);
      $('pairSmall').textContent = 'Кодът е валиден 10 минути';
      pairTimer = setTimeout(pollPairing, PAIR_POLL_MS);
    });
  }

  function pollPairing() {
    if (Date.now() > pairExpiresAt) { return startPairing(); }
    rpc('ekran_pairing_poll', { p_claim_secret: pairSecret }, function (err, token) {
      if (err) { markFail(); pairTimer = setTimeout(pollPairing, RETRY_MS); return; }
      markOk();
      if (typeof token === 'string' && token.length > 20) {
        store(TOKEN_KEY, token);
        pairSecret = null;
        hide('pair');
        startPlayer();
      } else {
        pairTimer = setTimeout(pollPairing, PAIR_POLL_MS);
      }
    });
  }

  // ---------- плейлист ----------

  var contentTimer = null;
  var slideTimer = null;
  var slides = [];
  var signature = '';
  var index = -1;
  var playing = false;
  var front = 'layerA';
  var screenName = '';

  function buildSlides(items) {
    var out = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var dur = Math.max(1, Number(it.duration_s) || 10) * 1000;
      var s = it.settings || {};
      if (it.kind === 'image' && it.storage_path) {
        out.push({ type: 'image', src: publicUrl(it.storage_path), dur: dur, key: it.id });
      } else if (it.kind === 'pdf' && it.pages && it.pages.length) {
        for (var p = 0; p < it.pages.length; p++) {
          out.push({ type: 'image', src: publicUrl(it.pages[p]), dur: dur, key: it.id + ':' + p });
        }
      } else if (it.kind === 'video' && it.storage_path) {
        out.push({ type: 'video', src: publicUrl(it.storage_path), dur: dur, key: it.id });
      } else if (it.kind === 'youtube' && youtubeId(it.url)) {
        var id = youtubeId(it.url);
        out.push({ type: 'frame', key: it.id, dur: dur,
          src: 'https://www.youtube.com/embed/' + id + '?autoplay=1&mute=1&controls=0&loop=1&playlist=' + id + '&rel=0&playsinline=1' });
      } else if (it.kind === 'web' && safeHttpUrl(it.url)) {
        out.push({ type: 'frame', src: safeHttpUrl(it.url), dur: dur, key: it.id });
      } else if (it.kind === 'qr' && it.url) {
        out.push({ type: 'qr', url: String(it.url), title: it.title, caption: s.caption, dur: dur, key: it.id });
      } else if (it.kind === 'google_reviews') {
        out.push({ type: 'reviews', title: s.place || it.title, reviews: s.reviews || [], dur: dur, key: it.id });
      }
    }
    return out;
  }

  function startPlayer() {
    hide('pair');
    clearTimeout(contentTimer);
    loadContent();
  }

  function stopPlayer() {
    playing = false;
    clearTimeout(contentTimer);
    clearTimeout(slideTimer);
    slides = []; signature = ''; index = -1;
    clearLayer($('layerA')); clearLayer($('layerB'));
    $('layerA').className = 'layer'; $('layerB').className = 'layer';
  }

  function loadContent() {
    var token = store(TOKEN_KEY);
    if (!token) { return startPairing(); }
    rpc('ekran_player_content', { p_device_token: token }, function (err, data) {
      if (err) {
        markFail();
        contentTimer = setTimeout(loadContent, slides.length ? CONTENT_POLL_MS : RETRY_MS);
        return;
      }
      markOk();
      if (data === null) {           // екранът е изтрит от таблото
        store(TOKEN_KEY, null);
        return startPairing();
      }
      screenName = (data.screen && data.screen.name) || '';
      var sig = JSON.stringify(data.items || []);
      if (sig !== signature) {
        signature = sig;
        slides = buildSlides(data.items || []);
        if (!slides.length) {
          playing = false;
          clearTimeout(slideTimer);
          hide('stage');
          $('emptyTitle').textContent = screenName;
          show('empty');
        } else {
          hide('empty'); show('stage');
          index = -1;
          playing = true;
          next();   // промяна от таблото → веднага към новото съдържание
        }
      }
      contentTimer = setTimeout(loadContent, CONTENT_POLL_MS);
    });
  }

  function next() {
    clearTimeout(slideTimer);
    if (!playing || !slides.length) { return; }
    var prevKey = index >= 0 && slides[index] ? slides[index].key : null;
    index = (index + 1) % slides.length;
    var slide = slides[index];
    // Един-единствен слайд: не го рисуваме наново, само продължаваме таймера.
    if (slides.length === 1 && prevKey === slide.key && $(front).firstChild) {
      return schedule(slide, null);
    }
    render(slide);
  }

  function schedule(slide, video) {
    clearTimeout(slideTimer);
    if (video) {
      slideTimer = setTimeout(next, VIDEO_MAX_MS);
    } else {
      slideTimer = setTimeout(next, slide.dur);
    }
  }

  function clearLayer(layer) {
    var vids = layer.getElementsByTagName('video');
    for (var i = 0; i < vids.length; i++) { try { vids[i].pause(); vids[i].removeAttribute('src'); vids[i].load(); } catch (e) {} }
    while (layer.firstChild) { layer.removeChild(layer.firstChild); }
  }

  function swapIn(layerId) {
    var old = front;
    front = layerId;
    $(layerId).className = 'layer on';
    $(old).className = 'layer';
    setTimeout(function () { if (front !== old) { clearLayer($(old)); } }, FADE_MS + 100);
  }

  function render(slide) {
    var targetId = front === 'layerA' ? 'layerB' : 'layerA';
    var layer = $(targetId);
    clearLayer(layer);

    if (slide.type === 'image') {
      var img = new Image();
      var settled = false;
      var guard = setTimeout(function () { if (!settled) { settled = true; next(); } }, 15000);
      img.onload = function () {
        if (settled) { return; }
        settled = true; clearTimeout(guard);
        layer.appendChild(img); swapIn(targetId); schedule(slide);
      };
      img.onerror = function () {
        if (settled) { return; }
        settled = true; clearTimeout(guard);
        slideTimer = setTimeout(next, 1000);
      };
      img.src = slide.src;
      return;
    }

    if (slide.type === 'video') {
      var v = document.createElement('video');
      v.muted = true; v.setAttribute('muted', ''); v.setAttribute('playsinline', ''); v.autoplay = true;
      v.preload = 'auto';
      v.onended = function () { next(); };
      v.onerror = function () { slideTimer = setTimeout(next, 1000); };
      v.src = slide.src;
      layer.appendChild(v);
      swapIn(targetId);
      try { var pr = v.play(); if (pr && pr['catch']) { pr['catch'](function () {}); } } catch (e) {}
      schedule(slide, v);
      return;
    }

    if (slide.type === 'frame') {
      var f = document.createElement('iframe');
      f.setAttribute('allow', 'autoplay; encrypted-media');
      f.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
      f.src = slide.src;
      layer.appendChild(f);
      swapIn(targetId);
      schedule(slide);
      return;
    }

    if (slide.type === 'qr') {
      var box = el('div', 'view center qr');
      var holder = el('div', 'qrimg');
      try {
        var qr = window.qrcode(0, 'M');
        qr.addData(unescape(encodeURIComponent(slide.url)));  // UTF-8 за кирилица
        qr.make();
        var qimg = new Image();
        qimg.src = qr.createDataURL(10, 2);
        qimg.alt = '';
        holder.appendChild(qimg);
      } catch (e) {}
      box.appendChild(holder);
      if (slide.title) { box.appendChild(el('div', 't', slide.title)); }
      if (slide.caption) { box.appendChild(el('div', 'c', slide.caption)); }
      layer.appendChild(box);
      swapIn(targetId);
      schedule(slide);
      return;
    }

    if (slide.type === 'reviews') {
      var wrap = el('div', 'view center rev');
      wrap.appendChild(el('div', 'head', slide.title || 'Отзиви'));
      var list = slide.reviews || [];
      for (var i = 0; i < list.length && i < 3; i++) {
        var r = list[i] || {};
        var stars = Math.max(0, Math.min(5, Math.round(Number(r.rating) || 5)));
        var item = el('div', 'item');
        item.appendChild(el('div', 'stars', new Array(stars + 1).join('★') + new Array(6 - stars).join('☆')));
        if (r.text) { item.appendChild(el('div', 'text', '„' + r.text + '“')); }
        if (r.author) { item.appendChild(el('div', 'who', r.author)); }
        wrap.appendChild(item);
      }
      layer.appendChild(wrap);
      swapIn(targetId);
      schedule(slide);
      return;
    }

    slideTimer = setTimeout(next, 500);
  }

  // ---------- цял екран, будност, презареждане ----------

  function goFullscreen() {
    var d = document.documentElement;
    var fn = d.requestFullscreen || d.webkitRequestFullscreen || d.mozRequestFullScreen || d.msRequestFullscreen;
    if (fn) { try { var r = fn.call(d); if (r && r['catch']) { r['catch'](function () {}); } } catch (e) {} }
    hide('hint');
  }

  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.msFullscreenElement);
  }

  document.addEventListener('keydown', function (e) {
    var k = e.keyCode;
    if (k === 13 || k === 32) { goFullscreen(); }
  });
  document.addEventListener('click', goFullscreen);

  var wakeLock = null;
  function keepAwake() {
    try {
      if (navigator.wakeLock && navigator.wakeLock.request) {
        navigator.wakeLock.request('screen').then(function (l) { wakeLock = l; })['catch'](function () {});
      }
    } catch (e) {}
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') { keepAwake(); }
  });

  setInterval(function () {
    // Презарежда само ако има интернет, иначе страницата няма да се отвори отново.
    if (Date.now() - lastOk < 60000) { window.location.reload(); }
  }, RELOAD_MS);

  // ---------- старт ----------

  if (/[?&]reset=1/.test(window.location.search)) { store(TOKEN_KEY, null); }

  keepAwake();
  if ((document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen) && !isFullscreen()) {
    show('hint');
    setTimeout(function () { hide('hint'); }, 10000);
  }

  if (store(TOKEN_KEY)) { startPlayer(); } else { startPairing(); }

  // за тестове
  window.__ekran = { state: function () { return { slides: slides.length, index: index, playing: playing, screen: screenName }; } };
})();
