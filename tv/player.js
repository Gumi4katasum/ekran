/*
 * Екрани — плеър за телевизора (версия 2: плейлист на цял екран или сцена със зони).
 * Написан на стар JavaScript (ES5) нарочно: браузърите на телевизорите и приставките често са остарели.
 */
(function () {
  'use strict';

  var PLAYER_VERSION = 3;
  var CFG = window.EKRAN_CONFIG;
  var TOKEN_KEY = 'ekran.deviceToken';
  var RELOADED_KEY = 'ekran.reloadedAt';
  var PAIR_POLL_MS = 3000;            // колко често телевизорът пита "сдвоен ли съм"
  var CONTENT_POLL_MS = 30000;        // колко често проверява за промени
  var RETRY_MS = 5000;                // повторен опит при липса на интернет
  var RELOAD_MS = 6 * 60 * 60 * 1000; // презарежда страницата на 6 часа (срещу натрупана памет)
  var FADE_MS = 800;
  var VIDEO_MAX_MS = 15 * 60 * 1000;  // предпазител, ако видео "забие"

  var LAYOUTS = {   // [ляво, горе, ширина, височина] в проценти
    split:     { left: [0, 0, 50, 100], right: [50, 0, 50, 100] },
    main_side: { main: [0, 0, 70, 100], side_top: [70, 0, 30, 50], side_bottom: [70, 50, 30, 50] },
    main_bar:  { main: [0, 0, 100, 88], bar: [0, 88, 100, 12] }
  };
  var DAYS = ['неделя', 'понеделник', 'вторник', 'сряда', 'четвъртък', 'петък', 'събота'];
  var MONTHS = ['януари', 'февруари', 'март', 'април', 'май', 'юни', 'юли', 'август', 'септември', 'октомври', 'ноември', 'декември'];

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
  function pad2(n) { return n < 10 ? '0' + n : String(n); }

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

  function clearNode(node) {
    var vids = node.getElementsByTagName('video');
    for (var i = 0; i < vids.length; i++) { try { vids[i].pause(); vids[i].removeAttribute('src'); vids[i].load(); } catch (e) {} }
    while (node.firstChild) { node.removeChild(node.firstChild); }
  }

  // ---------- мрежов индикатор ----------

  var lastOk = Date.now();
  function markOk() { lastOk = Date.now(); hide('net'); }
  function markFail() { if (Date.now() - lastOk > 60000) { show('net'); } }

  // ---------- часовник (общ за всички зони) ----------

  var clocks = [];   // {time: el, date: el|null}
  function tickClocks() {
    var d = new Date();
    var t = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    var ds = DAYS[d.getDay()] + ', ' + d.getDate() + ' ' + MONTHS[d.getMonth()];
    for (var i = 0; i < clocks.length; i++) {
      if (clocks[i].time.textContent !== t) { clocks[i].time.textContent = t; }
      if (clocks[i].date && clocks[i].date.textContent !== ds) { clocks[i].date.textContent = ds; }
    }
  }
  setInterval(tickClocks, 1000);

  // ---------- кеш на снимки и видео ----------
  // Всеки файл се тегли от Supabase само ВЕДНЪЖ и после се пуска от паметта на телевизора.
  // Иначе браузърът на телевизора тегли видеото наново при всяко завъртане и изяжда трафика (лимит 5 GB/месец).
  // Cache Storage пази файловете и след презареждане на страницата; без него (стари телевизори) — само в паметта.
  var MEDIA_CACHE = 'ekran-media-v1';
  var MEDIA_WAIT_MS = 20000;           // ако файлът не е изтеглен дотогава, пускаме го направо (за да не стои празно)
  var mediaMem = {};                   // адрес -> { url: blob-адрес | null, waiters: [] }
  var mediaStats = { net: 0, disk: 0, bytes: 0 };

  function isStorageUrl(src) { return String(src).indexOf(CFG.supabaseUrl + '/storage/') === 0; }

  function xhrBlob(src, cb) {
    try {
      var x = new XMLHttpRequest();
      x.open('GET', src, true);
      x.responseType = 'blob';
      x.onload = function () {
        if (x.status === 200 && x.response) { mediaStats.net++; mediaStats.bytes += x.response.size || 0; cb(x.response); } else { cb(null); }
      };
      x.onerror = function () { cb(null); };
      x.send();
    } catch (e) { cb(null); }
  }

  function loadBlob(src, cb) {
    if (window.caches && window.fetch && window.Promise) {
      var fromNet = false;
      caches.open(MEDIA_CACHE).then(function (c) {
        return c.match(src).then(function (hit) {
          if (hit) { mediaStats.disk++; return hit.blob(); }
          fromNet = true;
          return fetch(src).then(function (r) {
            if (!r.ok) { throw new Error('HTTP ' + r.status); }
            return r.blob().then(function (b) {
              mediaStats.net++; mediaStats.bytes += b.size || 0;
              var type = b.type || r.headers.get('content-type') || '';
              return c.put(src, new Response(b, { headers: { 'content-type': type } }))['catch'](function () {}).then(function () { return b; });
            });
          });
        });
      }).then(cb, function () { if (fromNet) { cb(null); } else { xhrBlob(src, cb); } });
      return;
    }
    xhrBlob(src, cb);
  }

  // Дава адрес за пускане: от паметта, ако вече е изтеглен; иначе го тегли веднъж.
  function mediaUrl(src, cb) {
    if (!isStorageUrl(src) || !window.URL || !URL.createObjectURL) { return cb(src); }
    var e = mediaMem[src];
    if (e && e.url) { return cb(e.url); }
    if (e) { e.waiters.push(cb); return; }
    e = mediaMem[src] = { url: null, waiters: [cb] };
    loadBlob(src, function (blob) {
      if (blob) { e.url = URL.createObjectURL(blob); } else { delete mediaMem[src]; }   // неуспех → следващия път пак опит
      var w = e.waiters; e.waiters = [];
      for (var i = 0; i < w.length; i++) { w[i](e.url || src); }
    });
  }

  // Чисти файловете, които вече не са в нито един плейлист/сцена на този екран.
  function pruneMedia(used) {
    for (var k in mediaMem) {
      if (mediaMem.hasOwnProperty(k) && !used[k] && mediaMem[k].url) {
        try { URL.revokeObjectURL(mediaMem[k].url); } catch (e) {}
        delete mediaMem[k];
      }
    }
    if (window.caches && window.Promise) {
      caches.open(MEDIA_CACHE).then(function (c) {
        return c.keys().then(function (keys) {
          for (var i = 0; i < keys.length; i++) { if (!used[keys[i].url]) { c['delete'](keys[i]); } }
        });
      })['catch'](function () {});
    }
  }

  // Тегли предварително всичко от текущото съдържание — едно по едно, за да не задръства интернета.
  function prefetchMedia(used) {
    var list = [];
    for (var k in used) { if (used.hasOwnProperty(k) && isStorageUrl(k)) { list.push(k); } }
    (function step(i) { if (i < list.length) { mediaUrl(list[i], function () { step(i + 1); }); } })(0);
  }

  // ---------- слайдове ----------

  // всички снимки/видеа, които този екран показва сега (плейлист или всички зони на сцената + логото)
  function usedMedia(data) {
    var used = {}, lists = [data.items || []], zs = (data.scene && data.scene.zones) || [];
    for (var z = 0; z < zs.length; z++) { if (zs[z] && zs[z].items) { lists.push(zs[z].items); } }
    for (var l = 0; l < lists.length; l++) {
      var sl = buildSlides(lists[l]);
      for (var i = 0; i < sl.length; i++) { if (sl[i].type === 'image' || sl[i].type === 'video') { used[sl[i].src] = true; } }
    }
    if (data.org && data.org.logo_path) { used[publicUrl(data.org.logo_path)] = true; }
    return used;
  }

  function buildSlides(items) {
    var out = [];
    items = items || [];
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

  // Един "въртящ се" участък: целият екран или една зона от сцена.
  function ZonePlayer(box) {
    this.box = box;
    this.a = el('div', 'layer');
    this.b = el('div', 'layer');
    box.appendChild(this.a);
    box.appendChild(this.b);
    this.front = this.a;
    this.slides = [];
    this.index = -1;
    this.timer = null;
    this.alive = true;
    this.key = null;
  }

  ZonePlayer.prototype.set = function (slides, key) {
    if (key === this.key) { return; }
    this.key = key;
    this.slides = slides;
    this.index = -1;
    this.next();
  };

  ZonePlayer.prototype.destroy = function () {
    this.alive = false;
    clearTimeout(this.timer);
    clearNode(this.a); clearNode(this.b);
    this.a.className = 'layer'; this.b.className = 'layer';
  };

  ZonePlayer.prototype.next = function () {
    clearTimeout(this.timer);
    if (!this.alive) { return; }
    if (!this.slides.length) {
      clearNode(this.a); clearNode(this.b);
      this.a.className = 'layer'; this.b.className = 'layer';
      return;
    }
    var prevKey = this.index >= 0 && this.slides[this.index] ? this.slides[this.index].key : null;
    this.index = (this.index + 1) % this.slides.length;
    var slide = this.slides[this.index];
    // Един-единствен слайд: не го рисуваме наново, само продължаваме таймера.
    if (this.slides.length === 1 && prevKey === slide.key && this.front.firstChild) {
      return this.schedule(slide, false);
    }
    this.render(slide);
  };

  ZonePlayer.prototype.schedule = function (slide, isVideo) {
    var self = this;
    clearTimeout(this.timer);
    this.timer = setTimeout(function () { self.next(); }, isVideo ? VIDEO_MAX_MS : slide.dur);
  };

  ZonePlayer.prototype.swapIn = function (layer) {
    var self = this;
    var old = this.front;
    this.front = layer;
    layer.className = 'layer on';
    if (old !== layer) {
      old.className = 'layer';
      setTimeout(function () { if (self.front !== old) { clearNode(old); } }, FADE_MS + 100);
    }
  };

  ZonePlayer.prototype.render = function (slide) {
    if (slide.type !== 'image' && slide.type !== 'video') { return this.renderNow(slide); }
    var self = this, tok = this.renderTok = (this.renderTok || 0) + 1, done = false;
    var go = function (url) {
      if (done || !self.alive || tok !== self.renderTok) { return; }
      done = true; clearTimeout(slow);
      var s = {}; for (var k in slide) { if (slide.hasOwnProperty(k)) { s[k] = slide[k]; } }
      s.src = url;
      self.renderNow(s);
    };
    var slow = setTimeout(function () { go(slide.src); }, MEDIA_WAIT_MS);
    mediaUrl(slide.src, go);
  };

  ZonePlayer.prototype.renderNow = function (slide) {
    var self = this;
    var layer = this.front === this.a ? this.b : this.a;
    clearNode(layer);

    if (slide.type === 'image') {
      var img = new Image();
      var settled = false;
      var guard = setTimeout(function () { if (!settled) { settled = true; self.next(); } }, 15000);
      img.onload = function () {
        if (settled || !self.alive) { return; }
        settled = true; clearTimeout(guard);
        layer.appendChild(img); self.swapIn(layer); self.schedule(slide, false);
      };
      img.onerror = function () {
        if (settled || !self.alive) { return; }
        settled = true; clearTimeout(guard);
        self.timer = setTimeout(function () { self.next(); }, 1000);
      };
      img.src = slide.src;
      return;
    }

    if (slide.type === 'video') {
      var v = document.createElement('video');
      v.muted = true; v.setAttribute('muted', ''); v.setAttribute('playsinline', ''); v.autoplay = true;
      v.preload = 'auto';
      if (this.slides.length === 1) { v.loop = true; v.setAttribute('loop', ''); }   // само едно видео → върти се
      v.onended = function () { if (self.alive) { self.next(); } };
      v.onerror = function () { if (self.alive) { self.timer = setTimeout(function () { self.next(); }, 1000); } };
      v.src = slide.src;
      layer.appendChild(v);
      this.swapIn(layer);
      try { var pr = v.play(); if (pr && pr['catch']) { pr['catch'](function () {}); } } catch (e) {}
      this.schedule(slide, true);
      return;
    }

    if (slide.type === 'frame') {
      var f = document.createElement('iframe');
      f.setAttribute('allow', 'autoplay; encrypted-media');
      f.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
      f.src = slide.src;
      layer.appendChild(f);
      this.swapIn(layer);
      this.schedule(slide, false);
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
      this.swapIn(layer);
      this.schedule(slide, false);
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
      this.swapIn(layer);
      this.schedule(slide, false);
      return;
    }

    this.timer = setTimeout(function () { self.next(); }, 500);
  };

  // ---------- режим "плейлист на цял екран" ----------

  var stagePlayer = null;

  function showPlaylist(items) {
    destroyScene();
    var slides = buildSlides(items);
    if (!slides.length) {
      if (stagePlayer) { stagePlayer.destroy(); stagePlayer = null; }
      hide('stage');
      $('emptyTitle').textContent = screenName;
      show('empty');
      return;
    }
    hide('empty');
    show('stage');
    $('stage').style.fontSize = (window.innerHeight / 100) + 'px';
    if (!stagePlayer) { stagePlayer = new ZonePlayer($('stage')); }
    stagePlayer.set(slides, JSON.stringify(items));
  }

  function destroyStage() {
    if (stagePlayer) { stagePlayer.destroy(); stagePlayer = null; }
    hide('stage');
  }

  // ---------- режим "сцена" ----------

  var sceneLayout = null;   // текуща подредба + размер на прозореца
  var zones = {};           // име на зона -> { key, box, player }

  function destroyScene() {
    for (var k in zones) { if (zones.hasOwnProperty(k) && zones[k].player) { zones[k].player.destroy(); } }
    zones = {};
    clocks = [];
    sceneLayout = null;
    clearNode($('scene'));
    hide('scene');
  }

  function zoneRect(layout, name) {
    var r = (LAYOUTS[layout] || {})[name];
    if (!r) { return null; }
    var W = window.innerWidth, H = window.innerHeight;
    return { x: Math.round(W * r[0] / 100), y: Math.round(H * r[1] / 100), w: Math.round(W * r[2] / 100), h: Math.round(H * r[3] / 100) };
  }

  function logoImg(org) {
    if (!org || !org.logo_path) { return null; }
    var i = new Image();
    i.alt = '';
    mediaUrl(publicUrl(org.logo_path), function (u) { i.src = u; });
    return i;
  }

  function buildClock(box, rect, withDate) {
    var wrap = el('div', 'view center panel');
    var t = el('div', null, '');
    t.style.fontWeight = '500';
    t.style.lineHeight = '1';
    t.style.fontSize = Math.round(Math.min(rect.h * 0.3, rect.w * 0.19)) + 'px';
    wrap.appendChild(t);
    var d = null;
    if (withDate) {
      d = el('div', null, '');
      d.style.color = '#d3d1c7';
      d.style.marginTop = Math.round(rect.h * 0.04) + 'px';
      d.style.padding = '0 4%';
      d.style.fontSize = Math.round(Math.min(rect.h * 0.08, rect.w * 0.055)) + 'px';
      wrap.appendChild(d);
    }
    box.appendChild(wrap);
    clocks.push({ time: t, date: d });
  }

  function buildText(box, rect, text) {
    var wrap = el('div', 'view center panel');
    var len = String(text || '').length;
    var p = el('div', 'ptext', text || '');
    var factor = len < 30 ? 0.13 : (len < 80 ? 0.09 : (len < 200 ? 0.065 : 0.05));
    p.style.fontSize = Math.round(Math.min(rect.h, rect.w * 0.8) * factor) + 'px';
    wrap.appendChild(p);
    box.appendChild(wrap);
  }

  function buildLogo(box, rect, org) {
    var img = logoImg(org);
    if (img) {
      var wrap = el('div', 'view logo-box');
      wrap.appendChild(img);
      box.appendChild(wrap);
    } else {
      buildText(box, rect, (org && org.name) || '');   // още няма качено лого → името на обекта
    }
  }

  function buildBar(box, rect, z, org) {
    var s = z.settings || {};
    var wrap = el('div', 'view bar');
    var leftEdge = 1.5, rightEdge = 1.5;
    if (s.logo && org && org.logo_path) {
      var lb = el('div', 'blogo');
      lb.appendChild(logoImg(org));
      wrap.appendChild(lb);
      leftEdge = 15.5;
    }
    if (s.clock) {
      var c = el('div', 'bclock', '');
      c.style.lineHeight = rect.h + 'px';
      wrap.appendChild(c);
      clocks.push({ time: c, date: null });
      rightEdge = 16;
    }
    if (z.text) {
      var m = el('div', 'marq');
      m.style.left = leftEdge + '%';
      m.style.right = rightEdge + '%';
      m.style.lineHeight = rect.h + 'px';
      var span = el('span', null, z.text);
      m.appendChild(span);
      wrap.appendChild(m);
      // скорост: около 1/14 от ширината на екрана в секунда
      setTimeout(function () {
        var w = span.offsetWidth || 2000;
        var dur = Math.max(6, w / (window.innerWidth / 14));
        span.style.webkitAnimationDuration = dur + 's';
        span.style.animationDuration = dur + 's';
      }, 50);
    }
    box.appendChild(wrap);
  }

  function showScene(scene, org) {
    destroyStage();
    hide('empty');
    var layoutKey = scene.layout + '|' + window.innerWidth + 'x' + window.innerHeight + '|' + (org && org.logo_path);
    if (layoutKey !== sceneLayout) {
      destroyScene();
      sceneLayout = layoutKey;
    }
    show('scene');
    var seen = {};
    var list = scene.zones || [];
    for (var i = 0; i < list.length; i++) {
      var z = list[i];
      var rect = zoneRect(scene.layout, z.zone);
      if (!rect) { continue; }
      seen[z.zone] = true;
      var key = JSON.stringify(z);
      var cur = zones[z.zone];
      if (cur && cur.key === key) { continue; }
      // Плейлист в същата зона: само сменяме слайдовете, без да рисуваме зоната наново.
      if (cur && cur.player && z.kind === 'playlist') {
        cur.key = key;
        cur.player.set(buildSlides(z.items), JSON.stringify(z.items));
        continue;
      }
      if (cur) { removeZone(z.zone); }
      zones[z.zone] = buildZone(z, rect, org, key);
    }
    for (var name in zones) {
      if (zones.hasOwnProperty(name) && !seen[name]) { removeZone(name); }
    }
    tickClocks();
  }

  function removeZone(name) {
    var cur = zones[name];
    if (!cur) { return; }
    if (cur.player) { cur.player.destroy(); }
    // махаме часовниците от тази зона
    var keep = [];
    for (var i = 0; i < clocks.length; i++) { if (!cur.box.contains(clocks[i].time)) { keep.push(clocks[i]); } }
    clocks = keep;
    if (cur.box.parentNode) { cur.box.parentNode.removeChild(cur.box); }
    delete zones[name];
  }

  function buildZone(z, rect, org, key) {
    var box = el('div', 'zone');
    box.style.left = rect.x + 'px';
    box.style.top = rect.y + 'px';
    box.style.width = rect.w + 'px';
    box.style.height = rect.h + 'px';
    box.style.fontSize = (rect.h / 100) + 'px';
    $('scene').appendChild(box);
    var entry = { key: key, box: box, player: null };
    if (z.kind === 'playlist') {
      entry.player = new ZonePlayer(box);
      entry.player.set(buildSlides(z.items), JSON.stringify(z.items));
    } else if (z.kind === 'clock') {
      buildClock(box, rect, true);
    } else if (z.kind === 'text') {
      if (z.zone === 'bar') { buildBar(box, rect, z, org); } else { buildText(box, rect, z.text); }
    } else if (z.kind === 'logo') {
      buildLogo(box, rect, org);
    }
    return entry;
  }

  // ---------- сдвояване ----------

  var pairTimer = null;
  var pairSecret = null;
  var pairExpiresAt = 0;

  function formatCode(code) { return code.substr(0, 3) + ' ' + code.substr(3); }

  function startPairing() {
    stopPlayer();
    hide('empty'); show('pair');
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

  // ---------- съдържание ----------

  var contentTimer = null;
  var screenName = '';
  var lastSig = '';

  function startPlayer() {
    hide('pair');
    clearTimeout(contentTimer);
    loadContent();
  }

  function stopPlayer() {
    clearTimeout(contentTimer);
    lastSig = '';
    destroyStage();
    destroyScene();
  }

  function maybeUpgrade(data) {
    // Ако базата иска по-нова версия на плеъра — презареждаме (най-много веднъж на 10 минути).
    if (!data || !data.min_player || data.min_player <= PLAYER_VERSION) { return false; }
    var last = Number(store(RELOADED_KEY) || 0);
    if (Date.now() - last < 10 * 60 * 1000) { return false; }
    store(RELOADED_KEY, String(Date.now()));
    window.location.reload();
    return true;
  }

  function loadContent() {
    var token = store(TOKEN_KEY);
    if (!token) { return startPairing(); }
    rpc('ekran_player_content', { p_device_token: token }, function (err, data) {
      if (err) {
        markFail();
        contentTimer = setTimeout(loadContent, lastSig ? CONTENT_POLL_MS : RETRY_MS);
        return;
      }
      markOk();
      if (data === null) {           // екранът е изтрит от таблото
        store(TOKEN_KEY, null);
        return startPairing();
      }
      if (maybeUpgrade(data)) { return; }
      screenName = (data.screen && data.screen.name) || '';
      var sig = JSON.stringify([data.scene || null, data.items || [], data.org || null, window.innerWidth, window.innerHeight]);
      if (sig !== lastSig) {
        lastSig = sig;
        if (data.scene) { showScene(data.scene, data.org); } else { showPlaylist(data.items || []); }
        var used = usedMedia(data);
        pruneMedia(used); prefetchMedia(used);
      }
      contentTimer = setTimeout(loadContent, CONTENT_POLL_MS);
    });
  }

  window.addEventListener('resize', function () {
    if (!store(TOKEN_KEY)) { return; }
    clearTimeout(contentTimer);
    lastSig = '';
    sceneLayout = null;
    contentTimer = setTimeout(loadContent, 300);
  });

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

  function keepAwake() {
    try {
      if (navigator.wakeLock && navigator.wakeLock.request) {
        navigator.wakeLock.request('screen')['catch'](function () {});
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
  window.__ekran = {
    version: PLAYER_VERSION,
    media: mediaStats,
    state: function () {
      var zs = {};
      for (var k in zones) {
        if (zones.hasOwnProperty(k)) { zs[k] = zones[k].player ? { slides: zones[k].player.slides.length, index: zones[k].player.index } : 'static'; }
      }
      return {
        mode: stagePlayer ? 'playlist' : (sceneLayout ? 'scene' : 'none'),
        slides: stagePlayer ? stagePlayer.slides.length : 0,
        index: stagePlayer ? stagePlayer.index : -1,
        playing: !!stagePlayer,
        zones: zs,
        clocks: clocks.length,
        screen: screenName
      };
    }
  };
})();
