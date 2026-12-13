// Issue 19: strategy principles built into ① Problems, through a Gemma-sized skill.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyze, bottleneckCandidates } from '../public/js/network.js';
import { causeGuessText, createNetworks, NO_BOTTLENECK, openNetworkDb, wantsCauseGuess } from '../server/network.ts';
import { MOVES, parseMoves, PRINCIPLES_FILE } from '../server/principles.ts';
import { researchPrompt } from '../server/handoff.ts';
import type { ChatRequest } from '../server/providers.ts';

test('the lite skill holds the four moves, and a missing one stops start-up', () => {
  for (const m of ['cause-guess', 'structure', 'outside-view', 'bottleneck'] as const) assert.ok(MOVES[m].length > 100, m);
  assert.ok(!MOVES['cause-guess'].includes('## '), 'a section stops at the next heading');
  const text = readFileSync(PRINCIPLES_FILE, 'utf8');
  assert.ok(text.split(/\s+/).length < 700, 'short enough for Gemma');
  assert.throws(() => parseMoves(text.replace('## bottleneck', '## other')), /missing the section\(s\): bottleneck/);
});

test('the guess at the cause: offered after the 2nd answer, then every 3rd; a solution is dropped', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map(wantsCauseGuess), [false, false, true, false, false, true, false, false, true]);
  assert.equal(causeGuessText('Choirs do not hear about it because entries rely on one teacher.', 'If most entries came from new teachers.'),
    'My guess at the cause: Choirs do not hear about it because entries rely on one teacher.\nWhat would prove me wrong: If most entries came from new teachers.');
  assert.equal(causeGuessText('Guess: the rent rose.', ''), 'My guess at the cause: the rent rose.');
  assert.equal(causeGuessText('The festival should launch a schools programme.', 'x'), '');
  assert.equal(causeGuessText('We need to hire a marketer.', 'x'), '');
  assert.equal(causeGuessText('', 'x'), '');
});

test('bottleneck candidates come from the map: root causes and key links in or upstream of the brief', () => {
  // 1 → 2 → 3 → 4, and 5 on its own.
  const ps = [1, 2, 3, 4, 5].map((id) => ({ id }));
  const a = analyze(ps, [{ from: 1, to: 2 }, { from: 2, to: 3 }, { from: 3, to: 4 }]);
  assert.deepEqual(bottleneckCandidates(a, [4]).map((c) => c.id), [1, 2], 'upstream root cause first, then the key link');
  assert.deepEqual(bottleneckCandidates(a, [5]), [], 'nothing drives an unlinked problem');
  assert.deepEqual(bottleneckCandidates(a, [3, 4]).map((c) => [c.id, c.covers]), [[1, 2], [2, 2]]);
});

function setup(reply: (r: ChatRequest) => any) {
  const calls: ChatRequest[] = [];
  const nw = createNetworks({
    repo: openNetworkDb(':memory:'), models: () => ({ map: 'm', ideate: 'm', judge: 'm' }),
    chat: async (r: ChatRequest) => { calls.push(r); return { value: reply(r), costUsd: 0 }; },
  });
  return { nw, calls };
}
const discussReply = (guess: string) => ({ reply: 'Thanks. Who books the hall?', detail: '', facts: [], newProblems: [], researchQuestions: [], causeGuess: guess, wouldDisprove: 'If bookings were up.' });

test('Discuss asks for the guess on the 2nd answer only, and shows it under the reply', async () => {
  let guess = 'Entries fell because the one teacher who organised them retired.';
  const { nw, calls } = setup((r) => (r.schemaName === 'discuss' ? discussReply(guess) : {}));
  const { network } = nw.create({ title: 'F', context: 'A festival.' });
  const st = nw.addProblem(network.id, { title: 'Few schools enter' });
  const pid = st.problems[0].id;
  await nw.discuss(network.id, { problemId: pid, text: 'About 10 schools.' });
  assert.doesNotMatch(calls.at(-1)!.user, /best guess/);
  assert.match(calls.at(-1)!.user, /"causeGuess" and "wouldDisprove" must be empty/);
  let s = await nw.discuss(network.id, { problemId: pid, text: 'It used to be 30.' });
  assert.match(calls.at(-1)!.user, /never a solution/);
  assert.equal(s.messages.at(-1).text, `Thanks. Who books the hall?\n\nMy guess at the cause: ${guess}\nWhat would prove me wrong: If bookings were up.`);
  s = await nw.discuss(network.id, { problemId: pid, text: 'Yes.' });
  assert.equal(s.messages.at(-1).text, 'Thanks. Who books the hall?', 'a guess returned when not asked for is ignored');
  await nw.discuss(network.id, { problemId: pid, text: 'No.' });
  guess = 'The festival should run a schools roadshow.';
  s = await nw.discuss(network.id, { problemId: pid, text: 'Maybe.' });
  assert.match(calls.at(-1)!.user, /never a solution/, '5th answer: asked again');
  assert.equal(s.messages.at(-1).text, 'Thanks. Who books the hall?', 'a solution dressed as a guess is dropped');
});

test('briefs: the bottleneck must be one of the map\'s candidates, or the brief says none stands out', async () => {
  let pick = 0;
  const { nw, calls } = setup((r) => (r.schemaName === 'brief'
    ? { challenge: 'How might we get schools back?', constraints: ['x'], criteria: ['y'], openings: [], bottleneckProblem: pick, bottleneck: 'Bottleneck: The rent eats the budget that paid for outreach.' }
    : {}));
  const { network } = nw.create({ title: 'F', context: 'A festival.' });
  for (const t of ['High hall rent', 'No outreach budget', 'Few schools enter', 'Website is dated']) nw.addProblem(network.id, { title: t });
  const [rent, budget, schools, web] = nw.state(network.id).problems.map((p: any) => p.id);
  nw.applyLinks(network.id, { add: [{ from: rent, to: budget }, { from: budget, to: schools }] });
  for (const p of [schools, web]) nw.updateProblem(p, { ready: true });

  pick = 1; // the rent: a root cause upstream of problem 3
  let st = await nw.writeBrief(network.id, { problemId: schools });
  assert.match(calls.at(-1)!.user, /Bottleneck candidates \(from the map's root causes and key links\):\n- 1\. High hall rent — root cause; upstream of this brief; drives 1 of the brief's problems and 2 on the whole map\n\n/, 'a link with only one problem downstream is not a key link');
  let b = st.briefs.find((x: any) => x.problemId === schools);
  assert.equal(b.bottleneckId, rent);
  assert.equal(b.bottleneck, 'The rent eats the budget that paid for outreach.');

  pick = 4; // the website: not a candidate, so Gemma invented it
  st = await nw.writeBrief(network.id, { problemId: schools });
  b = st.briefs.find((x: any) => x.problemId === schools);
  assert.equal(b.bottleneckId, null);
  assert.equal(b.bottleneck, NO_BOTTLENECK(true));

  pick = 4; // an unlinked problem has no candidates at all
  st = await nw.writeBrief(network.id, { problemId: web });
  assert.match(calls.at(-1)!.user, /Bottleneck candidates: none/);
  assert.equal(st.briefs.find((x: any) => x.problemId === web).bottleneck, NO_BOTTLENECK(false));
});

test('folding a repeated problem into another moves its links, facts, discussion and ideas', async () => {
  const { nw } = setup(() => ({}));
  const { network } = nw.create({ title: 'F', context: '' });
  for (const t of ['Low ticket sales', 'Few tickets sold', 'Rent', 'Volunteers']) nw.addProblem(network.id, { title: t, detail: t + '.' });
  const [keep, drop, rent, vol] = nw.state(network.id).problems.map((p: any) => p.id);
  nw.applyLinks(network.id, { add: [{ from: rent, to: drop }, { from: drop, to: vol }, { from: keep, to: drop }] });
  nw.addFact(network.id, { problemId: drop, text: 'Sales fell 20%.' });
  nw.addSolution(network.id, { title: 'Idea', pitch: 'p' });
  const st = nw.applyLinks(network.id, { merge: [{ keep, drop }], newProblems: [{ title: 'No box office', detail: 'd' }] });
  assert.deepEqual(st.applied, { added: 0, removed: 0, problemsAdded: 1, merged: 1 });
  assert.deepEqual(st.problems.map((p: any) => p.title), ['Low ticket sales', 'Rent', 'Volunteers', 'No box office']);
  assert.equal(st.problems[0].detail, 'Low ticket sales. Few tickets sold.');
  assert.deepEqual(st.links.map((l: any) => [l.from, l.to]).sort(), [[keep, vol], [rent, keep]].sort(), 'no self-link left behind');
  assert.equal(st.facts.find((f: any) => f.text === 'Sales fell 20%.').problemId, keep);
});

test('the research hand-off always asks how similar organisations got on; a Sheets brief does not', () => {
  const s: any = { network: { title: 'F', context: '' }, problems: [{ id: 1, title: 'Few schools', detail: '' }], links: [], facts: [], questions: [], solutions: [], analysis: { rootCauses: [], loops: [] } };
  const q: any = { id: 1, problemId: 1, text: 'How many schools are there?', why: '', kind: 'research', status: 'open', answer: '' };
  assert.match(researchPrompt(s, q, 'research'), /how have similar organisations got on when they tried to fix this problem\?/);
  assert.match(researchPrompt(s, { ...q, problemId: null }, 'research'), /fix the problems in this situation\?/);
  assert.doesNotMatch(researchPrompt(s, q, 'sheets'), /similar organisations/);
});

test('link review: a pair that is cause and effect is not offered as a duplicate', async () => {
  const { nw } = setup((r) => (r.schemaName === 'structure' ? { duplicates: [
    { a: 1, b: 2, why: 'Same thing.' }, // linked on the map
    { a: 1, b: 3, why: 'Fixing the rent would resolve the deficit.' },
    { a: 3, b: 4, why: 'The rent is the main driver of the deficit.' },
    { a: 1, b: 4, why: 'Both say the hall now costs more to hire.' },
  ], missing: [] } : r.schemaName === 'links' ? { links: [] } : {}));
  const { network } = nw.create({ title: 'F', context: '' });
  for (const t of ['Rent rose', 'Deficit', 'Costs high', 'Hire costs more']) nw.addProblem(network.id, { title: t });
  const [p1, p2, , p4] = nw.state(network.id).problems.map((p: any) => p.id);
  nw.addLink(network.id, { from: p1, to: p2 });
  const st: any = await nw.mapLinks(network.id);
  assert.deepEqual(st.proposal.duplicates.map((d: any) => [d.a, d.b]), [[p1, p4]]);
});
