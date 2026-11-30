import { h, icon } from './dom.js';
import * as db from './db.js';
import { importFile, deckIdFor } from './importer.js';
import { INTERVAL_DAYS, REQUEUE, nextDue, isDue, buildQueue, shuffle } from './sched.js';
import { renderer, answerNodes, trLabel } from './types.js';

// 앱 버전: sw.js 의 CACHE 이름과 같이 올릴 것 (설정 맨 아래에 표시 — 기기에 새 버전이 반영됐는지 확인용)
const APP_VERSION = 'v18';
let swUpdated = false;

const S = {
  decks: [],
  deck: null,
  cardMap: new Map(),
  progress: new Map(), // `${deckId}|${cardId}` → {rating,last,count,due}
  settings: { fs: 1, order: 'seq', scope: 'due', group: '', deckId: null },
  view: 'home',
  session: null,
  sessions: {}, // 끝내지 않은 학습 위치: key → {queue, base, pos, stats, requeued, label, savedAt}
  list: { kind: 'wrong', q: '', topic: '' },
  dbOk: true,
  persisted: null,
  lastBackup: null,
};
const $app = document.getElementById('app');

/* ---------- 상태 / 저장 ---------- */

async function loadAll() {
  S.decks = [];
  S.progress = new Map();
  try {
    await db.openDB();
    const st = await db.getMeta('settings', null);
    if (st) Object.assign(S.settings, st);
    S.lastBackup = await db.getMeta('lastBackup', null);
    S.cloud = await db.getMeta('cloud', null);
    S.sessions = (await db.getMeta('sessions', null)) || {};
    S.decks = await db.getAll('decks');
    for (const p of await db.getAll('progress')) S.progress.set(p.key, p);
  } catch (e) {
    S.dbOk = false;
    console.error(e);
  }
  pickDeck(S.settings.deckId);
}

function pickDeck(id) {
  S.deck = S.decks.find((d) => d.id === id) || S.decks[0] || null;
  S.cardMap = new Map((S.deck?.cards || []).map((c) => [c.id, c]));
  S.settings.deckId = S.deck?.id || null;
  if (S.deck && S.settings.group && !S.deck.cards.some((c) => c.group === S.settings.group)) S.settings.group = '';
}

// 덱별 학습 방식 (순서·범위·보기 섞기). 없으면 예전 공통 설정값을 기본으로 씀
const PREF_DEFAULT = { order: 'seq', scope: 'due', shuffle: true };
function deckPref(k) {
  const v = S.deck && S.settings.perDeck?.[S.deck.id]?.[k];
  if (v !== undefined) return v;
  return k === 'shuffle' ? PREF_DEFAULT.shuffle : (S.settings[k] ?? PREF_DEFAULT[k]);
}
function setDeckPref(k, v) {
  if (!S.deck) return;
  S.settings.perDeck = S.settings.perDeck || {};
  S.settings.perDeck[S.deck.id] = { ...(S.settings.perDeck[S.deck.id] || {}), [k]: v };
  saveSettings();
}

function saveSettings() {
  if (S.dbOk) db.setMeta('settings', S.settings).catch(() => {});
}

function applyFs() {
  document.documentElement.style.setProperty('--fs', S.settings.fs);
}

function changeFs(d) {
  S.settings.fs = Math.min(1.8, Math.max(0.8, Math.round((S.settings.fs + d) * 10) / 10));
  applyFs();
  saveSettings();
}

const prog = (cardId) => S.progress.get(S.deck.id + '|' + cardId);

function record(cardId, rating) {
  const key = S.deck.id + '|' + cardId;
  const old = S.progress.get(key) || { key, deckId: S.deck.id, cardId, rating: 0, count: 0, last: 0, due: 0 };
  const now = Date.now();
  const p = { ...old, rating, count: old.count + 1, last: now, due: nextDue(rating, now) };
  S.progress.set(key, p);
  if (S.dbOk) {
    db.put('progress', p).catch((e) => {
      S.dbOk = false;
      toast('저장 실패: ' + e.message);
    });
  }
}

function stats(cards) {
  const now = Date.now();
  const r = { total: cards.length, mem: 0, unsure: 0, bad: 0, fresh: 0, due: 0 };
  for (const c of cards) {
    const p = prog(c.id);
    const k = p?.rating || 0;
    if (k === 3) r.mem++;
    else if (k === 2) r.unsure++;
    else if (k === 1) r.bad++;
    else r.fresh++;
    if (isDue(p, now)) r.due++;
  }
  return r;
}

const groupCards = () => (S.deck ? S.deck.cards.filter((c) => !S.settings.group || c.group === S.settings.group) : []);
const uniq = (arr) => [...new Set(arr)];

/* ---------- 공용 UI ---------- */

let toastT;
// action: { label, run } 을 주면 '되돌리기' 같은 버튼이 붙고 조금 더 오래 보임
function toast(msg, action) {
  let t = document.querySelector('.toast');
  if (!t) { t = h('div', { class: 'toast', role: 'status' }); document.body.append(t); }
  t.replaceChildren(...[h('span', {}, msg), action ? h('button', {
    class: 'toast-act',
    onclick: () => { t.classList.remove('show'); clearTimeout(toastT); action.run(); },
  }, action.label) : null].filter(Boolean));
  t.classList.toggle('has-act', !!action);
  t.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('show'), action ? 5000 : 2600);
}

function modal(title, content, buttons = [{ label: '확인', primary: true }]) {
  const dlg = h('dialog', { class: 'dlg' },
    h('h2', {}, title),
    h('div', { class: 'dlg-body' }, content),
    h('div', { class: 'dlg-actions' }, buttons.map((b) => h('button', {
      class: 'btn' + (b.primary ? ' primary' : '') + (b.danger ? ' danger' : ''),
      onclick: () => { dlg.close(); b.run?.(); },
    }, b.label))));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

function seg(label, options, val, on) {
  return h('div', { class: 'seg', role: 'group', 'aria-label': label },
    options.map(([v, t]) => h('button', { class: 'segbtn', 'aria-pressed': String(v === val), onclick: () => on(v) }, t)));
}

function meter(st) {
  const part = (cls, n) => (n ? h('span', { class: 'm-' + cls, style: `flex:${n}` }) : null);
  return h('div', {
    class: 'meter', role: 'img',
    'aria-label': `외움 ${st.mem}, 애매함 ${st.unsure}, 못 외움 ${st.bad}, 새 카드 ${st.fresh}`,
  }, part('mem', st.mem), part('unsure', st.unsure), part('bad', st.bad), part('fresh', st.fresh));
}


// 원형 진행: 외움/애매/못 외움 비율을 한 바퀴에 이어 그림
function ring(st) {
  const NS = 'http://www.w3.org/2000/svg';
  const R = 30;
  const C = 2 * Math.PI * R;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 76 76');
  svg.setAttribute('class', 'ring');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `외움 ${st.mem}, 애매함 ${st.unsure}, 못 외움 ${st.bad}, 새 카드 ${st.fresh}`);
  const arc = (cls, len, off) => {
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('cx', 38); c.setAttribute('cy', 38); c.setAttribute('r', R);
    c.setAttribute('class', cls);
    if (len != null) {
      c.setAttribute('stroke-dasharray', `${len} ${C - len}`);
      c.setAttribute('stroke-dashoffset', String(-off));
    }
    svg.append(c);
  };
  arc('ring-track');
  let off = 0;
  for (const [cls, n] of [['ring-mem', st.mem], ['ring-unsure', st.unsure], ['ring-bad', st.bad]]) {
    if (!n || !st.total) continue;
    const len = (n / st.total) * C;
    arc(cls, len, off);
    off += len;
  }
  const t = document.createElementNS(NS, 'text');
  t.setAttribute('x', 38); t.setAttribute('y', 38); t.setAttribute('class', 'ring-t');
  t.textContent = (st.total ? Math.round((st.mem / st.total) * 100) : 0) + '%';
  svg.append(t);
  return svg;
}

function ratingBadge(p) {
  const r = p?.rating || 0;
  const map = { 0: ['', '새 카드', 'r0'], 1: ['x', '못 외움', 'r1'], 2: ['question', '애매함', 'r2'], 3: ['check', '외움', 'r3'] };
  const [ic, t, cls] = map[r];
  return h('span', { class: 'badge ' + cls }, ic ? icon(ic, 14) : null, t);
}

/* ---------- 라우팅 ---------- */

function go(view, opts = {}) {
  S.view = view;
  if (opts.replace) history.replaceState({ view }, '');
  else history.pushState({ view }, '');
  render();
  window.scrollTo(0, 0);
}

window.addEventListener('popstate', (e) => {
  S.view = e.state?.view || 'home';
  if (S.view === 'study' && !S.session) S.view = 'home';
  render();
});

const NAV = [['home', '홈', 'home'], ['list', '오답노트', 'notes'], ['settings', '설정', 'settings']];

function openNav(v) {
  if (v === 'list') S.list = { kind: 'wrong', q: '', topic: '' };
  S.session = null;
  go(v);
}

function navButtons(cls) {
  return NAV.map(([v, label, ic]) => h('button', {
    class: cls + (S.view === v ? ' active' : ''),
    'aria-current': S.view === v ? 'page' : null,
    onclick: () => openNav(v),
  }, icon(ic, 22), h('span', {}, label)));
}

function render() {
  const view = S.view;
  const main = view === 'study' ? studyView() : view === 'list' ? listView() : view === 'settings' ? settingsView() : homeView();
  const studying = S.view === 'study';
  $app.replaceChildren(h('div', { class: 'shell' + (studying ? ' studying' : '') },
    sideView(),
    h('main', { class: 'main' }, main),
    studying ? null : h('nav', { class: 'nav', 'aria-label': '메뉴' }, navButtons('navbtn'))));
}

function sideView() {
  const side = h('aside', { class: 'side' },
    h('div', { class: 'brand' }, 'FlashDeck'),
    h('nav', { class: 'sidenav', 'aria-label': '메뉴' }, navButtons('sidebtn')));
  if (S.deck) {
    side.append(h('div', { class: 'side-title' }, S.deck.title));
    for (const t of topicList()) {
      side.append(h('button', { class: 'sidetopic', onclick: () => startTopic(t.topic) },
        h('span', { class: 'st-name' }, t.topic),
        h('span', { class: 'st-n' }, `${t.st.total}`),
        meter(t.st)));
    }
  }
  return side;
}

function topicList() {
  const cards = groupCards();
  return uniq(cards.map((c) => c.topic)).map((topic) => {
    const tc = cards.filter((c) => c.topic === topic);
    return { topic, cards: tc, st: stats(tc) };
  });
}

/* ---------- 학습 세션 시작 ---------- */

/* ---------- 이어서 하기: 범위별 진행 위치 저장 ---------- */

// 범위 키: 덱 + 그룹 필터 + (전체 | 카테고리 | 오답노트)
const keyAll = () => `${S.deck.id}|${S.settings.group}|all`;
const keyTopic = (topic) => `${S.deck.id}|${S.settings.group}|t:${topic}`;
const keyWrong = () => `${S.deck.id}|wrong`;

function saveSessions() {
  if (S.dbOk) db.setMeta('sessions', S.sessions).catch(() => {});
}

function dropSession(key) {
  if (key && S.sessions[key]) { delete S.sessions[key]; saveSessions(); }
}

function dropDeckSessions(deckId) {
  let changed = false;
  for (const k of Object.keys(S.sessions)) if (k.startsWith(deckId + '|')) { delete S.sessions[k]; changed = true; }
  if (changed) saveSessions();
}

// 학습 화면이 그려질 때마다 현재 위치 저장 (끝까지 마치면 삭제)
function persistSession(s) {
  if (!s?.key) return;
  // 첫 문제에서 바로 나간 경우는 이어 할 게 없으니 저장하지 않음
  if (s.pos === 0 || s.pos >= s.queue.length) { dropSession(s.key); return; }
  S.sessions[s.key] = {
    queue: s.queue, base: s.base, pos: s.pos, stats: s.stats, label: s.label,
    requeued: [...s.requeued], savedAt: Date.now(),
  };
  saveSessions();
}

// 저장된 위치를 현재 덱 기준으로 정리 (덱을 다시 가져와 없어진 문제는 빼고 위치 보정)
function savedSession(key) {
  const v = key && S.sessions[key];
  if (!v) return null;
  const ok = (id) => S.cardMap.has(id);
  const pos = v.queue.slice(0, v.pos).filter(ok).length;
  const queue = v.queue.filter(ok);
  if (pos === 0 || pos >= queue.length) return null;
  return { ...v, pos, queue, base: v.base.filter(ok) };
}

function startStudy(cards, label, opts = {}) {
  if (opts.key && !opts.fresh) {
    const v = savedSession(opts.key);
    if (v) {
      S.session = {
        queue: v.queue, base: v.base, pos: v.pos, label: v.label || label, key: opts.key,
        stats: v.stats || { 1: 0, 2: 0, 3: 0 }, requeued: new Map(v.requeued || []), cur: null, from: S.view,
      };
      go('study', { replace: S.view === 'study' });
      toast(`${v.pos + 1}번째 문제부터 이어서 해요`, {
        label: '처음부터',
        run: () => { dropSession(opts.key); startStudy(cards, label, { ...opts, fresh: true }); },
      });
      return;
    }
  }
  if (opts.key) dropSession(opts.key);
  const mode = opts.mode || deckPref('scope');
  const order = opts.order || deckPref('order');
  let ids = buildQueue(cards, prog, { mode, order });
  if (!ids.length) {
    if (mode === 'due') {
      modal('오늘 복습할 카드가 없어요', h('p', {}, '이 범위의 카드는 모두 다음 복습일이 남아 있어요. 전체 카드로 학습할 수 있어요.'),
        [{ label: '닫기' }, { label: '전체 카드로 학습', primary: true, run: () => startStudy(cards, label, { ...opts, mode: 'all' }) }]);
    } else toast('학습할 카드가 없어요');
    return;
  }
  if (opts.startId) {
    const i = ids.indexOf(opts.startId);
    if (i > 0) ids = order === 'random' ? [opts.startId, ...shuffle(ids.filter((x) => x !== opts.startId))] : ids.slice(i).concat(ids.slice(0, i));
  }
  S.session = {
    queue: [...ids], base: [...ids], pos: 0, label, key: opts.key || null,
    stats: { 1: 0, 2: 0, 3: 0 }, requeued: new Map(), cur: null, from: S.view,
  };
  go('study', { replace: S.view === 'study' });
}

function startTopic(topic, fresh = false) {
  startStudy(groupCards().filter((c) => c.topic === topic), topic, { key: keyTopic(topic), fresh });
}

// 저장된 진행 위치 요약 (홈 버튼·카테고리 표시용)
function progressOf(key) {
  const v = savedSession(key);
  return v ? { n: v.pos + 1, total: v.queue.length } : null;
}

/* ---------- 홈 ---------- */

function banners() {
  const out = [];
  if (!S.dbOk) out.push(h('div', { class: 'banner bad' }, '이 브라우저에서는 저장소를 쓸 수 없어서 진행 상황이 저장되지 않아요. 사생활 보호 모드이거나 저장소가 차단된 상태일 수 있어요.'));
  return out;
}

function importButton(label = '덱 파일 가져오기', cls = 'btn') {
  const input = h('input', {
    type: 'file', multiple: true, accept: '.json,.csv,.tsv,application/json,text/csv', hidden: true,
    onchange: () => { const f = [...input.files]; input.value = ''; if (f.length) importFiles(f); },
  });
  return h('span', { class: 'inline' }, input, h('button', { class: cls, onclick: () => input.click() }, icon('upload', 18), label));
}

function homeView() {
  const page = h('div', { class: 'page' });
  banners().forEach((b) => page.append(b));
  if (!S.deck) {
    page.append(h('div', { class: 'empty' },
      h('h1', {}, '아직 덱이 없어요'),
      h('p', {}, '문제 덱 파일(.json 또는 .csv)을 가져오면 이 기기에만 저장돼요. 서버로 전송되지 않아요.'),
      importButton('덱 파일 가져오기', 'btn primary')));
    return page;
  }
  const cards = groupCards();
  const st = stats(cards);
  const groups = uniq(S.deck.cards.map((c) => c.group));

  page.append(h('header', { class: 'pagehead' },
    h('div', { class: 'grow' },
      h('div', { class: 'eyebrow' }, 'FLASHDECK'),
      S.decks.length > 1
        ? h('label', { class: 'deckpick' },
          h('select', {
            class: 'deckselect', 'aria-label': '덱 선택',
            onchange: (e) => { pickDeck(e.target.value); saveSettings(); render(); },
          }, S.decks.map((d) => h('option', { value: d.id, selected: d.id === S.deck.id }, d.title))),
          h('span', { class: 'deckname' }, S.deck.title), icon('chevdown', 18))
        : h('h1', { class: 'deckname' }, S.deck.title)),
    h('button', {
      class: 'iconbtn round', 'aria-label': '문제 검색',
      onclick: () => { S.list = { kind: 'all', q: '', topic: '' }; go('list'); setTimeout(() => document.querySelector('.searchbox')?.focus(), 50); },
    }, icon('search', 20))));

  const pct = st.total ? Math.round((st.mem / st.total) * 100) : 0;
  const stat = (label, n, cls) => h('li', { class: cls }, h('span', {}, label), h('b', {}, String(n)));
  page.append(h('section', { class: 'hero' },
    h('div', { class: 'hero-top' },
      ring(st),
      h('div', { class: 'hero-text' },
        h('div', { class: 'hero-k' }, '오늘 복습'),
        h('div', { class: 'hero-n' }, String(st.due), h('span', {}, '장')),
        h('div', { class: 'hero-s' }, `${st.total}장 중 `, h('em', {}, `${pct}% 외움`)))),
    h('ul', { class: 'stats' },
      stat('외움', st.mem, 's-mem'), stat('애매', st.unsure, 's-unsure'),
      stat('못 외움', st.bad, 's-bad'), stat('새 카드', st.fresh, 's-fresh'))));
  const resume = progressOf(keyAll());
  page.append(h('button', { class: 'btn primary block', onclick: () => startStudy(cards, '전체', { key: keyAll() }) },
    resume ? h('span', {}, '이어서 학습', h('span', { class: 'btn-meta' }, `${resume.n} / ${resume.total}`)) : '학습 시작'));
  if (resume) {
    page.append(h('div', { class: 'restart-row' }, h('button', {
      class: 'link subtle-link', onclick: () => startStudy(cards, '전체', { key: keyAll(), fresh: true }),
    }, '처음부터 시작')));
  }

  page.append(h('div', { class: 'controls' },
    seg('순서', [['seq', '순서대로'], ['random', '랜덤']], deckPref('order'), (v) => { setDeckPref('order', v); render(); }),
    seg('범위', [['due', '오늘 복습'], ['all', '전체']], deckPref('scope'), (v) => { setDeckPref('scope', v); render(); }),
    S.deck.cards.some((c) => c.type === 'single' || c.type === 'multiple')
      ? seg('보기', [[true, '보기 섞기'], [false, '원래 순서']], deckPref('shuffle'), (v) => { setDeckPref('shuffle', v); render(); })
      : null));

  if (groups.length > 1) {
    page.append(h('div', { class: 'chips', role: 'group', 'aria-label': '그룹 필터' },
      [['', '전체 그룹'], ...groups.map((g) => [g, g])].map(([v, t]) => h('button', {
        class: 'chip', 'aria-pressed': String(S.settings.group === v),
        onclick: () => { S.settings.group = v; saveSettings(); render(); },
      }, t))));
  }

  page.append(h('h2', { class: 'secthead' }, '카테고리'));
  page.append(h('div', { class: 'group' }, topicList().map((t) => {
    const rp = progressOf(keyTopic(t.topic));
    return h('button', { class: 'cat', onclick: () => startTopic(t.topic) },
      h('div', { class: 'cat-main' },
        h('div', { class: 'cat-line' },
          h('span', { class: 'cat-name' }, t.topic),
          h('span', { class: 'cat-pct' }, `${t.st.total ? Math.round((t.st.mem / t.st.total) * 100) : 0}%`)),
        h('div', { class: 'cat-sub' }, `${t.st.total}장 · 오늘 복습 ${t.st.due}장`,
          rp ? h('span', { class: 'cat-resume' }, ` · ${rp.n} / ${rp.total} 이어서`) : null),
        meter(t.st)),
      icon('next', 18));
  })));
  return page;
}

/* ---------- 학습 ---------- */

function studyView() {
  const s = S.session;
  if (!s) return homeView();
  persistSession(s);
  if (s.pos >= s.queue.length) return finishView();
  const id = s.queue[s.pos];
  const card = S.cardMap.get(id);
  const rd = renderer(card.type);
  const cur = { done: false, auto: null, correct: null, rd, ctrl: null, id, busy: false };
  s.cur = cur;

  const body = h('div', { class: 'cardbody' });
  const rateEl = h('div', { class: 'ratebar' });
  cur.draw = () => drawRate(rateEl, cur);
  cur.onDone = (info = {}) => {
    cur.done = true;
    cur.correct = info.correct ?? null;
    if (info.rating) {
      cur.auto = info.rating;
      record(id, info.rating);
      s.stats[info.rating]++;
    }
    cur.draw();
  };
  cur.ctrl = rd.render(card, { body, done: cur.onDone, shuffle: deckPref('shuffle') });
  cur.draw();

  const anim = s.anim;
  s.anim = null;
  const flash = h('div', {
    class: 'flashcard' + (anim ? ' enter-' + anim : ''),
    onclick: () => {
      if (Date.now() - (s.swipedAt || 0) < 400) return;
      if (rd.tapToReveal && !cur.done) cur.ctrl.reveal();
    },
  },
  h('div', { class: 'cardmeta' }, h('span', {}, `${card.group} · ${card.topic}`)),
  body);
  attachSwipe(flash, s);

  return h('div', { class: 'study' },
    h('div', { class: 'studybar' },
      h('button', { class: 'iconbtn', 'aria-label': '나가기', onclick: leaveStudy }, icon('x', 22)),
      h('div', { class: 'count', 'aria-live': 'polite' }, h('b', {}, String(s.pos + 1)), h('span', {}, ` / ${s.queue.length}`)),
      h('div', { class: 'tools' },
        h('button', { class: 'iconbtn txt', 'aria-label': '글자 작게', onclick: () => changeFs(-0.1) }, 'A−'),
        h('button', { class: 'iconbtn txt', 'aria-label': '글자 크게', onclick: () => changeFs(0.1) }, 'A+'))),
    h('div', { class: 'sprogress' }, h('span', { style: `width:${Math.round((s.pos / s.queue.length) * 100)}%` })),
    flash, rateEl);
}

const RATES = [[1, '못 외움', 'x'], [2, '애매함', 'question'], [3, '외움', 'check']];

// 하단 이동 줄: [‹ 이전] [가운데 주 버튼] [다음 ›] — 엄지로 닿는 위치
function navRow(main) {
  const s = S.session;
  return h('div', { class: 'navrow' },
    h('button', { class: 'navside', 'aria-label': '이전 문제', disabled: s.pos === 0, onclick: prevCard }, icon('prev', 22)),
    main,
    h('button', { class: 'navside', 'aria-label': '다음 문제 (평가 없이 넘기기)', onclick: skipCard }, icon('next', 22)));
}

function drawRate(el, cur) {
  el.replaceChildren();
  if (!cur.done) {
    el.append(navRow(cur.ctrl?.reveal
      ? h('button', { class: 'btn reveal', onclick: () => cur.ctrl.reveal() }, '정답 보기')
      : h('div', { class: 'hint' }, cur.rd.hint || '')));
    return;
  }
  if (cur.auto) {
    el.append(
      h('div', { class: 'autonote bad' }, icon('x', 16), '오답 · “못 외움”으로 기록했어요'),
      navRow(h('button', { class: 'btn primary reveal', onclick: () => advance(cur.auto) }, '다음 문제')));
    return;
  }
  if (cur.correct === true) el.append(h('div', { class: 'autonote ok' }, icon('check', 16), '정답! 기억 정도를 골라 주세요'));
  el.append(h('div', { class: 'rates' }, RATES.map(([r, label, ic]) => h('button', {
    class: `rate r${r}` + (cur.correct === true && r === 3 ? ' suggest' : ''),
    onclick: () => rate(r),
  }, h('span', { class: 'ic' }, icon(ic, 22)), h('span', { class: 'lb' }, label), h('kbd', {}, String(r))))));
}

function requeue(r) {
  const s = S.session;
  const rule = REQUEUE[r];
  if (!rule) return;
  const id = s.queue[s.pos];
  const key = id + '|' + r;
  const n = s.requeued.get(key) || 0;
  if (n >= rule.max) return;
  s.requeued.set(key, n + 1);
  const lo = Math.min(s.queue.length, s.pos + 1 + rule.min);
  const at = lo + Math.floor(Math.random() * (s.queue.length - lo + 1));
  s.queue.splice(at, 0, id);
}

function rate(r) {
  const s = S.session;
  const cur = s?.cur;
  if (!cur || !cur.done || cur.busy) return;
  cur.busy = true;
  record(cur.id, r);
  s.stats[r]++;
  requeue(r);
  s.pos++;
  s.anim = 'next';
  render();
}

function advance(r) {
  const s = S.session;
  if (!s?.cur || s.cur.busy) return;
  s.cur.busy = true;
  requeue(r);
  s.pos++;
  s.anim = 'next';
  render();
}

function prevCard() {
  const s = S.session;
  if (s && s.pos > 0) { s.pos--; s.anim = 'prev'; render(); }
}

function skipCard() {
  const s = S.session;
  if (s && s.pos < s.queue.length) { s.pos++; s.anim = 'next'; render(); }
}

// 터치로 가로 스와이프: 왼쪽으로 밀면 다음(평가 없이 건너뜀), 오른쪽으로 밀면 이전.
// 카드가 손가락을 따라오고, 보기 위에서 시작해도 동작. 세로 스크롤은 touch-action: pan-y 로 유지.
// 밀다가 손을 뗀 경우엔 그 탭이 보기 선택으로 처리되지 않게 click 을 가로챔.
function attachSwipe(el, s) {
  let start = null;
  let dragging = false;
  const reset = (animate) => {
    el.style.transition = animate ? 'transform .2s cubic-bezier(.2,.8,.2,1)' : '';
    el.style.transform = '';
  };
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || e.target.closest('input,select,.confirm')) { start = null; return; }
    start = { x: e.clientX, y: e.clientY, t: Date.now(), id: e.pointerId };
    dragging = false;
  });
  el.addEventListener('pointermove', (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (!dragging) {
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy) * 1.3) return;
      dragging = true;
    }
    const edge = (dx > 0 && s.pos === 0) ? 0.25 : 1; // 첫 카드에서 오른쪽은 저항감만
    el.style.transition = 'none';
    el.style.transform = `translateX(${dx * edge}px) rotate(${(dx * edge) / 60}deg)`;
  });
  el.addEventListener('pointercancel', () => { start = null; if (dragging) reset(true); dragging = false; });
  el.addEventListener('pointerup', (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    const fast = Math.abs(dx) / Math.max(1, Date.now() - start.t) > 0.5;
    const wasDrag = dragging;
    start = null;
    dragging = false;
    if (!wasDrag) return;
    s.swipedAt = Date.now();
    const go2 = Math.abs(dx) > 70 || (fast && Math.abs(dx) > 30);
    if (go2 && dx < 0) skipCard();
    else if (go2 && dx > 0 && s.pos > 0) prevCard();
    else reset(true);
  });
  el.addEventListener('click', (e) => {
    if (Date.now() - (s.swipedAt || 0) < 400) { e.stopPropagation(); e.preventDefault(); }
  }, true);
}

function leaveStudy() {
  const to = S.session?.from === 'list' ? 'list' : 'home';
  S.session = null;
  if (swUpdated) { location.reload(); return; } // 학습 중에 받은 새 버전은 나올 때 적용
  go(to, { replace: true });
}

function finishView() {
  const s = S.session;
  const left = s.base.filter((id) => { const r = prog(id)?.rating; return r === 1 || r === 2; });
  const total = s.stats[1] + s.stats[2] + s.stats[3];
  return h('div', { class: 'page finish' },
    h('h1', {}, '학습 끝'),
    h('p', { class: 'sub' }, `${s.label} · ${total}번 평가`),
    h('div', { class: 'tally' },
      h('div', {}, icon('check', 20), h('b', {}, String(s.stats[3])), '외움'),
      h('div', {}, icon('question', 20), h('b', {}, String(s.stats[2])), '애매함'),
      h('div', {}, icon('x', 20), h('b', {}, String(s.stats[1])), '못 외움')),
    left.length
      ? h('button', {
        class: 'btn primary wide',
        onclick: () => startStudy(left.map((id) => S.cardMap.get(id)), '남은 오답', { mode: 'all' }),
      }, `남은 오답 ${left.length}장 다시 학습`)
      : h('p', {}, '이 범위에 남은 오답이 없어요.'),
    h('button', { class: 'btn wide', onclick: leaveStudy }, '돌아가기'));
}

document.addEventListener('keydown', (e) => {
  if (S.view !== 'study' || !S.session || document.querySelector('dialog[open]')) return;
  if (e.target.matches?.('input,textarea,select') || e.metaKey || e.ctrlKey || e.altKey) return;
  const s = S.session;
  const cur = s.cur;
  if (!cur || s.pos >= s.queue.length) return;
  if (!cur.done && cur.ctrl?.key?.(e)) { e.preventDefault(); return; }
  if (e.key === ' ' || e.key === 'Enter') {
    if (e.target.matches?.('button') && e.key === 'Enter') return;
    e.preventDefault();
    if (!cur.done) cur.ctrl.reveal?.(); else if (cur.auto) advance(cur.auto);
  } else if (['1', '2', '3'].includes(e.key)) {
    if (cur.done && !cur.auto) rate(+e.key);
  } else if (e.key === 'ArrowRight') skipCard();
  else if (e.key === 'ArrowLeft') prevCard();
  else if (e.key === 'Escape') leaveStudy();
});

/* ---------- 오답노트 / 검색 목록 ---------- */

function answerPlain(card) {
  return answerNodes(card);
}

// 오답노트에서 빼기: 그 카드의 평가 기록을 지워 '새 카드'로 되돌림. 되돌리기용으로 지운 기록을 반환
// 기록을 지우지 않고 rating 0(새 카드) + 현재 시각으로 남김 → 클라우드 동기화 때 옛 평가가 되살아나지 않음
const resetRecord = (p, now) => ({ ...p, rating: 0, due: 0, last: now });

async function clearRecords(ids) {
  const removed = [];
  const tombs = [];
  const now = Date.now();
  for (const id of ids) {
    const key = S.deck.id + '|' + id;
    const p = S.progress.get(key);
    if (!p || !p.rating) continue;
    removed.push(p);
    const t = resetRecord(p, now);
    tombs.push(t);
    S.progress.set(key, t);
  }
  if (S.dbOk && tombs.length) await db.putMany('progress', tombs).catch((e) => toast('저장 실패: ' + e.message));
  return removed;
}

async function restoreRecords(recs) {
  for (const p of recs) S.progress.set(p.key, p);
  if (S.dbOk && recs.length) await db.putMany('progress', recs).catch((e) => toast('저장 실패: ' + e.message));
}

function listView() {
  const L = S.list;
  const page = h('div', { class: 'page' });
  if (!S.deck) {
    page.append(h('div', { class: 'empty' }, h('h1', {}, '아직 덱이 없어요'), importButton('덱 파일 가져오기', 'btn primary')));
    return page;
  }
  const isWrong = () => L.kind === 'wrong';
  const topics = uniq(S.deck.cards.map((c) => c.topic));

  const countEl = h('div', { class: 'sub' });
  const startWrap = h('div', { class: 'startwrap' });
  const itemsEl = h('div', { class: 'items' + (isWrong() ? ' editable' : '') });
  const selBar = h('div', { class: 'selbar', hidden: true });
  const sel = { on: false, ids: new Set() };

  // 지우고 '되돌리기' 토스트까지
  async function removeIds(ids, msg) {
    const removed = await clearRecords(ids);
    if (!removed.length) return;
    draw();
    toast(msg || `${removed.length}장을 오답노트에서 뺐어요`, {
      label: '되돌리기',
      run: async () => { await restoreRecords(removed); draw(); toast('되돌렸어요'); },
    });
  }

  function exitSelect() {
    sel.on = false;
    sel.ids.clear();
    draw();
  }

  function drawSelBar(cards) {
    selBar.hidden = !sel.on;
    if (!sel.on) { selBar.replaceChildren(); return; }
    const all = cards.length > 0 && cards.every((c) => sel.ids.has(c.id));
    selBar.replaceChildren(
      h('button', { class: 'iconbtn', 'aria-label': '선택 취소', onclick: exitSelect }, icon('x', 20)),
      h('span', { class: 'sel-n' }, `${sel.ids.size}개 선택`),
      h('button', {
        class: 'btn small',
        onclick: () => { if (all) sel.ids.clear(); else cards.forEach((c) => sel.ids.add(c.id)); draw(); },
      }, all ? '선택 해제' : '전체 선택'),
      h('button', {
        class: 'btn small danger', disabled: !sel.ids.size,
        onclick: () => { const ids = [...sel.ids]; sel.on = false; sel.ids.clear(); removeIds(ids); },
      }, icon('trash', 16), '빼기'));
  }

  // 길게 누르기(선택 모드) + 왼쪽 스와이프(바로 빼기). 세로 스크롤은 touch-action: pan-y 로 유지
  function attachItemGestures(wrap, item, c, open) {
    let st = null;
    let timer = null;
    let dragging = false;
    let suppress = 0;
    const cancelPress = () => { clearTimeout(timer); timer = null; };
    const snap = () => { item.style.transition = 'transform .2s cubic-bezier(.2,.8,.2,1)'; item.style.transform = ''; wrap.classList.remove('dragging'); };
    item.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      st = { x: e.clientX, y: e.clientY, id: e.pointerId };
      dragging = false;
      cancelPress();
      timer = setTimeout(() => {
        timer = null;
        if (!st || dragging) return;
        suppress = Date.now();
        navigator.vibrate?.(12);
        sel.on = true;
        sel.ids.add(c.id);
        st = null;
        draw();
      }, 480);
    });
    item.addEventListener('pointermove', (e) => {
      if (!st || e.pointerId !== st.id) return;
      const dx = e.clientX - st.x;
      const dy = e.clientY - st.y;
      if (!dragging) {
        if (Math.abs(dx) > 8 || Math.abs(dy) > 8) cancelPress();
        if (sel.on || dx > -10 || Math.abs(dx) < Math.abs(dy) * 1.3) return;
        dragging = true;
        wrap.classList.add('dragging');
      }
      item.style.transition = 'none';
      item.style.transform = `translateX(${Math.min(0, dx)}px)`;
      wrap.classList.toggle('armed', dx < -100);
    });
    const end = (e) => {
      cancelPress();
      if (!st || (e && e.pointerId !== st.id)) { st = null; return; }
      const dx = e ? e.clientX - st.x : 0;
      st = null;
      if (!dragging) return;
      dragging = false;
      suppress = Date.now();
      if (dx < -100) {
        item.style.transition = 'transform .18s ease-in';
        item.style.transform = 'translateX(-110%)';
        setTimeout(() => removeIds([c.id], '오답노트에서 뺐어요'), 170);
      } else snap();
    };
    item.addEventListener('pointerup', end);
    item.addEventListener('pointercancel', () => { cancelPress(); st = null; if (dragging) { dragging = false; snap(); } });
    item.addEventListener('contextmenu', (e) => e.preventDefault());
    item.addEventListener('click', (e) => {
      if (Date.now() - suppress < 450) { e.stopPropagation(); return; }
      if (sel.on) {
        if (sel.ids.has(c.id)) sel.ids.delete(c.id); else sel.ids.add(c.id);
        draw();
        return;
      }
      open();
    });
  }

  function filtered() {
    const q = L.q.trim().toLowerCase();
    return S.deck.cards.filter((c) => {
      if (isWrong()) { const r = prog(c.id)?.rating; if (r !== 1 && r !== 2) return false; }
      if (L.topic && c.topic !== L.topic) return false;
      if (q && !c.question.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function draw() {
    const cards = filtered();
    const st = stats(S.deck.cards);
    countEl.textContent = isWrong()
      ? `못 외움 ${st.bad} · 애매함 ${st.unsure} — 표시 ${cards.length}장`
      : `표시 ${cards.length}장 / 전체 ${S.deck.cards.length}장`;
    for (const id of [...sel.ids]) if (!cards.some((c) => c.id === id)) sel.ids.delete(id);
    drawSelBar(cards);
    startWrap.hidden = sel.on;
    startWrap.replaceChildren(...[
      h('button', {
        class: 'btn primary wide',
        onclick: () => startStudy(cards, isWrong() ? '오답노트' : '검색 결과', { mode: 'all', key: isWrong() && !L.q && !L.topic ? keyWrong() : null }),
      }, icon('play', 18), `${isWrong() ? '오답 ' : ''}${cards.length}장 연속 학습`),
      isWrong() ? h('div', { class: 'edit-row' },
        h('span', { class: 'edit-hint' }, '왼쪽으로 밀면 빼기 · 길게 누르면 선택'),
        h('button', {
          class: 'link danger-link',
          onclick: () => modal(
            (L.q || L.topic) ? `표시된 ${cards.length}장을 오답노트에서 뺄까요?` : `오답노트 ${cards.length}장을 모두 비울까요?`,
            h('p', {}, '평가 기록이 지워져 새 카드로 돌아가요. 바로 뒤에 나오는 “되돌리기”로 복구할 수 있어요.'),
            [{ label: '취소' }, { label: '모두 빼기', danger: true, run: () => removeIds(cards.map((c) => c.id)) }]),
        }, (L.q || L.topic) ? '표시된 문제 모두 빼기' : '전체 비우기')) : null].filter(Boolean));
    if (!cards.length) {
      startWrap.replaceChildren();
      itemsEl.replaceChildren(h('div', { class: 'empty small' }, isWrong() && !L.q && !L.topic
        ? '오답으로 표시된 카드가 없어요. 학습하며 “못 외움”이나 “애매함”을 고르면 여기에 모여요.'
        : '조건에 맞는 카드가 없어요.'));
      return;
    }
    itemsEl.classList.toggle('selecting', sel.on);
    itemsEl.replaceChildren(...cards.map((c) => {
      const open = () => startStudy(cards, isWrong() ? '오답노트' : '검색 결과', { mode: 'all', startId: c.id });
      const picked = sel.ids.has(c.id);
      const item = h('div', {
        class: 'item' + (picked ? ' picked' : ''), role: sel.on ? 'checkbox' : 'button', tabindex: 0,
        'aria-checked': sel.on ? String(picked) : null,
        onclick: isWrong() ? null : open,
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click(); } },
      },
      sel.on ? h('span', { class: 'selbox' + (picked ? ' on' : '') }, picked ? icon('check', 14) : null) : null,
      h('div', { class: 'item-body' },
        h('div', { class: 'item-top' }, ratingBadge(prog(c.id)), h('span', { class: 'item-topic' }, c.topic)),
        h('div', { class: 'item-q' }, c.question, c.questionTranslated ? trLabel() : null),
        h('div', { class: 'item-a' }, answerPlain(c))));
      if (!isWrong()) return item;
      const wrap = h('div', { class: 'swipe' }, h('div', { class: 'swipe-bg', 'aria-hidden': 'true' }, icon('trash', 18), '빼기'), item);
      attachItemGestures(wrap, item, c, open);
      return wrap;
    }));
  }

  page.append(
    h('header', { class: 'pagehead' }, h('h1', {}, isWrong() ? '오답노트' : '문제 검색')),
    seg('보기', [['wrong', '오답만'], ['all', '전체']], L.kind, (v) => { L.kind = v; render(); }),
    countEl,
    h('div', { class: 'filters' },
      h('input', {
        class: 'searchbox', type: 'search', placeholder: '질문 검색', value: L.q, 'aria-label': '질문 검색',
        oninput: (e) => { L.q = e.target.value; draw(); },
      }),
      h('select', { 'aria-label': '주제 필터', onchange: (e) => { L.topic = e.target.value; draw(); } },
        h('option', { value: '' }, '모든 주제'),
        topics.map((t) => h('option', { value: t, selected: t === L.topic }, t)))),
    startWrap, selBar, itemsEl);
  draw();
  return page;
}

/* ---------- 가져오기 ---------- */

async function importFiles(files) {
  const results = [];
  let last = null;
  for (const f of files) {
    const r = await importFile(f);
    if (!r.errors.length) {
      const id = deckIdFor(r.deck.title);
      const existing = S.decks.find((d) => d.id === id);
      const deck = { id, title: r.deck.title, language: r.deck.language, cards: r.deck.cards, importedAt: Date.now() };
      try {
        if (S.dbOk) await db.put('decks', deck);
        if (existing) S.decks[S.decks.indexOf(existing)] = deck; else S.decks.push(deck);
        r.updated = !!existing;
        r.count = deck.cards.length;
        r.title = deck.title;
        last = id;
      } catch (e) {
        r.errors.push('저장 실패: ' + e.message);
      }
    }
    results.push({ name: f.name, ...r });
  }
  if (last) {
    pickDeck(last);
    saveSettings();
  }
  render();
  modal('가져오기 결과', results.map((r) => h('div', { class: 'imp' },
    h('div', { class: 'imp-title ' + (r.errors.length ? 'bad' : 'ok') },
      icon(r.errors.length ? 'x' : 'check', 18),
      r.errors.length ? `${r.name} — 가져오지 못했어요` : `${r.title} — ${r.count}장 ${r.updated ? '(기존 덱 갱신, 진행 유지)' : '추가'}`),
    r.errors.length ? h('ul', {}, r.errors.slice(0, 30).map((m) => h('li', {}, m)), r.errors.length > 30 ? h('li', {}, `… 외 ${r.errors.length - 30}건`) : null) : null,
    r.warnings?.length ? h('ul', { class: 'warn' }, r.warnings.map((m) => h('li', {}, m))) : null)));
}

/* ---------- 백업 / 복원 ---------- */

const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

async function exportBackup() {
  const data = {
    format: 'flashdeck-backup', version: 1, exportedAt: new Date().toISOString(),
    settings: S.settings, decks: S.decks, progress: [...S.progress.values()],
  };
  const name = `flashdeck-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  let ok = true;
  const file = new File([blob], name, { type: 'application/json' });
  if (isIOS() && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); } catch { ok = false; }
  } else {
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  if (ok) {
    S.lastBackup = Date.now();
    if (S.dbOk) await db.setMeta('lastBackup', S.lastBackup).catch(() => {});
    toast('백업 파일을 만들었어요');
    render();
  }
}

async function restoreBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { toast('백업 파일을 읽을 수 없어요'); return; }
  if (data?.format !== 'flashdeck-backup' || !Array.isArray(data.decks) || !Array.isArray(data.progress)) {
    toast('FlashDeck 백업 파일이 아니에요');
    return;
  }
  modal('백업에서 복원할까요?',
    h('p', {}, `덱 ${data.decks.length}개, 진행 기록 ${data.progress.length}건을 불러와요. 지금 이 기기의 덱과 진행 기록은 모두 교체돼요.`),
    [{ label: '취소' }, {
      label: '복원', primary: true, run: async () => {
        try {
          await db.clear('decks'); await db.clear('progress');
          await db.putMany('decks', data.decks);
          await db.putMany('progress', data.progress.filter((p) => p?.key && p.deckId));
          await db.setMeta('settings', { ...S.settings, ...(data.settings || {}) });
          await db.setMeta('sessions', {});
          await loadAll();
          applyFs();
          S.session = null;
          go('home', { replace: true });
          toast('복원했어요');
        } catch (e) { toast('복원 실패: ' + e.message); }
      },
    }]);
}

async function requestPersist() {
  if (navigator.storage?.persist) {
    S.persisted = await navigator.storage.persist().catch(() => false);
    render();
    toast(S.persisted ? '영구 저장이 허용됐어요' : '브라우저가 영구 저장을 허용하지 않았어요');
  }
}

/* ---------- 클라우드 백업 (수동) ---------- */
// 버튼을 누를 때만 js/sync.js 와 Firebase SDK 를 불러옴. 평소에는 인터넷을 쓰지 않음.

function cloudErr(e) {
  const c = e?.code || '';
  if (c === 'auth/popup-closed-by-user' || c === 'auth/cancelled-popup-request') return '로그인을 취소했어요';
  if (c === 'auth/network-request-failed' || /fetch|network|Failed to fetch|dynamically imported/i.test(e?.message || '')) return '인터넷 연결을 확인해 주세요';
  if (c === 'permission-denied') return '이 계정은 클라우드 백업을 쓸 수 없어요 (허용된 계정만 가능)';
  return '클라우드 오류: ' + (e?.message || c || e);
}

async function setCloud(v) {
  S.cloud = v;
  if (S.dbOk) await db.setMeta('cloud', v).catch(() => {});
}

async function cloudLogin() {
  if (!navigator.onLine) { toast('인터넷 연결이 필요해요'); return; }
  try {
    const sync = await import('./sync.js');
    if (S.dbOk) await db.setMeta('cloudPending', true).catch(() => {});
    const u = await sync.signIn();
    if (!u) return; // 리디렉트로 이동 — 돌아오면 finishRedirectLogin 이 처리
    if (S.dbOk) await db.setMeta('cloudPending', false).catch(() => {});
    await setCloud({ ...(S.cloud || {}), uid: u.uid, email: u.email });
    render();
    toast('로그인했어요. 「지금 동기화」를 눌러 기록을 합쳐 보세요');
  } catch (e) {
    if (S.dbOk) db.setMeta('cloudPending', false).catch(() => {});
    toast(cloudErr(e));
  }
}

async function finishRedirectLogin() {
  if (!S.dbOk || !(await db.getMeta('cloudPending', false).catch(() => false))) return;
  await db.setMeta('cloudPending', false).catch(() => {});
  try {
    const sync = await import('./sync.js');
    const u = await sync.redirectResult();
    if (u) { await setCloud({ ...(S.cloud || {}), uid: u.uid, email: u.email }); render(); toast('로그인했어요'); }
  } catch (e) { toast(cloudErr(e)); }
}

async function cloudSync() {
  if (S.syncing) return;
  if (!navigator.onLine) { toast('인터넷 연결이 필요해요'); return; }
  S.syncing = true;
  render();
  try {
    const sync = await import('./sync.js');
    const u = await sync.currentUser();
    if (!u) { await setCloud(null); toast('로그인이 풀렸어요. 다시 로그인해 주세요'); return; }
    const r = await sync.syncAll(
      S.decks.map((d) => ({ id: d.id, title: d.title })),
      (deckId) => [...S.progress.values()].filter((p) => p.deckId === deckId),
    );
    for (const p of r.changedLocal) S.progress.set(p.key, p);
    if (S.dbOk && r.changedLocal.length) await db.putMany('progress', r.changedLocal);
    await setCloud({ ...S.cloud, uid: u.uid, email: u.email, lastSync: Date.now() });
    modal('동기화했어요', h('div', {},
      h('p', {}, `클라우드에서 받은 기록 ${r.pulled}건 · 올린 기록 ${r.pushed}건`),
      r.cloudOnly.length
        ? h('p', { class: 'sub' }, `이 기기에 없는 덱: ${r.cloudOnly.join(', ')}. 덱 파일을 가져온 뒤 다시 동기화하면 기록이 합쳐져요.`)
        : null));
  } catch (e) {
    toast(cloudErr(e));
  } finally {
    S.syncing = false;
    render();
  }
}

async function cloudLogout() {
  try { const sync = await import('./sync.js'); await sync.signOutCloud(); } catch { /* 오프라인이어도 기기에서는 로그아웃 처리 */ }
  await setCloud(null);
  render();
  toast('로그아웃했어요. 이 기기의 기록은 그대로 있어요');
}

function cloudCard() {
  const c = S.cloud;
  if (!c?.uid) {
    return h('section', { class: 'card' },
      h('h2', {}, '클라우드 백업'),
      h('button', { class: 'btn primary', onclick: cloudLogin }, '구글로 로그인'));
  }
  return h('section', { class: 'card' },
    h('h2', {}, '클라우드 백업'),
    h('p', { class: 'sub' }, `${c.email || '구글 계정'}로 로그인됨`),
    h('p', { class: 'sub' }, c.lastSync ? `마지막 동기화: ${fmt(c.lastSync)}` : '아직 동기화한 적이 없어요.'),
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn primary', disabled: !!S.syncing, onclick: cloudSync }, icon('upload', 18), S.syncing ? '동기화 중…' : '지금 동기화'),
      h('button', { class: 'link subtle-link', onclick: cloudLogout }, '로그아웃')));
}

/* ---------- 설정 ---------- */

const fmt = (ts) => new Date(ts).toLocaleString('ko-KR');

function settingsView() {
  const page = h('div', { class: 'page' });
  banners().forEach((b) => page.append(b));
  page.append(h('header', { class: 'pagehead' }, h('h1', {}, '설정')));

  page.append(h('section', { class: 'card' },
    h('h2', {}, '글자 크기'),
    h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: () => { changeFs(-0.1); render(); } }, 'A−'),
      h('span', { class: 'sub' }, `${Math.round(S.settings.fs * 100)}%`),
      h('button', { class: 'btn', onclick: () => { changeFs(0.1); render(); } }, 'A+'))));

  const fileInput = h('input', {
    type: 'file', accept: '.json,application/json', hidden: true,
    onchange: () => { const f = fileInput.files[0]; fileInput.value = ''; if (f) restoreBackup(f); },
  });
  page.append(h('section', { class: 'card' },
    h('h2', {}, '덱'),
    importButton(),
    S.decks.map((d) => h('div', { class: 'deckrow' },
      h('div', {}, h('div', { class: 'cat-name' }, d.title), h('div', { class: 'sub' }, `${d.cards.length}장`)),
      h('div', { class: 'row' },
        h('button', {
          class: 'btn small', onclick: () => modal(`“${d.title}” 진행 기록을 지울까요?`, h('p', {}, '카드는 남고 평가 기록만 초기화돼요.'), [{ label: '취소' }, {
            label: '진행 초기화', danger: true, run: async () => {
              const now = Date.now();
              const tombs = [...S.progress.values()].filter((p) => p.deckId === d.id && p.rating).map((p) => resetRecord(p, now));
              tombs.forEach((t) => S.progress.set(t.key, t));
              if (S.dbOk && tombs.length) await db.putMany('progress', tombs).catch(() => {});
              dropDeckSessions(d.id);
              render(); toast('진행 기록을 초기화했어요');
            },
          }]),
        }, '진행 초기화'),
        h('button', {
          class: 'btn small danger', 'aria-label': `${d.title} 삭제`,
          onclick: () => modal(`“${d.title}” 덱을 삭제할까요?`, h('p', {}, '카드와 진행 기록이 이 기기에서 삭제돼요. 백업이 없으면 되돌릴 수 없어요.'), [{ label: '취소' }, {
            label: '삭제', danger: true, run: async () => {
              await db.del('decks', d.id).catch(() => {});
              await db.deleteProgressOfDeck(d.id).catch(() => {});
              S.decks = S.decks.filter((x) => x.id !== d.id);
              for (const k of [...S.progress.keys()]) if (k.startsWith(d.id + '|')) S.progress.delete(k);
              dropDeckSessions(d.id);
              pickDeck(S.settings.deckId); saveSettings(); render(); toast('삭제했어요');
            },
          }]),
        }, icon('trash', 16)))))));

  page.append(cloudCard());

  page.append(h('section', { class: 'card' },
    h('h2', {}, '백업 / 복원'),
    h('p', { class: 'sub' }, S.lastBackup ? `마지막 백업: ${fmt(S.lastBackup)}` : '아직 백업한 적이 없어요.'),
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn primary', onclick: exportBackup }, icon('download', 18), '백업 내보내기'),
      fileInput, h('button', { class: 'btn', onclick: () => fileInput.click() }, icon('upload', 18), '백업에서 복원'))));

  // 저장소 상태: 저장이 안 되거나 영구 저장이 거부됐을 때만 보여 줌 (정상일 땐 숨김)
  if (!S.dbOk || S.persisted === false) {
    page.append(h('section', { class: 'card warn' },
      h('h2', {}, '저장소 상태'),
      !S.dbOk ? h('p', {}, '이 브라우저에서는 공부 기록이 저장되지 않아요. 사생활 보호 모드인지 확인해 주세요.') : null,
      S.dbOk && S.persisted === false ? h('p', {}, '영구 저장이 허용되지 않아, 폰 공간이 부족하면 기록이 지워질 수 있어요. 백업을 받아 두세요.') : null,
      S.dbOk && navigator.storage?.persist ? h('button', { class: 'btn', onclick: requestPersist }, '영구 저장 요청') : null));
  }

  page.append(h('section', { class: 'card' },
    h('h2', {}, '복습 주기'),
    h('p', { class: 'sub' }, `못 외움: 매 세션 · 애매함: ${INTERVAL_DAYS[2]}일 뒤 · 외움: ${INTERVAL_DAYS[3]}일 뒤에 다시 등장해요. (js/sched.js에서 조정)`),
    h('p', { class: 'sub' }, '키보드: Space 정답 공개 · 1–4 또는 A–D 보기 선택 · 1/2/3 평가 · ← → 이전/건너뛰기 · Esc 나가기')));
  page.append(h('p', { class: 'appver' }, `FlashDeck ${APP_VERSION}`));
  return page;
}

/* ---------- 시작 ---------- */

async function init() {
  await loadAll();
  applyFs();
  finishRedirectLogin();
  if (navigator.storage?.persisted) S.persisted = await navigator.storage.persisted().catch(() => null);
  if (S.persisted === false && navigator.storage?.persist) S.persisted = await navigator.storage.persist().catch(() => false);
  history.replaceState({ view: 'home' }, '');
  render();
  if ('serviceWorker' in navigator) {
    // 새 버전 서비스워커가 자리를 잡으면 바로 새로고침해서 반영 (첫 설치 때는 제외, 학습 중이면 나올 때)
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || swUpdated) return;
      swUpdated = true;
      if (S.view !== 'study') location.reload();
    });
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

init();
