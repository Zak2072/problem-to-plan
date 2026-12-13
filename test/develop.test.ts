// ③ Develop: the pure logic, and a whole board against a fake local model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anonymise, bestVersion, blurDates, blurMoney, labelTerms, linkShortForms, mask, nextDial, parseCompareResults, parsePlan, planToText, settle, single, unmask, DIALS } from '../public/js/develop.js';
import { createNetworks, networkRoute, openNetworkDb } from '../server/network.ts';
import { carriesThought, clip } from '../server/develop.ts';
import type { ChatRequest } from '../server/providers.ts';

test('a test is won only when both orders agree; breaking a fact loses delivery', () => {
  // X shown first as A, then as B.
  const r = settle({ delivery: 'A', gap: 'A', focus: 'B' }, { delivery: 'B', gap: 'A', focus: 'A' });
  assert.deepEqual([r.delivery, r.gap, r.focus], ['x', 'tie', 'y']);
  assert.equal(r.overall, 'x', 'an even split goes to whoever wins delivery');
  const flipped = settle({ delivery: 'A', gap: 'A', focus: 'A' }, { delivery: 'A', gap: 'A', focus: 'A' });
  assert.deepEqual([flipped.delivery, flipped.gap, flipped.focus, flipped.overall], ['tie', 'tie', 'tie', 'tie'], 'always picking the first shown is position bias, not a verdict');
  const broke = settle({ breaksA: 'No events after 8pm', delivery: 'A', gap: 'A', focus: 'same' }, { breaksB: 'No events after 8pm', delivery: 'B', gap: 'B', focus: 'same' });
  assert.equal(broke.delivery, 'y', 'X breaks a fact in both orders');
  assert.equal(broke.gap, 'x');
  assert.equal(broke.overall, 'y', 'one test each: delivery decides');
  const once = single({ breaksA: '', breaksB: '', delivery: 'B', gap: 'same', focus: 'B' });
  assert.deepEqual([once.delivery, once.gap, once.focus, once.overall], ['y', 'tie', 'y', 'y']);
});

test('the best version moves only when it loses; a tie keeps it; a hand-picked one overrides', () => {
  const vs = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4, aside: true }];
  assert.equal(bestVersion(vs, []), 1);
  const cs = [{ id: 1, xId: 2, yId: 1, overall: 'tie' }, { id: 2, xId: 3, yId: 1, overall: 'x' }, { id: 3, xId: 2, yId: 3, overall: 'y' }];
  assert.equal(bestVersion(vs, cs), 3);
  assert.equal(bestVersion(vs, [...cs, { id: 4, xId: 4, yId: 3, overall: 'x' }]), 3, 'a version set aside cannot take the title');
  assert.equal(bestVersion(vs, cs, 2), 2);
  assert.equal(nextDial(DIALS, [{ dial: 'who' }, { dial: 'pay' }]).key, 'small');
});

test('names are swapped for labels and back, whole words only; money and dates blur', () => {
  const terms = labelTerms([{ term: 'Marlbury Town Hall', kind: 'place', on: true }, { term: 'MFBB', kind: 'organisation', on: true }, { term: 'Jo Bloggs', kind: 'person', on: true }, { term: 'Marlbury', kind: 'place', on: true }, { term: 'Off', kind: 'other', on: false }]);
  assert.deepEqual(terms.map((t) => t.label), ['Place 1', 'Organisation A', 'Person 1', 'Place 2', 'Name 1']);
  const text = "MFBB's Band Day moves to Marlbury Town Hall; Jo Bloggs asks Marlbury council. MFBBX stays. Off we go.";
  const m = mask(text, terms);
  assert.equal(m, "Organisation A's Band Day moves to Place 1; Person 1 asks Place 2 council. MFBBX stays. Off we go.");
  assert.equal(unmask(m, terms), text);
  const alias = labelTerms([{ term: 'MFBB', kind: 'organisation', sameAs: 'Marlbury Festival of Brass Bands', on: true }, { term: 'Marlbury Festival of Brass Bands', kind: 'organisation', on: true }]);
  assert.deepEqual(alias.map((t) => t.label), ['Organisation A', 'Organisation A'], 'a short form shares the label of its full name');
  assert.equal(mask('MFBB, or Marlbury Festival of Brass Bands', alias), 'Organisation A, or Organisation A');
  assert.equal(unmask('Organisation A grows', alias), 'Marlbury Festival of Brass Bands grows', 'the full name is put back');
  const linked = labelTerms(linkShortForms([
    { term: 'MFBB', kind: 'organisation' }, { term: 'Marlbury Festival of Brass Bands', kind: 'organisation' },
    { term: 'Town Hall', kind: 'place' }, { term: 'Marlbury Town Hall', kind: 'place' }, { term: 'Marlbury', kind: 'place' }, { term: 'BBC', kind: 'organisation' },
  ].map((t) => ({ ...t, on: true }))));
  assert.deepEqual(linked.map((t) => `${t.term}=${t.label}`), ['MFBB=Organisation A', 'Marlbury Festival of Brass Bands=Organisation A', 'Town Hall=Place 1', 'Marlbury Town Hall=Place 1', 'Marlbury=Place 2', 'BBC=Organisation B']);
  assert.equal(blurMoney('Costs £4,500, then $12k, and €2.5m a year.'), 'Costs £1k–10k, then $10k–100k, and over €1m a year.');
  assert.equal(blurDates('On 14 March 2026, 2026-04-28 and May 3rd.'), 'On mid March 2026, late April 2026 and early May.');
  assert.equal(anonymise('MFBB pays £900 on 2 June', terms, { money: true, dates: true }), 'Organisation A pays under £1k on early June');
});

test('the pasted-back blocks are read, tolerating markdown', () => {
  const r = parseCompareResults('Here you go.\n\nRESULTS\n**BREAKS A:** none\nBREAKS B: "No staff on Sundays"\nDELIVERY: A\nGAP: SAME\nFOCUS: **B**\nREASON: A is simpler.\nEND RESULTS');
  assert.deepEqual(r, { breaksA: '', breaksB: '"No staff on Sundays"', delivery: 'A', gap: 'same', focus: 'B', reason: 'A is simpler.' });
  assert.equal(parseCompareResults('no block here'), null);
  const plan = { outcome: 'Done.', phases: [{ name: 'Pilot', when: 'first 90 days', steps: [{ what: 'Ask the venue', who: 'Chair', cost: 'staff time' }] }], funding: 'Ticket income.', risks: [{ risk: 'Venue says no', response: 'Try another' }], decisions: [{ when: 'Month 3', question: 'Go on?' }], firstMoves: ['Call the venue'] };
  assert.deepEqual(parsePlan(planToText(plan)), plan, 'the editable text reads back to the same plan');
  assert.equal(parsePlan('- STEP: loose step | Someone | £0\nnothing'), null, 'needs the PLAN line');
});

test('a whole board: versions, two-order comparisons, discussion, back to the map, plan, and the paste-out prompts', async () => {
  const calls: ChatRequest[] = [];
  let k = 0;
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    // In the comparison, the fake jury always prefers the version that says "pilot".
    const A = r.user.split('Version A:\n')[1]?.split('\n\nVersion B:')[0] ?? '';
    const value =
      r.schemaName === 'judge' ? { reason: 'Fine.', eases: [1], originality: 3, feasibility: 3, impact: 3 }
      : r.schemaName === 'dials' ? { dials: [{ label: 'Who signs it off', hint: 'Change who must agree.' }, { label: '', hint: 'dropped' }] }
      : r.schemaName === 'variants' ? { weakness: '', versions: [1, 2].map((i) => ({ title: `V${++k}${i === 1 ? ' pilot' : ''}`, pitch: i === 1 ? 'A small pilot first.' : 'Everything at once.', change: 'Smaller.' })) }
      : r.schemaName === 'compare' ? (A.includes('pilot') ? { breaksA: '', breaksB: '', reason: 'A is smaller.', delivery: 'A', gap: 'A', focus: 'A' } : { breaksA: '', breaksB: '', reason: 'B is smaller.', delivery: 'B', gap: 'B', focus: 'B' })
      : r.schemaName === 'devDiscuss' ? { reply: 'Who runs it?', changed: true, title: 'Run by volunteers', pitch: 'Volunteers run a pilot in the hall.', facts: ['The hall is free on Mondays.'] }
      : r.schemaName === 'plan' ? { outcome: '**More** schools.', phases: [{ name: 'Pilot', when: 'first 90 days', steps: [{ what: 'Book the hall on a Sunday', who: 'Chair', cost: '£0' }, { what: 'Invite schools', who: 'Secretary', cost: 'staff time' }] }], funding: 'Tickets.', risks: [{ risk: 'Nobody comes', response: 'Ask schools first' }], decisions: [{ when: 'Month 3', question: 'Go on?' }], firstMoves: ['Call the hall', 'Email schools', 'Set a date'] }
      : r.schemaName === 'planCheck' ? { conflicts: [{ step: 1, fact: 'No events on Sundays.', why: 'It books a Sunday.' }, { step: 9, fact: 'x', why: 'no such step' }] }
      : r.schemaName === 'names' ? { names: [{ term: 'Riverside Hall', kind: 'place' }, { term: 'Invented Ltd', kind: 'organisation' }, { term: 'Acme Festival', kind: 'organisation' }] }
      : {};
    return { value, costUsd: 0 };
  };
  let models = { map: 'ollama:gemma', ideate: 'ollama:gemma', judge: 'ollama:gemma' };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => models });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;

  let st = await route('POST', '/api/networks', { title: 'Acme Festival', context: 'Acme Festival runs in Riverside Hall.' });
  const nid = st.network.id;
  st = await route('POST', `/api/networks/${nid}/problems`, { title: 'Few schools enter', detail: 'Riverside Hall is dear.' });
  st = await route('POST', `/api/networks/${nid}/facts`, { text: 'No events on Sundays.' });
  st = await route('POST', `/api/networks/${nid}/solutions`, { title: 'Schools week', pitch: 'A week for schools at £4,500.' });
  const sid = st.solutions[0].id;

  st = await route('POST', `/api/networks/${nid}/develop`, { solutionId: sid });
  const bid = st.board;
  let b = st.boards[0];
  assert.equal(b.versions.length, 1, 'the original idea is the first version');
  assert.equal(b.versions[0].dial, 'original');
  assert.equal(b.bestId, b.versions[0].id);
  assert.deepEqual(b.dials.map((d: any) => d.label), ['Who signs it off'], 'empty suggestions are dropped');
  assert.equal((await route('POST', `/api/networks/${nid}/develop`, { solutionId: sid })).board, bid, 'one board per idea');

  st = await route('POST', `/api/dev/${bid}/variants`, { dial: 'small' });
  b = st.boards[0];
  assert.equal(b.versions.length, 3);
  const pilot = b.versions.find((v: any) => v.title.includes('pilot'));
  assert.equal(b.bestId, pilot.id, 'the pilot beat the original');
  assert.equal(b.compares.length, 2, 'each new version was compared with the best so far');
  const cmp = calls.filter((c) => c.schemaName === 'compare');
  assert.equal(cmp.length, 4, 'each comparison is asked twice');
  assert.ok(cmp.every((c) => c.model === 'ollama:gemma'));
  assert.match(cmp[0].user, /The problems this idea was chosen to ease/);
  assert.match(cmp[0].user, /No events on Sundays/);
  assert.match(calls.find((c) => c.schemaName === 'variants')!.user, /Start small: The smallest first version/);

  // Discussion: facts go to the whole network; a rewrite is offered, then added as a version.
  st = await route('POST', `/api/dev/${bid}/discuss`, { text: 'Volunteers would run it.' });
  b = st.boards[0];
  assert.ok(st.facts.some((f: any) => f.text === 'The hall is free on Mondays.'));
  const rev = b.messages.at(-1).suggestions[0];
  assert.equal(rev.kind, 'revision');
  assert.equal(st.messages.length, 0, 'board talk stays out of the network threads');
  st = await route('POST', `/api/dev/${bid}/versions`, { title: rev.title, pitch: rev.detail, dial: 'discussion' });
  assert.equal(st.boards[0].versions.at(-1).dial, 'discussion');

  // Overrule the jury, then send the best back to the map.
  st = await route('POST', `/api/dev/${bid}/choose`, { versionId: pilot.id });
  assert.equal(st.boards[0].bestId, pilot.id);
  st = await route('POST', `/api/dev/${bid}/send`);
  assert.equal(st.solutions[0].title, pilot.title, 'the idea on the map is now the best version');
  assert.equal(st.boards[0].sentId, pilot.id);

  // The plan, checked against the facts: only real step numbers are kept.
  st = await route('POST', `/api/dev/${bid}/plan`);
  b = st.boards[0];
  assert.equal(b.plan.outcome, 'More schools.');
  assert.equal(b.planStatus, 'draft');
  assert.deepEqual(b.conflicts.map((c: any) => c.step), [1]);
  st = await route('POST', `/api/dev/${bid}/plan/agree`, {});
  assert.equal(st.boards[0].planStatus, 'agreed');
  assert.match(nw.handover(nid).summary, /# Agreed delivery plans[\s\S]*Book the hall on a Sunday — \*\*Chair\*\* · £0 ⚠ It books a Sunday/);

  // Names: only those really in the text are proposed; the list is saved by the user.
  const { found } = await route('POST', `/api/networks/${nid}/terms/find`);
  assert.deepEqual(found.map((t: any) => [t.term, t.label]), [['Riverside Hall', 'Place 1'], ['Acme Festival', 'Organisation A']], 'invented names are dropped');
  await route('PUT', `/api/networks/${nid}/terms`, { terms: found });
  const other = st.boards[0].versions.find((v: any) => v.id !== pilot.id && v.dial !== 'original');
  const { prompt } = await route('POST', `/api/dev/${bid}/prompt`, { kind: 'compare', x: other.id, y: pilot.id, money: true });
  assert.doesNotMatch(prompt, /Riverside Hall|Acme Festival/);
  assert.match(prompt, /Organisation A runs in Place 1/);
  assert.match(prompt, /RESULTS\nBREAKS A:/);
  st = await route('POST', `/api/dev/${bid}/results`, { x: other.id, y: pilot.id, text: 'RESULTS\nBREAKS A: none\nBREAKS B: Place 1 is shut\nDELIVERY: A\nGAP: A\nFOCUS: same\nREASON: Place 1 is shut on that day.\nEND RESULTS' });
  const back = st.boards[0].compares.at(-1);
  assert.equal(back.source, 'elsewhere');
  assert.equal(back.overall, 'x');
  assert.equal(back.breaksY, 'Riverside Hall is shut', 'labels are turned back into names');
  const plan = await route('POST', `/api/dev/${bid}/prompt`, { kind: 'plan' });
  assert.match(plan.prompt, /PLAN\nOUTCOME:/);
  st = await route('POST', `/api/dev/${bid}/plan/results`, { text: 'PLAN\nOUTCOME: Organisation A grows.\nSTEP: Book Place 1 | Chair | £0\nEND PLAN' });
  assert.equal(st.boards[0].plan.outcome, 'Acme Festival grows.');
  assert.equal(st.boards[0].planStatus, 'draft');
  // Issue 42: a pasted plan is checked against the facts straight away, like one written here.
  assert.equal(st.checked, true);
  assert.deepEqual(st.boards[0].conflicts.map((c: any) => c.step), [1]);

  // Issue 43: a new plan never replaces the old one. Gemma's plan is v1; the pasted one is v2, named on paste.
  let pv = st.boards[0].planVersions;
  assert.deepEqual(pv.map((v: any) => [v.title, v.source]), [['Plan v1', 'Gemma, on this computer'], ['Plan v2', 'pasted back from another AI']]);
  assert.equal(st.boards[0].planId, pv[1].id, 'the newest is in use');
  st = await route('POST', `/api/dev/${bid}/plan/results`, { title: ' Gemini ', text: 'PLAN\nOUTCOME: Organisation A doubles.\nSTEP: Call Place 1 | Chair | £0\nEND PLAN' });
  pv = st.boards[0].planVersions;
  assert.equal(pv[2].title, 'Plan v3 · Gemini');
  assert.equal(st.boards[0].plan.outcome, 'Acme Festival doubles.');
  // Switching back to v1 brings back its plan and its clashes; nothing is lost, and it goes back to draft.
  await route('POST', `/api/dev/${bid}/plan/agree`, {});
  st = await route('POST', `/api/dev/${bid}/plan/use`, { planId: pv[0].id });
  assert.equal(st.boards[0].plan.outcome, 'More schools.');
  assert.deepEqual(st.boards[0].conflicts.map((c: any) => c.step), [1]);
  assert.equal(st.boards[0].planStatus, 'draft');
  assert.equal(st.boards[0].planVersions.length, 3);
  // Editing changes only the version in use.
  st = await route('POST', `/api/dev/${bid}/plan/save`, { text: 'PLAN\nOUTCOME: Edited.\nEND PLAN' });
  pv = st.boards[0].planVersions;
  assert.deepEqual(pv.map((v: any) => v.plan.outcome), ['Edited.', 'Acme Festival grows.', 'Acme Festival doubles.']);
  // Renaming: tidied, never empty; a plan from another board is refused.
  st = await route('PATCH', `/api/dev/plans/${pv[0].id}`, { title: '  Gemma   first  try ' });
  assert.equal(st.boards[0].planVersions[0].title, 'Gemma first try');
  assert.throws(() => route('PATCH', `/api/dev/plans/${pv[0].id}`, { title: ' ' }), /name/);
  assert.throws(() => route('POST', `/api/dev/${bid}/plan/use`, { planId: 99999 }), /Not a plan on this board/);

  // Nothing on a board goes to a cloud model.
  models = { map: 'anthropic:claude-sonnet-5-5', ideate: 'openrouter:x', judge: 'anthropic:claude-sonnet-5-5' };
  await assert.rejects(route('POST', `/api/dev/${bid}/variants`, {}), /only use an AI model on this computer/);
  models = { map: 'ollama:gemma', ideate: 'openrouter:x', judge: 'anthropic:claude-sonnet-5-5' };
  const before = calls.length;
  await route('POST', `/api/dev/${bid}/variants`, {});
  assert.ok(calls.slice(before).every((c) => c.model === 'ollama:gemma'), 'a cloud role falls back to the local model');

  // Deleting the idea removes its board.
  st = await route('DELETE', `/api/solutions/${sid}`);
  assert.equal(st.boards.length, 0);
});

test('a board discussion offers a new problem or a different idea the user raised (issue 18); added only when accepted', async () => {
  let reply: any = {};
  const chat = async (r: ChatRequest) => {
    const value = r.schemaName === 'judge' ? { reason: 'Fine.', eases: [1], originality: 3, feasibility: 3, impact: 3 }
      : r.schemaName === 'dials' ? { dials: [] }
      : r.schemaName === 'brief' ? { challenge: 'How might we get more schools in?', constraints: [], criteria: [], openings: [] }
      : r.schemaName === 'devDiscuss' ? reply
      : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'ollama:gemma', ideate: 'ollama:gemma', judge: 'ollama:gemma' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  let st = await route('POST', '/api/networks', { title: 'Festival', context: 'A festival.' });
  const nid = st.network.id;
  st = await route('POST', `/api/networks/${nid}/problems`, { title: 'Few schools enter' });
  const pid = st.problems[0].id;
  await route('PATCH', `/api/problems/${pid}`, { ready: true });
  st = await route('POST', `/api/networks/${nid}/briefs`, { problemId: pid });
  const brief = st.briefs[0].id;
  st = await route('POST', `/api/networks/${nid}/solutions`, { title: 'Schools week', pitch: 'A week just for schools in the hall.', briefId: brief });
  const sid = st.selected;
  st = await route('POST', `/api/networks/${nid}/develop`, { solutionId: sid });
  const bid = st.board;

  reply = {
    reply: 'Noted.', changed: true, title: 'Schools week run by volunteers', pitch: 'Volunteers run a week just for schools.', facts: [],
    newProblems: [
      { quote: 'Volunteers are burning out.', title: 'Volunteers are burning out', detail: 'The same five people do everything.' },
      { quote: 'Volunteers are burning out', title: 'few schools enter', detail: 'already on the map' },
      { quote: 'How will you fund the sound system?', title: 'No money for sound', detail: 'Its own worry, not the user’s.' },
    ],
    newIdeas: [
      { quote: 'pupils could make a podcast instead', title: 'A schools podcast', detail: 'Pupils record a podcast about the festival.' },
      { quote: 'pupils could make a podcast', title: 'Schools week', detail: 'A week just for schools in the hall.' },
      { quote: 'Sell tickets online through a booking system', title: 'Online ticketing', detail: 'Its own idea.' },
    ],
  };
  st = await route('POST', `/api/dev/${bid}/discuss`, { text: 'Volunteers are burning out. Maybe pupils could make a podcast instead.' });
  let offers = st.boards[0].messages.at(-1).suggestions;
  assert.deepEqual(offers.map((x: any) => [x.kind, x.title]), [['revision', 'Schools week run by volunteers'], ['problem', 'Volunteers are burning out'], ['idea', 'A schools podcast']],
    'problems already on the map, the board idea itself, and anything the user did not say are not offered');
  assert.equal(st.problems.length, 1, 'nothing is added before it is accepted');
  assert.equal(st.solutions.length, 1);

  // Adding the rewrite as a version keeps the other offers.
  st = await route('POST', `/api/dev/${bid}/versions`, { title: offers[0].title, pitch: offers[0].detail, dial: 'discussion' });
  offers = st.boards[0].messages.at(-1).suggestions;
  assert.deepEqual(offers.map((x: any) => x.kind), ['problem', 'idea']);

  st = await route('POST', `/api/dev/${bid}/suggestion`, { ...offers[0], accept: true });
  assert.deepEqual(st.problems.map((p: any) => p.title), ['Few schools enter', 'Volunteers are burning out']);
  st = await route('POST', `/api/dev/${bid}/suggestion`, { ...offers[1], accept: true });
  const idea = st.solutions.find((s: any) => s.id === st.added);
  assert.deepEqual([idea.title, idea.kind, idea.briefId, idea.feasibility], ['A schools podcast', 'yours', brief, 3], 'in the same brief, judged at once');
  assert.ok(st.boards.some((x: any) => x.solutionId === st.added), 'an idea added from the discussion gets its own board');
  assert.deepEqual(st.boards.find((x: any) => x.id === bid).messages.at(-1).suggestions, [], 'accepted offers are cleared');

  // Ignoring removes the offer and adds nothing.
  reply = { ...reply, changed: false, title: 'Schools week', pitch: 'A week just for schools in the hall.', newProblems: [{ quote: 'the roof leaks', title: 'The hall roof leaks', detail: 'Rain stops events.' }], newIdeas: [] };
  st = await route('POST', `/api/dev/${bid}/discuss`, { text: 'Also the roof leaks.' });
  const leak = st.boards[0].messages.at(-1).suggestions[0];
  st = await route('POST', `/api/dev/${bid}/suggestion`, { ...leak, accept: false });
  assert.equal(st.problems.length, 2);
  assert.deepEqual(st.boards[0].messages.at(-1).suggestions, []);
});

test('a long jury reason ends at a full sentence, never mid-word (issue 31)', () => {
  assert.equal(clip('Short and whole.', 100), 'Short and whole.');
  const long = 'The first point is sound. The second point is also sound. Crucially, it ignores the founder.';
  assert.equal(clip(long, 70), 'The first point is sound. The second point is also sound.');
  // No sentence end late enough: cut at the last whole word instead.
  assert.equal(clip('One very long sentence with no stop that just keeps going on and on', 30), 'One very long sentence with no…');
  assert.equal(clip(undefined, 10), '');
});

test('your own thought: worked into the idea as a version, or logged as a new idea; a version spun off (issue 34)', async () => {
  const calls: ChatRequest[] = [];
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    const value = r.schemaName === 'judge' ? { reason: 'Fine.', eases: [1], originality: 3, feasibility: 3, impact: 3 }
      : r.schemaName === 'dials' ? { dials: [] }
      : r.schemaName === 'brief' ? { challenge: 'How might we get more schools in?', constraints: [], criteria: [], openings: [] }
      : r.schemaName === 'thought' ? { title: 'Schools week with a parents’ evening', pitch: 'A week for schools that ends with a parents’ evening.', change: 'Adds a parents’ evening.', thoughtSentence: 'A week for schools that ends with a parents’ evening.' }
      : r.schemaName === 'newIdea' ? { title: 'A school choir trail', pitch: 'Choirs sing at shops across town.' }
      // The fake jury prefers whichever version mentions parents.
      : r.schemaName === 'compare' ? ((w) => ({ breaksA: '', breaksB: '', reason: 'It reaches parents.', delivery: w, gap: w, focus: w }))((r.user.split('Version A:\n')[1] ?? '').split('\n\nVersion B:')[0].includes('parents') ? 'A' : 'B')
      : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'ollama:gemma', ideate: 'ollama:gemma', judge: 'ollama:gemma' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  let st = await route('POST', '/api/networks', { title: 'Festival', context: 'A festival.' });
  const nid = st.network.id;
  st = await route('POST', `/api/networks/${nid}/problems`, { title: 'Few schools enter' });
  await route('PATCH', `/api/problems/${st.problems[0].id}`, { ready: true });
  st = await route('POST', `/api/networks/${nid}/briefs`, { problemId: st.problems[0].id });
  const brief = st.briefs[0].id;
  st = await route('POST', `/api/networks/${nid}/solutions`, { title: 'Schools week', pitch: 'A week just for schools in the hall.', briefId: brief });
  const sid = st.selected;
  st = await route('POST', `/api/networks/${nid}/develop`, { solutionId: sid });
  const bid = st.board;

  await assert.rejects(async () => route('POST', `/api/dev/${bid}/thought`, { text: '  ' }), /Write your thought/);

  // Worked in: a version that carries the thought, compared with the best (and here it wins).
  st = await route('POST', `/api/dev/${bid}/thought`, { text: 'Parents should come at the end of the week.' });
  const v = st.boards[0].versions.find((x: any) => x.id === st.selected);
  assert.deepEqual([v.dial, v.title], ['thought', 'Schools week with a parents’ evening']);
  assert.match(v.change, /^Your thought: Parents should come/);
  assert.match(calls.find((c) => c.schemaName === 'thought')!.user, /The user's thought:\nParents should come at the end of the week\./);
  assert.equal(st.boards[0].bestId, v.id, 'compared with the best straight away');
  assert.equal(st.solutions.length, 1, 'a version is not a new idea');

  // Logged as a new idea: titled and tidied, your own, same brief, judged at once.
  st = await route('POST', `/api/dev/${bid}/idea`, { text: 'what about choirs singing in shops around town' });
  let idea = st.solutions.find((s: any) => s.id === st.added);
  assert.deepEqual([idea.title, idea.pitch, idea.kind, idea.briefId, idea.feasibility], ['A school choir trail', 'Choirs sing at shops across town.', 'yours', brief, 3]);
  // Issue 41: an idea made from a board gets its own board, with its original version; the board you were on stays.
  const nb = st.boards.find((x: any) => x.solutionId === st.added);
  assert.ok(nb, 'the new idea has a board');
  assert.deepEqual(nb.versions.map((x: any) => [x.dial, x.title]), [['original', 'A school choir trail']]);
  assert.ok(st.boards.some((x: any) => x.id === bid), 'the board it came from is still there');

  // Spun off: the version itself becomes an idea, branched from the board's idea.
  const orig = st.boards.find((x: any) => x.id === bid).versions.find((x: any) => x.dial === 'original');
  st = await route('POST', `/api/dev/${bid}/idea`, { versionId: v.id });
  idea = st.solutions.find((s: any) => s.id === st.added);
  assert.deepEqual([idea.title, idea.kind, idea.parents, idea.briefId, idea.feasibility], [v.title, 'ideate', [sid], brief, 3]);
  assert.equal(st.solutions.length, 3);
  assert.ok(st.boards.some((x: any) => x.solutionId === st.added), 'a spun-off idea gets its own board too');
  await assert.rejects(async () => route('POST', `/api/dev/${bid}/idea`, { versionId: 9999 }), /Not a version on this board/);
  assert.ok(orig, 'the original stays on the board');
});

test('a version written from your thought must carry it in the pitch (issue 34)', () => {
  const thought = 'The graduates should be paid a wage by the SME from week one, even if small, so they are employees not volunteers.';
  // What Gemma 12B did: renamed it "Paid" and copied the old pitch.
  const old = 'Shift the graduate’s role from trainee to junior consultant by providing them with pre-licensed methodologies.';
  assert.equal(carriesThought({ pitch: old, thoughtSentence: old }, thought, old), false);
  assert.equal(carriesThought({ pitch: old, thoughtSentence: 'Graduates are paid a wage by the SME from week one.' }, thought, old), false, 'the sentence must be in the pitch');
  const good = 'Each SME pays its graduate a small wage from week one, so they join as employees. The rest follows.';
  assert.equal(carriesThought({ pitch: good, thoughtSentence: 'Each SME pays its graduate a small wage from week one, so they join as employees.' }, thought, old), true);
});

test('merging ideas that have boards merges their boards, from either canvas; old combines are tidied on start (issue 36)', async () => {
  const calls: ChatRequest[] = [];
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    const value = r.schemaName === 'judge' ? { reason: 'Fine.', eases: [1], originality: 3, feasibility: 3, impact: 3 }
      : r.schemaName === 'dials' ? { dials: [] }
      : r.schemaName === 'brief' ? { challenge: 'How might we get more schools in?', constraints: [], criteria: [], openings: [] }
      : r.schemaName === 'thought' ? { title: 'Schools week with a parents’ evening', pitch: 'A week for schools that ends with a parents’ evening.', change: 'Adds it.', thoughtSentence: 'A week for schools that ends with a parents’ evening.' }
      : r.schemaName === 'devDiscuss' ? { reply: 'Who runs the hall?', changed: false, title: '', pitch: '', facts: [], newProblems: [], newIdeas: [] }
      : r.schemaName === 'combine' ? { title: 'Schools festival', core: 'One schools festival.', actions: ['Teachers: enter'], eases: [1] }
      : r.schemaName === 'compare' ? ((w) => ({ breaksA: '', breaksB: '', reason: 'It reaches parents.', delivery: w, gap: w, focus: w }))((r.user.split('Version A:\n')[1] ?? '').split('\n\nVersion B:')[0].includes('parents') ? 'A' : 'B')
      : {};
    return { value, costUsd: 0 };
  };
  const repo = openNetworkDb(':memory:');
  const models = () => ({ map: 'ollama:gemma', ideate: 'ollama:gemma', judge: 'ollama:gemma' });
  const nw = createNetworks({ repo, chat, models });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  let st = await route('POST', '/api/networks', { title: 'Festival', context: 'A festival.' });
  const nid = st.network.id;
  st = await route('POST', `/api/networks/${nid}/problems`, { title: 'Few schools enter' });
  await route('PATCH', `/api/problems/${st.problems[0].id}`, { ready: true });
  st = await route('POST', `/api/networks/${nid}/briefs`, { problemId: st.problems[0].id });
  const brief = st.briefs[0].id;
  const idea = async (title: string) => (await route('POST', `/api/networks/${nid}/solutions`, { title, pitch: `${title}, in the hall.`, briefId: brief })).selected;
  const board = async (sid: number) => (await route('POST', `/api/networks/${nid}/develop`, { solutionId: sid })).board;
  const a = await idea('Schools week'), b = await idea('Teacher packs');
  const ba = await board(a), bb = await board(b);
  st = await route('POST', `/api/dev/${ba}/thought`, { text: 'Parents should come at the end of the week.' });
  await route('POST', `/api/dev/${bb}/discuss`, { text: '' });

  // Merging (from either canvas it is the same call): one board for the combined idea.
  st = await route('POST', `/api/networks/${nid}/combine`, { ids: [a, b], aside: true });
  const c = st.selected;
  assert.match(calls.filter((x) => x.schemaName === 'combine').at(-1)!.user, /Idea 1: Schools week with a parents’ evening: A week for schools that ends/, 'the combine starts from the honed version');
  assert.deepEqual(st.boards.map((x: any) => x.solutionId), [c], 'the old boards leave ③ Develop with their ideas');
  const nb = st.boards[0];
  assert.deepEqual(nb.versions.map((v: any) => [v.dial, v.title]), [['original', 'Schools festival'], ['merged', 'Schools week with a parents’ evening'], ['merged', 'Teacher packs']]);
  assert.match(nb.versions[1].change, /From the board for “Schools week”/);
  assert.deepEqual(nb.earlier.map((e: any) => [e.title, e.messages.length]), [['Schools week', 0], ['Teacher packs', 1]]);
  assert.deepEqual(st.solutions.filter((s: any) => !s.aside).map((s: any) => s.id), [c]);

  // Bringing an old idea back and developing it gives its board back, with its versions.
  await route('POST', `/api/solutions/${a}/aside`, { aside: false });
  st = await route('POST', `/api/networks/${nid}/develop`, { solutionId: a });
  assert.equal(st.board, ba);
  assert.equal(st.boards.find((x: any) => x.id === ba).versions.length, 2);
  await route('POST', `/api/solutions/${a}/aside`, { aside: true });

  // Boards left behind by a combine made before this existed are merged when the app starts.
  const d = await idea('Choir trail'), e = await idea('Shop window art');
  const bd = await board(d);
  st = await route('POST', `/api/networks/${nid}/combine`, { ids: [d, e], aside: false });
  const f = st.selected;
  await route('POST', `/api/solutions/${d}/aside`, { aside: true });
  await route('POST', `/api/solutions/${e}/aside`, { aside: true });
  await board(f);
  assert.ok(nw.state(nid).boards.some((x: any) => x.id === bd), 'still an orphan before the restart');
  const again = createNetworks({ repo, chat, models });
  const after = again.state(nid).boards;
  assert.ok(!after.some((x: any) => x.id === bd || x.id === ba));
  const fb = after.find((x: any) => x.solutionId === f);
  assert.deepEqual(fb.versions.map((v: any) => v.dial), ['original', 'merged']);
  assert.equal(createNetworks({ repo, chat, models }).state(nid).boards.find((x: any) => x.solutionId === f).versions.length, 2, 'nothing is added the second time');
});

test('renaming an idea renames its board too, with no judging (issue 37)', async () => {
  let judged = 0;
  const chat = async (r: ChatRequest) => {
    if (r.schemaName === 'judge') judged++;
    const value = r.schemaName === 'judge' ? { reason: 'Fine.', eases: [], originality: 3, feasibility: 3, impact: 3 } : r.schemaName === 'dials' ? { dials: [] } : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'ollama:gemma', ideate: 'ollama:gemma', judge: 'ollama:gemma' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  let st = await route('POST', '/api/networks', { title: 'Festival', context: 'A festival.' });
  const nid = st.network.id;
  st = await route('POST', `/api/networks/${nid}/solutions`, { title: 'Schools week', pitch: 'A week for schools.' });
  const sid = st.selected;
  st = await route('POST', `/api/networks/${nid}/develop`, { solutionId: sid });
  const before = judged;
  st = await route('PATCH', `/api/solutions/${sid}/title`, { title: '  Schools  festival week ' });
  const s = st.solutions.find((x: any) => x.id === sid);
  assert.deepEqual([s.title, s.pitch], ['Schools festival week', 'A week for schools.']);
  assert.equal(st.boards.find((b: any) => b.solutionId === sid).solutionId, sid, 'the board shows the idea’s own title');
  assert.equal(judged, before, 'a new name is not judged again');
  await assert.rejects(async () => route('PATCH', `/api/solutions/${sid}/title`, { title: '   ' }), /Give the idea a name/);

  // Sending the board's best version back updates the pitch and keeps your name.
  const bid = st.boards.find((b: any) => b.solutionId === sid).id;
  await route('POST', `/api/dev/${bid}/versions`, { title: 'A version title', pitch: 'A sharper week for schools.', compare: false });
  const vid = nw.state(nid).boards[0].versions.at(-1).id;
  await route('POST', `/api/dev/${bid}/choose`, { versionId: vid });
  st = await route('POST', `/api/dev/${bid}/send`);
  const sent = st.solutions.find((x: any) => x.id === sid);
  assert.deepEqual([sent.title, sent.pitch], ['Schools festival week', 'A sharper week for schools.']);
});
