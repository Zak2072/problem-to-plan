// Research results: each fact lands on the problem it bears on, not all on the whole situation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNetworks, openNetworkDb } from '../server/network.ts';
import { parseResults, researchPrompt } from '../server/handoff.ts';
import type { ChatRequest } from '../server/providers.ts';

test('the research prompt numbers the problems and asks for each fact’s PROBLEM; "general" reads as 0', () => {
  const s: any = { network: { title: 'F', context: '' }, problems: [{ id: 7, title: 'Few schools', detail: '' }, { id: 9, title: 'High rent', detail: '' }], links: [], facts: [], questions: [], solutions: [], analysis: { rootCauses: [], loops: [] } };
  const prompt = researchPrompt(s, { id: 1, problemId: null, text: 'Q?', why: '', kind: 'research', status: 'open', answer: '' } as any, 'research');
  assert.match(prompt, /THE PROBLEMS WE ARE WORKING ON \(use these numbers in PROBLEM\):\n1\. Few schools\n2\. High rent/);
  assert.match(prompt, /\| PROBLEM: <the number of the problem it bears on most, or "general">/);
  const r = parseResults('RESULTS\nFACT: a | PROBLEM: 2\nFACT: b | PROBLEM: general\nFACT: c\nEND RESULTS')!;
  assert.deepEqual(r.facts.map((f) => f.problem), [2, 0, undefined]);
});

test('a whole-situation question: tagged facts keep their problem, untagged ones are placed by the local model', async () => {
  const calls: ChatRequest[] = [];
  const nw = createNetworks({
    repo: openNetworkDb(':memory:'), models: () => ({ map: 'm', ideate: 'm', judge: 'm' }),
    chat: async (r: ChatRequest) => { calls.push(r); return { value: r.schemaName === 'placefacts' ? { places: [{ fact: 1, problem: 2 }, { fact: 2, problem: 0 }] } : {}, costUsd: 0 }; },
  });
  const { network } = nw.create({ title: 'F', context: '' });
  for (const t of ['Few schools enter', 'High hall rent']) nw.addProblem(network.id, { title: t });
  const [schools, rent] = nw.state(network.id).problems.map((p: any) => p.id);
  const st = nw.addQuestion(network.id, { text: 'What do similar festivals do?', problemId: null });
  const qid = st.questions.at(-1).id;
  const r: any = await nw.readResults(qid, { text: 'RESULTS\nANSWER: x\nFACT: Schools enter less after Covid. | PROBLEM: 1\nFACT: Town Hall rent rose 30%.\nFACT: The arts sector shrank.\nFACT: Councils cut grants. | PROBLEM: general\nEND RESULTS' });
  assert.deepEqual(r.proposal.facts.map((f: any) => f.problemId), [schools, rent, null, null]);
  const placing = calls.filter((c) => c.schemaName === 'placefacts');
  assert.equal(placing.length, 1);
  assert.match(placing[0].user, /The facts:\n1\. Town Hall rent rose 30%\.\n2\. The arts sector shrank\.$/m, 'only the untagged facts are asked about');
});

test('a question about one problem: its facts stay there, and nothing is asked', async () => {
  let asked = 0;
  const nw = createNetworks({
    repo: openNetworkDb(':memory:'), models: () => ({ map: 'm', ideate: 'm', judge: 'm' }),
    chat: async () => { asked++; return { value: {}, costUsd: 0 }; },
  });
  const { network } = nw.create({ title: 'F', context: '' });
  nw.addProblem(network.id, { title: 'Few schools enter' });
  const pid = nw.state(network.id).problems[0].id;
  const st = nw.addQuestion(network.id, { text: 'How many schools?', problemId: pid });
  const r: any = await nw.readResults(st.questions.at(-1).id, { text: 'RESULTS\nFACT: There are 40 schools.\nEND RESULTS' });
  assert.deepEqual(r.proposal.facts.map((f: any) => f.problemId), [pid]);
  assert.equal(asked, 0);
});

test('research replies suggest new problems, minus ones already on the list', async () => {
  const nw = createNetworks({
    repo: openNetworkDb(':memory:'), models: () => ({ map: 'm', ideate: 'm', judge: 'm' }),
    chat: async () => ({ value: {}, costUsd: 0 }),
  });
  const { network } = nw.create({ title: 'F', context: '' });
  nw.addProblem(network.id, { title: 'High hall rent' });
  const pid = nw.state(network.id).problems[0].id;
  const st = nw.addQuestion(network.id, { text: 'Why?', problemId: pid });
  const r: any = await nw.readResults(st.questions.at(-1).id, { text: 'RESULTS\nFACT: x\nNEW PROBLEM: No volunteers under 40 — the committee is ageing\nNEW PROBLEM: The hall rent is high — already known\nEND RESULTS' });
  assert.deepEqual(r.proposal.problems, [{ title: 'No volunteers under 40', detail: 'the committee is ageing' }]);
});

test('the link review marks the newest fact, so the page can count facts learned since', async () => {
  const nw = createNetworks({
    repo: openNetworkDb(':memory:'), models: () => ({ map: 'm', ideate: 'm', judge: 'm' }),
    chat: async (r: ChatRequest) => ({ value: r.schemaName === 'links' ? { links: [] } : r.schemaName === 'structure' ? { duplicates: [], missing: [] } : {}, costUsd: 0 }),
  });
  const { network } = nw.create({ title: 'F', context: '' });
  for (const t of ['Rent', 'Deficit']) nw.addProblem(network.id, { title: t });
  for (const t of ['a', 'b', 'c']) nw.addFact(network.id, { problemId: null, text: t });
  assert.equal(nw.state(network.id).network.mappedFactId, 0);
  await nw.mapLinks(network.id);
  const s: any = nw.state(network.id);
  assert.equal(s.network.mappedFactId, Math.max(...s.facts.map((f: any) => f.id)));
});

test('prompts cap the facts: own facts first, then the surest, then the newest; the rest are noted', async () => {
  const { fitFacts, FACT_BUDGET } = await import('../server/network.ts');
  const f = (id: number, text: string, source = '', confidence = '') => ({ id, problemId: null, text, source, confidence, questionId: null, documentId: null });
  const r = fitFacts([f(1, 'a'.repeat(50), 'web', 'low'), f(2, 'b'.repeat(50)), f(3, 'c'.repeat(50), 'web', 'high'), f(4, 'd'.repeat(50), 'web', 'high')], 100);
  assert.deepEqual(r.kept.map((t) => t[0]), ['b'], 'only the user’s own fits with its source tag room');
  assert.equal(r.left, 3);
  const r2 = fitFacts([f(1, 'a'.repeat(50), 'web', 'low'), f(2, 'b'.repeat(50)), f(3, 'c'.repeat(50), 'web', 'high'), f(4, 'd'.repeat(50), 'web', 'high')], 220);
  assert.deepEqual(r2.kept.map((t) => t[0]), ['b', 'd', 'c'], 'then high confidence, newest first');
  // A big network: every prompt stays within Ollama's 32k context.
  let biggest = 0;
  const nw = createNetworks({
    repo: openNetworkDb(':memory:'), models: () => ({ map: 'm', ideate: 'm', judge: 'm' }),
    chat: async (q: ChatRequest) => { biggest = Math.max(biggest, q.system.length + q.user.length); return { value: {}, costUsd: 0 }; },
  });
  const { network } = nw.create({ title: 'F', context: 'A big one.' });
  for (let p = 0; p < 16; p++) nw.addProblem(network.id, { title: `Problem ${p}` });
  const pids = nw.state(network.id).problems.map((p: any) => p.id);
  for (let i = 0; i < 300; i++) nw.addFact(network.id, { problemId: i % 5 === 0 ? null : pids[i % 16], text: `Fact ${i}: ${'x'.repeat(260)}` });
  await nw.discuss(network.id, { problemId: pids[0], text: 'x' });
  assert.ok(biggest < (FACT_BUDGET.situation + FACT_BUDGET.problems) * 1.3, `prompt ${biggest} characters`);
});
