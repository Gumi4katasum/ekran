// Екрани — табло. Работи на телефон и компютър.
const CFG = window.EKRAN_CONFIG;
const sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});
const BUCKET = CFG.bucket;
const MAX_FILE = 50 * 1024 * 1024;
const MAX_PDF_PAGES = 20;
const ONLINE_WINDOW_MS = 90 * 1000;

const KIND_LABEL = {
  image: 'Снимка', video: 'Видео', pdf: 'PDF', youtube: 'YouTube', web: 'Уеб страница', qr: 'QR код', google_reviews: 'Отзиви',
};

const state = {
  session: null, orgs: [], orgId: null, tab: 'screens',
  screens: [], media: [], playlists: [], items: [], scenes: [], zones: [],
  ui: { addScreen: false, editScreen: null, addForm: null, openPlaylist: null, openScene: null, busy: '' },
};

// Подредби на сцените: зони и как се казват в таблото
const LAYOUTS = {
  split: { label: 'Две половини', zones: [['left', 'Лява половина'], ['right', 'Дясна половина']] },
  main_side: { label: 'Основно + колона', zones: [['main', 'Основна зона (70%)'], ['side_top', 'Горе вдясно'], ['side_bottom', 'Долу вдясно']] },
  main_bar: { label: 'Основно + лента', zones: [['main', 'Основна зона'], ['bar', 'Лента отдолу']] },
};
const ZONE_KIND = { playlist: 'Плейлист', clock: 'Часовник и дата', text: 'Текст', logo: 'Лого', empty: 'Празно' };

// ---------- помощни ----------

function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  let value;
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k === 'value') value = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e && typeof e[k] !== 'object') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  if (value !== undefined) e.value = value;
  return e;
}

let msgTimer;
function say(text, kind = 'ok') {
  const m = document.getElementById('msg');
  m.textContent = text;
  m.className = kind;
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => { m.className = ''; }, kind === 'err' ? 7000 : 3500);
}

function errText(error) {
  const t = (error && (error.message || String(error))) || 'Неизвестна грешка';
  if (/Invalid login credentials/i.test(t)) return 'Грешен имейл или парола.';
  if (/Email not confirmed/i.test(t)) return 'Имейлът още не е потвърден.';
  if (/User already registered/i.test(t)) return 'Вече има акаунт с този имейл. Влезте от „Вход“.';
  if (/Password should be/i.test(t)) return 'Паролата е твърде слаба (поне 8 знака).';
  if (/Failed to fetch|NetworkError|Load failed/i.test(t)) return 'Няма връзка с интернет. Опитайте пак.';
  if (/[а-яА-Я]/.test(t)) return t;  // нашите съобщения от базата са на български
  return 'Нещо се обърка: ' + t;
}

async function run(label, fn) {
  try {
    state.ui.busy = label || '';
    return await fn();
  } catch (e) {
    console.error(e);
    say(errText(e), 'err');
    return undefined;
  } finally {
    state.ui.busy = '';
  }
}

function must({ data, error }) { if (error) throw error; return data; }

function uuid() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (crypto.getRandomValues(new Uint8Array(1))[0] & 15);
    return (c === 'x' ? r : (r & 3) | 8).toString(16);
  });
}

function publicUrl(path) { return sb.storage.from(BUCKET).getPublicUrl(path).data.publicUrl; }

function youtubeId(url) {
  const m = String(url || '').match(/(?:youtu\.be\/|v=|\/embed\/|\/shorts\/|\/live\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

function isHttpUrl(u) { try { const x = new URL(u); return x.protocol === 'https:' || x.protocol === 'http:'; } catch { return false; } }

function ago(ts) {
  if (!ts) return null;
  const s = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + ' мин';
  if (s < 86400) return Math.round(s / 3600) + ' ч';
  const d = Math.round(s / 86400);
  return d + (d === 1 ? ' ден' : ' дни');
}

function tvUrl() {
  const base = location.href.split('#')[0].split('?')[0];
  return new URL('tv/', base).href;
}

function screenStatus(s) {
  if (!s.last_seen_at) return h('span', { class: 'badge warn' }, 'още не е пускан');
  const fresh = Date.now() - new Date(s.last_seen_at).getTime() < ONLINE_WINDOW_MS;
  return fresh ? h('span', { class: 'badge ok' }, 'онлайн') : h('span', { class: 'badge bad' }, 'офлайн от ' + ago(s.last_seen_at));
}

function playlistName(id) { const p = state.playlists.find((x) => x.id === id); return p ? p.name : ''; }
function mediaById(id) { return state.media.find((m) => m.id === id); }

// ---------- данни ----------

async function loadOrgs() {
  state.orgs = must(await sb.from('ekran_organizations').select('id,name,settings').order('name'));
  const saved = localStorage.getItem('ekran.org');
  state.orgId = (state.orgs.find((o) => o.id === saved) || state.orgs[0] || {}).id || null;
}

async function loadAll() {
  if (!state.orgId) return;
  const org = state.orgId;
  const [screens, media, playlists, scenes] = await Promise.all([
    sb.from('ekran_screens').select('id,name,location,playlist_id,scene_id,last_seen_at,created_at').eq('organization_id', org).order('created_at'),
    sb.from('ekran_media').select('*').eq('organization_id', org).order('created_at', { ascending: false }),
    sb.from('ekran_playlists').select('id,name,created_at').eq('organization_id', org).order('created_at'),
    sb.from('ekran_scenes').select('id,name,layout,created_at').eq('organization_id', org).order('created_at'),
  ]);
  state.screens = must(screens);
  state.media = must(media);
  state.playlists = must(playlists);
  state.scenes = must(scenes);
  const [items, zones] = await Promise.all([
    state.playlists.length
      ? sb.from('ekran_playlist_items').select('id,playlist_id,media_id,position,duration_s')
        .in('playlist_id', state.playlists.map((p) => p.id)).order('position')
      : { data: [], error: null },
    state.scenes.length
      ? sb.from('ekran_scene_zones').select('id,scene_id,zone,kind,playlist_id,text,settings')
        .in('scene_id', state.scenes.map((s) => s.id))
      : { data: [], error: null },
  ]);
  state.items = must(items);
  state.zones = must(zones);
}

function currentOrg() { return state.orgs.find((o) => o.id === state.orgId) || {}; }

async function refresh() { await run('', async () => { await loadAll(); }); render(); }

// ---------- изглед ----------

function render() {
  const app = document.getElementById('app');
  app.replaceChildren();
  if (!state.session) return app.append(authView());
  if (!state.orgId) return app.append(noOrgView());
  app.append(headerView(), navView());
  if (state.tab === 'screens') app.append(screensView());
  else if (state.tab === 'media') app.append(mediaView());
  else if (state.tab === 'scenes') app.append(scenesView());
  else app.append(playlistsView());
}

let authMode = 'login';
function authView() {
  const email = h('input', { type: 'email', autocomplete: 'email', placeholder: 'name@gmail.com', required: true });
  const pass = h('input', { type: 'password', autocomplete: authMode === 'login' ? 'current-password' : 'new-password', minLength: 8, required: true });
  const pass2 = h('input', { type: 'password', autocomplete: 'new-password', minLength: 8, required: true });
  const info = h('p', { class: 'muted small' });

  const form = h('form', {
    class: 'card stack',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const btn = form.querySelector('button[type=submit]');
      btn.disabled = true;
      try {
        if (authMode === 'login') {
          must(await sb.auth.signInWithPassword({ email: email.value.trim(), password: pass.value }));
        } else {
          if (pass.value !== pass2.value) throw new Error('Паролите не съвпадат.');
          const data = must(await sb.auth.signUp({
            email: email.value.trim(), password: pass.value, options: { emailRedirectTo: location.href.split('#')[0] },
          }));
          if (!data.session) {
            info.textContent = 'Акаунтът е създаден. Потвърдете имейла си от писмото, което ще получите, и влезте от „Вход“. Ако писмо не дойде, акаунтът може да се активира ръчно от Supabase.';
          }
        }
      } catch (e) { say(errText(e), 'err'); } finally { btn.disabled = false; }
    },
  },
  h('div', { class: 'title', style: 'font-size:18px' }, authMode === 'login' ? 'Вход в таблото' : 'Регистрация'),
  h('div', null, h('label', null, 'Имейл'), email),
  h('div', null, h('label', null, 'Парола (поне 8 знака)'), pass),
  authMode === 'register' ? h('div', null, h('label', null, 'Повторете паролата'), pass2) : null,
  h('button', { type: 'submit', class: 'primary', style: 'width:100%' }, authMode === 'login' ? 'Вход' : 'Създай акаунт'),
  info,
  h('button', {
    type: 'button', class: 'ghost small', style: 'width:100%',
    onclick: () => { authMode = authMode === 'login' ? 'register' : 'login'; render(); },
  }, authMode === 'login' ? 'Нямате акаунт? Регистрация' : 'Имате акаунт? Вход'));

  return h('div', { class: 'auth' }, h('p', { class: 'center muted' }, 'Екрани · табло'), form);
}

function noOrgView() {
  return h('div', { class: 'auth card stack center' },
    h('div', { class: 'title' }, 'Акаунтът още не е свързан с обект'),
    h('p', { class: 'muted' }, 'Влезли сте като ', h('b', null, state.session.user.email),
      '. Помолете собственика на обекта да ви добави, след това презаредете страницата.'),
    h('div', { class: 'actions', style: 'justify-content:center' },
      h('button', { onclick: () => location.reload() }, 'Презареди'),
      h('button', { onclick: () => sb.auth.signOut() }, 'Изход')));
}

function headerView() {
  const orgPicker = state.orgs.length > 1
    ? h('select', {
      value: state.orgId, style: 'max-width:240px',
      onchange: async (e) => { state.orgId = e.target.value; localStorage.setItem('ekran.org', state.orgId); await refresh(); },
    }, state.orgs.map((o) => h('option', { value: o.id }, o.name)))
    : h('div', { class: 'org' }, (state.orgs[0] || {}).name || '');
  return h('header', null,
    h('div', null, orgPicker, h('div', { class: 'sub' }, 'Табло за екраните')),
    h('button', { class: 'ghost small', onclick: () => sb.auth.signOut() }, 'Изход'));
}

function navView() {
  const tabs = [['screens', 'Екрани'], ['media', 'Съдържание'], ['playlists', 'Плейлисти'], ['scenes', 'Сцени']];
  return h('nav', null, tabs.map(([id, label]) => h('a', { href: '#' + id, class: state.tab === id ? 'on' : '' }, label)));
}

// ----- Екрани -----

function screensView() {
  const ui = state.ui;
  const wrap = h('div');

  wrap.append(h('div', { class: 'card stack' },
    h('div', { class: 'muted small' }, 'На телевизора отворете този адрес в браузъра:'),
    h('div', { class: 'row' },
      h('b', { class: 'ellipsis' }, tvUrl().replace(/^https?:\/\//, '')),
      h('button', {
        class: 'small',
        onclick: async () => { try { await navigator.clipboard.writeText(tvUrl()); say('Адресът е копиран'); } catch { say('Копирането не успя', 'err'); } },
      }, 'Копирай'))));

  if (ui.addScreen) {
    const code = h('input', { class: 'code-input', inputMode: 'numeric', autocomplete: 'off', maxLength: 7, placeholder: '000000', required: true });
    const name = h('input', { placeholder: 'Рецепция', maxLength: 120 });
    const location_ = h('input', { placeholder: 'Фоайе, до входа', maxLength: 120 });
    wrap.append(h('form', {
      class: 'card stack',
      onsubmit: async (ev) => {
        ev.preventDefault();
        const digits = code.value.replace(/\D/g, '');
        if (digits.length !== 6) return say('Кодът трябва да е 6 цифри.', 'err');
        const id = await run('Добавяне…', async () => must(await sb.rpc('ekran_pairing_claim', {
          p_code: digits, p_organization_id: state.orgId, p_name: name.value.trim() || 'Нов екран',
        })));
        if (!id) return;
        if (location_.value.trim()) await run('', async () => must(await sb.from('ekran_screens').update({ location: location_.value.trim() }).eq('id', id)));
        ui.addScreen = false;
        say('Екранът е добавен. Телевизорът ще започне до няколко секунди.');
        await refresh();
      },
    },
    h('div', { class: 'title' }, 'Нов екран'),
    h('div', null, h('label', null, 'Кодът от телевизора'), code),
    h('div', { class: 'grid2' },
      h('div', null, h('label', null, 'Име'), name),
      h('div', null, h('label', null, 'Място (по желание)'), location_)),
    h('div', { class: 'actions' },
      h('button', { type: 'submit', class: 'primary' }, 'Добави'),
      h('button', { type: 'button', onclick: () => { ui.addScreen = false; render(); } }, 'Отказ'))));
    setTimeout(() => code.focus(), 0);
  } else {
    wrap.append(h('button', { class: 'dashed card', onclick: () => { ui.addScreen = true; render(); } }, '+ Добави екран с код от телевизора'));
  }

  if (!state.screens.length && !ui.addScreen) {
    wrap.append(h('p', { class: 'muted center' }, 'Още няма екрани. Отворете адреса на телевизора и въведете кода, който се показва.'));
  }

  for (const s of state.screens) {
    if (ui.editScreen === s.id) { wrap.append(screenEditCard(s)); continue; }
    // Екранът показва или плейлист на цял екран (p:…), или сцена (s:…).
    const current = s.scene_id ? 's:' + s.scene_id : (s.playlist_id ? 'p:' + s.playlist_id : '');
    const select = h('select', {
      value: current,
      onchange: async (e) => {
        const v = e.target.value;
        const patch = { playlist_id: v.startsWith('p:') ? v.slice(2) : null, scene_id: v.startsWith('s:') ? v.slice(2) : null };
        const ok = await run('', async () => { must(await sb.from('ekran_screens').update(patch).eq('id', s.id)); return true; });
        if (ok) {
          Object.assign(s, patch);
          say(v ? 'Сменено. Телевизорът ще го покаже до 30 секунди.' : 'Екранът вече не показва нищо.');
        } else { e.target.value = current; }
      },
    },
    h('option', { value: '' }, '— нищо —'),
    state.playlists.length ? h('optgroup', { label: 'Плейлист на цял екран' }, state.playlists.map((p) => h('option', { value: 'p:' + p.id }, p.name))) : null,
    state.scenes.length ? h('optgroup', { label: 'Сцена' }, state.scenes.map((sc) => h('option', { value: 's:' + sc.id }, sc.name))) : null);
    wrap.append(h('div', { class: 'card stack' },
      h('div', { class: 'row' },
        h('div', { class: 'grow' }, h('div', { class: 'title ellipsis' }, s.name), s.location ? h('div', { class: 'muted small ellipsis' }, s.location) : null),
        screenStatus(s)),
      h('div', { class: 'row' }, h('span', { class: 'muted small' }, 'Показва'), h('div', { style: 'flex:1;max-width:260px' }, select)),
      h('div', { class: 'actions' }, h('button', { class: 'small', onclick: () => { ui.editScreen = s.id; render(); } }, 'Редактирай'))));
  }
  return wrap;
}

function screenEditCard(s) {
  const ui = state.ui;
  const name = h('input', { value: s.name, maxLength: 120, required: true });
  const loc = h('input', { value: s.location || '', maxLength: 120 });
  return h('form', {
    class: 'card stack',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const ok = await run('', async () => {
        must(await sb.from('ekran_screens').update({ name: name.value.trim() || s.name, location: loc.value.trim() || null }).eq('id', s.id));
        return true;
      });
      if (ok) { ui.editScreen = null; say('Записано'); await refresh(); }
    },
  },
  h('div', { class: 'grid2' },
    h('div', null, h('label', null, 'Име'), name),
    h('div', null, h('label', null, 'Място'), loc)),
  h('div', { class: 'actions' },
    h('button', { type: 'submit', class: 'primary' }, 'Запази'),
    h('button', { type: 'button', onclick: () => { ui.editScreen = null; render(); } }, 'Отказ'),
    h('button', {
      type: 'button', class: 'danger',
      onclick: async () => {
        if (!confirm(`Изтриване на екрана „${s.name}“? Телевизорът ще се върне към кода за сдвояване.`)) return;
        const ok = await run('', async () => { must(await sb.from('ekran_screens').delete().eq('id', s.id)); return true; });
        if (ok) { ui.editScreen = null; say('Екранът е изтрит'); await refresh(); }
      },
    }, 'Изтрий екрана')));
}

// ----- Съдържание -----

function mediaView() {
  const ui = state.ui;
  const wrap = h('div');
  const fileInput = h('input', {
    type: 'file', multiple: true, accept: 'image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm,application/pdf', style: 'display:none',
    onchange: (e) => uploadFiles(Array.from(e.target.files || [])),
  });
  wrap.append(fileInput);
  wrap.append(h('div', { class: 'card stack' },
    h('div', { class: 'title' }, 'Добави съдържание'),
    h('div', { class: 'grid2' },
      h('button', { class: 'primary', onclick: () => fileInput.click() }, 'Качи файлове'),
      h('button', { onclick: () => { ui.addForm = 'youtube'; render(); } }, 'YouTube'),
      h('button', { onclick: () => { ui.addForm = 'web'; render(); } }, 'Уеб страница'),
      h('button', { onclick: () => { ui.addForm = 'qr'; render(); } }, 'QR код'),
      h('button', { onclick: () => { ui.addForm = 'google_reviews'; render(); } }, 'Отзиви')),
    h('div', { class: 'muted small' }, 'Снимки, видеа (MP4, WebM) и PDF до 50 MB. PDF се превръща в снимки по страници.'),
    h('div', { class: 'progress', id: 'progress' }, state.ui.busy)));

  if (ui.addForm) wrap.append(addLinkForm(ui.addForm));

  if (!state.media.length) wrap.append(h('p', { class: 'muted center' }, 'Още няма съдържание.'));
  for (const m of state.media) wrap.append(mediaCard(m));
  return wrap;
}

function thumbFor(m) {
  let src = null;
  if (m.kind === 'image' && m.storage_path) src = publicUrl(m.storage_path);
  if (m.kind === 'pdf' && m.pages && m.pages.length) src = publicUrl(m.pages[0]);
  if (m.kind === 'youtube' && youtubeId(m.url)) src = `https://img.youtube.com/vi/${youtubeId(m.url)}/mqdefault.jpg`;
  return h('div', { class: 'thumb' }, src ? h('img', { src, alt: '', loading: 'lazy' }) : KIND_LABEL[m.kind]);
}

function usedIn(mediaId) {
  const ids = new Set(state.items.filter((i) => i.media_id === mediaId).map((i) => i.playlist_id));
  return state.playlists.filter((p) => ids.has(p.id)).map((p) => p.name);
}

function mediaCard(m) {
  const extra = m.kind === 'pdf' && m.pages ? ` · ${m.pages.length} стр.` : '';
  const dur = m.kind === 'video'
    ? h('span', { class: 'dur' }, 'Време: до края')
    : h('span', { class: 'dur' }, 'Време:',
      h('input', {
        type: 'number', min: 1, max: 3600, step: 1, value: m.default_duration_s, inputMode: 'numeric',
        onchange: async (e) => {
          const v = Math.min(3600, Math.max(1, parseInt(e.target.value, 10) || 10));
          e.target.value = v;
          const ok = await run('', async () => { must(await sb.from('ekran_media').update({ default_duration_s: v }).eq('id', m.id)); return true; });
          if (ok) { m.default_duration_s = v; say('Записано'); }
        },
      }), 'сек');
  const used = usedIn(m.id);
  return h('div', { class: 'card' },
    h('div', { class: 'row', style: 'align-items:flex-start' },
      thumbFor(m),
      h('div', { class: 'grow stack', style: 'margin-top:0' },
        h('div', { class: 'title ellipsis' }, m.title),
        h('div', { class: 'muted small' }, KIND_LABEL[m.kind] + extra + (used.length ? ' · в: ' + used.join(', ') : '')),
        dur)),
    h('div', { class: 'actions', style: 'margin-top:8px' },
      h('button', {
        class: 'small',
        onclick: async () => {
          const t = prompt('Ново име', m.title);
          if (!t || !t.trim()) return;
          const ok = await run('', async () => { must(await sb.from('ekran_media').update({ title: t.trim().slice(0, 200) }).eq('id', m.id)); return true; });
          if (ok) { say('Записано'); await refresh(); }
        },
      }, 'Преименувай'),
      h('button', {
        class: 'small danger',
        onclick: async () => {
          const warn = used.length ? `\nЩе бъде махнато и от плейлистите: ${used.join(', ')}.` : '';
          if (!confirm(`Изтриване на „${m.title}“?${warn}`)) return;
          const ok = await run('', async () => {
            const paths = [m.storage_path, ...(m.pages || [])].filter(Boolean);
            must(await sb.from('ekran_media').delete().eq('id', m.id));
            if (paths.length) await sb.storage.from(BUCKET).remove(paths);
            return true;
          });
          if (ok) { say('Изтрито'); await refresh(); }
        },
      }, 'Изтрий')));
}

function addLinkForm(kind) {
  const ui = state.ui;
  const title = h('input', { maxLength: 200, required: true });
  const url = h('input', { type: 'url', placeholder: 'https://', required: kind !== 'google_reviews' });
  const caption = h('input', { maxLength: 200, placeholder: 'Сканирайте за менюто' });
  const place = h('input', { maxLength: 120, value: (state.orgs.find((o) => o.id === state.orgId) || {}).name || '' });
  const reviews = [0, 1, 2].map(() => ({
    author: h('input', { maxLength: 80, placeholder: 'Име' }),
    rating: h('select', { value: '5' }, [5, 4, 3, 2, 1].map((n) => h('option', { value: String(n) }, '★'.repeat(n)))),
    text: h('textarea', { maxLength: 300, placeholder: 'Текст на отзива' }),
  }));

  const heading = { youtube: 'YouTube видео', web: 'Уеб страница', qr: 'QR код', google_reviews: 'Отзиви' }[kind];
  const fields = [];
  if (kind !== 'google_reviews') {
    fields.push(h('div', null, h('label', null, 'Име (за вас)'), title));
    fields.push(h('div', null, h('label', null, kind === 'qr' ? 'Линк, към който води кодът' : 'Линк'), url));
  }
  if (kind === 'web') fields.push(h('div', { class: 'muted small' }, 'Някои сайтове не разрешават да бъдат показвани в чужда страница. Проверете на телевизора.'));
  if (kind === 'qr') {
    title.placeholder = 'Менюто ни';
    fields.push(h('div', null, h('label', null, 'Надпис под кода (по желание)'), caption));
  }
  if (kind === 'google_reviews') {
    fields.push(h('div', null, h('label', null, 'Заглавие'), place));
    fields.push(h('div', { class: 'muted small' }, 'Засега отзивите се въвеждат ръчно (до 3). Автоматично от Google ще добавим по-късно.'));
    reviews.forEach((r, i) => fields.push(h('div', { class: 'card stack', style: 'margin:0' },
      h('div', { class: 'muted small' }, `Отзив ${i + 1}`),
      h('div', { class: 'grid2' }, r.author, r.rating), r.text)));
  }

  return h('form', {
    class: 'card stack',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const row = { organization_id: state.orgId, kind, title: title.value.trim(), url: url.value.trim() || null, settings: {} };
      if (kind === 'youtube' && !youtubeId(row.url)) return say('Това не изглежда като линк към YouTube видео.', 'err');
      if ((kind === 'web' || kind === 'qr') && !isHttpUrl(row.url)) return say('Линкът трябва да започва с https://', 'err');
      if (kind === 'qr' && caption.value.trim()) row.settings.caption = caption.value.trim();
      if (kind === 'google_reviews') {
        row.title = place.value.trim() || 'Отзиви';
        row.url = null;
        row.settings = {
          place: row.title,
          reviews: reviews.filter((r) => r.text.value.trim())
            .map((r) => ({ author: r.author.value.trim(), rating: Number(r.rating.value), text: r.text.value.trim() })),
        };
        if (!row.settings.reviews.length) return say('Въведете поне един отзив.', 'err');
      }
      const ok = await run('', async () => { must(await sb.from('ekran_media').insert(row)); return true; });
      if (ok) { ui.addForm = null; say('Добавено'); await refresh(); }
    },
  },
  h('div', { class: 'title' }, heading),
  fields,
  h('div', { class: 'actions' },
    h('button', { type: 'submit', class: 'primary' }, 'Добави'),
    h('button', { type: 'button', onclick: () => { ui.addForm = null; render(); } }, 'Отказ')));
}

// ----- качване -----

function setProgress(t) { state.ui.busy = t; const p = document.getElementById('progress'); if (p) p.textContent = t; }

function baseName(name) { return name.replace(/\.[^.]+$/, '').slice(0, 200) || 'Файл'; }

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Снимката не може да се отвори.')); };
    img.src = url;
  });
}

function canvasToJpeg(canvas, q = 0.88) {
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Грешка при обработка на снимка.'))), 'image/jpeg', q));
}

// Големите снимки се смаляват до 1920 px — телевизорът зарежда по-бързо.
async function prepareImage(file) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return { blob: file, type: file.type, ext: file.name.split('.').pop().toLowerCase() };
  const { img, url } = await loadImage(file);
  try {
    const scale = Math.min(1, 1920 / Math.max(img.naturalWidth, img.naturalHeight));
    if (scale === 1 && file.size < 1.5 * 1024 * 1024) return { blob: file, type: file.type, ext: file.type.split('/')[1].replace('jpeg', 'jpg') };
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return { blob: await canvasToJpeg(c), type: 'image/jpeg', ext: 'jpg' };
  } finally { URL.revokeObjectURL(url); }
}

async function putFile(blob, type, ext) {
  const path = `${state.orgId}/${uuid()}.${ext}`;
  must(await sb.storage.from(BUCKET).upload(path, blob, { contentType: type, upsert: false, cacheControl: '31536000' }));
  return path;
}

let pdfjsPromise = null;
function pdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(new URL('lib/pdf.min.mjs', location.href.split('#')[0]).href).then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL('lib/pdf.worker.min.mjs', location.href.split('#')[0]).href;
      return lib;
    });
  }
  return pdfjsPromise;
}

async function uploadPdf(file) {
  const lib = await pdfjs();
  const task = lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
  const doc = await task.promise;
  const count = Math.min(doc.numPages, MAX_PDF_PAGES);
  const pages = [];
  try {
    for (let i = 1; i <= count; i++) {
      setProgress(`„${file.name}“: страница ${i} от ${count}…`);
      const page = await doc.getPage(i);
      const v1 = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 1920 / Math.max(v1.width, v1.height) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      await page.render({ canvas, viewport, background: '#ffffff' }).promise;
      pages.push(await putFile(await canvasToJpeg(canvas), 'image/jpeg', 'jpg'));
      page.cleanup();
    }
    must(await sb.from('ekran_media').insert({ organization_id: state.orgId, kind: 'pdf', title: baseName(file.name), pages, default_duration_s: 10 }));
  } catch (e) {
    if (pages.length) await sb.storage.from(BUCKET).remove(pages);
    throw e;
  } finally { task.destroy(); }
  if (doc.numPages > MAX_PDF_PAGES) say(`PDF файлът има ${doc.numPages} страници. Качени са първите ${MAX_PDF_PAGES}.`, 'err');
}

async function uploadFiles(files) {
  if (!files.length) return;
  let done = 0;
  for (const file of files) {
    const ok = await run('', async () => {
      if (file.size > MAX_FILE) throw new Error(`„${file.name}“ е над 50 MB. Смалете го или качете видеото в YouTube.`);
      setProgress(`Качване на „${file.name}“…`);
      if (file.type === 'application/pdf') { await uploadPdf(file); return true; }
      if (/^video\/(mp4|webm)$/.test(file.type)) {
        const path = await putFile(file, file.type, file.type === 'video/webm' ? 'webm' : 'mp4');
        must(await sb.from('ekran_media').insert({ organization_id: state.orgId, kind: 'video', title: baseName(file.name), storage_path: path }));
        return true;
      }
      if (/^image\//.test(file.type)) {
        const { blob, type, ext } = await prepareImage(file);
        const path = await putFile(blob, type, ext);
        must(await sb.from('ekran_media').insert({ organization_id: state.orgId, kind: 'image', title: baseName(file.name), storage_path: path }));
        return true;
      }
      throw new Error(`„${file.name}“: този вид файл не се поддържа. Ползвайте снимки, MP4/WebM видео или PDF.`);
    });
    if (ok) done++;
  }
  setProgress('');
  if (done) say(done === 1 ? 'Файлът е качен' : `Качени файлове: ${done}`);
  await refresh();
}

// ----- Плейлисти -----

function playlistsView() {
  const ui = state.ui;
  const wrap = h('div');
  const name = h('input', { placeholder: 'Например: Основен, Закуска, Вечер', maxLength: 120, required: true });
  wrap.append(h('form', {
    class: 'card stack',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const row = await run('', async () => must(await sb.from('ekran_playlists').insert({ organization_id: state.orgId, name: name.value.trim() }).select('id').single()));
      if (row) { ui.openPlaylist = row.id; say('Плейлистът е създаден. Добавете съдържание в него.'); await refresh(); }
    },
  }, h('div', { class: 'title' }, 'Нов плейлист'), h('div', { class: 'row' }, name, h('button', { type: 'submit', class: 'primary' }, 'Създай'))));

  if (!state.playlists.length) wrap.append(h('p', { class: 'muted center' }, 'Още няма плейлисти.'));
  for (const p of state.playlists) wrap.append(playlistCard(p));
  return wrap;
}

function playlistCard(p) {
  const ui = state.ui;
  const items = state.items.filter((i) => i.playlist_id === p.id).sort((a, b) => a.position - b.position);
  const screens = state.screens.filter((s) => s.playlist_id === p.id && !s.scene_id).map((s) => s.name);
  const sceneIds = new Set(state.zones.filter((z) => z.kind === 'playlist' && z.playlist_id === p.id).map((z) => z.scene_id));
  const inScenes = state.scenes.filter((sc) => sceneIds.has(sc.id)).map((sc) => sc.name);
  const open = ui.openPlaylist === p.id;
  const usage = [screens.length ? 'на: ' + screens.join(', ') : '', inScenes.length ? 'в сцени: ' + inScenes.join(', ') : '']
    .filter(Boolean).join(' · ') || 'не се ползва';
  const head = h('button', {
    class: 'ghost', style: 'width:100%;text-align:left;padding:0;min-height:0',
    onclick: () => { ui.openPlaylist = open ? null : p.id; render(); },
  }, h('div', { class: 'row' },
    h('div', { class: 'grow' },
      h('div', { class: 'title ellipsis' }, p.name),
      h('div', { class: 'muted small' }, `${items.length} ${items.length === 1 ? 'елемент' : 'елемента'} · ${usage}`)),
    h('span', { class: 'muted' }, open ? '▲' : '▼')));
  if (!open) return h('div', { class: 'card' }, head);

  const body = h('div', { class: 'stack', style: 'margin-top:10px' });
  const list = h('div');
  items.forEach((it, idx) => {
    const m = mediaById(it.media_id);
    if (!m) return;
    const dur = m.kind === 'video'
      ? h('span', { class: 'dur' }, 'до края')
      : h('span', { class: 'dur' },
        h('input', {
          type: 'number', min: 1, max: 3600, step: 1, value: it.duration_s ?? '', placeholder: String(m.default_duration_s), inputMode: 'numeric',
          'aria-label': 'Секунди',
          onchange: async (e) => {
            const raw = e.target.value.trim();
            const v = raw === '' ? null : Math.min(3600, Math.max(1, parseInt(raw, 10) || m.default_duration_s));
            e.target.value = v ?? '';
            const ok = await run('', async () => { must(await sb.from('ekran_playlist_items').update({ duration_s: v }).eq('id', it.id)); return true; });
            if (ok) { it.duration_s = v; say('Записано'); }
          },
        }), 'сек');
    list.append(h('div', { class: 'item-row stack', style: 'display:block' },
      h('div', { class: 'row' },
        h('div', { class: 'muted small', style: 'width:18px;text-align:right;flex:none' }, idx + 1),
        h('div', { class: 'grow ellipsis title' }, m.title),
        h('button', {
          class: 'icon danger', title: 'Махни', 'aria-label': 'Махни от плейлиста',
          onclick: async () => {
            const ok = await run('', async () => { must(await sb.from('ekran_playlist_items').delete().eq('id', it.id)); return true; });
            if (ok) await refresh();
          },
        }, '×')),
      h('div', { class: 'row', style: 'padding-left:28px' },
        h('span', { class: 'muted small' }, KIND_LABEL[m.kind]),
        dur,
        h('span', { class: 'grow' }),
        h('button', { class: 'icon', title: 'Нагоре', 'aria-label': 'Нагоре', disabled: idx === 0, onclick: () => moveItem(items, idx, -1) }, '↑'),
        h('button', { class: 'icon', title: 'Надолу', 'aria-label': 'Надолу', disabled: idx === items.length - 1, onclick: () => moveItem(items, idx, 1) }, '↓'))));
  });
  if (!items.length) list.append(h('p', { class: 'muted small' }, 'Плейлистът е празен. Добавете съдържание отдолу.'));
  body.append(list);

  if (state.media.length) {
    // Избирате от списъка → веднага се добавя в края на плейлиста (без отделен бутон).
    const pick = h('select', {
      class: 'add-pick',
      value: '',
      onchange: async (e) => {
        const mediaId = e.target.value;
        if (!mediaId) return;
        e.target.disabled = true;
        const pos = items.length ? Math.max(...items.map((i) => i.position)) + 1 : 1;
        const ok = await run('', async () => { must(await sb.from('ekran_playlist_items').insert({ playlist_id: p.id, media_id: mediaId, position: pos })); return true; });
        if (ok) { say('Добавено в плейлиста'); await refresh(); } else { e.target.disabled = false; e.target.value = ''; }
      },
    },
    h('option', { value: '' }, '+ Добави от съдържанието…'),
    state.media.map((m) => h('option', { value: m.id }, `${m.title} (${KIND_LABEL[m.kind]})`)));
    body.append(pick);
  } else {
    body.append(h('p', { class: 'muted small' }, 'Първо качете нещо в „Съдържание“.'));
  }

  body.append(h('div', { class: 'actions' },
    h('button', {
      class: 'small',
      onclick: async () => {
        const t = prompt('Ново име на плейлиста', p.name);
        if (!t || !t.trim()) return;
        const ok = await run('', async () => { must(await sb.from('ekran_playlists').update({ name: t.trim().slice(0, 120) }).eq('id', p.id)); return true; });
        if (ok) { say('Записано'); await refresh(); }
      },
    }, 'Преименувай'),
    h('button', {
      class: 'small danger',
      onclick: async () => {
        const warn = (screens.length ? `\nЕкраните ${screens.join(', ')} ще останат без плейлист.` : '')
          + (inScenes.length ? `\nЗоните в сцени ${inScenes.join(', ')} ще останат празни.` : '');
        if (!confirm(`Изтриване на плейлиста „${p.name}“? Съдържанието остава в „Съдържание“.${warn}`)) return;
        const ok = await run('', async () => { must(await sb.from('ekran_playlists').delete().eq('id', p.id)); return true; });
        if (ok) { ui.openPlaylist = null; say('Плейлистът е изтрит'); await refresh(); }
      },
    }, 'Изтрий плейлиста')));

  return h('div', { class: 'card' }, head, body);
}

async function moveItem(items, idx, dir) {
  const a = items[idx];
  const b = items[idx + dir];
  if (!a || !b) return;
  const ok = await run('', async () => {
    const pa = a.position; const pb = b.position === pa ? pa + dir : b.position;
    must(await sb.from('ekran_playlist_items').update({ position: pb }).eq('id', a.id));
    must(await sb.from('ekran_playlist_items').update({ position: pa }).eq('id', b.id));
    return true;
  });
  if (ok) await refresh();
}

// ----- Сцени -----

const LAYOUT_BOXES = {
  split: { left: [0, 0, 50, 100], right: [50, 0, 50, 100] },
  main_side: { main: [0, 0, 70, 100], side_top: [70, 0, 30, 50], side_bottom: [70, 50, 30, 50] },
  main_bar: { main: [0, 0, 100, 86], bar: [0, 86, 100, 14] },
};

function layoutPreview(layout, labels) {
  const boxes = LAYOUT_BOXES[layout];
  return h('div', { class: 'lp' + (labels ? ' big' : '') }, Object.entries(boxes).map(([zone, [x, y, w, hh]]) => h('div', {
    style: `left:${x}%;top:${y}%;width:${w}%;height:${hh}%`,
  }, labels ? labels[zone] || '' : '')));
}

function defaultZones(layout) {
  const firstPlaylist = state.playlists[0] ? state.playlists[0].id : null;
  return LAYOUTS[layout].zones.map(([zone]) => {
    if (zone === 'side_top') return { zone, kind: 'clock' };
    if (zone === 'side_bottom') return { zone, kind: 'logo' };
    if (zone === 'bar') return { zone, kind: 'text', text: 'Добре дошли!', settings: { clock: true, logo: true } };
    return { zone, kind: firstPlaylist ? 'playlist' : 'empty', playlist_id: firstPlaylist };
  });
}

function scenesView() {
  const ui = state.ui;
  const wrap = h('div');
  wrap.append(orgSettingsCard());

  let layout = 'main_bar';
  const name = h('input', { placeholder: 'Например: Фоайе, Трапезария', maxLength: 120, required: true });
  const buttons = Object.entries(LAYOUTS).map(([key, L]) => h('button', {
    type: 'button', class: 'lp-btn' + (key === layout ? ' on' : ''), 'data-layout': key,
    onclick: (e) => {
      layout = key;
      for (const b of e.currentTarget.parentNode.children) b.classList.toggle('on', b.dataset.layout === key);
    },
  }, layoutPreview(key), h('div', { class: 'small' }, L.label)));

  wrap.append(h('form', {
    class: 'card stack',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const scene = await run('', async () => must(await sb.from('ekran_scenes')
        .insert({ organization_id: state.orgId, name: name.value.trim(), layout }).select('id').single()));
      if (!scene) return;
      const rows = defaultZones(layout).map((z) => ({ scene_id: scene.id, ...z }));
      await run('', async () => must(await sb.from('ekran_scene_zones').insert(rows)));
      ui.openScene = scene.id;
      say('Сцената е създадена. Изберете какво да има във всяка зона.');
      await refresh();
    },
  },
  h('div', { class: 'title' }, 'Нова сцена'),
  h('div', { class: 'grid3' }, buttons),
  h('div', { class: 'row' }, name, h('button', { type: 'submit', class: 'primary' }, 'Създай'))));

  if (!state.scenes.length) wrap.append(h('p', { class: 'muted center' }, 'Още няма сцени.'));
  for (const sc of state.scenes) wrap.append(sceneCard(sc));
  return wrap;
}

function orgSettingsCard() {
  const org = currentOrg();
  const settings = org.settings || {};
  const fileInput = h('input', {
    type: 'file', accept: 'image/png,image/jpeg,image/webp', style: 'display:none',
    onchange: async (e) => {
      const file = (e.target.files || [])[0];
      if (!file) return;
      const ok = await run('', async () => {
        if (file.size > MAX_FILE) throw new Error('Логото е над 50 MB.');
        const { blob, type, ext } = await prepareLogo(file);
        const path = `${state.orgId}/logo-${uuid()}.${ext}`;
        must(await sb.storage.from(BUCKET).upload(path, blob, { contentType: type, upsert: false, cacheControl: '31536000' }));
        const saved = await saveOrgSettings({ ...settings, logo_path: path });
        if (!saved) { await sb.storage.from(BUCKET).remove([path]); throw new Error('Само собственикът на обекта може да сменя логото.'); }
        if (settings.logo_path) await sb.storage.from(BUCKET).remove([settings.logo_path]);
        return true;
      });
      if (ok) { say('Логото е качено'); await reloadOrgs(); }
    },
  });
  return h('div', { class: 'card stack' },
    h('div', { class: 'title' }, 'Настройки на обекта'),
    h('div', { class: 'row', style: 'align-items:center' },
      h('div', { class: 'logo-prev' }, settings.logo_path ? h('img', { src: publicUrl(settings.logo_path), alt: 'Лого' }) : h('span', { class: 'muted small' }, 'Няма лого')),
      h('div', { class: 'grow stack', style: 'margin-top:0' },
        h('div', { class: 'muted small' }, 'Логото се показва в зони „Лого“ и в лентата отдолу. Най-добре PNG с прозрачен фон.'),
        h('div', { class: 'actions' },
          fileInput,
          h('button', { class: 'small', onclick: () => fileInput.click() }, settings.logo_path ? 'Смени логото' : 'Качи лого'),
          settings.logo_path ? h('button', {
            class: 'small danger',
            onclick: async () => {
              if (!confirm('Да махна ли логото?')) return;
              const ok = await run('', async () => {
                const next = { ...settings }; delete next.logo_path;
                if (!await saveOrgSettings(next)) throw new Error('Само собственикът на обекта може да сменя логото.');
                await sb.storage.from(BUCKET).remove([settings.logo_path]);
                return true;
              });
              if (ok) { say('Логото е махнато'); await reloadOrgs(); }
            },
          }, 'Махни') : null))));
}

async function saveOrgSettings(next) {
  // .select() връща редовете, които наистина са сменени — ако не сте собственик, няма да има такива
  const rows = must(await sb.from('ekran_organizations').update({ settings: next }).eq('id', state.orgId).select('id'));
  return rows && rows.length === 1;
}

async function reloadOrgs() { await run('', async () => { await loadOrgs(); await loadAll(); }); render(); }

// Логото се смалява до 800 px и остава PNG, за да не се губи прозрачността.
async function prepareLogo(file) {
  const { img, url } = await loadImage(file);
  try {
    const scale = Math.min(1, 800 / Math.max(img.naturalWidth, img.naturalHeight));
    if (scale === 1 && file.size < 500 * 1024) return { blob: file, type: file.type, ext: file.type.split('/')[1].replace('jpeg', 'jpg') };
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Грешка при обработка на логото.'))), 'image/png'));
    return { blob, type: 'image/png', ext: 'png' };
  } finally { URL.revokeObjectURL(url); }
}

function playlistHasVideo(playlistId) {
  return state.items.some((i) => i.playlist_id === playlistId && (mediaById(i.media_id) || {}).kind === 'video');
}

function sceneCard(sc) {
  const ui = state.ui;
  const L = LAYOUTS[sc.layout];
  const zones = state.zones.filter((z) => z.scene_id === sc.id);
  const zoneOf = (key) => zones.find((z) => z.zone === key);
  const screens = state.screens.filter((s) => s.scene_id === sc.id).map((s) => s.name);
  const open = ui.openScene === sc.id;
  const head = h('button', {
    class: 'ghost', style: 'width:100%;text-align:left;padding:0;min-height:0',
    onclick: () => { ui.openScene = open ? null : sc.id; render(); },
  }, h('div', { class: 'row' },
    h('div', { style: 'width:72px;flex:none' }, layoutPreview(sc.layout)),
    h('div', { class: 'grow' },
      h('div', { class: 'title ellipsis' }, sc.name),
      h('div', { class: 'muted small' }, L.label + ' · ' + (screens.length ? 'на: ' + screens.join(', ') : 'не е на екран'))),
    h('span', { class: 'muted' }, open ? '▲' : '▼')));
  if (!open) return h('div', { class: 'card' }, head);

  const labels = Object.fromEntries(L.zones.map(([key, label]) => {
    const z = zoneOf(key);
    let what = z ? ZONE_KIND[z.kind] : 'Празно';
    if (z && z.kind === 'playlist') what = playlistName(z.playlist_id) || 'без плейлист';
    return [key, what];
  }));

  const body = h('div', { class: 'stack', style: 'margin-top:10px' }, layoutPreview(sc.layout, labels));

  const videoZones = zones.filter((z) => z.kind === 'playlist' && z.playlist_id && playlistHasVideo(z.playlist_id));
  if (videoZones.length > 1) {
    body.append(h('div', { class: 'badge warn', style: 'display:block;border-radius:var(--radius);padding:8px 10px;font-size:14px;white-space:normal' },
      'Видео в повече от една зона може да натовари по-слабите телевизори. По-добре видео само в една зона.'));
  }

  for (const [key, label] of L.zones) body.append(zoneEditor(sc, key, label, zoneOf(key)));

  body.append(h('div', { class: 'actions' },
    h('button', {
      class: 'small',
      onclick: async () => {
        const t = prompt('Ново име на сцената', sc.name);
        if (!t || !t.trim()) return;
        const ok = await run('', async () => { must(await sb.from('ekran_scenes').update({ name: t.trim().slice(0, 120) }).eq('id', sc.id)); return true; });
        if (ok) { say('Записано'); await refresh(); }
      },
    }, 'Преименувай'),
    h('button', {
      class: 'small danger',
      onclick: async () => {
        const warn = screens.length ? `\nЕкраните ${screens.join(', ')} ще останат без съдържание.` : '';
        if (!confirm(`Изтриване на сцената „${sc.name}“? Плейлистите и съдържанието остават.${warn}`)) return;
        const ok = await run('', async () => { must(await sb.from('ekran_scenes').delete().eq('id', sc.id)); return true; });
        if (ok) { ui.openScene = null; say('Сцената е изтрита'); await refresh(); }
      },
    }, 'Изтрий сцената')));

  return h('div', { class: 'card' }, head, body);
}

async function saveZone(sc, key, z, patch) {
  const ok = await run('', async () => {
    if (z) must(await sb.from('ekran_scene_zones').update(patch).eq('id', z.id));
    else must(await sb.from('ekran_scene_zones').insert({ scene_id: sc.id, zone: key, ...patch }));
    return true;
  });
  if (ok) { say('Записано. Телевизорът ще го покаже до 30 секунди.'); await refresh(); }
}

function zoneEditor(sc, key, label, z) {
  const isBar = key === 'bar';
  const kinds = isBar ? ['text', 'clock', 'logo', 'empty'] : ['playlist', 'clock', 'text', 'logo', 'empty'];
  const kind = z ? z.kind : 'empty';
  const kindSel = h('select', {
    value: kind,
    onchange: (e) => {
      const k = e.target.value;
      const patch = { kind: k, playlist_id: k === 'playlist' ? (z && z.playlist_id) || (state.playlists[0] || {}).id || null : null };
      if (k === 'text' && isBar && !(z && z.settings && Object.keys(z.settings).length)) patch.settings = { clock: true, logo: true };
      saveZone(sc, key, z, patch);
    },
  }, kinds.map((k) => h('option', { value: k }, isBar && k === 'text' ? 'Бягащ текст' : ZONE_KIND[k])));

  const extra = [];
  if (kind === 'playlist') {
    if (!state.playlists.length) extra.push(h('div', { class: 'muted small' }, 'Първо създайте плейлист в „Плейлисти“.'));
    else {
      extra.push(h('select', {
        value: (z && z.playlist_id) || '',
        onchange: (e) => saveZone(sc, key, z, { playlist_id: e.target.value || null }),
      }, h('option', { value: '' }, '— изберете плейлист —'), state.playlists.map((p) => h('option', { value: p.id }, p.name))));
    }
  }
  if (kind === 'text') {
    const ta = h('textarea', { maxLength: 500, placeholder: isBar ? 'Добре дошли! Закуска 8:00–10:30 · Wi-Fi: …' : 'Текст, който да стои в зоната' });
    ta.value = (z && z.text) || '';
    extra.push(ta);
    extra.push(h('button', { class: 'small', onclick: () => saveZone(sc, key, z, { text: ta.value.trim() || null }) }, 'Запази текста'));
    if (isBar) {
      const s = (z && z.settings) || {};
      const cb = (prop, text) => h('label', { style: 'display:flex;align-items:center;gap:8px;color:var(--text);font-size:15px;margin:0' },
        h('input', {
          type: 'checkbox', checked: !!s[prop], style: 'width:20px;min-height:20px',
          onchange: (e) => saveZone(sc, key, z, { settings: { ...s, [prop]: e.target.checked } }),
        }), text);
      extra.push(h('div', { class: 'actions' }, cb('logo', 'Лого вляво'), cb('clock', 'Часовник вдясно')));
    }
  }
  if ((kind === 'logo' || (kind === 'text' && isBar && z && z.settings && z.settings.logo)) && !(currentOrg().settings || {}).logo_path) {
    extra.push(h('div', { class: 'muted small' }, 'Още няма качено лого. Качете го в „Настройки на обекта“ по-горе.'));
  }

  return h('div', { class: 'zone-ed stack' },
    h('div', { class: 'row' }, h('b', { class: 'small' }, label), h('div', { style: 'flex:1;max-width:220px' }, kindSel)),
    extra);
}

// ---------- старт ----------

function readTab() {
  const t = location.hash.replace('#', '');
  state.tab = ['screens', 'media', 'playlists', 'scenes'].includes(t) ? t : 'screens';
}

window.addEventListener('hashchange', () => { readTab(); state.ui.addForm = null; render(); });

async function onSession(session) {
  const prevUser = state.session && state.session.user.id;
  state.session = session;
  if (!session) { state.orgs = []; state.orgId = null; render(); return; }
  if (prevUser === session.user.id && state.orgId) return;  // само обновен токен
  await run('', async () => { await loadOrgs(); await loadAll(); });
  render();
}

sb.auth.onAuthStateChange((_event, session) => { setTimeout(() => onSession(session), 0); });

// Статусите на екраните се опресняват на 30 секунди, ако нищо не се редактира.
setInterval(async () => {
  const ui = state.ui;
  if (!state.session || !state.orgId || state.tab !== 'screens' || ui.addScreen || ui.editScreen || document.hidden) return;
  if (document.activeElement && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
  await refresh();
}, 30000);

readTab();
