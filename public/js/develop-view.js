// ③ Develop on the problem network page: one board per chosen idea.
// Hone (versions along dials, compared side by side by the local jury), Discuss
// (a critical friend), Plan (a delivery plan, checked against the facts), and
// "elsewhere" (an anonymised prompt for any AI, with the answer pasted back).
import { $, h, clear, toast } from './dom.js';
import { api } from './api.js';
import { DIALS, TESTS, planSteps, planToText } from './develop.js';

let X; // the page's helpers: { S, run, quiet, render, setStage, num, problem, short, localModelName }
export function initDevelop(ctx) { X = ctx; }

const board = () => X.S.st.boards.find((b) => b.id === X.S.selBoard);
const sol = (b) => X.S.st.solutions.find((s) => s.id === b.solutionId);
const ver = (b, id) => b.versions.find((v) => v.id === id);
const dialLabel = (b, key) => (key === 'original' ? 'The original' : key === 'yours' ? 'Your own' : key === 'discussion' ? 'From the discussion' : key === 'thought' ? 'Your thought, worked in' : key === 'merged' ? 'From a merged board'
  : [...DIALS, ...b.dials].find((d) => d.key === key)?.label ?? key);

/** How version vid did in a comparison, from its own side. */
function sideOf(c, vid) {
  const me = c.xId === vid ? 'x' : 'y';
  const word = (r) => (r === me ? 'better' : r === 'tie' ? 'too close' : 'worse');
  return { other: c.xId === vid ? c.yId : c.xId, overall: c.overall === me ? 'won' : c.overall === 'tie' ? 'too close to call' : 'lost', tests: Object.fromEntries(TESTS.map((t) => [t.key, word(c[t.key])])), breaks: me === 'x' ? c.breaksX : c.breaksY };
}
const latestFor = (b, vid) => [...b.compares].reverse().find((c) => c.xId === vid || c.yId === vid);
const comparedWith = (b, a, c) => b.compares.some((x) => (x.xId === a && x.yId === c) || (x.xId === c && x.yId === a));

export function devCount() { return X.S.st?.boards?.length ?? 0; }

export function renderDevelop() {
  if (X.drawHeld?.()) return; // issue 39: not while you type or dictate
  const S = X.S;
  const list = $('#dev-list'), main = $('#dev-main');
  const boards = S.st.boards;
  if (S.selBoard && !board()) S.selBoard = null;
  if (!S.selBoard && boards.length) S.selBoard = boards[0].id;
  clear(list,
    h('h3', {}, '③ Develop'),
    h('p', { class: 'small muted' }, 'One board per chosen idea. On each board the idea is honed into its strongest version, then planned. Everything is judged on this computer.'),
    boards.length ? boards.map((b) => {
      const best = ver(b, b.bestId);
      const s = sol(b);
      return h('button', { class: `devb ${b.id === S.selBoard ? 'on' : ''}`, onclick: () => { S.selBoard = b.id; renderDevelop(); } },
        h('b', {}, s?.title ?? best?.title ?? 'Idea'),
        h('small', {}, `${b.versions.filter((v) => !v.aside).length} version(s) · ${b.planStatus === 'agreed' ? '✓ plan agreed' : b.plan ? 'plan drafted' : 'no plan yet'}`),
        best && best.dial !== 'original' ? h('small', { class: 'muted' }, `Best: ${X.short(best.title, 60)}`) : null);
    }) : h('div', { class: 'readybox' }, h('b', {}, 'No boards yet.'),
      h('p', { class: 'small muted' }, 'In ② Ideas, open an idea and press "Develop on its own board".'),
      h('button', { class: 'btn', onclick: () => X.setStage('ideas') }, 'Go to ideas')),
    boards.length > 1 ? h('button', { class: 'btn small merge-btn', title: 'Combine two or more of these ideas into one. In ② Ideas the combined idea replaces them; here their boards become one.', onclick: mergeBoards }, 'Merge boards…') : null);
  const b = board();
  if (!b) return clear(main, h('p', { class: 'muted nw-empty-dev' }, boards.length ? 'Pick a board.' : 'Boards you start will appear here.'));
  const tab = S.devTab ?? 'hone';
  const tabs = h('div', { class: 'itabs', role: 'tablist' },
    [['hone', 'Hone'], ['discuss', `Discuss${b.messages.length ? ` (${b.messages.length})` : ''}`], ['plan', `Plan${b.planStatus === 'agreed' ? ' ✓' : ''}`]].map(([k, label]) =>
      h('button', { class: 'tab', role: 'tab', 'aria-selected': String(tab === k), onclick: () => { S.devTab = k; renderDevelop(); } }, label)));
  const s = sol(b);
  const best = ver(b, b.bestId);
  const sent = b.sentId != null && b.sentId === b.bestId && s && s.title === best?.title;
  clear(main,
    h('div', { class: 'dev-head' },
      h('div', {}, h('div', { class: 'small muted' }, 'Board for the idea'), s ? X.ideaTitle(s, 'h2') : h('h2', {}, 'Idea'),
        h('div', { class: 'small muted' }, s?.leverage != null ? `Leverage on the map: ${s.leverage}` : '')),
      h('div', { class: 'row', style: { margin: 0 } },
        h('button', { class: 'btn primary', disabled: sent || !best || best.dial === 'original',
          title: 'Only this board’s idea changes: its wording in ② Ideas and on the map becomes the best version, and the jury judges it again. The original stays on this board as a version.',
          onclick: () => X.quiet(X.run('Updating the idea in ② Ideas and judging it again…', () => api('POST', `/api/dev/${b.id}/send`)).then((st) => st && toast('The idea in ② Ideas now reads as the best version.', 'good'))) },
          sent ? '✓ Up to date in ② Ideas' : 'Update the idea in ② Ideas'), // issue 33
        h('button', { class: 'btn ghost danger-text', onclick: () => { if (confirm('Remove this board and all its versions? The idea itself stays on the map.')) X.quiet(X.run('Removing the board…', () => api('DELETE', `/api/dev/${b.id}`))); } }, 'Remove board'))),
    tabs,
    tab === 'discuss' ? discussPane(b, best) : tab === 'plan' ? planPane(b, best) : honePane(b, best));
  if (tab === 'discuss') { const t = $('.ithread', main); if (t) t.scrollTop = t.scrollHeight; }
}

function measuredAgainst(b) {
  const S = X.S, s = sol(b);
  const brief = s?.briefId != null ? S.st.briefs.find((x) => x.id === s.briefId) : null;
  return h('details', { class: 'dev-ctx' }, h('summary', { class: 'small' }, 'What every version is measured against'),
    brief ? [h('p', { class: 'small' }, h('b', {}, 'Challenge: '), brief.challenge),
      brief.criteria.length ? [h('div', { class: 'small' }, h('b', {}, 'What good looks like')), h('ul', { class: 'small' }, brief.criteria.map((c) => h('li', {}, c)))] : null,
      brief.constraints.length ? [h('div', { class: 'small' }, h('b', {}, 'Constraints')), h('ul', { class: 'small' }, brief.constraints.map((c) => h('li', {}, c)))] : null]
      : h('p', { class: 'small muted' }, 'This idea has no brief of its own (it combines ideas from several), so versions are measured against the problems it eases.'),
    s?.eases.length ? [h('div', { class: 'small' }, h('b', {}, 'The problems it was chosen to ease')), h('ul', { class: 'small' }, s.eases.map((pid) => h('li', {}, `${X.num(pid)}. ${X.problem(pid)?.title ?? ''}`)))] : null,
    h('p', { class: 'small muted' }, `Plus all ${S.st.facts.length} facts in this network: a version that breaks one cannot win on delivery.`));
}

function verdictRow(r) {
  return h('div', { class: 'verdicts' }, TESTS.map((t) => h('span', { class: `vd ${r.tests[t.key].replace(' ', '-')}`, title: t.label }, `${t.label.replace('?', '')}: ${r.tests[t.key]}`)));
}

function whyBest(b, best) {
  if (b.chosenId === best.id) return 'Chosen by you.';
  const wins = b.compares.filter((c) => (c.xId === best.id && c.overall === 'x') || (c.yId === best.id && c.overall === 'y'));
  if (!wins.length) return best.dial === 'original' ? 'The original idea. Nothing has beaten it yet.' : 'Nothing has beaten it yet.';
  const last = wins.at(-1);
  const other = ver(b, last.xId === best.id ? last.yId : last.xId);
  return `Beat “${X.short(other?.title ?? 'the previous best', 60)}”${last.source === 'elsewhere' ? ' (judged elsewhere)' : ''}.`;
}

function honePane(b, best) {
  const S = X.S;
  const dials = [...DIALS, ...b.dials];
  const others = b.versions.filter((v) => v.id !== best?.id && !v.aside).reverse();
  const aside = b.versions.filter((v) => v.aside);
  const rec = best ? latestFor(b, best.id) : null;
  const titleIn = h('input', { class: 'grow', placeholder: 'Title of your version', 'aria-label': 'Title of your version' });
  const pitchIn = h('textarea', { rows: 3, placeholder: 'Your version of the idea: who does what, when, with what money', 'aria-label': 'Your version' });
  // Issue 34: what the AI does by itself is folded away; it opens while rounds run, and stays as left.
  const aiOpen = S.devRunning || (S.devAiOpen ?? false);
  const pickVer = h('select', { 'aria-label': 'Version to judge elsewhere' },
    others.map((v) => h('option', { value: v.id }, X.short(v.title, 70))));
  return h('div', { class: 'dev-pane' },
    measuredAgainst(b),
    best ? h('div', { class: 'dev-best', 'data-speak': `${best.title}. ${best.pitch}` },
      h('div', { class: 'ai-tag' }, 'Best so far'),
      // Issue 30/32: read-aloud (🔊, added by voice-ui.js at the box's top right) for the version, and for the jury's reason.
      h('h3', {}, best.title), h('p', {}, best.pitch),
      h('div', { class: 'small muted' }, `${dialLabel(b, best.dial)}. ${whyBest(b, best)}`),
      rec && rec.reason ? h('p', { class: 'reason small', 'data-speak': '' }, rec.reason) : null,
      b.chosenId === best.id ? h('button', { class: 'btn small', onclick: () => choose(b, null) }, 'Let the jury decide again') : null) : null,
    thoughtBox(b),
    h('details', { class: 'dev-try', open: aiOpen, ontoggle: (e) => { if (!S.devRunning) S.devAiOpen = e.target.open; } },
      h('summary', {}, h('b', {}, 'Let the AI try versions'), h('span', { class: 'small muted' }, ' · angles, rounds, a whole version of your own, judging elsewhere')),
      h('p', { class: 'small muted' }, 'Each angle gives 2 versions. Each one is compared with the best so far, asked twice with the order swapped; if the two answers disagree it counts as too close to call, and the best stays.'),
      h('div', { class: 'dials' }, dials.map((d) => h('button', { class: 'btn', title: d.hint, onclick: () => tryDial(b, d) }, d.label)),
        h('button', { class: 'btn ghost', title: 'Ask for other angles that suit this idea', onclick: () => X.quiet(X.run('Looking for other angles…', () => api('POST', `/api/dev/${b.id}/dials`))) }, '+ Other angles')),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: () => (S.devRunning ? (S.devStop = true) : runRounds(b)) }, S.devRunning ? 'Stop after this round' : 'Run 3 rounds'),
        h('span', { class: 'small muted' }, `Three angles in turn, the least tried first. Several minutes on ${X.localModelName()}. It stops after three.`)),
      h('details', { class: 'dev-own' }, h('summary', { class: 'small' }, 'Write a whole version yourself'),
        titleIn, pitchIn,
        h('button', { class: 'btn', onclick: () => {
          const title = titleIn.value.trim(), pitch = pitchIn.value.trim();
          if (!title || !pitch) return toast('Give it a title and say what it does.');
          X.quiet(X.run('Adding your version and comparing it with the best…', () => api('POST', `/api/dev/${b.id}/versions`, { title, pitch })));
        } }, 'Add and compare')),
      best && others.length ? h('div', { class: 'row' },
        h('span', { class: 'small' }, 'Judge elsewhere: '), pickVer,
        h('button', { class: 'btn small', title: 'An anonymised prompt to judge it against the best in any AI you choose', onclick: () => elsewhere(b, { kind: 'compare', x: Number(pickVer.value), y: best.id }) }, 'Against the best…')) : null),
    h('h4', {}, `Other versions (${others.length})`),
    others.length ? others.map((v) => versionCard(b, v, best)) : h('p', { class: 'small muted' }, 'None yet. Add a thought above, or let the AI try some.'),
    aside.length ? h('details', {}, h('summary', { class: 'small' }, `Set aside (${aside.length})`), aside.map((v) => versionCard(b, v, best))) : null);
}

/**
 * Issue 34: the user's own thought, always open. Worked into this idea as a version (compared with the
 * best), or logged as a new idea in ② Ideas. The text survives redraws until it is used.
 */
function thoughtBox(b) {
  const S = X.S;
  S.devThought ??= {};
  const box = h('textarea', { rows: 3, placeholder: 'A thought about this idea, or a new idea it sparked… (type or use the microphone)', 'aria-label': 'Your thought',
    oninput: (e) => { S.devThought[b.id] = e.target.value; } });
  box.value = S.devThought[b.id] ?? '';
  const text = () => box.value.trim();
  // Issue 39: the box empties as soon as the thought is sent, so the next one can be written while it
  // waits in the queue; it comes back only if the task fails or is taken off and the box is still empty.
  const restore = (t) => { if (!(S.devThought[b.id] ?? '').trim()) { S.devThought[b.id] = t; renderDevelop(); toast('Your thought is back in the box.'); } };
  const send = (label, path, after) => {
    const t = text();
    S.devThought[b.id] = ''; box.value = '';
    X.run(label, () => api('POST', path, { text: t })).then((st) => (st ? after(st) : restore(t)), () => restore(t));
  };
  const logged = S.devLogged?.bid === b.id ? X.S.st.solutions.find((s) => s.id === S.devLogged.sid) : null;
  return h('div', { class: 'dev-thought' },
    h('h4', {}, 'Your thoughts'),
    box,
    h('div', { class: 'row' },
      h('button', { class: 'btn primary', title: 'The AI writes a version of the best so far that takes your thought on board, and the jury compares it with the best',
        onclick: () => {
          if (!text()) return toast('Write your thought first.');
          const best0 = b.bestId;
          send('Working your thought into the idea, then comparing it with the best… (a minute or two)', `/api/dev/${b.id}/thought`,
            () => { toast(newBestNote(best0), 'good', 7000); renderDevelop(); });
        } }, 'Work it into this idea'),
      h('button', { class: 'btn', title: 'A separate idea: it goes into ② Ideas as your own, under the same brief, the jury judges it, and it gets a board of its own here',
        onclick: () => {
          if (!text()) return toast('Write your idea first.');
          send('Logging it as a new idea, judging it and making its board…', `/api/dev/${b.id}/idea`,
            (st) => { if (st.added) S.devLogged = { bid: b.id, sid: st.added }; renderDevelop(); });
        } }, 'Log it as a new idea')),
    logged ? h('div', { class: 'small flag' }, '✓ A new idea with its own board: ', h('b', {}, logged.title), logged.leverage != null ? ` · leverage ${logged.leverage}` : '', ' ',
      h('button', { class: 'btn small', onclick: () => openBoardOf(logged.id) }, 'Open its board'),
      h('button', { class: 'btn small ghost', onclick: () => openIdea(logged.id) }, 'See it in ② Ideas')) : null);
}

/** Issue 34: show an idea in ② Ideas. */
/** Issue 41: an idea made from a board has a board of its own; open it. */
function openBoardOf(sid) { const nb = X.S.st.boards.find((x) => x.solutionId === sid); if (nb) { X.S.selBoard = nb.id; X.S.devTab = 'hone'; renderDevelop(); } else openIdea(sid); }
function openIdea(sid) { X.setStage('ideas'); X.S.selSolution = sid; X.render(); } // setStage clears the selection

/** Issue 34: the idea in ② Ideas spun off from this version, if any. */
const spunOff = (b, v) => X.S.st.solutions.find((s) => s.kind === 'ideate' && s.parents.includes(b.solutionId) && s.title === v.title);

function versionCard(b, v, best) {
  const S = X.S;
  const c = latestFor(b, v.id);
  const r = c ? sideOf(c, v.id) : null;
  const vsBest = best && comparedWith(b, v.id, best.id);
  const spun = spunOff(b, v);
  return h('div', { class: `dev-ver ${r?.overall === 'won' ? 'won' : ''}`, 'data-speak': `${v.title}. ${v.pitch}` },
    h('div', { class: 'small muted' }, dialLabel(b, v.dial), v.change ? ` · ${v.change}` : ''),
    h('b', {}, v.title), h('p', { class: 'small' }, v.pitch),
    r ? h('div', { class: 'dev-res' },
      h('div', { class: 'small' }, h('b', {}, r.overall === 'won' ? 'Won' : r.overall === 'lost' ? 'Lost' : 'Too close to call'),
        ` against “${X.short(ver(b, r.other)?.title ?? 'another version', 50)}”${c.source === 'elsewhere' ? ' (judged elsewhere)' : ''}`),
      verdictRow(r), r.breaks ? h('div', { class: 'flag warn small' }, `Breaks: ${r.breaks}`) : null,
      c.reason ? h('p', { class: 'reason small', 'data-speak': '' }, c.reason) : null) : h('div', { class: 'small muted' }, 'Not compared yet.'),
    h('div', { class: 'tools' },
      best && !vsBest && !v.aside ? h('button', { onclick: () => X.quiet(X.run('Comparing with the best… (asked twice)', () => api('POST', `/api/dev/${b.id}/compare`, { x: v.id, y: best.id }))) }, 'Compare with the best') : null,
      !v.aside ? h('button', { title: 'Overrule the jury: make this the best version', onclick: () => choose(b, v.id) }, 'Make this the best') : null,
      // Issue 34: a version that is really a different idea becomes one of its own.
      spun ? h('button', { title: 'It is an idea of its own, with its own board', onclick: () => openBoardOf(spun.id) }, '✓ Open its board')
        : h('button', { title: 'Make this version an idea of its own (branched from this one): it goes into ② Ideas, the jury judges it, and it gets its own board here', onclick: () => X.quiet(X.run('Making it an idea of its own, judging it and making its board…', () => api('POST', `/api/dev/${b.id}/idea`, { versionId: v.id }))) }, 'Spin off as a new idea'),
      h('button', { onclick: () => X.quiet(X.run(v.aside ? 'Bringing it back…' : 'Setting it aside…', () => api('POST', `/api/dev/versions/${v.id}/aside`, { aside: !v.aside }))) }, v.aside ? 'Bring back' : 'Set aside')));
}

function choose(b, vid) { X.quiet(X.run('Saving…', () => api('POST', `/api/dev/${b.id}/choose`, { versionId: vid }))); }

async function tryDial(b, d) {
  try {
    const st = await X.run(`${d.label}: writing 2 versions, then comparing each with the best… (a few minutes)`, () => api('POST', `/api/dev/${b.id}/variants`, { dial: d.key }));
    if (st) toast(newBestNote(b.bestId), 'good', 7000);
  } catch { /* shown already */ }
}
const newBestNote = (before) => (board()?.bestId !== before ? 'A new version beat the best so far.' : 'The best so far held. The new versions are listed below.');

async function runRounds(b) {
  const S = X.S;
  S.devRunning = true; S.devStop = false;
  renderDevelop();
  try {
    for (let i = 1; i <= 3 && !S.devStop; i++) {
      const before = board()?.bestId;
      const st = await X.run(`Round ${i} of 3: new versions, compared with the best…`, () => api('POST', `/api/dev/${b.id}/variants`, {}));
      if (!st) break; // taken off the queue
      if (st?.round) toast(`Round ${i}: ${st.round.dial}. ${newBestNote(before)}`, 'good', 6000);
    }
  } catch { /* shown already */ } finally {
    S.devRunning = false; S.devStop = false;
    renderDevelop();
  }
}

function discussPane(b, best) {
  const S = X.S;
  const input = h('textarea', { rows: 3, placeholder: 'Answer its questions, correct it, or say how the idea should change…', 'aria-label': 'Your message' });
  input.value = S.devDraft?.[b.id] ?? '';
  input.addEventListener('input', () => { (S.devDraft ??= {})[b.id] = input.value; });
  const send = () => { const t = input.value.trim(); if (t && !S.devAsking?.has(b.id)) say(b, t); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
  const asking = !!S.devAsking?.has(b.id);
  return h('div', { class: 'dev-pane' },
    best ? h('details', { class: 'icur' }, h('summary', { class: 'small' }, `Discussing the best so far: ${best.title}`), h('p', { class: 'small' }, best.pitch)) : null,
    X.earlierTalk(b.solutionId, ' before this board, in ② Ideas'),
    // Issue 36: talk on the boards merged into this one, read-only.
    (b.earlier ?? []).filter((e) => e.messages.length).map((e) => h('details', { class: 'earlier' },
      h('summary', { class: 'small' }, `Talk on the merged board “${X.short(e.title, 70)}” (${e.messages.length} message${e.messages.length > 1 ? 's' : ''})`),
      h('div', { class: 'ithread' }, e.messages.map((m) => h('div', { class: `msg ${m.role}` }, m.text))))),
    asking ? h('div', { class: 'msg ai thinking' }, 'Reading the idea and writing its first questions… (about half a minute; you can use Hone meanwhile)') : null,
    asking ? null : h('div', { class: 'ithread' },
      b.messages.length ? b.messages.map((m) => h('div', { class: `msg ${m.role}` }, m.text,
        (m.suggestions ?? []).filter((r) => r.kind === 'revision').map((r) => h('div', { class: 'revision' },
          h('div', { class: 'ai-tag' }, 'Suggested new version'), h('b', {}, r.title), h('p', {}, r.detail),
          h('button', { class: 'btn small primary', title: 'Add it to the board and compare it with the best', onclick: () => X.quiet(X.run('Adding the version and comparing it with the best…', () => api('POST', `/api/dev/${b.id}/versions`, { title: r.title, pitch: r.detail, dial: 'discussion' })).then((st) => { if (st) { S.devTab = 'hone'; renderDevelop(); } })) }, 'Add as a version'))),
        (m.suggestions ?? []).filter((r) => r.kind === 'problem' || r.kind === 'idea').map((r) => offerCard(b, r))))
        : h('div', { class: 'start' },
          h('p', { class: 'muted small' }, 'It says where the best version is weakest and asks what would decide whether it can be delivered. Facts you give it go to the whole network, so every other board sees them too. If your answers change the idea, it offers a new version. If you raise a new problem or a different idea, it offers to save that too. Nothing changes until you accept it.'),
          h('button', { class: 'btn primary', onclick: () => say(b, '') }, 'Let it ask me questions')),
      S.devSaying === b.id ? h('div', { class: 'msg ai thinking' }, 'Thinking…') : null),
    h('div', { class: 'isay' }, input, h('div', { class: 'row space' }, h('span', { class: 'small muted' }, 'Enter to send'), h('button', { class: 'btn primary', disabled: asking, onclick: send }, 'Send'))));
}

/** A new problem or a different idea the user raised: added only when accepted (issue 18). */
function offerCard(b, r) {
  const S = X.S;
  const isProblem = r.kind === 'problem';
  const act = (accept) => X.quiet(X.run(accept ? (isProblem ? 'Adding the problem to the map…' : 'Adding the idea, judging it and making its board… (about a minute)') : 'Ignoring it…',
    () => api('POST', `/api/dev/${b.id}/suggestion`, { kind: r.kind, title: r.title, detail: r.detail, accept })).then((st) => {
    if (!st) return;
    if (accept) toast(isProblem ? `Added to the map as problem ${S.st.problems.length}. Link it in ① Problems.` : 'Added as a new idea, judged, with its own board in the list of boards.', 'good', 8000);
    renderDevelop();
  }));
  return h('div', { class: 'revision offer' },
    h('div', { class: 'ai-tag' }, isProblem ? 'A new problem you raised' : 'A different idea you raised'),
    h('b', {}, r.title), r.detail ? h('p', {}, r.detail) : null,
    h('div', { class: 'row' },
      h('button', { class: 'btn small primary', title: isProblem ? 'Add it to the problem map' : 'Add it as a new idea under this idea’s brief: the jury judges it and it gets its own board', onclick: () => act(true) }, isProblem ? 'Add to the map' : 'Add as a new idea'),
      h('button', { class: 'btn small ghost', onclick: () => act(false) }, 'Ignore')));
}

/**
 * Issue 27: a new board asks its first questions by itself. It runs in the background (not through
 * run(), which blocks the page), so Hone can be used meanwhile; the local model takes them in turn.
 */
export async function askFirst(bid) {
  const S = X.S;
  (S.devAsking ??= new Set()).add(bid);
  renderDevelop();
  try {
    const st = await api('POST', `/api/dev/${bid}/discuss`, { text: '' });
    if (st?.network) X.setState(st);
  } catch (e) {
    toast(`The board could not write its first questions (${e.message || e}). Press “Let it ask me questions” to try again.`, 'error', 9000);
  } finally {
    S.devAsking.delete(bid);
    if (S.stage === 'develop') renderDevelop(); else X.render();
  }
}

async function say(b, text) {
  const S = X.S;
  const before = S.st.facts.length;
  if (text) b.messages.push({ id: -1, role: 'you', text, suggestions: [] });
  // Issue 39: the message box empties at once, so the next message can be written while this one waits.
  if (text && S.devDraft) delete S.devDraft[b.id];
  S.devSaying = b.id;
  const p = X.run(text ? 'Thinking about what you said…' : 'Reading the version and preparing questions…', () => api('POST', `/api/dev/${b.id}/discuss`, { text }));
  renderDevelop();
  try {
    const st = await p;
    if (!st && text && !(S.devDraft?.[b.id] ?? '').trim()) (S.devDraft ??= {})[b.id] = text; // taken off the queue
    const learned = S.st.facts.length - before;
    if (learned > 0) toast(`Noted ${learned} new fact${learned > 1 ? 's' : ''}. Every board will see ${learned > 1 ? 'them' : 'it'}.`, 'good');
  } catch { // shown already; the message goes back in the box if nothing new is there
    if (text && !(S.devDraft?.[b.id] ?? '').trim()) (S.devDraft ??= {})[b.id] = text;
  } finally {
    S.devSaying = null;
    renderDevelop();
  }
}

function planPane(b, best) {
  const S = X.S;
  const actions = h('div', { class: 'row' },
    h('button', { class: `btn ${b.plan ? '' : 'primary'}`, title: 'Gemma writes a plan on this computer. Earlier plans are kept as versions.', onclick: () => X.quiet(X.run('Writing the delivery plan, then checking it against the facts… (a few minutes)', () => api('POST', `/api/dev/${b.id}/plan`))) }, b.plan ? 'Write another with Gemma' : 'Draft the plan'),
    h('button', { class: 'btn', title: 'An anonymised prompt to write the plan in any AI you choose; its answer is kept as another plan version', onclick: () => elsewhere(b, { kind: 'plan' }) }, 'Draft elsewhere…'));
  if (!b.plan) {
    return h('div', { class: 'dev-pane' },
      h('p', { class: 'small muted' }, `The plan is written for the best version: “${best?.title ?? ''}”. Hone it first; you can write the plan again at any time.`),
      h('p', { class: 'small muted' }, 'It sets out the outcome, phases with steps (each with who and a rough cost), funding, risks, decision points and three first moves. Each step is then checked against the facts.'),
      actions);
  }
  if (S.devEditPlan === b.id) {
    const ta = h('textarea', { rows: 22, class: 'mono', 'aria-label': 'The plan as text' });
    ta.value = planToText(b.plan);
    return h('div', { class: 'dev-pane' },
      h('p', { class: 'small muted' }, 'Edit the lines. Keep the labels (OUTCOME:, PHASE:, STEP: what | who | cost, FUNDING:, RISK: risk | what to do, DECISION: when | question, FIRST:).'),
      ta,
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: () => X.quiet(X.run('Saving the plan…', () => api('POST', `/api/dev/${b.id}/plan/save`, { text: ta.value })).then((st) => { if (st) { S.devEditPlan = null; renderDevelop(); } })) }, 'Save'),
        h('button', { class: 'btn', onclick: () => { S.devEditPlan = null; renderDevelop(); } }, 'Cancel')));
  }
  const p = b.plan;
  const steps = planSteps(p);
  const inUse = (b.planVersions ?? []).find((v) => v.id === b.planId);
  const flags = (n) => b.conflicts.filter((c) => c.step === n);
  let n = 0;
  return h('div', { class: 'dev-pane dev-plan' },
    planVersionsBox(b),
    h('div', { class: 'row space' },
      h('span', { class: 'small' }, inUse ? h('b', {}, `${inUse.title} · `) : null, b.planStatus === 'agreed' ? h('b', {}, '✓ Agreed') : 'Draft', ` · for “${X.short(best?.title ?? '', 60)}”`),
      h('span', { class: 'row', style: { margin: 0 } },
        h('button', { class: `btn small ${b.planStatus === 'agreed' ? '' : 'primary'}`, onclick: () => X.quiet(X.run('Saving…', () => api('POST', `/api/dev/${b.id}/plan/agree`, { agreed: b.planStatus !== 'agreed' }))) }, b.planStatus === 'agreed' ? 'Back to draft' : 'Agree the plan'),
        h('button', { class: 'btn small', onclick: () => { S.devEditPlan = b.id; renderDevelop(); } }, 'Edit'),
        h('button', { class: 'btn small', onclick: () => X.quiet(X.run('Checking each step against the facts…', () => api('POST', `/api/dev/${b.id}/plan/check`))) }, 'Check against the facts'),
        h('a', { class: 'btn small', href: `/api/dev/${b.id}/plan.md`, download: `Plan - ${(best?.title ?? 'idea').replace(/[^\w ()-]+/g, ' ').trim()}.md` }, 'Download'))),
    b.conflicts.length ? h('div', { class: 'flag warn' }, h('b', {}, `⚠ ${b.conflicts.length} step${b.conflicts.length > 1 ? 's' : ''} may break a known fact.`), ' They are marked below.') : steps.length ? h('p', { class: 'small muted' }, 'No step was found to break a known fact.') : null,
    p.outcome ? [h('h4', {}, 'Outcome'), h('p', {}, p.outcome)] : null,
    p.phases.map((ph) => h('div', { class: 'phase' },
      h('h4', {}, ph.name, ph.when ? h('span', { class: 'muted' }, ` · ${ph.when}`) : null),
      h('ol', { start: n + 1 }, ph.steps.map((s) => {
        n++;
        const f = flags(n);
        return h('li', { class: f.length ? 'conflict' : '' }, s.what,
          h('div', { class: 'small muted' }, [s.who ? `Who: ${s.who}` : '', s.cost ? `Cost: ${s.cost}` : ''].filter(Boolean).join(' · ')),
          f.map((c) => h('div', { class: 'small flagline' }, `⚠ ${c.why}`, c.fact ? h('span', { class: 'muted' }, ` (fact: ${c.fact})`) : null)));
      })))),
    p.funding ? [h('h4', {}, 'Cost and funding'), h('p', {}, p.funding)] : null,
    p.risks.length ? [h('h4', {}, 'Risks'), h('ul', {}, p.risks.map((r) => h('li', {}, r.risk, r.response ? h('div', { class: 'small muted' }, `→ ${r.response}`) : null)))] : null,
    p.decisions.length ? [h('h4', {}, 'Decision points'), h('ul', {}, p.decisions.map((d) => h('li', {}, d.when ? h('b', {}, `${d.when}: `) : null, d.question)))] : null,
    p.firstMoves.length ? [h('h4', {}, 'First moves for next week'), h('ol', {}, p.firstMoves.map((f) => h('li', {}, f)))] : null,
    h('p', { class: 'small muted' }, 'The agreed plan goes into the hand-over summary. Every other version is kept here.'),
    actions);
}

/**
 * Issue 43: every plan written or pasted back is kept: Plan v1, v2… One is in use (shown, edited, checked,
 * agreed); the others can be switched to. Names can be changed, e.g. to the AI that wrote it.
 */
function planVersionsBox(b) {
  const S = X.S;
  const list = b.planVersions ?? [];
  if (list.length < 2 && S.devRenamePlan == null) {
    const only = list[0];
    return only ? h('div', { class: 'small muted plan-one' }, 'One plan so far: ', nameOf(b, only), '. Write another or draft one elsewhere to compare them; each is kept.') : null;
  }
  return h('div', { class: 'plan-versions' },
    h('b', { class: 'small' }, `Plan versions (${list.length})`),
    h('ul', {}, list.map((v) => h('li', { class: v.id === b.planId ? 'on' : '' },
      v.id === b.planId ? h('span', { class: 'small tag' }, 'In use')
        : h('button', { class: 'btn small', title: 'Show this plan and work on it. The one in use now is kept.', onclick: () => X.quiet(X.run('Switching plan…', () => api('POST', `/api/dev/${b.id}/plan/use`, { planId: v.id }))) }, 'Use this one'),
      ' ', nameOf(b, v),
      h('span', { class: 'small muted' }, v.source === 'earlier' ? ' · written before plans were kept as versions' : ` · ${v.source || 'written here'} · ${when(v.createdAt)}`, `${v.conflicts.length ? ` · ⚠ ${v.conflicts.length} clash${v.conflicts.length > 1 ? 'es' : ''}` : ''}`)))));
}
const when = (t) => { const d = new Date(String(t).replace(' ', 'T') + 'Z'); return isNaN(d) ? '' : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); };
/** A plan version's name, with ✎ to rename it in place (Enter saves, Escape cancels). */
function nameOf(b, v) {
  const S = X.S;
  if (S.devRenamePlan !== v.id) return h('span', { class: 'plan-name' }, h('b', {}, v.title), h('button', { class: 'rename', title: 'Rename this plan', 'aria-label': `Rename ${v.title}`, onclick: () => { S.devRenamePlan = v.id; renderDevelop(); setTimeout(() => document.querySelector('.plan-rename')?.select()); } }, '✎'));
  const box = h('input', { class: 'plan-rename', value: v.title, 'aria-label': 'Plan name', maxlength: 80 });
  const done = () => { S.devRenamePlan = null; renderDevelop(); };
  const save = () => { const t = box.value.trim(); if (!t || t === v.title) return done(); S.devRenamePlan = null; box.blur(); X.quiet(X.run('Saving…', () => api('PATCH', `/api/dev/plans/${v.id}`, { title: t }))); };
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } else if (e.key === 'Escape') done(); });
  return h('span', { class: 'rename-row' }, box, h('button', { class: 'btn small primary', onclick: save }, 'Save'), h('button', { class: 'btn small', onclick: done }, 'Cancel'));
}

// ---------------------------------------------------------------- elsewhere: an anonymised prompt for any AI

async function elsewhere(b, what) {
  const S = X.S;
  const dlg = $('#dev-dlg');
  let terms = (await api('GET', `/api/networks/${S.id}/terms`)).terms;
  const blur = { money: false, dates: false };
  let found = [];
  let prompt = '';
  const paste = h('textarea', { rows: 6, placeholder: what.kind === 'plan' ? 'Paste the whole answer here, including the lines from PLAN to END PLAN' : 'Paste the whole answer here, including the lines from RESULTS to END RESULTS', 'aria-label': 'The answer, pasted back' });
  const out = h('textarea', { rows: 9, readonly: true, class: 'mono', 'aria-label': 'The anonymised prompt' });
  // Issue 43: a pasted plan is kept as a version; name it after the AI that wrote it.
  const planName = what.kind === 'plan' ? h('input', { placeholder: 'Which AI wrote it? e.g. Gemini (names this plan version)', 'aria-label': 'Name this plan', maxlength: 80, style: { width: '100%', margin: '6px 0' } }) : null;

  async function build() {
    const r = await api('POST', `/api/dev/${b.id}/prompt`, { ...what, ...blur });
    prompt = r.prompt;
    out.value = prompt;
  }
  async function saveTerms(list) {
    terms = (await api('PUT', `/api/networks/${S.id}/terms`, { terms: list })).terms;
    await build();
    draw();
  }
  function termRow(t, i, isNew) {
    const box = h('input', { type: 'checkbox', checked: t.on, 'aria-label': `Hide ${t.term}` });
    box.addEventListener('change', () => { t.on = box.checked; if (!isNew) quietly(saveTerms(terms)); });
    return h('li', {}, box, h('span', {}, t.term), h('span', { class: 'muted small' }, `→ ${t.label}`),
      !isNew ? h('button', { class: 'linkish small', title: 'Remove from the list', onclick: () => quietly(saveTerms(terms.filter((_, k) => k !== i))) }, '×') : null);
  }
  const quietly = (p) => p.catch((e) => toast(e.message || String(e), 'error', 9000));
  function draw() {
    const add = h('input', { class: 'grow', placeholder: 'Add a word or name to hide', 'aria-label': 'Add a name to hide' });
    const kind = h('select', { 'aria-label': 'What it is' }, ['organisation', 'person', 'place', 'product', 'event', 'other'].map((k) => h('option', { value: k }, k)));
    const moneyBox = h('input', { type: 'checkbox', checked: blur.money });
    moneyBox.addEventListener('change', () => { blur.money = moneyBox.checked; quietly(build()); });
    const datesBox = h('input', { type: 'checkbox', checked: blur.dates });
    datesBox.addEventListener('change', () => { blur.dates = datesBox.checked; quietly(build()); });
    clear(dlg,
      h('h2', {}, what.kind === 'plan' ? 'Draft the plan elsewhere' : 'Judge these two elsewhere'),
      h('p', { class: 'small muted' }, 'This builds a prompt you can paste into any AI you choose. Names are swapped for labels before you see it; the list of swaps stays on this computer and the labels are turned back into names when you paste the answer in.'),
      h('ol', { class: 'steps' },
        h('li', {}, h('b', {}, `Check the names to hide (${terms.filter((t) => t.on).length}).`),
          !terms.length && !found.length ? h('p', { class: 'flag warn small' }, 'No names are hidden yet. Let the local AI find them, or add them yourself.') : null,
          h('ul', { class: 'terms' }, terms.map((t, i) => termRow(t, i, false))),
          found.length ? [h('div', { class: 'small' }, h('b', {}, `Found ${found.length} more. Untick any that are fine to show, then add them.`)),
            h('ul', { class: 'terms' }, found.map((t, i) => termRow(t, i, true))),
            h('button', { class: 'btn small primary', onclick: () => { const keep = [...terms, ...found.filter((t) => t.on)]; found = []; quietly(saveTerms(keep)); } }, 'Add these to the list')] : null,
          h('div', { class: 'row' },
            h('button', { class: 'btn small', onclick: async (e) => {
              e.target.disabled = true; e.target.textContent = 'Reading the network… (about a minute)';
              try { found = (await api('POST', `/api/networks/${S.id}/terms/find`)).found; if (!found.length) toast('It found nothing new to hide.'); } catch (err) { toast(err.message || String(err), 'error', 9000); }
              draw();
            } }, 'Find names with the local AI')),
          h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); const v = add.value.trim(); if (v) quietly(saveTerms([...terms, { term: v, kind: kind.value, label: '', on: true }])); } },
            add, kind, h('button', { class: 'btn small' }, 'Add')),
          h('label', { class: 'small' }, moneyBox, ' Turn amounts of money into ranges (£1k–10k)'),
          h('label', { class: 'small' }, datesBox, ' Make exact dates rough (mid March)')),
        h('li', {}, h('b', {}, 'Copy the prompt'), ' and paste it into the AI you choose. Read it first: anything else you would not share, add to the list above.',
          out, h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => navigator.clipboard.writeText(prompt).then(() => toast('Prompt copied.', 'good'), () => toast('Could not copy: select the text and copy it yourself.', 'error')) }, 'Copy prompt'))),
        h('li', {}, h('b', {}, 'Paste the answer back.'), planName, paste,
          h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => {
            const text = paste.value.trim();
            if (!text) return toast('Paste the answer first.');
            X.quiet(X.run(what.kind === 'plan' ? 'Reading the plan and checking each step against the facts…' : 'Reading the answer…', () => api('POST', what.kind === 'plan' ? `/api/dev/${b.id}/plan/results` : `/api/dev/${b.id}/results`, { ...what, text, ...(planName ? { title: planName.value.trim() } : {}) })).then((st) => {
              if (!st) return;
              dlg.close();
              if (what.kind === 'plan') { S.devTab = 'plan'; toast(st.checked === false ? 'Plan read in, but the check against the facts failed. Press Check against the facts to try again.' : 'Plan read in and checked against the facts. Look at any clashes flagged, then agree it.', st.checked === false ? 'error' : 'good', 8000); }
              else toast(newBestNote(b.bestId), 'good', 7000);
              renderDevelop();
            }));
          } }, 'Read the answer')))),
      h('div', { class: 'row space' }, h('span', {}), h('button', { class: 'btn', onclick: () => dlg.close() }, 'Close')));
    out.value = prompt;
  }
  try { await build(); } catch (e) { return toast(e.message || String(e), 'error', 9000); }
  draw();
  if (!dlg.open) dlg.showModal();
}

/**
 * Issue 36: merge boards. Runs the same combine as ② Ideas on the boards' ideas (originals set aside),
 * and the server folds their boards into one board for the combined idea.
 */
function mergeBoards() {
  const S = X.S;
  const dlg = $('#dev-dlg');
  const picked = new Set(S.selBoard ? [S.selBoard] : []);
  const draw = () => clear(dlg,
    h('h3', {}, 'Merge boards'),
    h('p', { class: 'small muted' }, 'Tick the boards to merge. The AI writes one idea that keeps what each adds, starting from each board’s best version. In ② Ideas the combined idea replaces them (they are set aside, not deleted); here you get one board holding each board’s best version and its earlier talk.'),
    h('div', { class: 'merge-list' }, S.st.boards.map((b) => {
      const best = ver(b, b.bestId);
      const box = h('input', { type: 'checkbox', checked: picked.has(b.id), onchange: () => { if (box.checked) picked.add(b.id); else picked.delete(b.id); draw(); } });
      return h('label', { class: 'merge-row' }, box, h('span', {}, h('b', {}, sol(b)?.title ?? 'Idea'),
        best && best.dial !== 'original' ? h('small', { class: 'muted' }, ` · best: ${X.short(best.title, 60)}`) : null));
    })),
    h('div', { class: 'row space' },
      h('button', { class: 'btn', onclick: () => dlg.close() }, 'Cancel'),
      h('button', { class: 'btn primary', disabled: picked.size < 2 || picked.size > 8, onclick: () => {
        const ids = S.st.boards.filter((b) => picked.has(b.id)).map((b) => b.solutionId);
        dlg.close();
        X.quiet(X.run(`Merging ${ids.length} boards into one idea… (about a minute)`, () => api('POST', `/api/networks/${S.id}/combine`, { ids, aside: true })).then((st) => {
          if (!st?.selected) return;
          X.noteDropped(st);
          const nb = S.st.boards.find((b) => b.solutionId === st.selected);
          if (nb) { S.selBoard = nb.id; S.devTab = 'hone'; }
          toast('Merged. The combined idea is in ② Ideas; this board holds each old board’s best version.', 'good', 8000);
          renderDevelop();
        }));
      } }, picked.size < 2 ? 'Tick at least two' : `Merge ${picked.size} boards`)));
  draw();
  if (!dlg.open) dlg.showModal();
}
