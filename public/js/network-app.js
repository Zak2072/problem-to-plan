// Problem networks page: problems and links on the left, the map in the middle
// (drag problems, drag the background to pan, scroll to zoom), and on the right
// a discussion per problem and the solutions ranked by leverage.
import { $, h, svg, clear, toast } from './dom.js';
import { api, setNoKeyHandler } from './api.js';
import { loadSettings, pushSettings } from './settings.js';
import { readiness, sameIdeaGroups, stackBlocks, uncoveredProblems, droppedProblems } from './network.js';
import { askFirst, devCount, initDevelop, renderDevelop } from './develop-view.js';
import { canListen, canSpeak, getPrefs, listen, rankVoices, savePrefs, speak, stopListening, stopSpeaking, voices } from './voice.js';
import { initVoiceUI } from './voice-ui.js';

const S = {
  id: null, st: null,
  selProblem: null, selSolution: null, hover: null,
  ticked: new Set(), busy: false, evolving: false, stop: false,
  tab: 'discuss', discussing: undefined, // undefined = nothing open; null = the whole situation
  pos: new Map(), view: null, expanded: new Set(),
  proposals: new Map(), pasteOpen: new Set(), // per question: what was read from pasted results
};
const KEY = 'ideagen.network';
const NW = 210;

// ---------------------------------------------------------------- helpers

const num = (pid) => S.st.problems.findIndex((p) => p.id === pid) + 1;
const problem = (pid) => S.st.problems.find((p) => p.id === pid);
const node = (pid) => S.st.analysis.nodes.find((n) => n.id === pid);
const isRoot = (pid) => S.st.analysis.rootCauses.includes(pid);
const isKey = (pid) => (S.st.analysis.keyLinks ?? []).includes(pid);
const roleTip = (pid) => (isRoot(pid) ? 'Root cause: nothing else on the map drives it, and it drives other problems.'
  : isKey(pid) ? 'Key link: other problems drive it, but it reaches two or more, so easing it eases a lot.' : '');
const factsFor = (pid) => S.st.facts.filter((f) => (f.problemId ?? null) === pid);
const short = (t, n) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);

function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k, v) { try { localStorage.setItem(k, String(v)); } catch { /* private window */ } }
function status(text) { if (text) toast(text, 'info', 4000); } // Issue 38: the top-right spot now holds the queue.
/** Work running in the background (it does not lock the page) keeps its own spinner until it ends. */
const background = new Map();
function bgShow() { showQueue(); } // Issue 38: background work is listed with the queue.
function bgStart(key, text) { background.set(key, text); bgShow(); }
function bgEnd(key) { background.delete(key); bgShow(); }

/**
 * Issue 38: server actions queue. The local model does one thing at a time, so a click while it is
 * busy waits its turn instead of being refused; the queue shows top right, where a waiting task can
 * be taken off. Actions that don't use the model (QUICK) run at once, alongside.
 */
const QUICK = /^(Saving|Deleting|Adding…|Removing|Linking|Clearing|Putting it back|Setting \d+ idea|Setting it aside|Bringing it back|Merging…$|Updating the map…)/;
const queue = []; // { id, label, fn, resolve, reject, nid }
let current = null; // { label, started }
let taskSeq = 0;
function run(label, fn) {
  if (QUICK.test(label)) return runNow(label, fn);
  return new Promise((resolve, reject) => {
    queue.push({ id: ++taskSeq, label, fn, resolve, reject, nid: S.id });
    if (current) toast(`Queued: ${short(label.replace(/\s*\(.*\)\s*$/, ''), 70)}. It starts when Gemma is free.`, 'info', 4000);
    showQueue();
    next();
  });
}
async function next() {
  if (current || !queue.length) return;
  const t = queue.shift();
  current = { label: t.label, started: Date.now() };
  S.working = (S.working ?? 0) + 1;
  showQueue();
  try { t.resolve(await runNow(t.label, t.fn, t.nid, true)); } catch (e) { t.reject(e); } finally {
    S.working--;
    if (!S.working) document.body.classList.remove('busy');
    current = null;
    showQueue();
    next();
  }
}
/** One server action; the state it returns replaces ours if it is for the network on screen. */
async function runNow(label, fn, nid = S.id, queued = false) {
  if (!queued) S.working = (S.working ?? 0) + 1;
  document.body.classList.add('busy');
  let st;
  try {
    st = await fn();
  } catch (e) {
    toast(e.message || String(e), 'error', 9000);
    throw e;
  } finally {
    if (!queued) S.working--;
    if (!S.working) document.body.classList.remove('busy');
  }
  // Issue 29: draw the new state once the call is back. Issue 38: only for the network on screen.
  if (st?.network && st.network.id === S.id) setState(st);
  else if (st?.network && nid !== S.id) toast(`Done in another network: ${short(label.replace(/\s*\(.*\)\s*$/, ''), 60)}`, 'good', 5000);
  return st;
}
/**
 * Issue 39: while you type or dictate in a box on the page, a finished task doesn't redraw it (that
 * would rebuild the box under your cursor and cut dictation off). The data is kept, the queue chip
 * and messages still show, and the page catches up when you leave the box. Redraws you cause
 * yourself (a click, typing in the search box) still happen at once.
 */
let drawPending = false;
const typingNow = () => {
  if (document.querySelector('.vmic.on')) return true; // dictating: rebuilding its box would stop it
  const a = document.activeElement;
  // An empty box doesn't count, so a Discuss reply still shows while you wait in its box.
  return !!a && !a.closest('dialog') && !!a.value?.trim() && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && ['text', 'search', ''].includes(a.type)));
};
function drawHeld() {
  if (typingNow() && !window.event) { drawPending = true; return true; }
  return false;
}
const catchUp = () => { if (drawPending && !typingNow()) { drawPending = false; render(); } };
document.addEventListener('focusout', () => setTimeout(catchUp));
setInterval(catchUp, 2000); // also when the box is emptied or the microphone stops

/** Take a waiting task off the queue; whatever clicked it gets nothing back, as if it was never run. */
function dropTask(id) {
  const i = queue.findIndex((t) => t.id === id);
  if (i < 0) return;
  const [t] = queue.splice(i, 1);
  t.resolve(undefined);
  showQueue();
}
/** Top right: what Gemma is doing, what waits, and background work. Click to open the list. */
let queueOpen = false;
function showQueue() {
  const el = $('#nw-status');
  const bg = [...background.values()];
  const n = (current ? 1 : 0) + queue.length + bg.length;
  if (!n) { queueOpen = false; return clear(el); }
  const head = current ? short(current.label.replace(/\s*\(.*\)\s*$/, ''), 30) : bg.length ? short(bg[0], 30) : '';
  const more = queue.length ? ` · ${queue.length} waiting` : '';
  clear(el,
    h('button', { class: 'q-chip', 'aria-expanded': queueOpen, title: 'Gemma works on one thing at a time. Click to see the queue.', onclick: () => { queueOpen = !queueOpen; showQueue(); } },
      h('span', { class: 'q-spin' }), head, ' ', h('span', { class: 'q-time' }), more ? h('b', {}, more) : null, ' ▾'),
    queueOpen ? h('div', { class: 'q-list', role: 'list' },
      current ? h('div', { class: 'q-row now', role: 'listitem' }, h('span', {}, '▶'), h('span', {}, current.label), h('small', { class: 'muted q-time-long' })) : null,
      queue.map((t, i) => h('div', { class: 'q-row', role: 'listitem' }, h('span', {}, `${i + 1}.`), h('span', {}, t.label),
        h('button', { class: 'q-x', title: 'Take this off the queue', 'aria-label': `Take “${t.label}” off the queue`, onclick: () => dropTask(t.id) }, '✕'))),
      bg.map((b) => h('div', { class: 'q-row bg', role: 'listitem' }, h('span', {}, '↻'), h('span', {}, b), h('small', { class: 'muted' }, 'background'))),
      h('p', { class: 'small muted' }, 'Gemma does one thing at a time. Saves and deletes don’t wait. Waiting tasks start in this order.')) : null);
  tickQueue();
}
/** Only the times change each second; redrawing the chip would swallow a click on it. */
function tickQueue() {
  const secs = current ? Math.round((Date.now() - current.started) / 1000) : 0;
  const t = $('#nw-status .q-time'), l = $('#nw-status .q-time-long');
  if (t) t.textContent = current && secs >= 5 ? (secs < 60 ? `${secs} s` : `${Math.floor(secs / 60)} min`) : '';
  if (l) l.textContent = secs < 60 ? `${secs} s` : `${Math.floor(secs / 60)} min ${secs % 60} s`;
}
setInterval(() => { if (current) tickQueue(); }, 1000);
const quiet = (p) => p?.catch?.(() => {});

function setButtons() {
  if (!S.st) return;
  const has = S.st.problems.length > 0;
  $('#nw-extract').disabled = false;
  showFindInContext();
  showRecheck();
  $('#nw-map').disabled = S.st.problems.length < 2;
  $('#nw-tidy-facts').disabled = S.st.facts.length < 2;
  $('#nw-facts-count').textContent = `${S.st.facts.length} fact${S.st.facts.length === 1 ? '' : 's'} saved`;
  $('#nw-ideate').disabled = !has;
  $('#nw-evolve').disabled = !has || false;
  $('#nw-evolve').textContent = S.evolving ? 'Stop' : 'Evolve ×5';
  $('#nw-cross').disabled = S.ticked.size !== 2;
  $('#nw-send').disabled = !S.ticked.size;
  $('#nw-send').textContent = S.ticked.size ? `Send ${S.ticked.size} to idea board` : 'Send ticked to idea board';
  $('#nw-ideate').textContent = S.selProblem ? `Ideas for problem ${num(S.selProblem)}` : 'Ideas for root causes';
  $('#nw-say button').disabled = !!S.saying;
}

// ---------------------------------------------------------------- loading

async function loadList(selectId) {
  const { networks } = await api('GET', '/api/networks');
  if (!networks.length) {
    const st = await api('POST', '/api/networks', { title: 'My first network' });
    return loadList(st.network.id);
  }
  clear($('#nw-select'), networks.map((n) => h('option', { value: n.id }, `${n.title} (${n.problemCount})`)));
  const want = selectId ?? (Number(safeGet(KEY)) || networks[0].id);
  const id = networks.some((n) => n.id === want) ? want : networks[0].id;
  $('#nw-select').value = id;
  await open(id);
}

async function open(id) {
  S.id = id;
  S.selProblem = S.selSolution = S.hover = null;
  S.discussing = undefined;
  S.ticked.clear();
  S.view = null;
  safeSet(KEY, id);
  setState(await api('GET', `/api/networks/${id}`));
  fit();
}

function setState(st) {
  const fresh = !S.st || S.st.network.id !== st.network.id;
  S.st = st;
  const pids = new Set(st.problems.map((p) => p.id));
  if (S.selProblem && !pids.has(S.selProblem)) S.selProblem = null;
  if (S.discussing && !pids.has(S.discussing)) S.discussing = undefined;
  const sids = new Set(st.solutions.map((s) => s.id));
  if (S.selSolution && !sids.has(S.selSolution)) S.selSolution = null;
  for (const t of [...S.ticked]) if (!sids.has(t)) S.ticked.delete(t);
  $('#nw-title').value = st.network.title;
  if (document.activeElement !== $('#nw-context')) $('#nw-context').value = st.network.context;
  $('#nw-export').href = `/api/networks/${st.network.id}/export.md`;
  $('#nw-export').download = `${st.network.title.replace(/[^\w -]+/g, '').trim() || 'network'}.md`;
  const opt = $(`#nw-select option[value="${st.network.id}"]`);
  if (opt) opt.textContent = `${st.network.title} (${st.problems.length})`;
  placeNodes(fresh);
  render();
  watchBackground();
}

// ---------------------------------------------------------------- layout

function wrap(text, max = 27, lines = 3) {
  const out = [];
  let cur = '';
  for (const w of text.split(/\s+/)) {
    if ((cur + ' ' + w).trim().length > max && cur) { out.push(cur); cur = w; } else cur = (cur + ' ' + w).trim();
  }
  if (cur) out.push(cur);
  if (out.length > lines) { out.length = lines; out[lines - 1] = short(out[lines - 1], max - 1) + (out[lines - 1].endsWith('…') ? '' : '…'); }
  return out;
}
const nodeHeight = (p) => 30 + wrap(p.title).length * 15 + 14;
const ready = (pid) => readiness(pid, S.st);
const briefFor = (pid) => S.st.briefs.find((b) => b.problemId === pid);
const readyLabel = (p) => (briefFor(p.id)?.status === 'agreed' ? '✓ BRIEF' : p.ready ? '✓ READY' : `${ready(p.id).score}% defined`);

/**
 * The tidy layout: one column per step along the chains, root causes on the left,
 * effects on the right, and problems with no links yet in a column of their own.
 * Within each column, boxes are ordered to sit near the boxes they connect to
 * (a few up-and-down sweeps of the barycentre method), so fewer arrows cross.
 * A vicious circle's members stay next to each other.
 * Returns positions and the column headings.
 */
const COL_W = 300;
function tidyLayout() {
  const nodes = S.st.analysis.nodes;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const isolated = (n) => n.drives === 0 && n.drivenBy === 0;
  const linked = nodes.filter((n) => !isolated(n));
  const maxLevel = Math.max(0, ...linked.map((n) => n.level));
  const cols = new Map();
  for (const n of linked) {
    if (!cols.has(n.level)) cols.set(n.level, []);
    cols.get(n.level).push(n.id);
  }
  const levels = [...cols.keys()].sort((a, b) => a - b);
  for (const lv of levels) cols.get(lv).sort((a, b) => byId.get(b).downstream.length - byId.get(a).downstream.length || num(a) - num(b));

  const parents = new Map(nodes.map((n) => [n.id, []]));
  const children = new Map(nodes.map((n) => [n.id, []]));
  for (const l of S.st.links) {
    if (!byId.has(l.from) || !byId.has(l.to)) continue;
    children.get(l.from).push(l.to);
    parents.get(l.to).push(l.from);
  }
  const rank = new Map();
  const index = () => { for (const lv of levels) cols.get(lv).forEach((id, i, arr) => rank.set(id, (i + 0.5) / arr.length)); };
  const reorder = (lv, neighbours) => {
    const ids = cols.get(lv);
    const key = new Map(ids.map((id) => {
      const ns = neighbours.get(id).filter((x) => rank.has(x) && byId.get(x).level !== lv);
      return [id, ns.length ? ns.reduce((s, x) => s + rank.get(x), 0) / ns.length : rank.get(id)];
    }));
    // Members of a vicious circle share one key, so they stay together.
    const loopKey = new Map();
    for (const id of ids) {
      const lp = byId.get(id).loop;
      if (!lp) continue;
      const mates = ids.filter((x) => byId.get(x).loop === lp);
      loopKey.set(id, mates.reduce((s, x) => s + key.get(x), 0) / mates.length);
    }
    ids.sort((a, b) => (loopKey.get(a) ?? key.get(a)) - (loopKey.get(b) ?? key.get(b)) || (byId.get(a).loop ?? 0) - (byId.get(b).loop ?? 0));
  };
  index();
  for (let sweep = 0; sweep < 4; sweep++) {
    for (const lv of levels.slice(1)) { reorder(lv, parents); index(); }
    for (const lv of [...levels].reverse().slice(1)) { reorder(lv, children); index(); }
  }

  const pos = new Map();
  const columns = [];
  const heights = new Map();
  const stack = (ids, x) => {
    let y = 0;
    for (const id of ids) { pos.set(id, { x, y }); y += nodeHeight(problem(id)) + 28; }
    return y;
  };
  for (const lv of levels) heights.set(lv, stack(cols.get(lv), lv * COL_W));
  const loose = nodes.filter(isolated).map((n) => n.id).sort((a, b) => num(a) - num(b));
  const looseX = (levels.length ? maxLevel + 1 : 0) * COL_W;
  if (loose.length) heights.set('loose', stack(loose, looseX));
  const tallest = Math.max(0, ...heights.values());
  for (const [k, h] of heights) {
    const ids = k === 'loose' ? loose : cols.get(k);
    for (const id of ids) pos.get(id).y += (tallest - h) / 2;
  }
  // Second pass for every column after the first: keep the order, but move each
  // box near the boxes it links to, and away from arrows that pass across its
  // column on their way further right (they would otherwise run under the box).
  const levelOf = (id) => byId.get(id).level;
  const centreY = (id) => pos.get(id).y + nodeHeight(problem(id)) / 2;
  for (const lv of levels.slice(1)) {
    const x0 = lv * COL_W, x1 = x0 + NW;
    const passing = S.st.links
      .filter((l) => byId.has(l.from) && byId.has(l.to) && !isolated(byId.get(l.from)))
      .filter((l) => Math.min(levelOf(l.from), levelOf(l.to)) < lv && Math.max(levelOf(l.from), levelOf(l.to)) > lv)
      .map((l) => {
        const [a, b] = levelOf(l.from) < levelOf(l.to) ? [l.from, l.to] : [l.to, l.from];
        const ax = pos.get(a).x + NW, ay = centreY(a), bx = pos.get(b).x, by = centreY(b);
        const at = (x) => ay + ((by - ay) * (x - ax)) / (bx - ax || 1);
        return [Math.min(at(x0), at(x1)) - 26, Math.max(at(x0), at(x1)) + 26]; // the band it sweeps across this column (curves bow a little)
      });
    const target = (id) => {
      const near = S.st.links.flatMap((l) => (l.to === id ? [l.from] : l.from === id ? [l.to] : [])).filter((x) => pos.has(x) && levelOf(x) !== lv);
      return near.length ? near.reduce((s, x) => s + centreY(x), 0) / near.length : centreY(id);
    };
    const ids = cols.get(lv);
    const top = Math.min(...[...pos.values()].map((p) => p.y)) - 200;
    const bottom = Math.max(...[...pos.keys()].map((id) => pos.get(id).y + nodeHeight(problem(id)))) + 200;
    let floor = -Infinity; // boxes stay in order, without overlapping
    for (const id of ids) {
      const h = nodeHeight(problem(id));
      const want = target(id) - h / 2;
      let best = null;
      for (let y = Math.max(top, floor); y <= bottom; y += 6) {
        const hits = passing.filter(([lo, hi]) => y < hi && y + h > lo).length;
        const cost = hits * 10_000 + Math.abs(y - want);
        if (!best || cost < best.cost) best = { y, cost };
      }
      const y = best ? best.y : Math.max(want, floor);
      pos.get(id).y = y;
      floor = y + h + 28;
    }
  }
  const name = (lv) => (maxLevel === 0 ? 'Problems' : lv === 0 ? 'Root causes' : lv === maxLevel ? 'Effects' : 'In between');
  for (const lv of levels) columns.push({ x: lv * COL_W, label: name(lv) });
  if (loose.length) columns.push({ x: looseX, label: 'Not linked yet' });
  return { pos, columns };
}
const layered = () => tidyLayout().pos;

/** Column headings only make sense while the boxes are still where Tidy put them. */
function columnHeadings() {
  const { pos, columns } = tidyLayout();
  for (const [id, p] of S.pos) {
    const want = pos.get(id);
    if (!want || Math.abs(want.x - p.x) > 40 || Math.abs(want.y - p.y) > 40) return [];
  }
  return columns;
}

/** Saved positions win; problems without one get a layered spot. */
function placeNodes(fresh) {
  const auto = layered();
  const next = new Map();
  for (const p of S.st.problems) {
    if (p.x != null && p.y != null) next.set(p.id, { x: p.x, y: p.y });
    else if (!fresh && S.pos.has(p.id)) next.set(p.id, S.pos.get(p.id));
    else next.set(p.id, auto.get(p.id) ?? { x: 0, y: 0 });
  }
  S.pos = next;
}

function savePositions() {
  const positions = [...S.pos.entries()].map(([id, p]) => ({ id, x: Math.round(p.x), y: Math.round(p.y) }));
  for (const p of S.st.problems) { const q = S.pos.get(p.id); p.x = q.x; p.y = q.y; }
  api('PUT', `/api/networks/${S.id}/positions`, { positions }).catch((e) => toast(e.message, 'error'));
}

// ---------------------------------------------------------------- view: pan, zoom, fit

const svgEl = $('#nw-map-svg');
function box(pid) {
  const p = S.pos.get(pid);
  return { x: p.x, y: p.y, w: NW, h: nodeHeight(problem(pid)) };
}
function fit() {
  if (!S.st?.problems.length) return;
  const bs = [...S.st.problems.map((p) => box(p.id)), ...[...ideaPositions().values()]];
  const x0 = Math.min(...bs.map((b) => b.x)) - 60, y0 = Math.min(...bs.map((b) => b.y)) - 60;
  const x1 = Math.max(...bs.map((b) => b.x + b.w)) + 60, y1 = Math.max(...bs.map((b) => b.y + b.h)) + 90;
  const r = svgEl.getBoundingClientRect();
  // The docked window covers the left of the map: fit into what is left visible.
  const cover = Math.max(0, Math.min(r.width * 0.7, winCover(r)));
  const free = r.width - cover;
  const aspect = free && r.height ? free / r.height : 1.6;
  let w = x1 - x0, hgt = y1 - y0;
  if (w / hgt < aspect) w = hgt * aspect; else hgt = w / aspect;
  const k = free ? w / free : 1; // world units per pixel
  S.view = { x: (x0 + x1) / 2 - w / 2 - cover * k, y: (y0 + y1) / 2 - hgt / 2, w: w + cover * k, h: hgt };
  applyView();
}
function applyView() {
  if (S.view) svgEl.setAttribute('viewBox', `${S.view.x} ${S.view.y} ${S.view.w} ${S.view.h}`);
}
function toWorld(e) {
  const pt = svgEl.createSVGPoint();
  pt.x = e.clientX; pt.y = e.clientY;
  return pt.matrixTransform(svgEl.getScreenCTM().inverse());
}

svgEl.addEventListener('wheel', (e) => {
  if (!S.view) return;
  e.preventDefault();
  const k = Math.exp(e.deltaY * 0.0015);
  const w = Math.min(8000, Math.max(250, S.view.w * k));
  const f = w / S.view.w;
  const at = toWorld(e);
  S.view = { x: at.x - (at.x - S.view.x) * f, y: at.y - (at.y - S.view.y) * f, w, h: S.view.h * f };
  applyView();
}, { passive: false });

let drag = null;
svgEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const ic = e.target.closest?.('.icard');
  const g = e.target.closest?.('.nnode');
  const at = toWorld(e);
  if (ic) {
    drag = { kind: 'idea', sid: Number(ic.dataset.sid), sx: e.clientX, sy: e.clientY, moved: false, tick: e.ctrlKey || e.shiftKey || e.metaKey };
  } else if (g) {
    const pid = Number(g.dataset.id);
    const p = S.pos.get(pid);
    drag = { kind: 'node', pid, dx: at.x - p.x, dy: at.y - p.y, sx: e.clientX, sy: e.clientY, moved: false, g };
  } else {
    drag = { kind: 'pan', sx: e.clientX, sy: e.clientY, view: { ...S.view }, moved: false };
    svgEl.classList.add('panning');
  }
  svgEl.setPointerCapture(e.pointerId);
});
svgEl.addEventListener('pointermove', (e) => {
  if (!drag) {
    const g = e.target.closest?.('.nnode');
    const pid = g ? Number(g.dataset.id) : null;
    if (pid !== S.hover) { S.hover = pid; renderMap(); }
    return;
  }
  if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) drag.moved = true;
  if (!drag.moved) return;
  if (drag.kind === 'node') {
    const at = toWorld(e);
    S.pos.set(drag.pid, { x: at.x - drag.dx, y: at.y - drag.dy });
    drag.g.classList.add('dragging');
    renderMap();
  } else {
    const r = svgEl.getBoundingClientRect();
    const f = drag.view.w / r.width;
    S.view = { ...drag.view, x: drag.view.x - (e.clientX - drag.sx) * f, y: drag.view.y - (e.clientY - drag.sy) * f };
    applyView();
  }
});
svgEl.addEventListener('pointerup', () => {
  if (!drag) return;
  const d = drag;
  drag = null;
  svgEl.classList.remove('panning');
  if (d.kind === 'idea') {
    if (!d.moved && d.tick) { toggleTick(d.sid); render(); }
    else if (!d.moved) { S.selSolution = S.selSolution === d.sid ? null : d.sid; render(); }
  } else if (d.kind === 'node') {
    if (d.moved) savePositions();
    else selectProblem(d.pid, true);
  } else if (!d.moved && (S.selProblem || S.selSolution || S.selGroup)) {
    S.selProblem = S.selSolution = S.selGroup = null;
    render();
  }
});
svgEl.addEventListener('pointerleave', () => { if (!drag && S.hover) { S.hover = null; renderMap(); } });
new ResizeObserver(() => { if (S.view) applyView(); }).observe(svgEl);

// ---------------------------------------------------------------- map

/** Where the line from a box's centre toward (tx, ty) leaves the box. */
function exitPoint(b, tx, ty) {
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
  const dx = tx - cx, dy = ty - cy;
  const s = 1 / Math.max(Math.abs(dx) / (b.w / 2 + 4), Math.abs(dy) / (b.h / 2 + 4), 1e-6);
  return { x: cx + dx * s, y: cy + dy * s };
}

function highlight() {
  const sol = S.st.solutions.find((s) => s.id === S.selSolution);
  if (sol) return { mode: 'solution', eased: new Set(sol.eases), reached: new Set(sol.reach) };
  if (S.stage === 'ideas' && S.selBrief && !S.hover && !S.selProblem) return { mode: 'group', members: new Set(briefMembers(S.st.briefs.find((b) => b.id === S.selBrief))) };
  const grp = S.selGroup && !S.hover ? S.st.groups.find((g) => g.id === S.selGroup) : null;
  if (grp) return { mode: 'group', members: new Set(grp.members), colour: groupColour(grp.id) };
  const focus = S.hover ?? S.selProblem;
  if (focus) {
    const causes = new Set(S.st.links.filter((l) => l.to === focus).map((l) => l.from));
    const effects = new Set(S.st.links.filter((l) => l.from === focus).map((l) => l.to));
    return { mode: 'problem', focus, causes, effects };
  }
  return { mode: 'none' };
}

function marker(id, color) {
  return svg('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' },
    svg('path', { d: 'M0 0 L10 5 L0 10 z', fill: color }));
}

function renderMap() {
  const root = svgEl;
  const empty = !S.st.problems.length;
  $('#nw-map-empty').hidden = !empty;
  if (empty) return clear(root);
  const hl = highlight();
  const loopOf = new Map(S.st.analysis.nodes.map((n) => [n.id, n.loop]));
  const pairs = new Set(S.st.links.map((l) => `${l.from}-${l.to}`));

  const defs = svg('defs', {},
    marker('m-def', 'var(--edge)'), marker('m-loop', 'var(--loop)'), marker('m-cause', 'var(--cause)'),
    marker('m-effect', 'var(--effect)'), marker('m-reached', 'var(--eased)'));

  const labels = [];
  const edges = S.st.links.map((l) => {
    if (!S.pos.has(l.from) || !S.pos.has(l.to)) return null;
    const a = box(l.from), b = box(l.to);
    const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 }, bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
    const len = Math.hypot(bc.x - ac.x, bc.y - ac.y) || 1;
    const nx = -(bc.y - ac.y) / len, ny = (bc.x - ac.x) / len;
    const bend = pairs.has(`${l.to}-${l.from}`) ? 40 : 18; // both directions: bow apart so each shows
    const c = { x: (ac.x + bc.x) / 2 + nx * bend, y: (ac.y + bc.y) / 2 + ny * bend };
    const p1 = exitPoint(a, c.x, c.y), p2 = exitPoint(b, c.x, c.y);
    let cls = loopOf.get(l.from) && loopOf.get(l.from) === loopOf.get(l.to) ? 'loop' : 'def';
    let dim = false;
    if (hl.mode === 'problem') {
      if (l.to === hl.focus) cls = 'cause';
      else if (l.from === hl.focus) cls = 'effect';
      else dim = true;
    } else if (hl.mode === 'solution') {
      if (hl.reached.has(l.from) && hl.reached.has(l.to)) cls = 'reached';
      else dim = true;
    } else if (hl.mode === 'group') {
      if (!(hl.members.has(l.from) && hl.members.has(l.to))) dim = true;
    }
    if ((cls === 'cause' || cls === 'effect') && l.why) {
      const mid = { x: (p1.x + 2 * c.x + p2.x) / 4, y: (p1.y + 2 * c.y + p2.y) / 4 };
      labels.push({ at: mid, text: wrap(l.why, 38, 2) });
    }
    return svg('path', { d: `M${p1.x} ${p1.y} Q${c.x} ${c.y} ${p2.x} ${p2.y}`, class: `nedge ${cls === 'def' ? '' : cls} ${dim ? 'dim' : ''}`, 'marker-end': `url(#m-${cls})` });
  });

  const nodes = S.st.problems.map((p) => {
    const b = box(p.id);
    const n = node(p.id);
    const known = factsFor(p.id).length;
    const cls = ['nnode'];
    if (isRoot(p.id)) cls.push('root');
    else if (isKey(p.id)) cls.push('key');
    if (n.loop) cls.push('loop');
    // Issue 40: left on purpose (greyed), or not linked to anything (flagged).
    const unlinked = !p.outOfScope && !S.st.links.some((l) => l.from === p.id || l.to === p.id);
    if (p.outOfScope) cls.push('oos'); else if (unlinked) cls.push('unlinked');
    if (hl.mode === 'problem') {
      if (p.id === hl.focus) cls.push('sel');
      else if (hl.causes.has(p.id)) cls.push('cause');
      else if (hl.effects.has(p.id)) cls.push('effect');
      else cls.push('dim');
    } else if (hl.mode === 'solution') {
      if (hl.eased.has(p.id)) cls.push('eased');
      else if (hl.reached.has(p.id)) cls.push('reached');
      else cls.push('dim');
    } else if (hl.mode === 'group') {
      if (hl.members.has(p.id)) cls.push('ingroup'); else cls.push('dim');
    }
    // "→ 1 · reaches 3": arrows going out, and problems eased down the chain.
    const role = p.outOfScope ? 'NOT SOLVING' : unlinked ? '⚠ NOT LINKED' : isRoot(p.id) ? 'ROOT CAUSE' : isKey(p.id) ? 'KEY LINK' : '';
    const counts = n.drives ? `→ ${n.drives} · reaches ${n.downstream.length}` : '';
    const tip = [
      p.title, p.detail, '',
      ...(p.outOfScope ? [`Not solving this: ${p.outOfScope}`] : unlinked ? ['Not linked to any other problem. Draw a link, or press Map links with AI.'] : []),
      ...(roleTip(p.id) ? [roleTip(p.id)] : []),
      n.drives ? `→ ${n.drives}: arrows going out (problems it drives directly).\nReaches ${n.downstream.length}: problems eased down the chain if this one is fixed.` : 'Drives no other problem.',
      '', 'Click to discuss · drag to move',
    ].join('\n');
    const lines = wrap(p.title);
    return svg('g', { class: cls.join(' '), transform: `translate(${b.x} ${b.y})`, 'data-id': p.id, tabindex: 0, role: 'button', 'aria-label': `Problem ${num(p.id)}: ${p.title}` },
      svg('title', {}, tip),
      svg('rect', { width: b.w, height: b.h, rx: 9 }),
      groupsOf(p.id).map((g, i) => svg('circle', { class: 'gpip', cx: 0, cy: 16 + i * 13, r: 5, fill: groupColour(g.id) }, svg('title', {}, g.name))),
      svg('text', { class: 'n', x: 10, y: 18 }, role ? `${num(p.id)}  ·  ${role}` : `${num(p.id)}`),
      counts ? svg('text', { class: 'counts', x: b.w - 10, y: 18, 'text-anchor': 'end' }, counts) : null,
      lines.map((line, k) => svg('text', { x: 10, y: 36 + k * 15 }, line)),
      known ? svg('text', { class: 'talk', x: 10, y: 36 + lines.length * 15 + 2 }, `✓ ${known} thing${known > 1 ? 's' : ''} you've told it`) : null,
      svg('text', { class: `readiness ${p.ready ? 'is-ready' : ''}`, x: b.w - 10, y: 36 + lines.length * 15 + 2, 'text-anchor': 'end' }, readyLabel(p)),
    );
  });

  // Column headings, while the boxes are still where Tidy put them.
  const top = Math.min(...[...S.pos.values()].map((q) => q.y));
  const headings = columnHeadings().map((c) => svg('text', { class: 'colhead', x: c.x + NW / 2, y: top - 24, 'text-anchor': 'middle' }, c.label));
  const [ideaEdges, ideaCards] = S.stage === 'ideas' ? ideaLayer() : [[], []];
  clear(root, defs, headings, edges, ideaEdges, nodes, ideaCards);
  // Reasons on the highlighted links, on a backing so they stay readable.
  for (const lab of labels) {
    const g = svg('g', { class: 'elabel' });
    const t = lab.text.map((line, k) => svg('text', { x: lab.at.x, y: lab.at.y + k * 13, 'text-anchor': 'middle' }, line));
    g.append(...t);
    root.append(g);
    const bb = g.getBBox();
    g.prepend(svg('rect', { x: bb.x - 5, y: bb.y - 3, width: bb.width + 10, height: bb.height + 6, rx: 5 }));
  }

  const { rootCauses, loops } = S.st.analysis;
  $('#nw-hint').textContent = !S.st.links.length
    ? 'No links yet: press “Map links with AI”.'
    : `${S.st.problems.filter((p) => p.ready).length} of ${S.st.problems.length} ready for ideas · ${S.st.briefs.filter((b) => b.status === 'agreed').length} brief(s) agreed · ${rootCauses.length} root cause(s) · ${loops.length} vicious circle(s) · hover or click a problem to see what drives it and what it drives · drag problems to move them · drag the background to pan · scroll to zoom`;
}




// ---------------------------------------------------------------- ② Ideas: ideation on the same map, from agreed briefs

const ICARD = { w: 250, h: 58, gap: 14 };
const briefMembers = (b) => (!b ? [] : b.groupId != null ? (S.st.groups.find((g) => g.id === b.groupId)?.members ?? []) : b.problemId != null ? [b.problemId] : []);
const briefLabel = (b) => {
  const g = b.groupId != null ? S.st.groups.find((x) => x.id === b.groupId) : null;
  return g ? g.name : `problem ${num(b.problemId)}`;
};
/** A bridge eases problems covered by two or more briefs: groups never box ideas in. */
function isBridge(s) {
  const scopes = S.st.briefs.map(briefMembers).filter((ms) => ms.length);
  return scopes.filter((ms) => ms.some((pid) => s.eases.includes(pid))).length >= 2;
}
const lev = (s) => s.leverage ?? -1;
/** Ideas in play: everything not set aside. */
const live = () => S.st.solutions.filter((s) => !s.aside);
const MAX_COMBINE = 8;

/** The ideas on the map: those for the selected brief (or easing its problems); otherwise the strongest. */
function ideasShown() {
  const sorted = live().sort((a, b) => lev(b) - lev(a) || b.id - a.id);
  if (S.selBrief) {
    const ms = briefMembers(S.st.briefs.find((b) => b.id === S.selBrief));
    return sorted.filter((s) => s.briefId === S.selBrief || s.eases.some((pid) => ms.includes(pid)));
  }
  return sorted;
}
/** Issue 22: groups of the same idea, worked out once per state from the server. */
const SAME_COLOURS = ['#c084fc', '#38bdf8', '#f472b6', '#fb923c', '#a3e635', '#2dd4bf', '#f87171', '#e879f9'];
let sameCache = { from: null, groups: [] };
function sameGroupsNow() {
  if (sameCache.from !== S.st?.solutions) sameCache = { from: S.st?.solutions, groups: sameIdeaGroups(S.st?.solutions ?? []) };
  return sameCache.groups;
}
const sameGroupOf = (id) => sameGroupsNow().find((g) => g.ids.includes(id)) ?? null;
// A group keeps its letter and colour while the page is open, so sorting one out doesn't reshuffle the rest.
const sameSlots = new Map();
const sameIndex = (g) => {
  const key = Math.min(...g.ids);
  if (!sameSlots.has(key)) sameSlots.set(key, sameSlots.size);
  return sameSlots.get(key);
};
const sameColour = (g) => SAME_COLOURS[Math.max(0, sameIndex(g)) % SAME_COLOURS.length];
const sameLetter = (g) => String.fromCharCode(65 + (Math.max(0, sameIndex(g)) % 26));

/**
 * Issue 22: the shown ideas as blocks. Each group of the same idea is one block, first, so its cards
 * sit together; every other idea is a block of its own, in leverage order.
 */
function ideaBlocks() {
  const shown = ideasShown();
  const ids = new Set(shown.map((s) => s.id));
  const blocks = [];
  const grouped = new Set();
  for (const g of sameGroupsNow()) {
    const ms = g.members.filter((m) => ids.has(m.id));
    if (ms.length < 2) continue;
    blocks.push({ group: g, items: ms });
    for (const m of ms) grouped.add(m.id);
  }
  for (const s of shown) if (!grouped.has(s.id)) blocks.push({ group: null, items: [s] });
  return blocks;
}
const OUTLINE_PAD = 18;
function ideaPositions() {
  const out = new Map();
  out.outlines = [];
  if (S.stage !== 'ideas' || !S.st?.problems.length) return out;
  const ps = [...S.pos.values()];
  const x = Math.max(...ps.map((p) => p.x)) + NW + 160;
  const y0 = Math.min(...ps.map((p) => p.y));
  const blocks = ideaBlocks();
  const count = blocks.reduce((n, b) => n + b.items.length, 0);
  // Columns as tall as the problems (at least 10 cards), so all ideas fit without one endless column.
  const tall = Math.max(...ps.map((p) => p.y)) + 120 - y0;
  const rows = Math.max(10, Math.floor(tall / (ICARD.h + ICARD.gap)), Math.ceil(count / 4), ...blocks.map((b) => b.items.length + 1));
  const at = stackBlocks(blocks.map((b) => ({ n: b.items.length, pad: b.group ? OUTLINE_PAD : 0 })), { cardH: ICARD.h, gap: ICARD.gap, colH: rows * (ICARD.h + ICARD.gap) });
  blocks.forEach((b, k) => {
    const bx = x + at[k].col * (ICARD.w + 40);
    b.items.forEach((s, i) => out.set(s.id, { x: bx, y: y0 + at[k].y + i * (ICARD.h + ICARD.gap), w: ICARD.w, h: ICARD.h }));
    if (b.group) out.outlines.push({ group: b.group, x: bx - 8, y: y0 + at[k].y - OUTLINE_PAD + 2, w: ICARD.w + 16, h: b.items.length * (ICARD.h + ICARD.gap) - ICARD.gap + OUTLINE_PAD * 2 - 4 });
  });
  return out;
}

/** Idea cards in a column beside the problems; lines to every problem an idea eases. */
function ideaLayer() {
  const pos = ideaPositions();
  const edges = [];
  const cards = pos.outlines.map((o) => {
    const c = sameColour(o.group);
    return svg('g', { class: 'same-outline' },
      svg('rect', { x: o.x, y: o.y, width: o.w, height: o.h, rx: 14, style: `stroke:${c};fill:${c}1f` }),
      svg('text', { x: o.x + 10, y: o.y + 12, style: `fill:${c}` }, `⧉ Same idea · ${sameLetter(o.group)}`));
  });
  for (const s of ideasShown()) {
    const at = pos.get(s.id);
    const selected = S.selSolution === s.id;
    // Lines: for the selected idea, or for every shown idea while a brief is selected.
    if (selected || (S.selBrief && !S.selSolution)) {
      for (const pid of s.eases) {
        if (!S.pos.has(pid)) continue;
        const b = box(pid);
        const x1 = at.x, y1 = at.y + at.h / 2, x2 = b.x + b.w, y2 = b.y + b.h / 2, c = (x1 - x2) / 2;
        edges.push(svg('path', { class: `iedge ${selected ? 'hot' : ''}`, d: `M${x1} ${y1} C${x1 - c} ${y1} ${x2 + c} ${y2} ${x2} ${y2}` }));
      }
    }
    const lines = wrap(s.title, 34, 2);
    const meta = `lev ${s.leverage ?? '–'} · eases ${s.eases.map(num).sort((a, b) => a - b).join(', ') || 'none'}${isBridge(s) ? ' · ⇄ bridge' : ''}${overlapsOf(s).length ? ' · ⧉' : ''}${newFacts(s).length ? ' · ⚠' : ''}`;
    cards.push(svg('g', { class: `icard ${selected ? 'sel' : ''} ${S.ticked.has(s.id) ? 'ticked' : ''} ${isBridge(s) ? 'bridge' : ''} ${S.selSolution && !selected ? 'dim' : ''}`, transform: `translate(${at.x} ${at.y})`, 'data-sid': s.id, tabindex: 0, role: 'button', 'aria-label': `Idea: ${s.title}` },
      svg('title', {}, `${s.title}\n${s.pitch}\n\nClick to open · Ctrl-click or Shift-click to tick`),
      svg('rect', { width: at.w, height: at.h, rx: 9, style: sameGroupOf(s.id) ? `stroke:${sameColour(sameGroupOf(s.id))};stroke-width:2.5` : undefined }),
      S.ticked.has(s.id) ? svg('text', { class: 'itick', x: at.w - 10, y: 18, 'text-anchor': 'end' }, '✓') : null,
      lines.map((l, k) => svg('text', { x: 10, y: 18 + k * 15 }, l)),
      svg('text', { class: 'imeta', x: 10, y: at.h - 8 }, meta)));
  }
  return [edges, cards];
}

function setStage(stage) {
  S.stage = stage;
  safeSet('ideagen.stage', stage);
  $('#stage-problems').setAttribute('aria-selected', stage === 'problems');
  $('#stage-ideas').setAttribute('aria-selected', stage === 'ideas');
  $('#stage-develop').setAttribute('aria-selected', stage === 'develop');
  document.body.classList.toggle('stage-ideas', stage === 'ideas');
  document.body.classList.toggle('stage-develop', stage === 'develop');
  $('.tabs').hidden = stage === 'ideas';
  for (const t of ['discuss', 'questions', 'brief', 'solutions']) $(`#pane-${t}`).hidden = stage === 'ideas' || S.tab !== t;
  $('#pane-idea').hidden = stage !== 'ideas';
  $('#win-close').hidden = stage !== 'ideas';
  S.selSolution = null;
  layoutWin();
  if (S.st) { render(); if (stage !== 'develop') fit(); }
}
$('#stage-problems').addEventListener('click', () => { setStage('problems'); });
$('#stage-ideas').addEventListener('click', () => { setStage('ideas'); });
$('#stage-develop').addEventListener('click', () => { setStage('develop'); });
$('#nw-idea-search').addEventListener('input', (e) => { S.ideaSearch = e.target.value; if (S.st) renderIdeas(); });

/** Ideas whose title or text contain every word searched for, in play first, then set aside. */
function ideaMatches(q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (s) => { const t = `${s.title} ${s.pitch}`.toLowerCase(); return words.every((w) => t.includes(w)); };
  return S.st.solutions.filter(hit).sort((a, b) => a.aside - b.aside || lev(b) - lev(a));
}
function renderSearch(box, q) {
  const found = ideaMatches(q);
  const inPlay = found.filter((s) => !s.aside), aside = found.filter((s) => s.aside);
  clear(box,
    h('div', { class: 'row space' }, h('h3', {}, `Search: ${found.length} idea${found.length === 1 ? '' : 's'}`),
      h('button', { class: 'btn small', onclick: () => { $('#nw-idea-search').value = ''; S.ideaSearch = ''; render(); } }, 'Clear search')),
    !found.length ? h('p', { class: 'small muted' }, 'No idea has all of those words. Try fewer, or a shorter form such as "CIC".') : null,
    inPlay.length ? [h('div', { class: 'qgroup' }, `In play (${inPlay.length})`), inPlay.map(solutionCard)] : null,
    aside.length ? [h('div', { class: 'qgroup' }, `Set aside (${aside.length})`), h('p', { class: 'small muted' }, 'Bring one back to put it on the map, judge it, or develop it on its own board.'), aside.map(asideCard)] : null);
}

/** The Ideas panel: pick an agreed brief, generate, branch, cross and evolve inside it. */
function renderIdeas() {
  const box = $('#nw-ideas');
  if (S.ideaSearch?.trim()) return renderSearch(box, S.ideaSearch.trim());
  const agreed = S.st.briefs.filter((b) => b.status === 'agreed');
  if (S.selBrief && !agreed.some((b) => b.id === S.selBrief)) S.selBrief = null;
  // Issue 25: one drop-down, so the ideas come first (it was one box per brief, 15 on NEETs).
  const pick = h('select', { class: 'briefselect', 'aria-label': 'Show ideas for', onchange: (e) => {
    const v = Number(e.target.value) || null;
    S.selBrief = v; S.selSolution = null; if (v) S.selProblem = null;
    render(); fit();
  } },
    h('option', { value: '' }, `All ideas (${live().length})`),
    agreed.map((b) => h('option', { value: b.id }, `Brief: ${briefLabel(b)} · ${short(b.challenge, 70)}`)));
  pick.value = S.selBrief ? String(S.selBrief) : '';
  const chooser = h('label', { class: 'briefpick' }, h('span', { class: 'small muted' }, 'Show'), pick);
  const intro = h('p', { class: 'small muted' }, 'Ideas start from agreed briefs. The jury checks every idea against every problem on the map, so an idea can ease problems outside its brief. Those that ease problems in two or more briefs are marked ⇄ bridge.');
  if (!agreed.length) {
    return clear(box, h('h3', {}, '② Ideas'), intro,
      h('div', { class: 'readybox' }, h('b', {}, 'No agreed briefs yet.'), h('p', { class: 'small muted' }, 'In ① Problems: tick a problem Ready, write its brief in the Brief tab, then Save and agree.'),
        h('button', { class: 'btn', onclick: () => { setStage('problems'); setTab('brief'); render(); } }, 'Go to briefs')),
      ownIdeaBox(),
      S.st.solutions.length ? [tickBar(), h('div', { class: 'qgroup' }, `Ideas from before the briefs (${live().length})`), live().sort((a, b) => lev(b) - lev(a)).map(solutionCard), asideGroup()] : null);
  }
  const crossBtn = tickBar();
  if (!S.selBrief) {
    const grouped = new Set(sameGroupsNow().flatMap((g) => g.ids));
    const all = live().filter((s) => !grouped.has(s.id)).sort((a, b) => lev(b) - lev(a) || b.id - a.id);
    const bridges = all.filter(isBridge);
    return clear(box, h('h3', {}, '② Ideas'), chooser, sortBar(), checksBox(),
      crossBtn, ownIdeaBox(), h('p', { class: 'small muted' }, 'To write or evolve ideas for one brief, choose it under Show.'),
      sameIdeasSection(),
      bridges.length ? [h('div', { class: 'qgroup' }, `⇄ Bridges (${bridges.length})`), bridges.map(solutionCard)] : null,
      h('div', { class: 'qgroup' }, `${grouped.size ? 'Other ideas' : 'All ideas'}, highest leverage first (${all.length})`), all.filter((s) => !isBridge(s)).map(solutionCard),
      asideGroup(), intro);
  }
  const b = agreed.find((x) => x.id === S.selBrief);
  const ms = briefMembers(b);
  const cores = coresFor(b.id);
  const mine = live().filter((s) => s.briefId === b.id && !s.core).sort((x, y) => lev(y) - lev(x));
  const others = live().filter((s) => s.briefId !== b.id && s.eases.some((pid) => ms.includes(pid))).sort((x, y) => lev(y) - lev(x));
  const list = (title, items, note) => (items.length ? [h('div', { class: 'qgroup' }, `${title} (${items.length})`), note ? h('p', { class: 'small muted' }, note) : null, items.map(solutionCard)] : null);
  clear(box, h('h3', {}, '② Ideas'), chooser, checksBox(),
    h('div', { class: 'brief agreed' },
      h('div', { class: 'small muted' }, `Brief: ${briefLabel(b)} · problem${ms.length > 1 ? 's' : ''} ${ms.map(num).join(', ')}`),
      h('p', { class: 'brief-challenge', style: { margin: '4px 0' } }, b.challenge),
      b.bottleneck ? h('p', { class: 'small', style: { margin: '4px 0' } }, h('b', {}, `The bottleneck${bottleneckOf(b) ? ` (problem ${bottleneckOf(b)})` : ''}: `), b.bottleneck) : null,
      h('details', {}, h('summary', { class: 'small' }, 'Constraints, what good looks like, openings'),
        h('div', { class: 'brief-data' },
          b.constraints.length ? [h('h4', {}, 'Constraints'), h('ul', {}, b.constraints.map((x) => h('li', {}, x)))] : null,
          b.criteria.length ? [h('h4', {}, 'What good looks like'), h('ul', {}, b.criteria.map((x) => h('li', {}, x)))] : null,
          b.openings.length ? [h('h4', {}, 'Openings'), h('ul', {}, b.openings.map((x) => h('li', {}, x)))] : null))),
    coring(b.id) ? h('p', { class: 'small muted' }, 'Writing the core ideas for this brief… (1–2 minutes)')
      : cores.length ? null : h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => writeCores(b.id) }, 'Write core ideas')),
    h('details', { class: 'more-ideas', open: S.evolving || undefined },
      h('summary', { class: 'small' }, 'More ideas (these add to the list)'),
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: () => quiet(run('Writing 3 ideas for this brief and judging them… (about a minute)', () => api('POST', `/api/networks/${S.id}/ideate`, { briefId: b.id }))) }, '3 new ideas'),
        h('button', { class: 'btn', onclick: evolveBrief }, S.evolving ? 'Stop' : 'Evolve ×3')),
      h('p', { class: 'small muted' }, 'Evolve stays inside this brief: new ideas while there are few, then it branches the strongest or crosses two that ease different problems.')),
    ownIdeaBox(),
    crossBtn,
    list('Core ideas', cores, 'The distinct strategies for this brief. Develop them in the idea window: Discuss, then accept the rewrites.'),
    list('Other ideas written for this brief', mine),
    list('Other ideas that also ease these problems', others, 'From other briefs, or from before the briefs.'),
    asideGroup());
}

/** Facts added since the jury last judged this idea, about the problems it touches (or the whole situation). */
function newFacts(s) {
  if (s.quality == null) return [];
  const b = s.briefId != null ? S.st.briefs.find((x) => x.id === s.briefId) : null;
  const scope = new Set([...s.eases, ...briefMembers(b)]);
  return S.st.facts.filter((f) => f.id > (s.factsSeen ?? 0) && (f.problemId == null || scope.has(f.problemId)));
}
/** Live ideas in other briefs that the overlap check says are the same idea. */
const overlapsOf = (s) => (s.overlaps ?? []).map((id) => S.st.solutions.find((x) => x.id === id && !x.aside)).filter(Boolean);
const briefName = (bid) => { const b = S.st.briefs.find((x) => x.id === bid); return b ? briefLabel(b) : 'no brief'; };

/** Judge ideas again after new facts; say which ones the facts knocked down. */
function rejudge(ids) {
  quiet(run(`Judging ${ids.length} idea${ids.length > 1 ? 's' : ''} again with the newer facts… (about ${Math.max(1, Math.round(ids.length * 20 / 60))} min)`,
    () => api('POST', `/api/networks/${S.id}/rejudge`, { ids })).then((st) => {
    if (!st?.changes) return;
    const fell = st.changes.filter((c) => c.before != null && c.after != null && c.after <= c.before - 5).length;
    const rose = st.changes.filter((c) => c.before != null && c.after != null && c.after >= c.before + 5).length;
    toast(fell || rose
      ? `Judged ${ids.length} again: ${rose} rose and ${fell} fell by 5 or more. They are listed under “Score changes” at the top of the Ideas column.`
      : `Judged ${ids.length} again. No big changes: the new facts do not undercut them.`, 'good', 10000);
    render();
  }));
}

/** Combine ideas in different briefs that do the same thing (a group of the same idea). */
function combineIds(ids) {
  quiet(run(`Combining ${ids.length} overlapping ideas into one… (about a minute)`, () => api('POST', `/api/networks/${S.id}/combine`, { ids, aside: true }))
    .then((st) => { if (st?.selected) { S.selSolution = st.selected; S.ideaTab = 'idea'; toast('Combined into one idea that serves all their briefs. The originals are set aside.', 'good', 8000); noteDropped(st); render(); } }));
}

/** Issue 22: keep one idea of a group; the others are set aside (never deleted). */
function keepOnly(g, keep) {
  const drop = g.ids.filter((id) => id !== keep);
  quiet(run(`Setting ${drop.length} idea${drop.length > 1 ? 's' : ''} aside…`, async () => {
    let st;
    for (const id of drop) st = await api('POST', `/api/solutions/${id}/aside`, { aside: true });
    return st;
  }).then((st) => {
    if (!st) return;
    for (const id of drop) S.ticked.delete(id);
    S.selSolution = keep;
    toast(`Kept one. ${drop.length} set aside: “Set aside” at the foot of the list brings them back.`, 'good', 8000);
    render(); fit();
  }));
}
/** Issue 22: the overlap check was wrong about this group; clear the mark, keep the ideas. */
function notSame(g) {
  quiet(run('Clearing the mark…', () => api('POST', `/api/networks/${S.id}/overlaps/clear`, { ids: g.ids }))
    .then((st) => { if (st) { toast('They stay as separate ideas.', 'good', 5000); render(); fit(); } }));
}
/** Issue 22: every group of the same idea in one place, each in its own colour (as on the map). */
function sameIdeasSection() {
  const gs = sameGroupsNow();
  if (!gs.length) return null;
  const n = gs.reduce((k, g) => k + g.ids.length, 0);
  return h('div', { id: 'same-ideas' },
    h('div', { class: 'qgroup' }, `⧉ Same idea, written more than once (${gs.length} group${gs.length > 1 ? 's' : ''}, ${n} ideas)`),
    h('p', { class: 'small muted' }, 'Each box is one idea that was written more than once, for different briefs or at different times. For each box: combine them into one, keep only the best, or say they are not the same. Nothing is deleted: set-aside ideas can be brought back from the foot of the list.'),
    gs.map((g) => {
      const c = sameColour(g);
      return h('div', { class: 'samegroup', style: { borderColor: c } },
        h('div', { class: 'row space' }, h('b', { style: { color: c } }, `⧉ Same idea · ${sameLetter(g)}`), h('small', { class: 'muted' }, `${g.ids.length} ideas`)),
        g.why ? h('p', { class: 'small' }, g.why) : null,
        g.members.map((m, i) => h('div', { class: `samerow ${S.selSolution === m.id ? 'sel' : ''}` },
          h('div', {},
            h('button', { class: 'idea-link', onclick: () => { S.selSolution = m.id; render(); } }, m.title),
            h('div', { class: 'small muted' }, `for ${briefName(m.briefId)} · leverage ${m.leverage ?? '–'}${i === 0 ? ' · strongest' : ''}`)),
          h('button', { class: 'btn small', title: 'Keep this one and set the others in this box aside', onclick: () => keepOnly(g, m.id) }, 'Keep only this'))),
        h('div', { class: 'row' },
          h('button', { class: 'btn small primary', disabled: g.ids.length > MAX_COMBINE, title: g.ids.length > MAX_COMBINE ? `At most ${MAX_COMBINE} ideas can be combined at once` : 'One idea that serves all their briefs; the originals are set aside', onclick: () => combineIds(g.ids) }, 'Combine into one'),
          h('button', { class: 'btn small', title: 'Remove the ⧉ mark: they stay as separate ideas', onclick: () => notSame(g) }, 'Not the same')));
    }));
}

/** At the top of the Ideas column: ideas judged before newer facts, and overlaps between briefs. */
/** Issue 24: pause or resume judging in the background for this network. */
function setBackground(on) {
  quiet(run(on ? 'Resuming background judging…' : 'Pausing background judging…', () => api('PATCH', `/api/networks/${S.id}`, { bgJudge: on })).then(() => render()));
}
/** Issue 24: out-of-date ideas, and what is being done about them. */
function judgingLine(stale) {
  const b = S.st.background;
  const judgeAll = (label, primary) => h('button', { class: `btn small ${primary ? 'primary' : ''}`, title: 'Judge them all now, one after another (the page waits)', onclick: () => rejudge(stale.map((x) => x.id)) }, label);
  const warn = stale.length ? `⚠ ${stale.length} idea${stale.length > 1 ? 's were' : ' was'} judged before newer facts.` : '';
  if (!b) return stale.length ? h('div', { class: 'row' }, h('span', { class: 'small' }, warn), judgeAll('Judge again', true)) : null;
  const running = b.running != null ? S.st.solutions.find((x) => x.id === b.running) : null;
  if (b.on && b.local && (b.left || running)) {
    return h('div', { class: 'bgline' },
      h('div', { class: 'row' },
        h('span', { class: 'small' }, `⟳ Updating judgements while the AI is free: ${b.left} to go${b.judged ? ` · ${b.judged} done` : ''}`),
        h('button', { class: 'btn small', title: 'Stop judging in the background for this network', onclick: () => setBackground(false) }, 'Pause')),
      h('div', { class: 'small muted' }, running ? `Judging “${short(running.title, 70)}” now.` : 'One idea at a time, strongest first, after a minute with nothing else for the AI to do. Your own requests go first.'),
      b.error ? h('div', { class: 'small flagline' }, `The last try failed (${short(b.error, 120)}). Trying again in 5 minutes.`) : null,
      stale.length > 1 ? h('div', { class: 'row' }, h('span', { class: 'small muted' }, 'In a hurry?'), judgeAll(`Judge all ${stale.length} now`)) : null);
  }
  if (!stale.length) return b.local && !b.on ? h('div', { class: 'row' }, h('span', { class: 'small muted' }, 'Background judging is paused.'), h('button', { class: 'btn small', onclick: () => setBackground(true) }, 'Resume')) : null;
  return h('div', {},
    h('div', { class: 'row' }, h('span', { class: 'small' }, warn), judgeAll('Judge again', true)),
    b.local && !b.on ? h('div', { class: 'row' }, h('span', { class: 'small muted' }, 'Background judging is paused.'), h('button', { class: 'btn small', onclick: () => setBackground(true) }, 'Resume')) : null,
    !b.local ? h('p', { class: 'small muted' }, 'Judging in the background only runs when the jury is a model on this computer (Settings → Models), so it never costs money.') : null);
}
/** Issue 24: ideas whose leverage moved by 5 or more, from the background or "Judge again". */
function changesBox() {
  const cs = (S.st.background?.changes ?? []).filter((c) => S.st.solutions.some((s) => s.id === c.id && !s.aside));
  if (!cs.length) return null;
  const down = cs.filter((c) => c.before != null && c.after != null && c.after < c.before).sort((a, b) => (a.after - a.before) - (b.after - b.before));
  const up = cs.filter((c) => c.before != null && c.after != null && c.after > c.before).sort((a, b) => (b.after - b.before) - (a.after - a.before));
  const first = cs.filter((c) => c.before == null);
  const item = (c) => h('li', {},
    h('button', { class: 'idea-link', onclick: () => { S.selSolution = c.id; render(); } }, short(S.st.solutions.find((s) => s.id === c.id)?.title ?? c.title, 70)),
    h('small', { class: 'muted' }, ` ${c.before ?? '–'} → ${c.after ?? '–'}`));
  const part = (cls, title, list) => (list.length ? [h('div', { class: `small ${cls}` }, `${title} (${list.length})`), h('ul', {}, list.map(item))] : null);
  return h('div', { class: 'changes' },
    h('div', { class: 'row' }, h('b', { class: 'small' }, 'Score changes'),
      h('button', { class: 'btn small', title: 'Clear this list', onclick: () => quiet(run('Clearing…', () => api('POST', `/api/networks/${S.id}/changes/clear`)).then(() => render())) }, 'Clear')),
    h('p', { class: 'small muted' }, 'Leverage that moved by 5 or more when ideas were judged again. A fall usually means a newer fact undercuts the idea: open it to see why.'),
    part('fell', 'Fell', down), part('rose', 'Rose', up), part('muted', 'Judged for the first time', first));
}

/**
 * Issue 40: problems no idea in play eases. Each: the set-aside ideas that did (to bring one back),
 * its brief (to write new ideas), or "Not solving this" in ① Problems.
 */
function uncoveredBox() {
  if (!live().length) return null;
  const list = uncoveredProblems(S.st.problems, S.st.solutions);
  if (!list.length) return null;
  const sol = (id) => S.st.solutions.find((s) => s.id === id);
  S.uncoveredOpen ??= new Set();
  const asideN = new Set(list.flatMap((u) => u.aside)).size;
  return h('details', { class: 'uncovered', open: S.uncoveredShow ?? false, ontoggle: (e) => { S.uncoveredShow = e.target.open; } },
    h('summary', { class: 'small flag' }, `⚠ ${list.length} problem${list.length > 1 ? 's have' : ' has'} no idea in play: ${list.map((u) => num(u.id)).join(', ')}${asideN ? ` · ${asideN} set-aside idea${asideN > 1 ? 's' : ''} eased them` : ''}`),
    h('p', { class: 'small muted' }, 'No idea you are working with claims to ease these. Bring back an idea that did, write new ones for the brief, or decide not to solve it.'),
    h('ul', {}, list.map((u) => {
      const p = problem(u.id);
      const b = briefFor(u.id);
      const showing = S.uncoveredOpen.has(u.id);
      return h('li', {},
        h('b', {}, `${num(u.id)}. ${p.title}`),
        h('div', { class: 'row' },
          u.aside.length ? h('button', { class: 'btn small', onclick: () => { if (showing) S.uncoveredOpen.delete(u.id); else S.uncoveredOpen.add(u.id); render(); } },
            `${showing ? 'Hide' : 'Show'} the ${u.aside.length} set-aside idea${u.aside.length > 1 ? 's' : ''} that eased it`) : h('span', { class: 'small muted' }, 'No idea has eased it yet.'),
          b?.status === 'agreed' ? h('button', { class: 'btn small', title: 'Open its brief here, where "3 new ideas" writes ideas for it', onclick: () => { S.selBrief = b.id; S.selSolution = null; render(); fit(); } }, 'Write ideas for its brief')
            : h('button', { class: 'btn small', onclick: () => { setStage('problems'); draftBriefFor(u.id); } }, b ? 'Agree its brief' : 'Draft its brief'),
          h('button', { class: 'btn small', title: 'In ① Problems: leave it on the map, greyed, and say why', onclick: () => { S.scopeOpen = u.id; setStage('problems'); discussProblem(u.id); } }, 'Not solving this…')),
        showing ? h('ul', { class: 'small' }, u.aside.slice(0, 12).map((id) => {
          const s = sol(id);
          return h('li', {}, h('button', { class: 'idea-link', onclick: () => { S.selSolution = id; render(); } }, s.title), s.leverage != null ? h('small', { class: 'muted' }, ` lev ${s.leverage} `) : ' ',
            h('button', { class: 'btn small', onclick: () => setAside(id, false) }, 'Bring back'));
        }), u.aside.length > 12 ? h('li', { class: 'muted' }, `…and ${u.aside.length - 12} more (search for them above)`) : null) : null);
    })));
}

/**
 * Issue 40: after a combine, the problems its originals eased that the combined idea doesn't claim.
 * Shown as a note on the combined idea until dismissed, with a way to bring back the original.
 */
function noteDropped(st) {
  if (!st?.selected || !st.dropped?.length) return;
  (S.dropNotes ??= {})[st.selected] = st.dropped;
  const nums = st.dropped.map((d) => num(d.id)).join(', ');
  toast(`Heads up: the combined idea no longer claims problem${st.dropped.length > 1 ? 's' : ''} ${nums}, which the ideas it replaced eased. See the note on the idea in ② Ideas.`, 'error', 12000);
}
function droppedNote(s) {
  const list = S.dropNotes?.[s.id];
  if (!list?.length) return null;
  const sol = (id) => S.st.solutions.find((x) => x.id === id);
  const back = [...new Set(list.flatMap((d) => d.from))].map(sol).filter((x) => x?.aside);
  return h('div', { class: 'readybox dropped-note' },
    h('b', {}, `⚠ This idea no longer claims problem${list.length > 1 ? 's' : ''} ${list.map((d) => num(d.id)).join(', ')}`),
    h('ul', { class: 'small' }, list.map((d) => h('li', {}, `${num(d.id)}. ${problem(d.id)?.title ?? ''}: eased by ${d.from.map((id) => `“${short(sol(id)?.title ?? 'an idea', 50)}”`).join(', ')}`))),
    h('p', { class: 'small muted' }, 'The ideas it replaced eased these. If they matter, bring back an original to keep working on them, or decide in ① Problems not to solve them.'),
    h('div', { class: 'row' },
      back.map((x) => h('button', { class: 'btn small', onclick: () => setAside(x.id, false) }, `Bring back “${short(x.title, 40)}”`)),
      h('button', { class: 'btn small', onclick: () => { delete S.dropNotes[s.id]; render(); } }, 'OK, leave it')));
}

function checksBox() {
  const stale = live().filter((x) => x.quality == null || newFacts(x).length);
  const pairs = live().filter((x) => overlapsOf(x).length);
  const canCheck = live().length >= 2; // issue 26: every idea in play is compared, not only core ideas across briefs
  const judging = judgingLine(stale);
  const changes = changesBox();
  const uncovered = uncoveredBox();
  if (!judging && !changes && !canCheck && !uncovered) return null;
  return h('div', { class: 'checks' },
    uncovered,
    judging,
    changes,
    canCheck ? h('div', { class: 'row' },
      sameGroupsNow().length
        ? h('button', { class: 'idea-link small', title: 'Show the groups', onclick: () => { if (S.selBrief) { S.selBrief = null; render(); fit(); } $('#same-ideas')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); } },
          `⧉ ${pairs.length} ideas are ${sameGroupsNow().length} ideas written more than once. Show them`)
        : h('span', { class: 'small' }, 'Ideas written separately can repeat each other.'),
      h('button', { class: 'btn small', onclick: () => quiet(run('Comparing every idea in play… (about a minute)', () => api('POST', `/api/networks/${S.id}/overlaps`))
        .then((st) => { if (st) toast(st.found ? `Found ${st.found} idea${st.found > 1 ? 's' : ''} written more than once. They are marked ⧉.` : 'No idea repeats another.', 'good', 8000); render(); })) }, 'Check overlaps')) : null);
}

const coresFor = (bid) => S.st.solutions.filter((s) => s.briefId === bid && s.core && !s.aside).sort((a, b) => lev(b) - lev(a));
const coring = (bid) => !!S.coring?.has(bid);
/** Redraw unless the user is typing (a redraw would take the cursor away); the next redraw shows it. */
const renderSoon = () => { if (!['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement?.tagName)) render(); };

/** Core ideas for an agreed brief, written in the background so work on the problems carries on. */
function writeCores(bid) {
  S.coring ??= new Set();
  if (S.coring.has(bid)) return;
  const b = S.st.briefs.find((x) => x.id === bid);
  const label = b ? briefLabel(b) : 'the brief';
  S.coring.add(bid);
  bgStart(`core${bid}`, `Writing core ideas for ${label}…`);
  toast(`Writing core ideas for ${label} in the background (1–2 minutes). Carry on working.`, 'good', 7000);
  renderSoon();
  api('POST', `/api/networks/${S.id}/core`, { briefId: bid })
    .then((st) => {
      S.coring.delete(bid);
      if (st?.network && st.network.id === S.id) setState(st);
      toast(`${coresFor(bid).length} core ideas ready for ${label}. See them in ② Ideas.`, 'good', 9000);
    })
    .catch((e) => { S.coring.delete(bid); toast(`Core ideas for ${label} failed: ${e.message || e}`, 'error', 9000); })
    .finally(() => { bgEnd(`core${bid}`); renderSoon(); });
}

/** Where a brief's core ideas stand, with a way to open each one. */
function coreBox(bid) {
  const cores = coresFor(bid);
  const open = (id) => () => { S.selBrief = bid; setStage('ideas'); S.selSolution = id; S.ideaTab = 'idea'; render(); };
  if (coring(bid)) return h('div', { class: 'corebox' }, h('b', {}, 'Core ideas'), h('p', { class: 'small muted' }, 'Writing them now: a wide brainstorm, gathered into 3–5 distinct strategies, then judged. 1–2 minutes.'));
  if (!cores.length) return h('div', { class: 'corebox' }, h('b', {}, 'Core ideas'), h('p', { class: 'small muted' }, 'None yet.'),
    h('button', { class: 'btn primary', onclick: () => writeCores(bid) }, 'Write core ideas'));
  return h('div', { class: 'corebox' }, h('b', {}, `Core ideas (${cores.length})`),
    h('ul', {}, cores.map((c) => h('li', {}, h('button', { class: 'idea-link', onclick: open(c.id) }, c.title), h('small', { class: 'muted' }, ` lev ${c.leverage ?? '–'}`)))));
}

function toggleTick(id) { S.ticked.has(id) ? S.ticked.delete(id) : S.ticked.add(id); setButtons(); }

/** What to do with the ticked ideas: cross two, or combine several into one. */
function tickBar() {
  const n = S.ticked.size;
  if (S.asideAfter === undefined) S.asideAfter = true;
  const aside = h('input', { type: 'checkbox', checked: S.asideAfter, onchange: (e) => { S.asideAfter = e.target.checked; } });
  const combine = () => {
    const ids = [...S.ticked];
    quiet(run(`Combining ${ids.length} ideas into one and judging it… (about a minute)`, () => api('POST', `/api/networks/${S.id}/combine`, { ids, aside: S.asideAfter }))
      .then((st) => {
        if (!st) return;
        noteDropped(st);
        S.ticked.clear();
        if (st.selected) { S.selSolution = st.selected; S.ideaTab = 'idea'; }
        toast(S.asideAfter ? `Combined ${ids.length} ideas into one. The originals are set aside at the bottom of the list.` : `Combined ${ids.length} ideas into one.`, 'good', 7000);
        render(); fit();
      }));
  };
  return h('div', { class: `tickbar ${n ? 'on' : ''}` },
    h('div', { class: 'row' },
      h('b', { class: 'small' }, n ? `${n} ticked` : 'Tick ideas to cross or combine them'),
      n ? h('button', { class: 'btn small ghost', onclick: () => { S.ticked.clear(); render(); } }, 'Clear') : null),
    n ? h('div', { class: 'row' },
      h('button', { class: 'btn small primary', disabled: n < 2 || n > MAX_COMBINE, title: 'Write one idea that embraces all the ticked ones: their shared core once, and every distinct element that adds something', onclick: combine }, n > MAX_COMBINE ? `Combine (at most ${MAX_COMBINE})` : `Combine ${n} into one`),
      h('button', { class: 'btn small', disabled: n !== 2, title: 'Fuse two different ideas into a new one that keeps the mechanism of each', onclick: () => {
        const [a, b] = [...S.ticked];
        quiet(run('Crossing the two ideas… (about a minute)', () => api('POST', `/api/networks/${S.id}/cross`, { a, b })).then(() => { S.ticked.clear(); render(); }));
      } }, 'Cross 2')) : null,
    n >= 2 ? h('label', { class: 'small' }, aside, ' Set the originals aside afterwards') : null,
    n ? null : h('p', { class: 'small muted', style: { margin: '2px 0 0' } }, 'Combine merges ideas that overlap into one. Cross fuses two different ideas. On the map, Ctrl-click an idea to tick it.'));
}

/**
 * Add your own idea (issue 17): title, description and the brief it is for (the one being
 * viewed, or none). The jury judges it at once. What is typed is kept in S.own, so a redraw
 * while the jury works doesn't lose it.
 */
function ownIdeaBox() {
  const agreed = S.st.briefs.filter((b) => b.status === 'agreed');
  S.own ??= { title: '', pitch: '', brief: null, open: false };
  const brief = S.own.brief ?? S.selBrief ?? '';
  const title = h('input', { value: S.own.title, placeholder: 'A short name for the idea', 'aria-label': 'Your idea, in a few words', oninput: (e) => { S.own.title = e.target.value; } });
  const pitch = h('textarea', { rows: 3, placeholder: 'What it is and how it would work', 'aria-label': 'What the idea is and how it would work', oninput: (e) => { S.own.pitch = e.target.value; } }, S.own.pitch);
  const pick = h('select', { 'aria-label': 'Which brief it is for', onchange: (e) => { S.own.brief = e.target.value === '' ? '' : Number(e.target.value); } },
    h('option', { value: '', selected: brief === '' }, 'No brief'),
    agreed.map((b) => h('option', { value: b.id, selected: brief === b.id }, `For: ${briefLabel(b)}`)));
  const add = () => {
    const t = S.own.title.trim();
    if (!t) { title.focus(); return; }
    const briefId = pick.value === '' ? null : Number(pick.value);
    quiet(run('Adding your idea and judging it… (about half a minute)', () => api('POST', `/api/networks/${S.id}/solutions`, { title: t, pitch: S.own.pitch.trim(), briefId }))
      .then((st) => {
        if (!st) return;
        S.own = { title: '', pitch: '', brief: null, open: false };
        if (st.selected) { S.selSolution = st.selected; S.ideaTab = 'idea'; }
        toast('Your idea is added and judged.', 'good');
        render(); fit();
      }));
  };
  return h('details', { class: 'own-idea', open: S.own.open || undefined, ontoggle: (e) => { S.own.open = e.target.open; } },
    h('summary', { class: 'small' }, '＋ Add your own idea'),
    h('div', { class: 'own-idea-form' }, title, pitch, pick,
      h('div', { class: 'row' }, h('button', { class: 'btn small primary', onclick: add }, 'Add and judge it')),
      h('p', { class: 'small muted' }, 'The jury judges it against the whole map, like any other idea.')));
}

/** Ideas set aside (after a combine, or by hand): kept, out of the way, and can be brought back. */
function asideGroup() {
  const xs = S.st.solutions.filter((s) => s.aside).sort((a, b) => lev(b) - lev(a));
  if (!xs.length) return null;
  return h('details', { class: 'aside-group' }, h('summary', { class: 'qgroup', style: { cursor: 'pointer' } }, `Set aside (${xs.length})`),
    h('p', { class: 'small muted' }, 'Not on the map and not used by Evolve. Open one to read it or bring it back.'),
    xs.map(asideCard));
}
function asideCard(s) {
  return h('div', { class: `sol compact aside ${S.selSolution === s.id ? 'sel' : ''}`, onclick: () => { S.selSolution = S.selSolution === s.id ? null : s.id; render(); } },
    h('div', { class: 'sol-head' },
      h('div', {}, h('div', { class: 'sol-title' }, s.title), h('div', { class: 'kind' }, `lev ${s.leverage ?? '–'}`)),
      h('button', { class: 'btn small', onclick: (e) => { e.stopPropagation(); setAside(s.id, false); } }, 'Bring back')));
}

function setAside(id, aside) {
  quiet(run(aside ? 'Setting it aside…' : 'Bringing it back…', () => api('POST', `/api/solutions/${id}/aside`, { aside })).then(() => { if (aside) S.ticked.delete(id); render(); fit(); }));
}

async function evolveBrief() {
  if (S.evolving) { S.stop = true; status('Stopping after this step…'); return; }
  S.evolving = true; S.stop = false;
  const words = { ideate: 'new ideas', branch: 'branched the strongest idea', cross: 'crossed two ideas' };
  try {
    for (let i = 1; i <= 3 && !S.stop; i++) {
      const st = await run(`Evolving this brief: step ${i} of 3…`, () => api('POST', `/api/networks/${S.id}/step`, { briefId: S.selBrief }));
      if (!st) break; // taken off the queue
      if (st?.move) toast(`Step ${i}: ${words[st.move.type] ?? st.move.type}`);
    }
  } catch { /* shown already */ } finally { S.evolving = false; render(); }
}

// ---------------------------------------------------------------- brief: the transition from problems to ideas

const linesOf = (el) => el.value.split('\n').map((x) => x.trim().replace(/^[-•*]\s*/, '')).filter(Boolean);

/**
 * The Brief tab. With a group selected: the group's brief. With a problem: its
 * brief. With nothing: an overview of what is ready and which briefs exist.
 * A brief can only be written for a problem ticked Ready (a group: all its problems).
 */
function renderBrief() {
  const box = $('#nw-brief');
  const grp = S.selGroup ? S.st.groups.find((g) => g.id === S.selGroup) : null;
  if (grp) return clear(box, briefView({ group: grp }));
  if (S.selProblem) return clear(box, briefView({ problem: problem(S.selProblem) }));
  // Overview
  const readyPs = S.st.problems.filter((p) => p.ready);
  const missing = readyPs.filter((p) => !briefFor(p.id));
  clear(box,
    h('h3', {}, 'From problems to ideas'),
    h('p', { class: 'small muted' }, 'When you tick a problem Ready, the AI drafts its brief: the challenge, its constraints, what good looks like, and openings. You read it and agree it; ideas are written against agreed briefs. Select a problem or a group to see its brief.'),
    h('div', { class: 'readybox' },
      h('div', {}, h('b', {}, `${readyPs.length} of ${S.st.problems.length}`), ' problems ready · ', h('b', {}, String(S.st.briefs.length)), ' brief(s) · ',
        h('b', {}, String(S.st.briefs.filter((b) => b.status === 'agreed').length)), ' agreed'),
      h('div', { class: 'readybar' }, h('i', { style: { width: `${S.st.problems.length ? (readyPs.length / S.st.problems.length) * 100 : 0}%` } }))),
    missing.length ? h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: async () => {
      for (const [i, p] of missing.entries()) {
        const st = await quiet(run(`Writing brief ${i + 1} of ${missing.length} (problem ${num(p.id)})…`, () => api('POST', `/api/networks/${S.id}/briefs`, { problemId: p.id })));
        if (!st) break;
      }
    } }, `Write briefs for ${missing.length} ready problem(s)`)) : null,
    h('div', { class: 'qgroup' }, 'Problems'),
    S.st.problems.map((p) => {
      const b = briefFor(p.id);
      return h('div', { class: `q ${b?.status === 'agreed' ? 'answered' : ''}`, style: { cursor: 'pointer' }, onclick: () => selectProblem(p.id) },
        h('div', { class: 'qt' }, `${num(p.id)}. ${p.title}`),
        h('div', { class: 'qmeta' },
          h('span', { class: `tag ${p.ready ? 'answered' : ''}` }, p.ready ? 'ready' : `${ready(p.id).score}% defined`),
          b ? h('span', { class: `tag ${b.status === 'agreed' ? 'answered' : 'researching'}` }, b.status === 'agreed' ? 'brief agreed' : 'brief draft') : null),
        b ? h('div', { class: 'why' }, b.challenge) : null);
    }),
    S.st.groups.length ? [h('div', { class: 'qgroup' }, 'Groups'), S.st.groups.map((g) => {
      const b = S.st.briefs.find((x) => x.groupId === g.id);
      const readyN = g.members.filter((pid) => problem(pid)?.ready).length;
      return h('div', { class: 'q', style: { cursor: 'pointer', borderLeft: `4px solid ${groupColour(g.id)}` }, onclick: () => { S.selGroup = g.id; S.selProblem = null; render(); } },
        h('div', { class: 'qt' }, g.name),
        h('div', { class: 'qmeta' }, h('span', { class: 'tag' }, `${readyN} of ${g.members.length} ready`),
          b ? h('span', { class: `tag ${b.status === 'agreed' ? 'answered' : 'researching'}` }, b.status === 'agreed' ? 'brief agreed' : 'brief draft') : null),
        b ? h('div', { class: 'why' }, b.challenge) : null);
    })] : null,
  );
}

/** The number of a brief's bottleneck problem, or 0 when there is none (or it has been deleted). */
const bottleneckOf = (b) => (b.bottleneckId != null ? num(b.bottleneckId) : 0);

function briefView({ problem: p, group: g }) {
  const members = g ? g.members : [p.id];
  const brief = g ? S.st.briefs.find((b) => b.groupId === g.id) : briefFor(p.id);
  const title = g ? h('div', {}, h('div', { class: 'small muted' }, 'Group brief'), h('h3', { style: { borderLeft: `4px solid ${groupColour(g.id)}`, paddingLeft: '8px' } }, g.name))
    : h('div', {}, h('div', { class: 'small muted' }, `Problem ${num(p.id)} brief`), h('h3', {}, p.title));
  const back = h('button', { class: 'btn small', onclick: () => { S.selProblem = null; S.selGroup = null; render(); } }, 'All briefs');
  const notReady = members.filter((pid) => !problem(pid)?.ready);
  if (notReady.length) {
    return [h('div', { class: 'row space' }, title, back),
      h('div', { class: 'readybox' },
        h('b', {}, g ? 'Not all problems in this group are ready for ideas yet.' : 'This problem is not ticked Ready for ideas yet.'),
        h('ul', {}, notReady.map((pid) => h('li', {}, h('span', { class: 'mark' }, '○'),
          h('span', { class: 'rid', style: { cursor: 'pointer' }, onclick: () => { selectProblem(pid, true); } }, `${num(pid)}. ${short(problem(pid).title, 50)}`),
          h('small', {}, ` · ${ready(pid).score}% defined`)))),
        h('p', { class: 'small muted' }, 'Finish defining it (Discuss and Research), then tick “Ready for ideas”. Its brief is drafted for you straight away.'),
        g ? null : h('button', { class: 'btn', onclick: () => quiet(run('Saving…', () => api('PATCH', `/api/problems/${p.id}`, { ready: true }))).then((st) => { if (st) draftBriefFor(p.id); }) }, 'It is ready: tick it and draft the brief'))];
  }
  const target = g ? { groupId: g.id } : { problemId: p.id };
  const write = (label, cls = 'primary') => h('button', { class: `btn ${cls}`, onclick: () => {
    if (brief && !confirm('Rewrite the brief? Your edits to it will be replaced.')) return;
    quiet(run(g ? 'Writing the group brief… (about half a minute)' : 'Writing the brief… (about half a minute)', () => api('POST', `/api/networks/${S.id}/briefs`, target)));
  } }, label);
  // Taken straight from the data, not written by the AI: what we know, and what easing this would also ease.
  const known = S.st.facts.filter((f) => members.includes(f.problemId));
  const downstream = [...new Set(members.flatMap((pid) => node(pid)?.downstream ?? []))].filter((x) => !members.includes(x));
  const fromData = h('div', { class: 'brief-data' },
    h('h4', {}, `What we know (${known.length})`),
    known.length ? h('ul', {}, known.map((f) => h('li', {}, f.text, h('small', {}, f.source ? ` · from ${f.source}` : ' · from you')))) : h('p', { class: 'small muted' }, 'No facts yet.'),
    h('h4', {}, 'Knock-on effects'),
    downstream.length ? h('ul', {}, downstream.map((pid) => h('li', {}, `${num(pid)}. ${problem(pid).title}`))) : h('p', { class: 'small muted' }, 'Easing this does not reach any other problem on the map.'));
  if (!brief) return [h('div', { class: 'row space' }, title, back), h('p', { class: 'muted' }, 'No brief yet. The AI drafts it from everything gathered; you then edit and agree it.'), h('div', { class: 'row' }, write('Write the brief')), fromData];

  const challenge = h('textarea', { rows: 3, class: 'brief-challenge' }, brief.challenge);
  const area = (items, rows) => h('textarea', { rows }, items.join('\n'));
  const constraints = area(brief.constraints, 5), criteria = area(brief.criteria, 4), openings = area(brief.openings, 3);
  const bottleneck = h('textarea', { rows: 2 }, brief.bottleneck ?? '');
  const save = (status) => quiet(run('Saving…', () => api('PATCH', `/api/briefs/${brief.id}`, {
    challenge: challenge.value, constraints: linesOf(constraints), criteria: linesOf(criteria), openings: linesOf(openings), bottleneck: bottleneck.value.trim(), ...(status ? { status } : {}),
  }))).then((st) => {
    if (!st || status !== 'agreed') return;
    if (!live().some((x) => x.briefId === brief.id)) writeCores(brief.id);
    else toast('Brief agreed.', 'good');
  });
  return [
    h('div', { class: 'row space' }, title, back),
    brief.status === 'agreed' ? null : h('div', { class: 'agreebar' },
      h('div', {}, h('b', {}, 'Drafted by the AI from everything you have gathered.'),
        h('div', { class: 'small muted' }, 'Read it. Change anything that is wrong, or nothing. When you agree it, its core ideas are written straight away.')),
      h('button', { class: 'btn primary', onclick: () => save('agreed') }, 'Agree')),
    h('div', { class: `brief ${brief.status}` },
      h('div', { class: 'row space', style: { margin: 0 } },
        h('span', { class: `tag ${brief.status === 'agreed' ? 'answered' : 'researching'}` }, brief.status === 'agreed' ? 'Agreed' : 'Draft · edit, then agree'),
        h('span', { class: 'small muted' }, 'One item per line')),
      h('h4', { 'data-speak': [brief.challenge, brief.bottleneck ? `The bottleneck: ${brief.bottleneck}` : ''].filter(Boolean).join(' ') }, 'The challenge'), challenge,
      h('h4', {}, 'The bottleneck', bottleneckOf(brief) ? h('span', { class: 'small muted' }, ` · problem ${bottleneckOf(brief)}`) : null),
      h('p', { class: 'small muted', style: { margin: '0 0 4px' } }, 'The one constraint that limits the rest. Chosen from the root causes and key links on the map, never made up.'),
      bottleneck,
      h('h4', {}, 'Constraints: what any idea must respect'), constraints,
      h('h4', {}, 'What good looks like'), criteria,
      h('h4', {}, 'Openings'), openings,
      h('div', { class: 'row' },
        brief.status === 'agreed'
          ? h('button', { class: 'btn', onclick: () => save('draft') }, 'Back to draft')
          : h('button', { class: 'btn primary', onclick: () => save('agreed') }, 'Agree'),
        h('button', { class: 'btn', onclick: () => save() }, 'Save'),
        write('Rewrite with AI', ''),
        h('button', { class: 'btn ghost danger-text', onclick: () => { if (confirm('Delete this brief?')) quiet(run('Deleting…', () => api('DELETE', `/api/briefs/${brief.id}`))); } }, 'Delete'))),
    brief.status === 'agreed' ? coreBox(brief.id) : null,
    fromData,
  ];
}

// ---------------------------------------------------------------- groups of related problems

const GROUP_COLOURS = ['#e86fa8', '#9ccc65', '#ffa726', '#26c6da', '#ff8a65', '#b39ddb', '#d4e157', '#f06292'];
const groupColour = (gid) => GROUP_COLOURS[Math.max(0, S.st.groups.findIndex((g) => g.id === gid)) % GROUP_COLOURS.length];
const groupsOf = (pid) => S.st.groups.filter((g) => g.members.includes(pid));

/** Groups in the left column: click to see them on the map, edit to rename or change members. */
function renderGroups() {
  const box = $('#nw-groups');
  if (!S.st.groups.length) return clear(box, h('p', { class: 'small muted' }, 'No groups yet.'));
  clear(box, S.st.groups.map((g) => {
    const open = S.editGroup === g.id;
    const readyN = g.members.filter((pid) => problem(pid)?.ready).length;
    const row = h('div', { class: `grp ${S.selGroup === g.id ? 'sel' : ''}`, style: { '--gc': groupColour(g.id) } },
      h('div', { class: 'grp-head', onclick: () => { S.selGroup = S.selGroup === g.id ? null : g.id; S.selProblem = null; S.selSolution = null; render(); } },
        h('i', { class: 'gdot' }),
        h('div', { class: 'grp-main' },
          h('div', { class: 'grp-name' }, g.name),
          h('div', { class: 'pmeta' }, `${g.members.map(num).sort((a, b) => a - b).join(' · ') || 'no problems'}  ·  ${readyN} of ${g.members.length} ready${g.kind === 'chain' ? ' · chain' : ''}`)),
        h('button', { class: 'x', title: 'Edit group', 'aria-label': `Edit ${g.name}`, onclick: (e) => { e.stopPropagation(); S.editGroup = open ? null : g.id; renderGroups(); } }, open ? '▴' : '✎')),
      g.why && (open || S.selGroup === g.id) ? h('div', { class: 'grp-why' }, g.why) : null,
      open ? groupEditor(g) : null);
    return row;
  }));
}

function groupEditor(g) {
  const name = h('input', { value: g.name, 'aria-label': 'Group name' });
  const why = h('input', { value: g.why, placeholder: 'What ties them together (optional)', 'aria-label': 'What ties them together' });
  const members = new Set(g.members);
  const chips = S.st.problems.map((p, i) => {
    const chip = h('button', { type: 'button', class: `gchip ${members.has(p.id) ? 'on' : ''}`, title: p.title }, String(i + 1));
    chip.addEventListener('click', () => { members.has(p.id) ? members.delete(p.id) : members.add(p.id); chip.classList.toggle('on'); });
    return chip;
  });
  return h('div', { class: 'grp-edit' },
    name, why,
    h('div', { class: 'small muted' }, 'Problems in the group (tap to add or remove):'),
    h('div', { class: 'gchips' }, chips),
    h('div', { class: 'row' },
      h('button', { class: 'btn small primary', onclick: async () => {
        const st = await quiet(run('Saving…', () => api('PATCH', `/api/groups/${g.id}`, { name: name.value, why: why.value, members: [...members] })));
        if (st) { S.editGroup = null; render(); }
      } }, 'Save'),
      h('button', { class: 'btn small', onclick: () => { S.editGroup = null; renderGroups(); } }, 'Cancel'),
      h('button', { class: 'btn small ghost danger-text', onclick: () => {
        if (!confirm(`Delete the group “${g.name}”? The problems stay.`)) return;
        if (S.selGroup === g.id) S.selGroup = null;
        quiet(run('Deleting…', () => api('DELETE', `/api/groups/${g.id}`)));
      } }, 'Delete group')));
}

$('#nw-new-group').addEventListener('click', async () => {
  const members = S.selProblem ? [S.selProblem] : [];
  const st = await quiet(run('Adding…', () => api('POST', `/api/networks/${S.id}/groups`, { name: 'New group', members })));
  if (st) { S.editGroup = st.groups.at(-1).id; render(); }
});

$('#nw-suggest-groups').addEventListener('click', async () => {
  const st = await quiet(run('Looking for groups of related problems… (about 20 seconds)', () => api('POST', `/api/networks/${S.id}/groups/suggest`)));
  if (st?.proposal) reviewGroups(st.proposal);
});

/** Review suggested groups: tick, rename, add. Nothing is saved until you add them. */
function reviewGroups(proposal) {
  const dlg = h('dialog', { class: 'nw-dlg review-dlg' });
  const rows = proposal.map((g) => {
    const tick = h('input', { type: 'checkbox', checked: true });
    const name = h('input', { value: g.name, 'aria-label': 'Group name', class: 'rl-name' });
    return { g, tick, name, el: h('div', { class: 'rl' }, tick, h('div', { style: { flex: 1 } },
      name,
      h('div', { class: 'rl-head', style: { marginTop: '4px' } }, h('b', {}, g.members.map(num).sort((a, b) => a - b).join(' · ')), ` ${g.members.map((pid) => short(problem(pid)?.title ?? '', 30)).join('; ')}`),
      h('div', { class: 'rl-why' }, h('span', { class: 'tag' }, g.kind === 'chain' ? 'chain on the map' : 'shared theme'), ` ${g.why}`))) };
  });
  dlg.append(
    h('h2', {}, 'Suggested groups'),
    h('p', { class: 'small muted' }, 'Groups only label problems for thinking about together. They can overlap, and ideas are never limited to one. Untick any you do not want; you can edit members afterwards.'),
    h('div', { id: 'nw-review' }, rows.length ? rows.map((r) => r.el) : h('p', {}, 'No new groups to suggest.')),
    h('div', { class: 'row space' }, h('span'), h('span', { class: 'row', style: { margin: 0 } },
      h('button', { class: 'btn', onclick: () => dlg.close() }, 'Cancel'),
      rows.length ? h('button', { class: 'btn primary', onclick: async () => {
        const chosen = rows.filter((r) => r.tick.checked);
        for (const r of chosen) await api('POST', `/api/networks/${S.id}/groups`, { ...r.g, name: r.name.value });
        dlg.close();
        setState(await api('GET', `/api/networks/${S.id}`));
        toast(`Added ${chosen.length} group(s). Click one to see it on the map.`, 'good');
      } }, 'Add ticked groups') : null)),
  );
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

// ---------------------------------------------------------------- left panel

function renderProblems() {
  clear($('#nw-problems'), S.st.problems.map((p, i) => {
    const n = node(p.id);
    const known = factsFor(p.id).length;
    const meta = [p.outOfScope ? 'not solving this' : '', !p.outOfScope && !n.drives && !n.drivenBy ? '⚠ not linked' : '', p.ready ? '✓ ready' : `${ready(p.id).score}% defined`, isRoot(p.id) ? 'root cause' : isKey(p.id) ? 'key link' : '', n.drives ? `→ ${n.drives} · reaches ${n.downstream.length}` : '', n.drivenBy ? `driven by ${n.drivenBy}` : '', known ? `✓ ${known} known` : ''].filter(Boolean).join(' · ');
    return h('li', {
      class: S.selProblem === p.id ? 'sel' : '',
      onclick: () => selectProblem(p.id, true),
      onmouseenter: () => { S.hover = p.id; renderMap(); },
      onmouseleave: () => { S.hover = null; renderMap(); },
    },
      h('span', { class: `num ${isRoot(p.id) ? 'root' : ''}` }, i + 1),
      h('div', {}, h('div', { class: 'ptitle' }, p.title), meta ? h('div', { class: 'pmeta' }, meta) : null),
      h('button', {
        class: 'x', title: 'Delete problem', 'aria-label': `Delete problem ${i + 1}`,
        onclick: (e) => { e.stopPropagation(); if (confirm(`Delete “${p.title}”?`)) quiet(run('Deleting…', () => api('DELETE', `/api/problems/${p.id}`))); },
      }, '×'),
    );
  }));
  const opts = () => S.st.problems.map((p, i) => h('option', { value: p.id }, `${i + 1}. ${short(p.title, 38)}`));
  const qp = $('#nw-q-problem');
  const keep = qp.value;
  clear(qp, h('option', { value: '' }, 'Whole situation'), opts());
  qp.value = S.selProblem ? String(S.selProblem) : keep;
  const from = $('#nw-link-from').value, to = $('#nw-link-to').value;
  clear($('#nw-link-from'), opts());
  clear($('#nw-link-to'), opts());
  if (from) $('#nw-link-from').value = from;
  if (to) $('#nw-link-to').value = to; else if (S.st.problems.length > 1) $('#nw-link-to').selectedIndex = 1;
}

function renderLinks() {
  const links = [...S.st.links].sort((a, b) => num(a.from) - num(b.from) || num(a.to) - num(b.to));
  clear($('#nw-links'), links.map((l) => h('li', {
    onmouseenter: () => { S.hover = l.from; renderMap(); },
    onmouseleave: () => { S.hover = null; renderMap(); },
  },
    h('span', { class: 'arrow' }, `${num(l.from)} → ${num(l.to)}`),
    h('div', {}, h('span', { class: 'why' }, l.why || `${problem(l.from)?.title} drives ${problem(l.to)?.title}`),
      l.source === 'you' ? h('span', { class: 'mine' }, 'yours') : null),
    h('button', {
      class: 'x', title: 'Remove link', 'aria-label': `Remove link ${num(l.from)} to ${num(l.to)}`,
      onclick: () => quiet(run('Removing…', () => api('DELETE', `/api/networks/${S.id}/links/${l.from}/${l.to}`))),
    }, '×'),
  )));
}

// ---------------------------------------------------------------- discuss

function relList(kind, ids, whyOf) {
  if (!ids.length) return null;
  return h('div', { class: `rel ${kind}` },
    h('b', {}, kind === 'cause' ? 'Driven by' : 'Drives'),
    h('ul', {}, ids.map((id) => h('li', {},
      h('span', { class: 'rid', onclick: () => selectProblem(id, true) }, `${num(id)}. ${problem(id).title}`),
      whyOf(id) ? ` — ${whyOf(id)}` : ''))));
}

/** How completely the problem is defined, what is missing, and the Ready tick (the user's call). */
function readinessBox(p) {
  const r = ready(p.id);
  const tick = h('input', { type: 'checkbox', checked: p.ready });
  tick.addEventListener('change', () => quiet(run('Saving…', () => api('PATCH', `/api/problems/${p.id}`, { ready: tick.checked }))
    .then((st) => { if (st && tick.checked) draftBriefFor(p.id); })));
  const b = briefFor(p.id);
  const briefLine = p.ready ? h('div', { class: 'row', style: { margin: '6px 0 0' } },
    b?.status === 'agreed' ? h('span', { class: 'small' }, coring(b.id) ? '✓ Brief agreed · writing core ideas…' : `✓ Brief agreed · ${coresFor(b.id).length} core idea${coresFor(b.id).length === 1 ? '' : 's'}`)
      : b ? h('span', { class: 'small' }, 'Brief drafted, waiting for you to agree it.')
      : h('span', { class: 'small muted' }, 'No brief yet.'),
    h('button', { class: `btn small ${b && b.status !== 'agreed' ? 'primary' : ''}`, onclick: () => (b ? openBrief(p.id) : draftBriefFor(p.id)) }, b ? (b.status === 'agreed' ? 'See brief' : 'Read and agree') : 'Draft the brief')) : null;
  return h('div', { class: `readybox ${p.ready ? 'is-ready' : ''}` },
    h('div', { class: 'row space', style: { margin: 0 } },
      h('b', {}, `Definition ${r.score}% complete`),
      h('label', { class: 'readytick', title: 'Your call: the checklist only advises' }, tick, ' Ready for ideas')),
    h('div', { class: 'readybar' }, h('i', { style: { width: `${r.score}%` } })),
    h('ul', {}, r.items.map((i) => h('li', { class: i.done ? 'done' : '' }, h('span', { class: 'mark' }, i.done ? '✓' : '○'), h('span', {}, i.label, h('small', {}, ` · ${i.hint}`))))),
    briefLine,
  );
}

/**
 * Issue 40: "Not solving this". A problem can be left on purpose, with the reason; it drops out of the
 * warnings, shows greyed on the map, and the planning summary lists it as out of scope.
 */
function scopeBox(p) {
  if (p.outOfScope) {
    return h('div', { class: 'readybox out-of-scope' },
      h('b', {}, 'Not solving this'), h('p', { class: 'small' }, p.outOfScope),
      h('button', { class: 'btn small', onclick: () => quiet(run('Saving…', () => api('PATCH', `/api/problems/${p.id}`, { outOfScope: null }))) }, 'Solve it after all'));
  }
  S.scopeDraft ??= {};
  const why = h('textarea', { rows: 2, placeholder: 'Why, in a sentence: e.g. outside our control, a fact about the setting rather than a problem, or not worth it now', 'aria-label': 'Why you are not solving this' });
  why.value = S.scopeDraft[p.id] ?? '';
  why.addEventListener('input', () => { S.scopeDraft[p.id] = why.value; });
  return h('details', { class: 'scope-box small', open: S.scopeOpen === p.id },
    h('summary', {}, 'Not solving this?'),
    h('p', { class: 'muted' }, 'Leave it on the map, greyed, but stop expecting ideas for it. The planning summary will say it is out of scope, and why. You can undo this.'),
    why,
    h('button', { class: 'btn small', onclick: () => {
      if (!why.value.trim()) return toast('Say briefly why.');
      quiet(run('Saving…', () => api('PATCH', `/api/problems/${p.id}`, { outOfScope: why.value.trim() })).then((st) => { if (st) delete S.scopeDraft[p.id]; }));
    } }, 'Mark as not solving this'));
}

/** Show a problem's brief in the Brief tab. */
function openBrief(pid) {
  S.selProblem = pid; S.selGroup = null;
  setTab('brief'); render();
}

/** Ticking Ready drafts the brief straight away (unless one exists) and opens it to be agreed. */
async function draftBriefFor(pid) {
  if (briefFor(pid)) { openBrief(pid); return; }
  const st = await quiet(run(`Problem ${num(pid)} is ready. Drafting its brief… (about half a minute)`, () => api('POST', `/api/networks/${S.id}/briefs`, { problemId: pid })));
  if (!st) return;
  openBrief(pid);
  toast('Brief drafted. Read it, change anything that is wrong, then press Agree.', 'good', 8000);
}

function factsBox(pid) {
  const facts = factsFor(pid);
  const input = h('input', { placeholder: 'Add something you know (a fact or constraint)', 'aria-label': 'Add a fact' });
  return h('div', { class: 'facts' },
    h('b', {}, "What you've told it"),
    facts.length ? h('ul', {}, facts.map((f) => h('li', {}, h('span', {}, f.text,
      f.source ? h('span', { class: 'src' }, `from ${f.source}${f.confidence ? ` · ${f.confidence}` : ''}`) : null),
      h('button', { class: 'x', title: 'Remove', 'aria-label': 'Remove fact', onclick: () => quiet(run('Removing…', () => api('DELETE', `/api/facts/${f.id}`))) }, '×'))))
      : h('div', { class: 'small muted' }, 'Nothing yet. Answer its questions below, or add facts here. Every idea and every judgement will respect them.'),
    h('form', { onsubmit: (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (text) quiet(run('Saving…', () => api('POST', `/api/networks/${S.id}/facts`, { problemId: pid, text })));
    } }, input),
  );
}

function renderDiscuss() {
  const head = $('#nw-discuss-head');
  const thread = $('#nw-thread');
  const form = $('#nw-say');
  if (S.discussing === undefined) {
    form.hidden = true;
    clear(thread);
    return clear(head,
      h('h3', {}, 'Discuss a problem'),
      h('p', { class: 'muted' }, 'Click a problem on the map or in the list. The AI explains how it understands it and asks you questions; what you tell it becomes constraints that every new idea must respect.'),
      h('button', { class: 'btn', onclick: () => discussProblem(null) }, 'Or discuss the whole situation'));
  }
  form.hidden = false;
  const pid = S.discussing;
  if (pid == null) {
    clear(head, h('h3', {}, 'The whole situation'), h('p', { class: 'statement' }, S.st.network.context || 'No description of the situation yet.'), factsBox(null));
  } else {
    const p = problem(pid);
    const causes = S.st.links.filter((l) => l.to === pid);
    const effects = S.st.links.filter((l) => l.from === pid);
    const title = h('input', { class: 'ptitle-edit', value: p.title, 'aria-label': 'Problem title', style: { width: '100%', fontWeight: '700' } });
    title.addEventListener('change', () => quiet(run('Saving…', () => api('PATCH', `/api/problems/${pid}`, { title: title.value }))));
    clear(head,
      h('div', { class: 'small muted' }, `Problem ${num(pid)}${isRoot(pid) ? ' · root cause' : ''}${node(pid).loop ? ' · in a vicious circle' : ''}`),
      title,
      h('div', { class: 'ai-tag' }, 'How the AI understands it · rewritten as you tell it more'),
      h('p', { class: 'statement' }, p.detail || '—'),
      // Issue 3: a rewrite can lose detail, so the version before the last rewrite is kept and can be put back.
      p.prevDetail && p.prevDetail !== p.detail ? h('details', { class: 'small prev-statement' },
        h('summary', {}, 'See or undo the last rewrite'),
        h('p', { class: 'muted' }, `Before: ${p.prevDetail}`),
        h('button', { class: 'btn small', onclick: () => quiet(run('Putting it back…', () => api('PATCH', `/api/problems/${pid}`, { undo: true }))) }, 'Put the earlier wording back')) : null,
      relList('cause', causes.map((l) => l.from), (id) => causes.find((l) => l.from === id)?.why),
      relList('effect', effects.map((l) => l.to), (id) => effects.find((l) => l.to === id)?.why),
      // Issue 40: a problem with no links is easy to lose; say so and point at the two ways to link it.
      !causes.length && !effects.length && !p.outOfScope ? h('div', { class: 'small flag unlinked-note' },
        '⚠ Not linked to any other problem, so the map can’t show what it drives or what drives it. Draw a link under the problem list, or press ',
        h('b', {}, 'Map links with AI'), ': it now asks about each unlinked problem on its own.') : null,
      scopeBox(p),
      p.outOfScope ? null : readinessBox(p),
      factsBox(pid),
    );
  }
  const msgs = S.st.messages.filter((m) => (m.problemId ?? null) === pid && !m.solutionId);
  clear(thread, msgs.length ? msgs.map((m) => h('div', { class: `msg ${m.role}` },
    m.text,
    m.suggestions?.length ? h('div', { class: 'sugg' }, m.suggestions.map((s) => h('button', {
      class: 'btn small', title: s.detail,
      onclick: () => quiet(run('Adding…', () => api('POST', `/api/networks/${S.id}/problems`, { title: s.title, detail: s.detail, fromSuggestion: true }))),
    }, `+ Add problem: ${s.title}`))) : null))
    : h('div', { class: 'start' },
      h('p', { class: 'muted' }, 'No discussion yet.'),
      h('button', { class: 'btn primary', onclick: () => say('') }, 'Let it ask me questions')));
  if (S.saying) thread.append(h('div', { class: 'msg ai thinking' }, 'Thinking…'));
  thread.scrollTop = thread.scrollHeight;
}

function discussProblem(pid) {
  S.discussing = pid;
  setTab('discuss');
  render();
}

async function say(text) {
  const before = S.st.facts.length;
  const qBefore = S.st.questions.length;
  const pid = S.discussing;
  if (text) S.st.messages.push({ id: -1, problemId: pid, role: 'you', text, suggestions: [] });
  S.saying = true;
  // Issue 39: the box empties at once, so the next message can be written while this one waits.
  if (text) $('#nw-say-text').value = '';
  const p = run(text ? 'Thinking about what you said…' : 'Reading the problem and preparing questions…',
    () => api('POST', `/api/networks/${S.id}/discuss`, { problemId: pid, text }));
  renderDiscuss();
  try {
    const st = await p;
    if (!st) { if (text && !$('#nw-say-text').value.trim()) $('#nw-say-text').value = text; return false; } // taken off the queue
    const learned = S.st.facts.length - before;
    if (learned > 0) toast(`Noted ${learned} new fact${learned > 1 ? 's' : ''}. New ideas will respect ${learned > 1 ? 'them' : 'it'}.`, 'good');
    const asked = S.st.questions.length - qBefore;
    if (asked > 0) toast(`Added ${asked} question${asked > 1 ? 's' : ''} to research. See the Research tab.`, 'good', 7000);
    return true;
  } catch {
    if (text && !$('#nw-say-text').value.trim()) $('#nw-say-text').value = text;
    return false;
  } finally {
    S.saying = false;
    render();
  }
}

// ---------------------------------------------------------------- voice: read aloud and talk it through

function voiceStatus(kind, text) {
  const el = $('#nw-voice-status');
  el.hidden = !kind;
  el.className = `voice-status ${kind || ''}`;
  el.textContent = text || '';
}
const lastAi = (pid) => [...S.st.messages].reverse().find((m) => (m.problemId ?? null) === pid && !m.solutionId && m.role === 'ai');
const STOP_WORDS = /^(stop|pause|that'?s (all|it)|end (the )?(conversation|discussion)|finish)\b/i;

/**
 * Hands-free discussion: it reads its question aloud, listens until you pause,
 * sends what you said, and carries on until you say "stop", press the button,
 * or stay silent twice.
 */
async function talk() {
  if (S.convo) { endTalk(); return; }
  if (S.discussing === undefined) return toast('Click a problem to discuss first, or “Discuss the whole situation”.');
  if (!canListen) return toast('This browser cannot listen. Use Chrome or Edge; read aloud still works.', 'error', 8000);
  const pid = S.discussing;
  S.convo = true;
  $('#nw-talk').classList.add('on');
  $('#nw-talk').textContent = '■ Stop talking';
  const say_ = (t) => speak(t);
  try {
    if (!lastAi(pid)) {
      voiceStatus('thinking', 'Reading the problem…');
      say_('Give me a moment to read the problem.');
      if (!(await say('')) || !S.convo) return;
    }
    let speakNext = true;
    let silences = 0;
    while (S.convo && S.discussing === pid) {
      if (speakNext) {
        voiceStatus('speaking', 'Speaking… (click Stop talking to end)');
        await speak(lastAi(pid)?.text);
        if (!S.convo) break;
      }
      voiceStatus('listening', 'Listening… pause when you have finished');
      const box = $('#nw-say-text');
      const heard = await listen({ onPartial: (t) => { box.value = t; } });
      if (!S.convo) break;
      if (!heard) {
        if (++silences >= 2) { voiceStatus('speaking', 'Stopping…'); await speak('I will stop there. Press talk when you are ready.'); break; }
        voiceStatus('speaking', 'Speaking…');
        await speak('Take your time. I am still listening.');
        speakNext = false;
        continue;
      }
      silences = 0;
      if (STOP_WORDS.test(heard)) { box.value = ''; await speak('Okay, stopping here.'); break; }
      voiceStatus('thinking', 'Thinking about what you said… (a local model can take half a minute)');
      speak('Thanks. Let me think about that.');
      if (!(await say(heard))) break;
      speakNext = true;
    }
  } catch (e) {
    toast(e.message || String(e), 'error', 9000);
  } finally {
    endTalk(true);
  }
}
function endTalk(quietly = false) {
  S.convo = false;
  stopListening();
  if (!quietly) stopSpeaking();
  voiceStatus(null);
  $('#nw-talk').classList.remove('on');
  $('#nw-talk').textContent = '🎙 Talk it through';
}
$('#nw-talk').addEventListener('click', () => talk());
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (S.convo) endTalk(); else stopSpeaking(); } });
if (!canSpeak && !canListen) $('#nw-talk').hidden = true;

// Settings: voice, speed, pause length (kept in this browser).
async function fillVoiceSettings() {
  const p = getPrefs();
  const list = rankVoices(await voices());
  clear($('#nw-voice'), list.length ? list.map((v) => h('option', { value: v.name }, `${v.name} (${v.lang})`)) : h('option', { value: '' }, 'Default voice'));
  $('#nw-voice').value = list.some((v) => v.name === p.voice) ? p.voice : list[0]?.name ?? '';
  $('#nw-rate').value = p.rate;
  $('#nw-pause').value = p.pause;
  $('#nw-rate-val').textContent = `${Number(p.rate).toFixed(2)}×`;
  $('#nw-pause-val').textContent = `${Number(p.pause).toFixed(1)} s`;
}
$('#nw-voice-settings-btn').addEventListener('click', () => {
  const box = $('#nw-voice-settings');
  box.hidden = !box.hidden;
  $('#nw-voice-settings-btn').setAttribute('aria-expanded', String(!box.hidden));
  if (!box.hidden) fillVoiceSettings();
});
$('#nw-voice').addEventListener('change', (e) => savePrefs({ voice: e.target.value }));
$('#nw-rate').addEventListener('input', (e) => { savePrefs({ rate: Number(e.target.value) }); $('#nw-rate-val').textContent = `${Number(e.target.value).toFixed(2)}×`; });
$('#nw-pause').addEventListener('input', (e) => { savePrefs({ pause: Number(e.target.value) }); $('#nw-pause-val').textContent = `${Number(e.target.value).toFixed(1)} s`; });
$('#nw-voice-test').addEventListener('click', () => speak('Hello. This is how I will read my questions to you. What is the one thing about this problem I most need to understand?'));

$('#nw-say').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('#nw-say-text').value.trim();
  if (text) say(text);
});
$('#nw-say-text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#nw-say').requestSubmit(); }
});

// ---------------------------------------------------------------- solutions

/** "Problem 4: … · Show all": the same focus line on Research and Solutions. */
function focusBar(el, what) {
  if (!S.selProblem) return clear(el);
  clear(el, h('div', { class: 'focusbar' },
    h('span', {}, `${what} for `, h('b', {}, `problem ${num(S.selProblem)}`), `: ${short(problem(S.selProblem).title, 60)}`),
    h('button', { class: 'btn small', onclick: () => { S.selProblem = null; S.discussing = undefined; render(); } }, 'Show all')));
}

function renderSolutions() {
  const sorted = live().sort((a, b) => (b.leverage ?? -1) - (a.leverage ?? -1) || b.id - a.id);
  $('#nw-sol-count').textContent = S.st.solutions.length ? `(${S.st.solutions.length})` : '';
  focusBar($('#nw-filter'), 'Solutions');
  const box = $('#nw-solutions');
  if (!S.st.solutions.length) return clear(box, h('p', { class: 'muted' }, S.st.problems.length ? 'No solutions yet. Press “Ideas for root causes”.' : 'Add problems first.'));
  if (!S.selProblem) return clear(box, sorted.map(solutionCard));
  // For one problem: what was written for it, what the jury says eases it, and what only reaches it down the chain.
  const pid = S.selProblem;
  const aimed = sorted.filter((s) => s.targetId === pid);
  const direct = sorted.filter((s) => s.targetId !== pid && s.eases.includes(pid));
  const downstream = sorted.filter((s) => s.targetId !== pid && !s.eases.includes(pid) && s.reach.includes(pid));
  const group = (title, note, list) => (list.length ? [h('div', { class: 'qgroup' }, `${title} (${list.length})`), note ? h('p', { class: 'small muted' }, note) : null, list.map(solutionCard)] : null);
  clear(box,
    !aimed.length && !direct.length ? h('p', { class: 'muted' }, `Nothing aimed at problem ${num(pid)} yet. Press “Ideas for problem ${num(pid)}”.`) : null,
    group('Written for this problem', aimed.some((s) => !s.eases.includes(pid)) ? 'Some of these the jury did not credit with easing it; their chips show what it thinks they ease instead.' : null, aimed),
    group('Other solutions the jury says ease it directly', null, direct),
    downstream.length ? h('details', {}, h('summary', { class: 'qgroup', style: { cursor: 'pointer' } }, `Ease it only further up the chain (${downstream.length})`),
      h('p', { class: 'small muted' }, 'They ease a problem that drives this one, so they help indirectly.'), downstream.map(solutionCard)) : null,
  );
}

function solutionCard(s) {
  const total = S.st.problems.length;
  {
    const tick = h('input', { type: 'checkbox', checked: S.ticked.has(s.id), 'aria-label': `Tick ${s.title}`, onclick: (e) => e.stopPropagation() });
    tick.addEventListener('change', () => {
      tick.checked ? S.ticked.add(s.id) : S.ticked.delete(s.id);
      setButtons();
      if (S.stage === 'ideas') render();
    });
    const parents = s.parents.map((pid) => S.st.solutions.find((x) => x.id === pid)?.title).filter(Boolean);
    const fromBrief = s.briefId != null ? S.st.briefs.find((b) => b.id === s.briefId) : null;
    const kind = [
      s.core ? 'core idea' : s.combined ? `combines ${s.parents.length} ideas` : s.kind === 'cross' ? `cross of ${parents.join(' × ') || 'two ideas'}` : s.parents.length === 1 ? `branched from ${parents[0] ?? 'an idea'}` : s.kind === 'yours' ? 'your own' : '',
      fromBrief ? `for brief: ${briefLabel(fromBrief)}` : s.targetId && s.kind === 'ideate' && !s.parents.length ? `aimed at problem ${num(s.targetId)} (before briefs)` : '',
      isBridge(s) ? '⇄ bridge: eases problems in more than one brief' : '',
      sameGroupOf(s.id) ? `⧉ Same idea · ${sameLetter(sameGroupOf(s.id))}` : '',
      newFacts(s).length ? `⚠ ${newFacts(s).length} new fact${newFacts(s).length > 1 ? 's' : ''} since judged` : '',
    ].filter(Boolean).join(' · ');
    if (S.stage === 'ideas') {
      // Compact in the Ideas column: the whole idea opens in the window.
      return h('div', { class: `sol compact ${S.selSolution === s.id ? 'sel' : ''}`, style: sameGroupOf(s.id) ? { borderLeft: `4px solid ${sameColour(sameGroupOf(s.id))}` } : undefined, onclick: () => { S.selSolution = S.selSolution === s.id ? null : s.id; render(); } },
        h('div', { class: 'sol-head' }, tick,
          h('div', {}, h('div', { class: 'sol-title' }, s.title), h('div', { class: 'kind' }, kind)),
          h('div', { class: 'lev', title: 'Leverage: reach × quality, 0–100' }, h('b', {}, s.leverage ?? '–'), h('small', {}, 'leverage'))),
        h('div', { class: 'chips' }, [...s.reach].sort((a, b) => num(a) - num(b)).map((pid) =>
          h('span', { class: `chip ${s.eases.includes(pid) ? 'eased' : ''}`, title: `${problem(pid)?.title}${s.eases.includes(pid) ? ' (directly)' : ' (downstream)'}` }, num(pid)))));
    }
    const open = S.expanded.has(s.id);
    const reason = s.reason ? (open ? s.reason : short(s.reason, 150)) : '';
    return h('div', { class: `sol ${S.selSolution === s.id ? 'sel' : ''}`, onclick: () => { S.selSolution = S.selSolution === s.id ? null : s.id; render(); } },
      h('div', { class: 'sol-head' }, tick,
        h('div', {}, h('div', { class: 'sol-title' }, s.title), h('div', { class: 'kind' }, kind)),
        h('div', { class: 'lev', title: 'Leverage: reach × quality, 0–100' }, h('b', {}, s.leverage ?? '–'), h('small', {}, 'leverage'))),
      h('p', {}, open ? s.pitch : short(s.pitch, 220)),
      s.quality != null ? h('div', { class: 'meta' }, `Reaches ${s.reach.length} of ${total} · quality ${s.quality}/15 (orig ${s.originality}, feas ${s.feasibility}, impact ${s.impact})`) : h('div', { class: 'meta' }, 'Not judged'),
      h('div', { class: 'chips' }, [...s.reach].sort((a, b) => num(a) - num(b)).map((pid) =>
        h('span', { class: `chip ${s.eases.includes(pid) ? 'eased' : ''}`, title: `${problem(pid)?.title}${s.eases.includes(pid) ? ' (directly)' : ' (downstream)'}` }, num(pid)))),
      reason ? h('div', { class: 'reason' }, reason) : null,
      h('div', { class: 'tools' },
        (s.pitch.length > 220 || (s.reason ?? '').length > 150) ? h('button', { onclick: (e) => { e.stopPropagation(); open ? S.expanded.delete(s.id) : S.expanded.add(s.id); renderSolutions(); } }, open ? 'Less' : 'More') : null,
        // Issue 28: same rules as the idea window; an idea with a board keeps only its board.
        hasBoard(s) ? h('button', { onclick: (e) => { e.stopPropagation(); startBoard(s.id); } }, 'Open its board') : null,
        S.stage === 'ideas' && !hasBoard(s) ? h('button', { title: 'Three variations that grow out of this idea', onclick: (e) => { e.stopPropagation(); quiet(run('Branching: three variations… (about a minute)', () => api('POST', `/api/solutions/${s.id}/branch`))); } }, 'Branch') : null,
        needsJudge(s) ? h('button', { onclick: (e) => { e.stopPropagation(); quiet(run('Judging…', () => api('POST', `/api/solutions/${s.id}/judge`))); } }, 'Judge it') : null,
        hasBoard(s) ? null : h('button', { onclick: (e) => { e.stopPropagation(); if (confirm(`Delete “${s.title}”?`)) quiet(run('Deleting…', () => api('DELETE', `/api/solutions/${s.id}`))); } }, 'Delete')),
    );
  }
}

// ---------------------------------------------------------------- the work window

// Docked beside the left column by default; it can be dragged, resized, folded and maximised.
// Where it sits is kept per browser. In ② Ideas it shows only while an idea is selected.
const win = $('#nw-right');
const WIN_KEY = 'ideagen.win';
const W = (() => {
  const d = { mode: 'docked', dockW: 460, x: 360, y: 20, w: 520, h: 600, folded: false };
  try { return { ...d, ...JSON.parse(safeGet(WIN_KEY) || '{}') }; } catch { return d; }
})();
if (W.mode === 'max') W.mode = 'docked'; // always start where the map can be seen
const saveWin = () => safeSet(WIN_KEY, JSON.stringify(W));
const leftCol = () => (S.stage === 'ideas' ? $('#nw-ideas-col') : $('#nw-left'));
const narrow = () => matchMedia('(max-width: 1100px)').matches;

function layoutWin() {
  const show = S.stage === 'develop' ? false : S.stage !== 'ideas' || !!S.selSolution;
  win.hidden = !show;
  if (!show || narrow()) return;
  const main = $('.nw-main').getBoundingClientRect();
  const lw = leftCol().getBoundingClientRect().width;
  const M = 8, clampN = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  let r;
  if (W.mode === 'max') r = { x: M, y: M, w: main.width - 2 * M, h: main.height - 2 * M };
  else if (W.mode === 'docked') {
    W.dockW = clampN(W.dockW, 300, Math.max(300, main.width - lw - 160));
    r = { x: lw + M, y: M, w: W.dockW, h: main.height - 2 * M };
  } else {
    W.w = clampN(W.w, 300, main.width - 2 * M); W.h = clampN(W.h, 160, main.height - 2 * M);
    W.x = clampN(W.x, 0, main.width - 120); W.y = clampN(W.y, 0, main.height - 40);
    r = { x: W.x, y: W.y, w: W.w, h: W.h };
  }
  Object.assign(win.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
  win.classList.toggle('docked', W.mode === 'docked');
  win.classList.toggle('max', W.mode === 'max');
  win.classList.toggle('folded', W.folded);
  $('#win-max').textContent = W.mode === 'max' ? '❐' : '□';
  $('#win-max').title = W.mode === 'max' ? 'Restore' : 'Maximise';
  $('#win-min').title = W.folded ? 'Unfold' : 'Fold up to the title bar';
}
/** How many pixels of the map's left edge the docked window hides. */
function winCover(svgRect) {
  if (win.hidden || W.mode !== 'docked' || W.folded || narrow()) return 0;
  return win.getBoundingClientRect().right - svgRect.left + 12;
}
function setWinMode(mode) {
  if (mode === 'max' && W.mode !== 'max') W.prev = W.mode;
  W.mode = mode;
  W.folded = false;
  saveWin();
  layoutWin();
  if (mode !== 'max') fit();
}
function winTitle() {
  let t;
  if (S.stage === 'ideas') {
    const s = S.st.solutions.find((x) => x.id === S.selSolution);
    t = s ? `Idea: ${s.title}` : 'Idea';
  } else if (S.selProblem) t = `Problem ${num(S.selProblem)}: ${problem(S.selProblem)?.title ?? ''}`;
  else t = 'The whole situation';
  $('#nw-win-title').textContent = t;
}

$('#win-dock').addEventListener('click', () => setWinMode('docked'));
$('#win-max').addEventListener('click', () => setWinMode(W.mode === 'max' ? (W.prev && W.prev !== 'max' ? W.prev : 'docked') : 'max'));
$('#win-min').addEventListener('click', () => { W.folded = !W.folded; saveWin(); layoutWin(); fit(); });
$('#win-close').addEventListener('click', () => { S.selSolution = null; render(); });
$('#nw-win-bar').addEventListener('dblclick', (e) => { if (!e.target.closest('button')) $('#win-max').click(); });

// Drag by the title bar: a docked or maximised window comes loose and follows the pointer.
$('#nw-win-bar').addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('button') || narrow()) return;
  const main = $('.nw-main').getBoundingClientRect();
  const r = win.getBoundingClientRect();
  if (W.mode !== 'floating') {
    // Keep the pointer at the same place along the bar.
    const w = W.mode === 'max' ? W.w : r.width, h = W.mode === 'max' ? W.h : Math.min(r.height, W.h || r.height);
    const fx = (e.clientX - r.left) / r.width;
    W.mode = 'floating'; W.w = w; W.h = h;
    W.x = e.clientX - main.left - fx * w; W.y = r.top - main.top;
    layoutWin();
  }
  const sx = e.clientX - W.x, sy = e.clientY - W.y;
  document.body.classList.add('win-moving');
  const move = (ev) => { W.x = ev.clientX - sx; W.y = ev.clientY - sy; layoutWin(); };
  const up = () => { document.body.classList.remove('win-moving'); removeEventListener('pointermove', move); removeEventListener('pointerup', up); saveWin(); };
  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
  e.preventDefault();
});
// Resize from the right edge (width) or the corner (width and height).
for (const [sel, both] of [['.win-edge', false], ['.win-grip', true]]) {
  win.querySelector(sel).addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || W.mode === 'max') return;
    const r = win.getBoundingClientRect();
    const sx = e.clientX, sy = e.clientY, w0 = r.width, h0 = r.height;
    document.body.classList.add('win-sizing');
    const move = (ev) => {
      const w = w0 + ev.clientX - sx;
      if (W.mode === 'docked') W.dockW = w;
      else { W.w = w; if (both) W.h = h0 + ev.clientY - sy; }
      layoutWin();
    };
    const up = () => { document.body.classList.remove('win-sizing'); removeEventListener('pointermove', move); removeEventListener('pointerup', up); saveWin(); if (W.mode === 'docked') fit(); };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    e.preventDefault(); e.stopPropagation();
  });
}
new ResizeObserver(() => layoutWin()).observe($('.nw-main'));
addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.target.closest?.('input, textarea, select, dialog')) return;
  if (W.mode === 'max') setWinMode(W.prev && W.prev !== 'max' ? W.prev : 'docked');
  else if (S.stage === 'ideas' && S.selSolution) { S.selSolution = null; render(); }
});

/** ② Ideas: everything about one idea, and what can be done with it. */
function renderIdeaWin() {
  const box = $('#pane-idea');
  const s = S.st.solutions.find((x) => x.id === S.selSolution);
  if (!s) return clear(box);
  // Issue 27: no Discuss tab here. An idea is discussed on its own board in ③ Develop, which asks
  // its questions by itself; earlier talk stays readable (earlierTalk()).
  ideaDetail(box, s, null);
}

/**
 * Issue 37: an idea's title with ✎ to rename it. Used in ② Ideas and on the ③ Develop board, which
 * both show the idea's one title, so a rename shows in both. Enter saves, Escape cancels.
 */
function ideaTitle(s, tag = 'h3') {
  if (S.renaming !== s.id) {
    return h(tag, { class: 'idea-title' }, s.title, ' ',
      h('button', { class: 'rename', title: 'Rename this idea (in ② Ideas and on its ③ Develop board)', 'aria-label': 'Rename this idea', onclick: () => { S.renaming = s.id; render(); } }, '✎'));
  }
  const input = h('input', { type: 'text', value: s.title, maxlength: 140, 'aria-label': 'New name for the idea', 'data-no-mic': '' });
  const stop = () => { S.renaming = null; render(); };
  const save = () => {
    const title = input.value.trim();
    if (!title || title === s.title) return stop();
    input.blur(); // issue 43: a focused box with text holds redraws back (issue 39), so let go of it first
    quiet(api('PATCH', `/api/solutions/${s.id}/title`, { title }).then((st) => { S.renaming = null; setState(st); render(); }, (e) => toast(e.message || String(e), 'error')));
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } else if (e.key === 'Escape') stop(); });
  setTimeout(() => { input.focus(); input.select(); });
  return h('div', { class: 'rename-row' }, input,
    h('button', { class: 'btn small primary', onclick: save }, 'Save'),
    h('button', { class: 'btn small', onclick: stop }, 'Cancel'));
}

/** Issue 27: what was said about an idea in its old ② Ideas Discuss tab, read-only and folded. */
function earlierTalk(sid, where) {
  const msgs = S.st.messages.filter((m) => m.solutionId === sid);
  if (!msgs.length) return null;
  return h('details', { class: 'earlier' },
    h('summary', { class: 'small' }, `Earlier talk about this idea${where} (${msgs.length} message${msgs.length > 1 ? 's' : ''})`),
    h('div', { class: 'ithread' }, msgs.map((m) => h('div', { class: `msg ${m.role}` }, m.text))));
}

/**
 * Start (or open) an idea's board in ③ Develop. A new board opens on Discuss and asks its first
 * questions by itself, in the background (issue 27).
 */
function startBoard(sid, before = () => {}) {
  const existing = S.st.boards.find((x) => x.solutionId === sid);
  if (existing) { before(); S.selBoard = existing.id; setStage('develop'); return Promise.resolve(); }
  return quiet(run('Starting a board for this idea…', () => api('POST', `/api/networks/${S.id}/develop`, { solutionId: sid })).then((st) => {
    if (!st?.board) return;
    before();
    S.selBoard = st.board; S.devTab = 'discuss';
    setStage('develop');
    askFirst(st.board);
  }));
}

/** Issue 28: the idea has gone to ③ Develop, so its board is where it is worked on. */
const hasBoard = (s) => S.st.boards.some((x) => x.solutionId === s.id);
/**
 * Issue 28: Judge again only for an idea never judged that background judging won't pick up.
 * One judged before newer facts has its own button in the ⚠ box.
 */
const needsJudge = (s) => s.quality == null && !(S.st.background?.on && S.st.background?.local);

/** Start (or open) the idea's own board in ③ Develop. The idea window's main button. */
function developButton(s) {
  if (hasBoard(s)) return h('button', { class: 'btn primary', onclick: () => startBoard(s.id) }, 'Open its board');
  return h('button', { class: 'btn primary', title: 'Its own board in ③ Develop: it asks you questions about the idea, hones it into its strongest version, then plans it',
    onclick: () => startBoard(s.id) }, 'Develop on its own board');
}

function ideaDetail(box, s, tabs) {
  const byId = (id) => S.st.solutions.find((x) => x.id === id);
  const pick = (id) => () => { S.selSolution = id; render(); };
  const fromBrief = s.briefId != null ? S.st.briefs.find((b) => b.id === s.briefId) : null;
  const parents = s.parents.map(byId).filter(Boolean);
  const children = S.st.solutions.filter((x) => x.parents.includes(s.id));
  const downstream = s.reach.filter((pid) => !s.eases.includes(pid));
  const kind = s.aside ? 'Set aside' : s.core ? 'A core idea for its brief' : s.combined ? `Combines ${s.parents.length} ideas` : s.kind === 'cross' ? 'A cross of two ideas' : s.parents.length === 1 ? 'A branch of another idea' : s.kind === 'yours' ? 'Your own idea' : 'Written by the AI';
  const probList = (ids, eased) => h('ul', {}, [...ids].sort((a, b) => num(a) - num(b)).map((pid) =>
    h('li', {}, h('span', { class: `chip ${eased ? 'eased' : ''}` }, num(pid)), h('span', {}, problem(pid)?.title ?? ''))));
  const ideaList = (xs) => h('ul', {}, xs.map((x) => h('li', {}, h('button', { class: 'idea-link', onclick: pick(x.id) }, x.title), h('small', { class: 'muted' }, `lev ${x.leverage ?? '–'}`))));
  const others = live().filter((x) => x.id !== s.id).sort((a, b) => lev(b) - lev(a));
  const crossSel = h('select', { 'aria-label': 'Idea to cross with' }, h('option', { value: '' }, 'Cross with…'),
    others.map((x) => h('option', { value: x.id }, `${short(x.title, 60)} (lev ${x.leverage ?? '–'})`)));
  const crossBtn = h('button', { class: 'btn', onclick: () => {
    const b = Number(crossSel.value);
    if (!b) return toast('Pick the idea to cross it with first.');
    quiet(run('Crossing the two ideas… (about a minute)', () => api('POST', `/api/networks/${S.id}/cross`, { a: s.id, b })));
  } }, 'Cross');
  clear(box, tabs,
    h('div', { class: 'idea-head' },
      h('div', {}, ideaTitle(s), h('div', { class: 'small muted' }, [kind, fromBrief ? `for brief: ${briefLabel(fromBrief)}` : '', isBridge(s) ? '⇄ bridge' : ''].filter(Boolean).join(' · '))),
      h('div', { class: 'lev', title: 'Leverage: reach × quality, 0–100' }, h('b', {}, s.leverage ?? '–'), h('small', {}, 'leverage'))),
    droppedNote(s),
    h('p', { class: 'idea-pitch', 'data-speak': `${s.title}. ${s.pitch}` }, s.pitch),
    newFacts(s).length ? h('div', { class: 'flag warn' },
      h('b', {}, `⚠ ${newFacts(s).length} fact${newFacts(s).length > 1 ? 's were' : ' was'} added since the jury judged this:`),
      h('ul', {}, newFacts(s).map((f) => h('li', {}, f.text))),
      h('button', { class: 'btn small primary', onclick: () => rejudge([s.id]) }, 'Judge again with these')) : null,
    sameGroupOf(s.id) ? ((g) => h('div', { class: 'flag', style: { borderColor: sameColour(g) } },
      h('b', { style: { color: sameColour(g) } }, `⧉ Same idea · ${sameLetter(g)}: written ${g.ids.length} times.`),
      g.why ? h('p', { class: 'small' }, g.why) : null,
      h('ul', {}, g.members.filter((x) => x.id !== s.id).map((x) => h('li', {}, h('button', { class: 'idea-link', onclick: () => { S.selSolution = x.id; render(); } }, x.title), h('small', { class: 'muted' }, ` · for ${briefName(x.briefId)} · lev ${x.leverage ?? '–'}`)))),
      h('div', { class: 'row' },
        h('button', { class: 'btn small primary', disabled: g.ids.length > MAX_COMBINE, title: 'One idea that serves all their briefs; the originals are set aside', onclick: () => combineIds(g.ids) }, 'Combine into one'),
        h('button', { class: 'btn small', title: 'Keep this one and set the others aside', onclick: () => keepOnly(g, s.id) }, 'Keep only this'),
        h('button', { class: 'btn small', title: 'Remove the ⧉ mark: they stay as separate ideas', onclick: () => notSame(g) }, 'Not the same'))))(sameGroupOf(s.id)) : null,
    // Issue 28: an idea with a board is worked on there, so only Open its board and Set aside stay.
    ((board) => h('div', { class: 'row' },
      developButton(s),
      board ? null : h('button', { class: 'btn', title: 'Three variations that grow out of this idea', onclick: () => quiet(run('Branching: three variations… (about a minute)', () => api('POST', `/api/solutions/${s.id}/branch`))) }, 'Branch ×3'),
      needsJudge(s) ? h('button', { class: 'btn', onclick: () => quiet(run('Judging…', () => api('POST', `/api/solutions/${s.id}/judge`))) }, 'Judge it') : null,
      h('button', { class: 'btn', title: s.aside ? 'Put it back in the list and on the map' : 'Keep it, but take it off the map and out of Evolve', onclick: () => setAside(s.id, !s.aside) }, s.aside ? 'Bring back' : 'Set aside'),
      board ? null : h('button', { class: 'btn ghost danger-text', onclick: () => { if (confirm(`Delete “${s.title}”?`)) quiet(run('Deleting…', () => api('DELETE', `/api/solutions/${s.id}`)).then(() => { S.selSolution = null; render(); })); } }, 'Delete')))(hasBoard(s)),
    // Issue 26: say what each button does on the page, not only on hover.
    earlierTalk(s.id, ' in ② Ideas'),
    h('details', { class: 'btn-help' }, h('summary', { class: 'small' }, 'What do these do?'),
      hasBoard(s)
        ? h('ul', { class: 'small' },
          h('li', {}, h('b', {}, 'Open its board: '), 'this idea is being worked on in ③ Develop. Discuss it, hone it into its strongest version and plan it there.'),
          h('li', {}, h('b', {}, 'Set aside: '), 'off the map and the lists, but kept. “Set aside” at the foot of the Ideas column brings it back.'),
          h('li', {}, h('b', {}, 'Cross with: '), 'fuses this idea with another you pick, into a new one.'),
          h('li', {}, 'To delete the idea, remove its board first (on the board).'))
        : h('ul', { class: 'small' },
          h('li', {}, h('b', {}, 'Develop on its own board: '), 'takes this one idea to ③ Develop. Its board starts by asking you questions about the idea (that is where you discuss it), then hones it into its strongest version and plans it. Afterwards the button says Open its board.'),
          h('li', {}, h('b', {}, 'Branch ×3: '), 'three new variations of this idea (sharper, borrowed from another field, a bold leap), added to the list. About a minute.'),
          needsJudge(s) ? h('li', {}, h('b', {}, 'Judge it: '), 'the jury has not scored it yet and background judging is off, so this scores it now.') : null,
          h('li', {}, h('b', {}, 'Set aside: '), 'off the map and the lists, but kept. “Set aside” at the foot of the Ideas column brings it back. Delete removes it for good.'),
          h('li', {}, h('b', {}, 'Cross with: '), 'fuses this idea with another you pick, into a new one.'))),
    s.pieceOf != null && byId(s.pieceOf) ? h('p', { class: 'small' }, `${ROLE_NAMES[roleOf(s)]}: goes with `, h('button', { class: 'idea-link', onclick: pick(s.pieceOf) }, byId(s.pieceOf).title), ' (chosen in Sort ideas).') : null,
    piecesOf(s.id).length ? h('div', { class: 'small' }, h('b', {}, 'Goes with: '), piecesOf(s.id).map((x, i) => [i ? '; ' : '', h('button', { class: 'idea-link', onclick: pick(x.id) }, x.title), ` (${ROLE_NAMES[roleOf(x)].toLowerCase()})`])) : null,
    h('div', { class: 'idea-cross' }, crossSel, crossBtn),
    s.quality != null
      ? h('div', { class: 'idea-sec' }, h('h4', {}, `The jury: quality ${s.quality}/15`),
        h('div', { class: 'scores' },
          h('div', {}, h('b', {}, s.originality), h('small', {}, 'originality')),
          h('div', {}, h('b', {}, s.feasibility), h('small', {}, 'feasibility')),
          h('div', {}, h('b', {}, s.impact), h('small', {}, 'impact'))),
        s.reason ? h('p', { class: 'reason small', style: { marginTop: '8px' }, 'data-speak': '' }, s.reason) : null)
      : h('p', { class: 'muted small' }, 'Not judged yet.'),
    h('div', { class: 'idea-sec' }, h('h4', {}, `Eases directly (${s.eases.length})`), s.eases.length ? probList(s.eases, true) : h('p', { class: 'small muted' }, 'The jury did not credit it with easing any problem.')),
    downstream.length ? h('div', { class: 'idea-sec' }, h('h4', {}, `Reaches further down the chain (${downstream.length})`), probList(downstream, false)) : null,
    h('p', { class: 'small muted' }, `Reaches ${s.reach.length} of ${S.st.problems.length} problems.`),
    parents.length ? h('div', { class: 'idea-sec' }, h('h4', {}, 'Grew out of'), ideaList(parents)) : null,
    children.length ? h('div', { class: 'idea-sec' }, h('h4', {}, `Grown from it (${children.length})`), ideaList(children)) : null,
  );
}

// ---------------------------------------------------------------- issue 26: sort ideas

const ROLE_NAMES = { main: 'Main offer', funding: 'Paying for it', people: 'Finding people', learning: 'How they learn', other: 'Other' };
const roleOf = (s) => (ROLE_NAMES[s.role] ? s.role : 'main');
const isMain = (s) => roleOf(s) === 'main';
/** Kept main offers in the user's order (rank), then by leverage. The first is the lead. */
const shortlistNow = () => live().filter((s) => s.pick === 'keep' && isMain(s) && s.pieceOf == null)
  .sort((a, b) => (a.rank || 1e9) - (b.rank || 1e9) || lev(b) - lev(a));
const piecesOf = (id) => live().filter((s) => s.pieceOf === id);

/** At the top of All ideas: the way into sorting, and where it has got to. */
function sortBar() {
  if (live().length < 4) return null;
  const list = shortlistNow();
  const lead = list[0];
  return h('div', { class: 'sortbar' },
    h('div', { class: 'row space', style: { margin: 0 } },
      h('b', { class: 'small' }, '▤ Sort ideas'),
      h('button', { class: 'btn small primary', onclick: () => sortWindow() }, S.st.themes.length ? 'Open' : 'Start')),
    h('p', { class: 'small muted', style: { margin: '4px 0 0' } }, lead
      ? `Shortlist: ${list.length}. Lead: “${short(lead.title, 60)}”${piecesOf(lead.id).length ? `, with ${piecesOf(lead.id).length} piece${piecesOf(lead.id).length > 1 ? 's' : ''}` : ''}.`
      : 'Group the ideas into themes, keep the best of each, put them in order, then choose the pieces that go with the lead.'));
}

/**
 * The Sort ideas window: (1) themes, suggested by the AI and corrected by you; (2) Keep / Maybe /
 * Set aside within each theme; (3) the shortlist in order; (4) the pieces that go with one idea.
 */
function sortWindow() {
  const dlg = h('dialog', { class: 'nw-dlg sort-dlg' });
  const body = h('div', {});
  let proposal = null; // themes from the AI, not saved yet
  const ticked = new Set(); // ideas ticked to combine
  let working = false;
  const byId = (id) => S.st.solutions.find((x) => x.id === id);

  const call = async (label, fn) => {
    if (working) return;
    working = true; draw(label);
    try {
      const st = await fn();
      if (st?.network) { setState(st); render(); }
      return st;
    } catch (e) {
      toast(e.message || String(e), 'error', 9000);
    } finally { working = false; draw(); }
  };
  const sortIdea = (id, f) => call('', () => api('PATCH', `/api/solutions/${id}/sort`, f));
  const setPick = (s, pick) => (pick === 'aside'
    ? call('', () => api('POST', `/api/solutions/${s.id}/aside`, { aside: true }))
    : sortIdea(s.id, { pick: s.pick === pick ? '' : pick }));
  const suggest = () => call('Sorting the ideas into themes… (about a minute)', async () => {
    const r = await api('POST', `/api/networks/${S.id}/themes/suggest`);
    proposal = r.themes;
  });

  // ---- step 1: the AI's themes, to correct before saving
  function proposalView() {
    const themeSel = (idea, ti) => h('select', { 'aria-label': 'Theme', onchange: (e) => {
      const to = Number(e.target.value);
      proposal[ti].ideas = proposal[ti].ideas.filter((x) => x !== idea);
      proposal[to].ideas.push(idea);
      draw();
    } }, proposal.map((t, k) => h('option', { value: k, selected: k === ti || undefined }, short(t.name, 40))));
    const roleSel = (idea) => h('select', { 'aria-label': 'Role', onchange: (e) => { idea.role = e.target.value; } },
      Object.entries(ROLE_NAMES).map(([k, v]) => h('option', { value: k, selected: k === idea.role || undefined }, v)));
    return [
      h('p', { class: 'small' }, 'The AI’s suggestion. Rename a theme, move an idea to another theme, or change its role. Nothing is saved until you press Save themes.'),
      h('div', { class: 'sortgrid' }, proposal.map((t, ti) => h('div', { class: 'sortbox' },
        h('input', { value: t.name, 'aria-label': 'Theme name', class: 'rl-name', oninput: (e) => { t.name = e.target.value; } }),
        h('p', { class: 'small muted' }, t.approach),
        t.ideas.length ? t.ideas.map((idea) => h('div', { class: 'sortrow' },
          h('div', { class: 'grow' },
            h('div', { class: 'sorttitle' }, byId(idea.id)?.title ?? '?'),
            h('div', { class: 'sortmeta' }, h('span', { class: 'small muted' }, `lev ${byId(idea.id)?.leverage ?? '–'}`),
              h('span', { class: 'picks' }, roleSel(idea), themeSel(idea, ti)))))) : h('p', { class: 'small muted' }, 'Empty: it will be dropped.')))),
      h('div', { class: 'row space' },
        h('button', { class: 'btn', onclick: () => { proposal = null; draw(); } }, 'Cancel'),
        h('button', { class: 'btn primary', disabled: working, onclick: () => call('Saving the themes…', async () => {
          const st = await api('PUT', `/api/networks/${S.id}/themes`, { themes: proposal.filter((t) => t.ideas.length) });
          proposal = null;
          return st;
        }) }, 'Save themes')),
    ];
  }

  // ---- step 2: within each theme, keep the best
  function ideaRow(s) {
    const main = s.pieceOf != null ? byId(s.pieceOf) : null;
    const pickBtn = (pick, label, title) => h('button', { class: `btn small pick ${s.pick === pick ? 'on' : ''}`, disabled: working, title, onclick: () => setPick(s, pick) }, label);
    return h('div', { class: `sortrow ${s.pick ? `p-${s.pick}` : ''}` },
      h('input', { type: 'checkbox', 'aria-label': 'Tick to combine', checked: ticked.has(s.id) || undefined, onchange: (e) => { e.target.checked ? ticked.add(s.id) : ticked.delete(s.id); draw(); } }),
      h('div', { class: 'grow' },
        h('details', {},
          h('summary', {}, h('span', { class: 'sorttitle' }, s.title)),
          h('p', { class: 'small', style: { whiteSpace: 'pre-wrap' } }, s.pitch),
          h('div', { class: 'row' },
            h('label', { class: 'small' }, 'Role ', h('select', { onchange: (e) => sortIdea(s.id, { role: e.target.value }) },
              Object.entries(ROLE_NAMES).map(([k, v]) => h('option', { value: k, selected: k === roleOf(s) || undefined }, v)))),
            S.st.themes.length > 1 ? h('label', { class: 'small' }, 'Theme ', h('select', { onchange: (e) => sortIdea(s.id, { themeId: Number(e.target.value) || null }) },
              h('option', { value: '' }, 'none'), S.st.themes.map((t) => h('option', { value: t.id, selected: t.id === s.themeId || undefined }, short(t.name, 40))))) : null)),
        h('div', { class: 'sortmeta' },
          h('span', { class: 'small muted' }, `${ROLE_NAMES[roleOf(s)]} · lev ${s.leverage ?? '–'}${s.pick === 'keep' ? ' · kept' : s.pick === 'maybe' ? ' · maybe' : ''}${main ? ` · goes with “${short(main.title, 40)}”` : ''}`),
          h('span', { class: 'picks' },
            pickBtn('keep', 'Keep', 'Take it forward'),
            pickBtn('maybe', 'Maybe', 'Not sure yet'),
            h('button', { class: 'btn small pick', disabled: working, title: 'Off the map and the lists; “Set aside” at the foot of the Ideas column brings it back', onclick: () => setPick(s, 'aside') }, 'Set aside')))));
  }
  function themeBox(name, approach, ideas) {
    const inBox = ideas.filter((s) => ticked.has(s.id)).map((s) => s.id);
    return h('div', { class: 'sortbox' },
      h('div', { class: 'row space', style: { margin: 0 } }, h('b', {}, name), h('small', { class: 'muted' }, `${ideas.length} idea${ideas.length === 1 ? '' : 's'}`)),
      approach ? h('p', { class: 'small muted', style: { margin: '2px 0 6px' } }, approach) : null,
      ideas.map(ideaRow),
      inBox.length >= 2 ? h('div', { class: 'row' },
        h('button', { class: 'btn small primary', disabled: working || inBox.length > MAX_COMBINE, title: 'One idea from the ticked ones; they are set aside. Only for near-copies: combining rivals loses focus.',
          onclick: () => call(`Combining ${inBox.length} ideas into one… (about a minute)`, async () => {
            const st = await api('POST', `/api/networks/${S.id}/combine`, { ids: inBox, aside: true });
            for (const id of inBox) ticked.delete(id);
            noteDropped(st);
            return st;
          }) }, `Combine the ${inBox.length} ticked`)) : null);
  }
  function themesView() {
    const ideas = live().sort((a, b) => lev(b) - lev(a));
    const known = new Set(S.st.themes.map((t) => t.id));
    const loose = ideas.filter((s) => !known.has(s.themeId));
    return [
      h('h3', {}, '1. Keep the best of each theme'),
      h('p', { class: 'small muted' }, 'Ideas in a theme are rivals: usually you keep one. Click a title to read it. Tick near-copies to combine them. Set aside takes an idea off the map; it can be brought back.'),
      h('div', { class: 'sortgrid' },
        S.st.themes.map((t) => { const xs = ideas.filter((s) => s.themeId === t.id); return xs.length ? themeBox(t.name, t.approach, xs) : null; }),
        loose.length ? themeBox('Not sorted yet', 'Ideas written since the themes were made, or moved out of them.', loose) : null),
    ];
  }

  // ---- step 3: the shortlist in order
  function shortlistView() {
    const list = shortlistNow();
    const move = (i, d) => call('', () => {
      const ids = list.map((s) => s.id);
      [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
      return api('POST', `/api/networks/${S.id}/shortlist`, { ids });
    });
    return [
      h('h3', {}, '2. Your shortlist'),
      list.length ? h('ol', { class: 'shortlist' }, list.map((s, i) => h('li', {},
        h('span', { class: 'grow' }, i === 0 ? h('b', {}, 'Lead: ') : null, s.title, h('span', { class: 'small muted' }, ` · lev ${s.leverage ?? '–'}`)),
        h('button', { class: 'btn small', disabled: working || i === 0, 'aria-label': 'Move up', onclick: () => move(i, -1) }, '↑'),
        h('button', { class: 'btn small', disabled: working || i === list.length - 1, 'aria-label': 'Move down', onclick: () => move(i, 1) }, '↓'))))
        : h('p', { class: 'small muted' }, 'Press Keep on the main offers you want to take forward. They are listed here, and you put them in order. The first is the lead.'),
    ];
  }

  // ---- step 4: the pieces that go with one idea of the shortlist
  function piecesView() {
    const list = shortlistNow();
    if (!list.length) return null;
    if (!list.some((s) => s.id === S.sortFor)) S.sortFor = list[0].id;
    const main = byId(S.sortFor);
    const pieces = live().filter((s) => !isMain(s)).sort((a, b) => (b.pick === 'keep') - (a.pick === 'keep') || lev(b) - lev(a));
    const byRole = Object.keys(ROLE_NAMES).filter((r) => r !== 'main').map((r) => [r, pieces.filter((s) => roleOf(s) === r)]).filter(([, xs]) => xs.length);
    return [
      h('h3', {}, '3. Pieces that go with it'),
      h('div', { class: 'row' }, h('span', { class: 'small' }, 'Pieces for'),
        h('select', { onchange: (e) => { S.sortFor = Number(e.target.value); draw(); } }, list.map((s, i) => h('option', { value: s.id, selected: s.id === main.id || undefined }, `${i === 0 ? 'Lead: ' : ''}${short(s.title, 70)}`)))),
      h('p', { class: 'small muted' }, 'Tick the funding, outreach and training ideas that belong with it. They go with it to its board in ③ Develop, so every version there has to fit with them.'),
      byRole.length ? h('div', { class: 'sortgrid' }, byRole.map(([r, xs]) => h('div', { class: 'sortbox' }, h('b', {}, ROLE_NAMES[r]),
        xs.map((s) => {
          const other = s.pieceOf != null && s.pieceOf !== main.id ? byId(s.pieceOf) : null;
          return h('label', { class: 'piece' },
            h('input', { type: 'checkbox', disabled: working, checked: s.pieceOf === main.id || undefined, onchange: (e) => sortIdea(s.id, { pieceOf: e.target.checked ? main.id : null }) }),
            h('span', {}, s.title, h('span', { class: 'small muted' }, `${s.pick === 'keep' ? ' · kept' : ''} · lev ${s.leverage ?? '–'}${other ? ` · now with “${short(other.title, 30)}”` : ''}`)));
        }))))
        : h('p', { class: 'small muted' }, 'No supporting ideas yet. Give an idea a role other than Main offer (click its title above) to make it a piece.'),
      h('div', { class: 'row' }, ((b) => b
        ? h('button', { class: 'btn primary', onclick: () => { dlg.close(); S.selBoard = b.id; setStage('develop'); } }, 'Open its board in ③ Develop')
        : h('button', { class: 'btn primary', disabled: working, onclick: () => { working = true; draw('Starting a board for this idea…'); startBoard(main.id, () => dlg.close()).finally(() => { working = false; if (dlg.open) draw(); }); } }, 'Develop it on its own board'))(S.st.boards.find((x) => x.solutionId === main.id))),
    ];
  }

  function draw(label = '') {
    const sorted = S.st.themes.length > 0;
    clear(body,
      h('div', { class: 'row space' }, h('h2', { style: { margin: 0 } }, `Sort ideas (${live().length} in play)`),
        h('span', { class: 'row', style: { margin: 0 } },
          label ? h('span', { class: 'small sortbusy' }, label) : null,
          sorted && !proposal ? h('button', { class: 'btn small', disabled: working, title: 'Ask the AI to sort every idea in play again (your picks and pieces stay)', onclick: suggest }, 'Sort into themes again') : null,
          h('button', { class: 'btn small', onclick: () => dlg.close() }, 'Close'))),
      proposal ? proposalView()
        : !sorted ? [
          h('p', {}, 'The AI groups the ideas in play into a few themes: families of ideas that take the same approach, so you can see the rivals side by side. It also marks each idea as a main offer or a supporting piece (paying for it, finding people, how they learn).'),
          h('p', { class: 'small muted' }, 'You correct its suggestion before anything is saved. Nothing is combined or set aside by itself.'),
          h('button', { class: 'btn primary', disabled: working, onclick: suggest }, 'Sort into themes')]
          : [themesView(), shortlistView(), piecesView()]);
  }
  draw();
  dlg.append(body);
  dlg.addEventListener('close', () => { dlg.remove(); render(); fit(); });
  document.body.append(dlg);
  dlg.showModal();
}

// ---------------------------------------------------------------- glue

function setTab(tab) {
  if (S.stage === 'ideas') setStage('problems');
  S.tab = tab;
  for (const t of ['discuss', 'questions', 'brief', 'solutions']) {
    $(`#tab-${t}`).setAttribute('aria-selected', tab === t);
    $(`#pane-${t}`).hidden = tab !== t;
  }
}
for (const t of ['discuss', 'questions', 'brief', 'solutions']) $(`#tab-${t}`).addEventListener('click', () => { setTab(t); render(); });

// ---------------------------------------------------------------- questions (research hand-off)

async function copy(text, what) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied. Paste it into ${what.includes('Sheets') ? 'Gemini in your spreadsheet' : what.includes('planning') ? 'Claude or Gemini' : 'Gemini'}.`, 'good');
  } catch {
    // No clipboard access: show it so it can be copied by hand.
    const ta = h('textarea', { rows: 12, readonly: true, style: { width: '100%' } }, text);
    const dlg = h('dialog', { class: 'nw-dlg' }, h('h2', {}, what), h('p', { class: 'small muted' }, 'Select all and copy:'), ta,
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => dlg.close() }, 'Close')));
    document.body.append(dlg);
    dlg.showModal();
    ta.select();
    dlg.addEventListener('close', () => dlg.remove());
  }
}

async function copyPrompt(q, mode) {
  const st = await quiet(run('Writing the prompt…', () => api('POST', `/api/questions/${q.id}/prompt`, { mode })));
  if (st?.prompt) copy(st.prompt, mode === 'sheets' ? 'Sheets prompt' : 'Research prompt');
}

/**
 * Review what was read from results or a document before anything is saved.
 * key: "q<id>" for a question, "d<id>" for a document. Each fact can be moved to
 * another problem (or the whole situation); new problems and questions are opt-in.
 */
function proposalView(key, acceptUrl, rerender, onDone) {
  const p = S.proposals.get(key);
  const answer = h('textarea', { rows: 2, 'aria-label': 'Answer or summary' }, p.answer);
  const problemSelect = (pid) => {
    const sel = h('select', { class: 'small', 'aria-label': 'Which problem this fact is about' },
      h('option', { value: '' }, 'Whole situation'),
      S.st.problems.map((x, i) => h('option', { value: x.id }, `${i + 1}. ${short(x.title, 30)}`)));
    sel.value = pid ? String(pid) : '';
    return sel;
  };
  // Facts arrive ticked, except low confidence and sources the search did not return; new problems and questions are opt-in.
  const factRows = p.facts.map((f) => ({ f, box: h('input', { type: 'checkbox', checked: f.confidence !== 'low' && !f.unconfirmed && !f.similar }), sel: problemSelect(f.problemId) }));
  const probBoxes = (p.problems ?? []).map((x) => ({ x, box: h('input', { type: 'checkbox', checked: false }) }));
  // Unticked: research replies raise new questions every time, and adding them all made the list endless.
  const qBoxes = (p.questions ?? []).map((t) => ({ t, box: h('input', { type: 'checkbox', checked: false }) }));
  const fromQ = key.startsWith('q') ? S.st.questions.find((q) => q.id === Number(key.slice(1))) : null;
  const gemini = p.via === 'gemini';
  const geminiNote = () => [
    'Researched by Gemini with Google Search', p.seconds ? ` in ${p.seconds} s` : '',
    p.sites?.length ? ` · sites it used: ${p.sites.slice(0, 8).join(', ')}${p.sites.length > 8 ? '…' : ''}` : '',
    '. Facts whose source the search did not return are flagged and left unticked.',
    p.repeats ? ` ${p.repeats} fact(s) you already have were left out.` : '',
  ].join('');
  return h('div', { class: 'proposal' },
    h('div', { class: 'small muted' }, gemini ? geminiNote() : (p.via === 'format' ? 'Read from the RESULTS block.' : 'Read by the local AI. Check each fact against the original before keeping it.') + (p.repeats ? ` ${p.repeats} fact(s) you already have were left out.` : '') + (p.facts.some((f) => f.similar) ? ' Facts marked ≈ are close to one you have, so they start unticked.' : '')),
    h('h4', {}, key.startsWith('d') ? 'Summary' : 'Answer'), answer,
    h('h4', {}, `Facts (${p.facts.length}) · tick the ones to keep, and check which problem each is about`),
    factRows.length ? factRows.map(({ f, box, sel }) => h('label', {}, box, h('span', {}, f.text,
      h('small', {}, [f.source || 'no source given', f.confidence ? `confidence ${f.confidence}` : '', f.sites?.length ? `found on ${f.sites.join(', ')}` : ''].filter(Boolean).join(' · ')),
      f.unconfirmed ? h('small', { class: 'flagged' }, `⚠ ${f.unconfirmed}`) : null,
      f.similar ? h('small', { class: 'flagged' }, `≈ Similar to a fact you have: ${short(f.similar, 220)}`) : null, sel)))
      : h('div', { class: 'small muted' }, 'No facts found.'),
    probBoxes.length ? [h('h4', {}, 'Problems it reveals · tick to add to the map'), probBoxes.map(({ x, box }) => h('label', {}, box, h('span', {}, x.title, x.detail ? h('small', {}, x.detail) : null)))] : null,
    qBoxes.length ? [h('h4', {}, 'New questions · tick the ones worth researching'), qBoxes.map(({ t, box }) => h('label', {}, box, h('span', {}, t)))] : null,
    h('div', { class: 'row' },
      h('button', { class: 'btn primary', onclick: async () => {
        const body = {
          answer: answer.value,
          facts: factRows.filter((r) => r.box.checked).map((r) => ({ ...r.f, problemId: Number(r.sel.value) || null })),
          problems: probBoxes.filter((r) => r.box.checked).map((r) => r.x),
          questions: qBoxes.filter((r) => r.box.checked).map((r) => r.t),
          ...(p.docTitle ? { title: p.docTitle } : {}), // pasted notes: the document is created on save
        };
        const st = await quiet(run('Saving…', () => api('POST', acceptUrl, body)));
        if (st) {
          S.proposals.delete(key);
          S.pasteOpen.delete(key);
          const extra = body.problems.length ? ` and ${body.problems.length} new problem(s); map the links again to place them` : '';
          render();
          onDone?.(true); // close a window first, so the message shows on the page
          toast(`Saved ${body.facts.length} fact(s)${extra}. New ideas and judgements will use them.`, 'good', 8000);
        }
      } }, 'Save ticked'),
      h('button', { class: 'btn', onclick: () => {
        S.proposals.delete(key);
        if (gemini && fromQ) {
          Object.assign(fromQ, { autoStatus: '', autoResult: null }); // or the redraw would bring it straight back
          api('POST', `/api/questions/${fromQ.id}/dismiss`).then(setState).catch(() => {});
        }
        if (onDone) onDone(false); else rerender();
      } }, 'Discard')),
  );
}

/** The paste box under a question or document, and the review once read. */
function pasteArea(key, resultsUrl, acceptUrl) {
  if (S.proposals.has(key)) return proposalView(key, acceptUrl, renderQuestions);
  if (!S.pasteOpen.has(key)) return null;
  const paste = h('textarea', { rows: 4, placeholder: 'Paste the whole reply from Gemini, or just its RESULTS block' });
  return [paste, h('div', { class: 'row' }, h('button', { class: 'btn small primary', onclick: async () => {
    const text = paste.value.trim();
    if (!text) return toast('Paste the results first');
    const r = await quiet(run('Reading the results…', () => api('POST', resultsUrl, { text })));
    if (r?.proposal) { S.proposals.set(key, { ...r.proposal, via: r.via }); renderQuestions(); }
  } }, 'Read results'))];
}
const pasteToggle = (key) => h('button', { class: 'btn small', onclick: () => { S.pasteOpen.has(key) ? S.pasteOpen.delete(key) : S.pasteOpen.add(key); renderQuestions(); } },
  S.pasteOpen.has(key) ? 'Hide paste box' : 'Paste results from Gemini');

function questionCard(q) {
  const key = `q${q.id}`;
  const p = q.problemId ? problem(q.problemId) : null;
  const primary = q.kind === 'data' ? 'sheets' : 'research';
  const btn = (mode, cls) => h('button', { class: `btn small ${cls}`, onclick: () => copyPrompt(q, mode) },
    mode === 'sheets' ? 'Copy Sheets prompt' : 'Copy research prompt');
  const nFacts = S.st.facts.filter((f) => f.questionId === q.id).length;
  const busy = q.autoStatus === 'queued' || q.autoStatus === 'running';
  if (q.autoStatus === 'done' && q.autoResult && !S.proposals.has(key)) S.proposals.set(key, q.autoResult);
  const canNow = q.kind === 'research' && q.status !== 'answered' && !busy && !S.proposals.has(key);
  return h('div', { class: `q ${q.status}` },
    h('div', { class: 'qt' }, q.text),
    h('div', { class: 'qmeta' },
      h('span', { class: `tag ${q.status}` }, q.status === 'researching' ? 'being researched' : q.status),
      h('span', { class: 'tag' }, q.kind === 'data' ? 'data · Sheets' : 'research'),
      p ? h('span', { class: 'rid', style: { cursor: 'pointer' }, onclick: () => selectProblem(p.id) }, `problem ${num(p.id)}: ${short(p.title, 40)}`) : 'whole situation'),
    q.why ? h('div', { class: 'why' }, q.why) : null,
    q.answer ? h('div', { class: 'ans' }, q.answer, nFacts ? h('div', { class: 'small muted' }, `${nFacts} fact(s) saved`) : null) : null,
    busy ? h('div', { class: 'researching small' }, h('span', { class: 'spin' }), q.autoStatus === 'queued' ? ' Waiting its turn for Gemini…' : ' Gemini is researching this with Google Search… (usually under a minute)') : null,
    q.autoStatus === 'failed' ? h('div', { class: 'flag warn small' }, q.autoError,
      h('button', { class: 'btn small ghost', title: 'Hide this message', onclick: () => api('POST', `/api/questions/${q.id}/dismiss`).then(setState).catch(() => {}) }, '×')) : null,
    h('div', { class: 'row' },
      canNow ? h('button', { class: 'btn small primary', title: 'Gemini researches it with Google Search in the background; carry on meanwhile', onclick: () => researchNow(q.id) }, q.autoStatus === 'failed' ? 'Try again' : 'Research now') : null,
      btn(primary, canNow ? '' : 'primary'), btn(primary === 'sheets' ? 'research' : 'sheets', ''), pasteToggle(key),
      q.status !== 'answered' ? h('button', { class: 'btn small ghost', title: 'Take it off the waiting list without answering it', onclick: () => api('POST', `/api/questions/${q.id}/skip`).then(setState).catch((e) => toast(e.message, 'error')) }, 'Not worth researching') : null,
      h('button', { class: 'btn small ghost', title: 'Delete question', onclick: () => { if (confirm('Delete this question?')) quiet(run('Deleting…', () => api('DELETE', `/api/questions/${q.id}`))); } }, '×'),
    ),
    pasteArea(key, `/api/questions/${q.id}/results`, `/api/questions/${q.id}/accept`),
  );
}

function documentCard(d) {
  const nFacts = S.st.facts.filter((f) => f.documentId === d.id).length;
  const forThis = S.selProblem ? S.st.facts.filter((f) => f.documentId === d.id && f.problemId === S.selProblem).length : null;
  const read = d.status === 'read';
  return h('div', { class: `q ${read ? 'answered' : ''}` },
    h('div', { class: 'row space', style: { margin: 0 } },
      h('div', { class: 'qt' }, d.title),
      h('button', { class: 'btn small ghost', title: 'Remove document (its facts stay)', onclick: () => { if (confirm(`Remove “${d.title}”? Facts already kept from it stay.`)) quiet(run('Removing…', () => api('DELETE', `/api/documents/${d.id}`))); } }, '×')),
    h('div', { class: 'qmeta' },
      h('span', { class: `tag ${read ? 'answered' : 'researching'}` }, read ? `${nFacts} fact(s) kept` : 'waiting for Gemini’s reply'),
      forThis != null && read ? h('span', { class: 'tag' }, `${forThis} on problem ${num(S.selProblem)}`) : null,
      d.about || ''),
    d.summary ? h('div', { class: 'ans' }, d.summary) : null,
    read ? null : h('div', { class: 'row' }, h('button', { class: 'btn small primary', onclick: () => documentWindow(d) }, 'Paste Gemini’s reply')),
  );
}

/**
 * One window for adding a document, top to bottom: name it, copy the prompt for
 * Gemini (for PDFs), paste the reply or the text itself, check what was found.
 * Started from a document waiting for Gemini's reply, it opens at the paste step.
 */
function documentWindow(existing = null) {
  let doc = existing; // created when the prompt is first copied
  const dlg = h('dialog', { class: 'nw-dlg doc-dlg' });
  const name = h('input', { value: existing?.title ?? '', placeholder: 'e.g. Town Hall specification, or Email from the Trust, 3 Nov', 'aria-label': 'Document name', style: { width: '100%' }, disabled: !!existing });
  const text = h('textarea', { rows: 9, placeholder: 'Paste Gemini’s whole reply here, or the text of the document itself', 'aria-label': 'Gemini’s reply or the document text', style: { width: '100%' } });
  const busy = h('div', { class: 'voice-status thinking', hidden: true });
  const body = h('div');
  const titleOf = () => name.value.trim() || `Document ${new Date().toISOString().slice(0, 10)}`;
  const working = (label) => { busy.hidden = !label; busy.textContent = label || ''; };

  async function ensureDoc() {
    if (doc) return doc;
    const title = titleOf();
    const st = await quiet(run('Adding…', () => api('POST', `/api/networks/${S.id}/documents`, { title })));
    doc = st?.documents?.filter((d) => d.title === title).at(-1) ?? null;
    if (doc) name.disabled = true;
    return doc;
  }
  async function copyPrompt() {
    const d = await ensureDoc();
    if (!d) return;
    const r = await quiet(run('Writing the prompt…', () => api('POST', `/api/documents/${d.id}/prompt`)));
    if (r?.prompt) copy(r.prompt, 'The prompt for Gemini');
  }
  async function readIt() {
    const t = text.value.trim();
    if (!t) return toast('Paste Gemini’s reply, or the text itself, first');
    working('Reading it… (the local model can take a minute)');
    try {
      let key, proposal, via;
      if (doc) {
        const r = await quiet(run('Reading it…', () => api('POST', `/api/documents/${doc.id}/results`, { text: t })));
        if (!r?.proposal) return;
        key = `d${doc.id}`; proposal = r.proposal; via = r.via;
      } else {
        // Issue 4: notes are not saved as a document until "Save ticked".
        const st = await quiet(run('Reading it… (the local model can take a minute)', () => api('POST', `/api/networks/${S.id}/notes`, { title: titleOf(), text: t })));
        if (!st?.proposal) return;
        key = 'dnew'; proposal = st.proposal; via = st.via;
      }
      S.proposals.set(key, { ...proposal, via });
      showReview(key);
    } finally { working(null); }
  }
  function showReview(key) {
    clear(body,
      h('h3', {}, '4. Check what it found'),
      h('p', { class: 'small muted' }, 'Untick anything wrong, and check which problem each fact is about. Nothing is kept until you save.'),
      proposalView(key, doc ? `/api/documents/${doc.id}/accept` : `/api/networks/${S.id}/notes/accept`, () => {}, () => dlg.close()));
  }
  const step = (n, title, ...rest) => h('section', { class: 'doc-step' }, h('h3', {}, `${n}. ${title}`), ...rest);
  clear(body,
    step(1, 'What is it?', name, h('p', { class: 'small muted' }, 'Optional. It is shown as the source of each fact.')),
    step(2, 'For a PDF or long document: ask Gemini to read it',
      h('p', { class: 'small muted' }, 'Copy the prompt, paste it into Gemini, and attach the document there. Skip this for an email or notes you can paste in below.'),
      h('button', { class: 'btn', type: 'button', onclick: copyPrompt }, existing ? 'Copy the prompt again' : 'Copy the prompt for Gemini')),
    step(3, 'Paste Gemini’s reply, or the text itself', text,
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: readIt }, 'Read it'))));
  dlg.append(
    h('div', { class: 'row space', style: { margin: '0 0 6px' } }, h('h2', { style: { margin: 0 } }, existing ? existing.title : 'Add a document'),
      h('button', { class: 'btn small ghost', type: 'button', 'aria-label': 'Close', onclick: () => dlg.close() }, '✕')),
    busy, body);
  dlg.addEventListener('close', () => { if (doc) S.proposals.delete(`d${doc.id}`); dlg.remove(); renderQuestions(); });
  document.body.append(dlg);
  dlg.showModal();
  (existing ? text : name).focus();
}


// ---- "Research now" (issue 20): Gemini runs in the background, so none of this goes through run(), which blocks the page.
async function researchNow(qid) {
  try {
    setState(await api('POST', `/api/questions/${qid}/research`));
    watchResearch();
  } catch (e) { toast(e.message || String(e), 'error', 12000); }
}
let researchTimer = null;
/** While anything is with Gemini, look every few seconds; redraw only when a run changes. */
/** Issue 24: while ideas are judged in the background, refresh the page when one is done. */
let backgroundTimer = null;
function watchBackground() {
  const busy = (b) => b && b.on && b.local && (b.left > 0 || b.running != null);
  if (backgroundTimer || !busy(S.st?.background)) return;
  backgroundTimer = setInterval(async () => {
    if (!S.st || !busy(S.st.background)) { clearInterval(backgroundTimer); backgroundTimer = null; return; }
    try {
      const b = await api('GET', `/api/networks/${S.id}/background`);
      const was = S.st.background;
      if (b.judged === was.judged && b.running === was.running && b.left === was.left && b.error === was.error) return;
      // Don't redraw under the user: not while busy, typing, or with a dialog open. The next tick tries again.
      const typing = ['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement?.tagName);
      if (S.working || typing || document.querySelector('dialog[open]')) return;
      setState(await api('GET', `/api/networks/${S.id}`));
    } catch { /* the next tick tries again */ }
  }, 15000);
}
function watchResearch() {
  if (researchTimer) return;
  const sig = () => S.st.questions.filter((q) => q.autoStatus).map((q) => `${q.id}:${q.autoStatus}`).join(',');
  researchTimer = setInterval(async () => {
    if (!S.st || !S.st.questions.some((q) => q.autoStatus === 'queued' || q.autoStatus === 'running')) { clearInterval(researchTimer); researchTimer = null; return; }
    try {
      const { runs } = await api('GET', `/api/networks/${S.id}/research`);
      const now = runs.map((r) => `${r.id}:${r.status}`).join(',');
      if (now !== sig() && !S.working) setState(await api('GET', `/api/networks/${S.id}`));
    } catch { /* the next tick tries again */ }
  }, 4000);
}
function researchBar() {
  const waiting = S.st.questions.filter((q) => q.kind === 'research' && q.status !== 'answered' && (q.autoStatus === '' || q.autoStatus === 'failed'));
  const going = S.st.questions.filter((q) => q.autoStatus === 'queued' || q.autoStatus === 'running').length;
  const bar = $('#nw-research-bar');
  clear(bar,
    waiting.length ? h('button', { class: 'btn small primary', title: 'Gemini researches them with Google Search, two at a time, in the background', onclick: async () => {
      try {
        const st = await api('POST', `/api/networks/${S.id}/research`);
        setState(st);
        toast(`Researching ${st.queued} question(s) with Gemini, two at a time. Carry on meanwhile.`, 'good', 7000);
        watchResearch();
      } catch (e) { toast(e.message || String(e), 'error', 12000); }
    } }, `Research all waiting questions (${waiting.length})`) : null,
    going ? h('span', { class: 'small muted' }, h('span', { class: 'spin' }), ` ${going} with Gemini now`) : null,
    !S.st.research?.available && waiting.length ? h('span', { class: 'small muted' }, 'Needs a free Gemini key: idea boards → Settings → Google Gemini.') : null);
  bar.hidden = !waiting.length && !going;
  const ready = S.st.questions.filter((q) => q.autoStatus === 'done').length;
  const badge = $('#nw-q-ready');
  badge.hidden = !ready;
  badge.textContent = ready ? `● ${ready} ready` : '';
  badge.title = ready ? 'Research results are back: open the Research tab to review them' : '';
  if (S.st.questions.some((q) => q.autoStatus === 'queued' || q.autoStatus === 'running')) watchResearch();
}

function renderQuestions() {
  researchBar();
  const pid = S.selProblem;
  focusBar($('#nw-q-filter'), 'Research');
  clear($('#nw-documents'), S.st.documents.length ? S.st.documents.map(documentCard) : h('p', { class: 'small muted' }, 'No documents yet.'));
  const all = S.st.questions;
  const open = all.filter((q) => q.status !== 'answered');
  $('#nw-q-count').textContent = open.length ? `(${open.length})` : '';
  const byStatus = (qs) => [
    ['Being researched', qs.filter((q) => q.status === 'researching')],
    ['Open', qs.filter((q) => q.status === 'open')],
    ['Answered', qs.filter((q) => q.status === 'answered')],
  ].filter(([, list]) => list.length).map(([name, list]) => [h('div', { class: 'qgroup' }, `${name} (${list.length})`), list.map(questionCard)]);
  if (!all.length) return clear($('#nw-questions'), h('p', { class: 'muted' }, 'No questions yet. They appear here as you discuss problems, or add one above.'));
  if (!pid) return clear($('#nw-questions'), byStatus(all));
  // One problem in focus: its questions, then those about the whole situation (folded); others are hidden.
  const mine = all.filter((q) => q.problemId === pid);
  const general = all.filter((q) => q.problemId == null);
  const hidden = all.length - mine.length - general.length;
  clear($('#nw-questions'),
    mine.length ? byStatus(mine) : h('p', { class: 'small muted' }, `No questions about problem ${num(pid)} yet. Discuss it, or add one above.`),
    general.length ? h('details', {}, h('summary', { class: 'qgroup', style: { cursor: 'pointer' } }, `About the whole situation (${general.length})`), byStatus(general)) : null,
    hidden ? h('p', { class: 'small muted' }, `${hidden} question(s) about other problems are hidden. Press “Show all” to see them.`) : null,
  );
}

$('#nw-doc-open').addEventListener('click', () => documentWindow());

$('#nw-add-question').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('#nw-new-question').value.trim();
  if (!text) return;
  const problemId = Number($('#nw-q-problem').value) || null;
  quiet(run('Adding…', () => api('POST', `/api/networks/${S.id}/questions`, { text, problemId, kind: $('#nw-q-kind').value }))
    .then((st) => { if (st) $('#nw-new-question').value = ''; }));
});

// ---------------------------------------------------------------- hand over

$('#nw-handover').addEventListener('click', async () => {
  const r = await quiet(run('Writing the project summary…', () => api('GET', `/api/networks/${S.id}/handover`)));
  if (!r) return;
  $('#nw-summary-text').textContent = r.summary;
  $('#nw-plan-prompt').value = r.planningPrompt;
  $('#nw-handover-title').textContent = r.title;
  $('#nw-summary-dl').href = `/api/networks/${S.id}/summary.md`;
  $('#nw-summary-dl').download = `${r.title.replace(/[^\w ()-]+/g, ' ').replace(/\s+/g, ' ').trim()}.md`;
  $('#nw-summary-copy').onclick = () => copy(r.summary, 'Project summary');
  $('#nw-plan-copy').onclick = () => copy(r.planningPrompt, 'The planning prompt');
  $('#nw-handover-dlg').showModal();
});
$('#nw-handover-close').addEventListener('click', () => $('#nw-handover-dlg').close());

function selectProblem(pid, discuss = false) {
  S.selProblem = pid;
  S.selGroup = null;
  S.selSolution = null;
  if (discuss) S.discussing = pid;
  if (discuss && S.tab !== 'discuss') setTab('discuss');
  render();
}

function render() {
  if (drawHeld()) return; // issue 39
  $('#nw-dev-count').textContent = devCount() ? `(${devCount()})` : '';
  $('#nw-problems-count').textContent = S.st.problems.length ? `(${S.st.problems.length})` : '';
  if (S.stage === 'develop') {
    renderDevelop();
    $('#nw-ideas-count').textContent = live().length ? `(${live().length})` : '';
    setButtons();
    return;
  }
  renderProblems();
  if (S.stage === 'ideas') renderIdeas();
  const nIdeas = live().length;
  $('#nw-ideas-count').textContent = nIdeas ? `(${nIdeas})` : '';
  renderGroups();
  renderLinks();
  renderMap();
  if (S.stage === 'ideas') renderIdeaWin(); else if (S.tab === 'discuss') renderDiscuss(); else if (S.tab === 'questions') renderQuestions(); else if (S.tab === 'brief') renderBrief(); else renderSolutions();
  const agreed = S.st.briefs.filter((b) => b.status === 'agreed').length;
  $('#nw-brief-count').textContent = S.st.briefs.length ? `(${agreed}/${S.st.briefs.length})` : '';
  const openQ = S.st.questions.filter((q) => q.status !== 'answered').length;
  $('#nw-q-count').textContent = openQ ? `(${openQ})` : '';
  $('#nw-sol-count').textContent = S.st.solutions.length ? `(${S.st.solutions.length})` : '';
  setButtons();
  winTitle();
  layoutWin();
}

// ---------------------------------------------------------------- actions

$('#nw-select').addEventListener('change', (e) => quiet(open(Number(e.target.value))));
$('#nw-new').addEventListener('click', async () => {
  const st = await api('POST', '/api/networks', { title: 'New network' });
  await loadList(st.network.id);
  $('#nw-title').select();
});
$('#nw-title').addEventListener('change', () => quiet(run('Saving…', () => api('PATCH', `/api/networks/${S.id}`, { title: $('#nw-title').value }))));
$('#nw-context').addEventListener('change', () => quiet(run('Saving…', () => api('PATCH', `/api/networks/${S.id}`, { context: $('#nw-context').value }))));
$('#nw-discuss-all').addEventListener('click', () => discussProblem(null));
$('#nw-delete').addEventListener('click', async () => {
  if (!confirm(`Delete “${S.st.network.title}” and everything in it?`)) return;
  await api('DELETE', `/api/networks/${S.id}`);
  safeSet(KEY, '');
  await loadList();
});
$('#nw-fit').addEventListener('click', fit);
$('#nw-tidy').addEventListener('click', () => {
  S.pos = layered();
  savePositions();
  render();
  fit();
});

// New facts since the map was last checked: offer the link review, which also looks for
// problems that are missing or repeated. Five or more, so one answer does not nag.
function showRecheck() {
  const box = $('#nw-recheck');
  const fresh = S.st ? S.st.facts.filter((f) => f.id > (S.st.network.mappedFactId ?? 0)).length : 0;
  box.hidden = !S.st || S.st.problems.length < 2 || fresh < 5;
  if (box.hidden) return;
  clear(box,
    h('span', {}, h('b', {}, `${fresh} new facts`), ' since the map was last checked. They may show new problems, or problems that are really one.'),
    h('button', { class: 'btn small primary', onclick: () => $('#nw-map').click() }, 'Re-check the map'));
}

// A long situation and no problems yet: offer to find them in it, so one dictation does both jobs.
function words(t) { return (t.trim().match(/\S+/g) ?? []).length; }
function showFindInContext() {
  const b = $('#nw-find-in-context');
  b.hidden = !S.st || S.st.problems.length > 0 || words($('#nw-context').value) < 40;
  b.disabled = false;
}
$('#nw-context').addEventListener('input', showFindInContext);
$('#nw-find-in-context').addEventListener('click', async () => {
  const text = $('#nw-context').value.trim();
  if (text !== S.st.network.context && !(await quiet(run('Saving…', () => api('PATCH', `/api/networks/${S.id}`, { context: text }))))) return;
  await findProblems(text);
});

async function findProblems(text) {
  const before = S.st.problems.length;
  await quiet(run('Finding the problems… (a local model can take a minute)', () => api('POST', `/api/networks/${S.id}/extract`, { text })));
  const added = S.st.problems.length - before;
  if (added > 0) {
    toast(`Found ${added} problems. Click one to discuss it, then map the links.`, 'good');
    fit();
  }
  return added;
}
$('#nw-extract').addEventListener('click', async () => {
  const text = $('#nw-paste').value.trim();
  if (!text) return toast('Paste some notes first');
  if (await findProblems(text) > 0) {
    $('#nw-paste').value = '';
    $('#nw-paste-box').open = false;
  }
});
$('#nw-add-problem').addEventListener('submit', (e) => {
  e.preventDefault();
  const title = $('#nw-new-problem').value.trim();
  if (title) quiet(run('Adding…', () => api('POST', `/api/networks/${S.id}/problems`, { title })).then(() => ($('#nw-new-problem').value = '')));
});
$('#nw-map').addEventListener('click', async () => {
  const st = await quiet(run('Mapping how the problems drive each other, and checking for missing or repeated problems… (about a minute)', () => api('POST', `/api/networks/${S.id}/map`)));
  if (st?.proposal) reviewLinks(st.proposal);
});

// Tidy facts: repeats found by the local model, merged only when ticked.
$('#nw-tidy-facts').addEventListener('click', async () => {
  const st = await quiet(run('Looking for facts saved more than once… (a minute or two)', () => api('POST', `/api/networks/${S.id}/facts/check`)));
  if (st?.proposal) reviewTidy(st.proposal);
});
function reviewTidy(p) {
  const pname = (pid) => (pid ? `${num(pid)}. ${short(problem(pid)?.title ?? '?', 40)}` : 'Whole situation');
  const rows = p.merges.map((m) => {
    const box = h('input', { type: 'checkbox', checked: m.ticked, onchange: count });
    const text = h('textarea', { rows: 3, 'aria-label': 'The merged fact' });
    text.value = m.text;
    const pids = [...new Set(m.facts.map((f) => f.problemId ?? 0))];
    const sel = h('select', { class: 'small', 'aria-label': 'Which problem the merged fact is about' },
      h('option', { value: '' }, 'Whole situation'),
      S.st.problems.map((x, i) => h('option', { value: x.id }, `${i + 1}. ${short(x.title, 30)}`)));
    sel.value = m.problemId ? String(m.problemId) : '';
    const el = h('div', { class: 'rl tidy' },
      h('label', { class: 'tidy-head' }, box, h('b', {}, m.exact ? `Said ${m.facts.length} times` : `${m.facts.length} facts that may be the same`)),
      h('ul', { class: 'tidy-was small' }, m.facts.map((f) => h('li', {}, f.text, h('span', { class: 'muted' }, ` · ${short(f.source || 'you', 80)}${pids.length > 1 ? ` · ${pname(f.problemId)}` : ''}`)))),
      h('div', { class: 'small muted' }, 'Becomes:'), text,
      m.warning ? h('div', { class: 'flag warn small' }, m.warning) : null,
      h('div', { class: 'rl-why small' }, 'About: ', sel));
    return { m, box, text, sel, el };
  });
  clear($('#nw-tidy-list'), rows.length ? rows.map((r) => r.el) : h('p', {}, `No repeats found among the ${p.facts} facts.`));
  function count() {
    const n = rows.filter((r) => r.box.checked);
    $('#nw-tidy-count').textContent = `${n.length} of ${rows.length} set(s) ticked · ${n.reduce((a, r) => a + r.m.drop.length, 0)} fact(s) fewer`;
    $('#nw-tidy-apply').disabled = !n.length;
  }
  count();
  $('#nw-tidy-apply').onclick = async () => {
    const merges = rows.filter((r) => r.box.checked).map((r) => ({ keep: r.m.keep, drop: r.m.drop, text: r.text.value.trim(), problemId: Number(r.sel.value) || null }));
    const st = await quiet(run('Merging…', () => api('POST', `/api/networks/${S.id}/facts/tidy`, { merges })));
    if (!st) return;
    $('#nw-tidy-dlg').close();
    toast(`Merged ${st.tidied.merged} set(s): ${st.tidied.removed} repeated fact(s) gone.`, 'good', 8000);
  };
  $('#nw-tidy-cancel').onclick = () => $('#nw-tidy-dlg').close();
  $('#nw-tidy-dlg').showModal();
}

/**
 * The review: proposed new links (ticked), links the AI agrees with (kept),
 * links on the map it no longer proposes (kept unless you tick remove), and
 * pairs it judged not to be causes (left out unless you tick add anyway).
 */
function reviewLinks(p) {
  const title = (pid) => `${num(pid)}. ${short(problem(pid)?.title ?? '?', 48)}`;
  const linkText = (l) => h('div', { class: 'rl-head' }, h('b', {}, `${num(l.from)} → ${num(l.to)}`), ` ${title(l.from)} → ${title(l.to)}`);
  const detail = (label, text) => (text ? h('div', { class: 'rl-why' }, h('span', { class: 'muted' }, `${label}: `), text) : null);
  const rows = [];
  const row = (l, { ticked, action, extra }) => {
    const box = h('input', { type: 'checkbox', checked: ticked, onchange: count });
    rows.push({ l, box, action });
    return h('label', { class: 'rl' }, box, h('div', {}, linkText(l), extra));
  };
  const section = (heading, note, items) => (items.length ? h('section', { class: 'rl-section' }, h('h3', {}, heading, h('span', { class: 'muted small' }, ` · ${items.length}`)), note ? h('p', { class: 'small muted' }, note) : null, items) : null);

  const add = p.add.map((l) => row(l, { ticked: true, action: 'add', extra: [detail('How', l.why), detail('If fixed', l.ifFixed)] }));
  const missing = p.missing.map((l) => row(l, { ticked: false, action: 'remove', extra: [
    detail('Reason on the map', l.why), l.source === 'you' ? h('div', { class: 'rl-why small' }, 'You drew this link yourself.') : null,
  ] }));
  const notCauses = p.notCauses.map((l) => row(l, { ticked: false, action: 'add', extra: [
    h('div', { class: 'rl-why' }, h('span', { class: 'tag' }, l.kind === 'motive' ? 'motive, not a cause' : 'opportunity, not a cause'), ` ${l.why}`),
  ] }));
  const same = p.same.map((l) => h('div', { class: 'rl rl-static' }, h('span', { class: 'rl-tick' }, '✓'), h('div', {}, linkText(l), detail('How', l.why))));
  // Issue 19: the list of problems itself. Suggestions only: nothing happens unless ticked.
  const newProblems = (p.newProblems ?? []).map((x) => {
    const box = h('input', { type: 'checkbox', onchange: count });
    rows.push({ l: x, box, action: 'problem' });
    return h('label', { class: 'rl' }, box, h('div', {}, h('div', { class: 'rl-head' }, h('b', {}, 'New problem: '), x.title), detail('Why', x.detail)));
  });
  const duplicates = (p.duplicates ?? []).map((x) => {
    const box = h('input', { type: 'checkbox', onchange: count });
    const keep = h('select', { class: 'small', onclick: (e) => e.stopPropagation() },
      [x.a, x.b].map((pid) => h('option', { value: pid }, `keep ${num(pid)}, fold ${num(pid === x.a ? x.b : x.a)} into it`)));
    rows.push({ l: x, box, action: 'merge', keep });
    return h('label', { class: 'rl' }, box, h('div', {},
      h('div', { class: 'rl-head' }, h('b', {}, `${num(x.a)} = ${num(x.b)}?`), ` ${title(x.a)} · ${title(x.b)}`),
      detail('Why', x.why), h('div', { class: 'rl-why' }, keep)));
  });

  clear($('#nw-review'),
    !p.add.length && !p.missing.length && !p.notCauses.length ? h('p', {}, 'The AI agrees with every link on your map and proposes nothing new.') : null,
    section('Problems that may be missing', 'The AI thinks these belong on the map. Tick one to add it, then review the links again to link it.', newProblems),
    section('Problems that may be the same', 'Tick a pair to fold one into the other: its links, facts, discussion and brief move across. Untick if they are different difficulties.', duplicates),
    section('New links proposed', 'Ticked links will be added. Untick any you disagree with.', add),
    section('On your map, but the AI no longer proposes them', 'These stay unless you tick them to remove.', missing),
    p.notCauses.length ? h('details', { class: 'rl-section' }, h('summary', {}, `Considered but judged not to be causes · ${p.notCauses.length}`),
      h('p', { class: 'small muted' }, '“Fixing A would pay for fixing B” is an idea for a solution, not a cause. Tick one to add it anyway.'), notCauses) : null,
    p.same.length ? h('details', { class: 'rl-section' }, h('summary', {}, `On your map, and the AI agrees · ${p.same.length}`), same) : null,
  );

  function count() {
    const adds = rows.filter((r) => r.action === 'add' && r.box.checked).length;
    const removes = rows.filter((r) => r.action === 'remove' && r.box.checked).length;
    const probs = rows.filter((r) => r.action === 'problem' && r.box.checked).length;
    const merges = rows.filter((r) => r.action === 'merge' && r.box.checked).length;
    $('#nw-review-count').textContent = [`${adds} to add`, `${removes} to remove`, probs ? `${probs} new problem(s)` : '', merges ? `${merges} to fold together` : ''].filter(Boolean).join(' · ');
    // Applying confirms the whole map, so it is useful even with nothing to change.
    $('#nw-review-apply').textContent = adds || removes || probs || merges ? 'Apply and confirm the map' : 'Confirm the map as it is';
  }
  count();
  $('#nw-review-apply').onclick = async () => {
    const ticked = (action) => rows.filter((r) => r.action === action && r.box.checked);
    const body = {
      add: ticked('add').map((r) => ({ from: r.l.from, to: r.l.to, why: r.l.why })),
      remove: ticked('remove').map((r) => ({ from: r.l.from, to: r.l.to })),
      newProblems: ticked('problem').map((r) => ({ title: r.l.title, detail: r.l.detail })),
      merge: ticked('merge').map((r) => { const keep = Number(r.keep.value); return { keep, drop: keep === r.l.a ? r.l.b : r.l.a }; }),
    };
    const st = await quiet(run('Updating the map…', () => api('POST', `/api/networks/${S.id}/links/apply`, body)));
    if (!st) return;
    $('#nw-review-dlg').close();
    const a = st.applied;
    const extra = [a.problemsAdded ? `added ${a.problemsAdded} problem(s)` : '', a.merged ? `folded ${a.merged} pair(s) together` : ''].filter(Boolean).join(', ');
    toast(`Added ${a.added} link(s), removed ${a.removed}${extra ? `, ${extra}` : ''}. Press Tidy to lay the map out again.`, 'good', 8000);
  };
  $('#nw-review-cancel').onclick = () => $('#nw-review-dlg').close();
  $('#nw-review-dlg').showModal();
}
$('#nw-add-link').addEventListener('submit', (e) => {
  e.preventDefault();
  quiet(run('Linking…', () => api('POST', `/api/networks/${S.id}/links`, { from: Number($('#nw-link-from').value), to: Number($('#nw-link-to').value) })));
});

$('#nw-ideate').addEventListener('click', () => {
  const body = S.selProblem ? { problemId: S.selProblem } : {};
  setTab('solutions');
  quiet(run(S.selProblem ? `Generating solutions for problem ${num(S.selProblem)} and judging them…` : 'Generating solutions for the top root cause and judging them…',
    () => api('POST', `/api/networks/${S.id}/ideate`, body)));
});
$('#nw-cross').addEventListener('click', () => {
  const [a, b] = [...S.ticked];
  quiet(run('Crossing the two solutions…', () => api('POST', `/api/networks/${S.id}/cross`, { a, b })).then(() => { S.ticked.clear(); render(); }));
});
$('#nw-send').addEventListener('click', async () => {
  const solutionIds = [...S.ticked];
  const st = await quiet(run('Sending to the idea board…', () => api('POST', `/api/networks/${S.id}/send`, { solutionIds })));
  if (!st?.sent) return;
  S.ticked.clear();
  render();
  const msg = st.sent.added ? `Sent ${st.sent.added} seed(s) to the idea board.` : 'Those are already on the idea board.';
  toast(msg, 'good', 8000);
  if (st.sent.added && confirm(`${msg} Open the idea board now? (What you've told it goes with them as the board's jury guidance.)`)) location.href = `/?board=${st.sent.boardId}`;
});
$('#nw-evolve').addEventListener('click', async () => {
  if (S.evolving) { S.stop = true; status('Stopping after this step…'); return; }
  S.evolving = true;
  S.stop = false;
  setTab('solutions');
  try {
    for (let i = 1; i <= 5 && !S.stop; i++) {
      const st = await run(`Evolving: step ${i} of 5…`, () => api('POST', `/api/networks/${S.id}/step`));
      if (!st) break; // taken off the queue
      if (st?.move) toast(st.move.type === 'ideate' ? `Step ${i}: new solutions for problem ${num(st.move.problemId)}` : `Step ${i}: crossed two solutions`);
    }
  } catch { /* shown already */ } finally {
    S.evolving = false;
    setButtons();
  }
});
$('#nw-add-solution').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('#nw-new-solution').value.trim();
  if (!text) return;
  const [head, ...rest] = text.split(/[:.]\s+/);
  quiet(run('Judging your solution…', () => api('POST', `/api/networks/${S.id}/solutions`, { title: head, pitch: rest.join('. ') || text }))
    .then(() => ($('#nw-new-solution').value = '')));
});

// ---------------------------------------------------------------- start

initVoiceUI();
initDevelop({
  S, run, quiet, render, setStage, setState, num, problem, short, earlierTalk, ideaTitle, drawHeld, noteDropped,
  localModelName: () => { const m = loadSettings().models; const pick = [m.judge, m.summary, m.expand].find((x) => /^(ollama|mlx|lmstudio):/.test(x ?? '')); return pick ? pick.split(':').slice(1).join(':') : 'a local model'; },
});

/** After a server restart the server has lost this browser's settings (it keeps them in memory only) and runs on the defaults. Hand them over again; true if they had been lost. */
let resending = null;
function resendSettings() {
  resending ??= (async () => {
    const st = await fetch('/api/providers').then((r) => r.json());
    if (st?.settingsReceived) return false;
    if (!safeGet('ideagen.settings.v1')) return false; // a browser with nothing saved must not replace another browser's settings with the defaults
    await pushSettings(loadSettings());
    return true;
  })().finally(() => { resending = null; });
  return resending;
}
setNoKeyHandler(resendSettings);
// A cheap check whenever the user comes back to the page, so a restart while it sat open is caught before the next call.
document.addEventListener('visibilitychange', () => { if (!document.hidden) resendSettings().then(async (lost) => { if (lost && S.id && !S.working) setState(await api('GET', `/api/networks/${S.id}`)); }).catch(() => {}); });

(async () => {
  setTab('discuss');
  const saved = safeGet('ideagen.stage');
  if (saved === 'ideas' || saved === 'develop') setStage(saved);
  // The server keeps settings in memory only: push this browser's on every load.
  const settings = loadSettings();
  // Only a browser that has settings of its own pushes them: one with nothing saved (a test browser, another device) would replace the user's with the defaults.
  if (safeGet('ideagen.settings.v1')) { try { await pushSettings(settings); } catch { /* the server reports problems per call */ } }
  const model = settings.models.expand;
  if (/^(openrouter|anthropic|openai):/.test(model) && !settings.keys[model.split(':')[0]]) {
    toast('No AI model is set up in this browser yet. Open the idea boards, then Settings, and choose a model (Ollama works).', 'error', 12000);
  }
  await loadList();
})().catch((e) => toast(e.message || String(e), 'error', 9000));
