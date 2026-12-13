// Problem networks: the graph logic, and the whole flow against a fake LLM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, leverage, nextBriefMove, nextNetworkMove, reachOf, readiness } from '../public/js/network.js';
import { createNetworks, networkRoute, openNetworkDb, shorten } from '../server/network.ts';
import type { ChatRequest } from '../server/providers.ts';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const P = (...ids: number[]) => ids.map((id) => ({ id, title: `P${id}` }));
const L = (...pairs: [number, number][]) => pairs.map(([from, to]) => ({ from, to }));

test('downstream follows chains, and a root cause drives the most', () => {
  // 1 → 2 → 3, 1 → 4, 5 alone
  const a = analyze(P(1, 2, 3, 4, 5), L([1, 2], [2, 3], [1, 4]));
  assert.deepEqual(a.nodes.get(1)!.downstream.sort(), [2, 3, 4]);
  assert.deepEqual(a.nodes.get(2)!.downstream, [3]);
  assert.equal(a.nodes.get(1)!.level, 0);
  assert.equal(a.nodes.get(3)!.level, 2);
  assert.equal(a.rootCauses[0], 1);
  assert.ok(!a.rootCauses.includes(5));
});

test('a vicious circle is one loop on one level, and links to unknown problems are ignored', () => {
  // 1 → 2 → 3 → 2 (2 and 3 feed each other), 3 → 4
  const a = analyze(P(1, 2, 3, 4), L([1, 2], [2, 3], [3, 2], [3, 4], [9, 1], [4, 4]));
  assert.equal(a.loops.length, 1);
  assert.deepEqual([...a.loops[0]].sort(), [2, 3]);
  assert.equal(a.nodes.get(2)!.level, a.nodes.get(3)!.level);
  assert.equal(a.nodes.get(4)!.level, a.nodes.get(2)!.level + 1);
  assert.equal(a.nodes.get(1)!.loop, null);
  assert.ok(a.nodes.get(2)!.loop);
});

test('reach adds what is downstream; leverage weighs reach by quality', () => {
  const a = analyze(P(1, 2, 3, 4), L([1, 2], [2, 3]));
  assert.deepEqual(reachOf([1], a).sort(), [1, 2, 3]);
  assert.deepEqual(reachOf([4, 99], a), [4]);
  const s = { originality: 5, feasibility: 5, impact: 5, eases: [1] };
  assert.equal(leverage(s, a), 75); // 3 of 4 problems × 15/15
  assert.equal(leverage({ ...s, eases: [4] }, a), 25);
  assert.equal(leverage({ originality: null, eases: [1] }, a), null);
});

test('the autopilot covers root causes first, then crosses solutions that reach different problems', () => {
  const problems = P(1, 2, 3, 4);
  const a = analyze(problems, L([1, 2], [3, 4]));
  assert.deepEqual(nextNetworkMove(problems, a, [], 0), { type: 'ideate', problemId: a.rootCauses[0] });
  const sols = [
    { id: 10, originality: 3, feasibility: 3, impact: 3, eases: [1], parents: [] },
    { id: 11, originality: 3, feasibility: 3, impact: 3, eases: [3], parents: [] },
  ];
  assert.deepEqual(nextNetworkMove(problems, a, sols, 0, () => 0), { type: 'cross', a: 10, b: 11 });
  // Already crossed: no pair left, so it ideates on the least-reached problem instead.
  const crossed = [...sols, { id: 12, originality: 1, feasibility: 1, impact: 1, eases: [1], parents: [11, 10] }];
  assert.equal(nextNetworkMove(problems, a, crossed.slice(0, 2).concat([{ ...crossed[2] }]), 0, () => 0)!.type, 'cross');
  assert.equal(nextNetworkMove(problems, a, sols, 2, () => 0)!.type, 'ideate');
});

test('the whole flow: notes → problems → links → solutions → judged reach → export', async () => {
  const calls: ChatRequest[] = [];
  let n = 0;
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    n++;
    const value =
      r.schemaName === 'problems' ? { problems: [
        { title: '"Few schools enter."', detail: 'Gatekeepers are not engaged.' },
        { title: 'High town hall rent', detail: 'The grant was withdrawn.' },
        { title: 'Showcase given away free', detail: 'No ticket income.' },
      ] }
      : r.schemaName === 'links' ? { links: [
          { from: 3, to: 2, mechanism: 'No income to cover the rent.', ifFixed: 'Rent is covered.', kind: 'worsens' },
          { from: 3, to: 2, mechanism: 'duplicate', ifFixed: 'x', kind: 'causes' },
          { from: 1, to: 3, mechanism: 'Ticket money could make up for it.', ifFixed: 'Nothing changes by itself.', kind: 'opportunity' },
          { from: 2, to: 1, mechanism: 'Pressure to act.', ifFixed: 'x', kind: 'motive' },
          { from: 1, to: 1, mechanism: 'self', ifFixed: 'x', kind: 'causes' },
          { from: 7, to: 1, mechanism: 'out of range', ifFixed: 'x', kind: 'causes' },
        ] }
      : r.schemaName === 'structure' ? {
          missing: [{ title: 'Few schools enter', detail: 'already on the list' }, { title: 'Volunteers are stretched thin', detail: 'The notes say two people do everything.' }],
          duplicates: [{ a: 1, b: 3, why: 'Same thing.' }, { a: 3, b: 1, why: 'again' }, { a: 2, b: 2, why: 'self' }, { a: 1, b: 9, why: 'out of range' }],
        }
      : r.schemaName === 'ideate' ? { ideas: [1, 2, 3].map((k) => ({ title: `Idea ${n}.${k}`, pitch: 'Pitch.', eases: [3, 9] })) }
      : r.schemaName === 'cross' ? { title: 'Fused', connection: 'One pays for the other.', actions: ['The board sells tickets;', 'Schools get free seats'], eases: [1, 3] }
      : r.schemaName === 'judge' ? { reason: 'Solid.', eases: r.user.includes('Fused') ? [1, 3] : [3], originality: 4, feasibility: 9, impact: 3 }
      : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm:map', ideate: 'm:idea', judge: 'm:judge' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;

  const { network } = await route('POST', '/api/networks', { title: 'Festival', context: 'A festival.' });
  let st = await route('POST', `/api/networks/${network.id}/extract`, { text: 'notes' });
  assert.equal(st.problems.length, 3);
  assert.equal(st.problems[0].title, 'Few schools enter');
  assert.equal(calls[0].model, 'm:map');

  // Mapping proposes; nothing is saved until the review is applied.
  st = await route('POST', `/api/networks/${network.id}/map`);
  const [p1, p2, p3] = st.problems.map((p: any) => p.id);
  assert.equal(st.links.length, 0, 'mapping saves nothing');
  assert.deepEqual(st.proposal.add.map((l: any) => [l.from, l.to, l.why, l.ifFixed]), [[p3, p2, 'No income to cover the rent.', 'Rent is covered.']],
    'duplicates, self-links and out-of-range numbers are dropped');
  assert.deepEqual(st.proposal.notCauses.map((l: any) => [l.from, l.to, l.kind]), [[p1, p3, 'opportunity'], [p2, p1, 'motive']], 'opportunity and motive are shown apart');
  const mapCall = calls.find((c) => c.schemaName === 'links')!;
  assert.match(mapCall.user, /What if: if only A were fixed/);
  assert.match(mapCall.user, /Opportunity: fixing A would raise money/);
  // Issue 19: missing and repeated problems are suggested with the review, and change nothing unless ticked.
  assert.deepEqual(st.proposal.newProblems.map((x: any) => x.title), ['Volunteers are stretched thin'], 'a suggestion already on the list is dropped');
  assert.deepEqual(st.proposal.duplicates.map((x: any) => [x.a, x.b]), [[p1, p3]], 'repeats, self-pairs and out-of-range numbers are dropped');
  assert.match(calls.find((c) => c.schemaName === 'structure')!.user, /A cause and its effect are NOT duplicates/);
  st = await route('POST', `/api/networks/${network.id}/links/apply`, { add: st.proposal.add });
  assert.deepEqual(st.applied, { added: 1, removed: 0, problemsAdded: 0, merged: 0 });
  assert.equal(st.problems.length, 3, 'unticked suggestions change nothing');
  assert.deepEqual(st.links[0], { from: p3, to: p2, why: 'No income to cover the rent.', source: 'ai', confirmed: true });

  // A re-map compares with the map: agreed links are "same", others "missing"; your own link stays unless removed.
  st = await route('POST', `/api/networks/${network.id}/links`, { from: p1, to: p2 });
  st = await route('POST', `/api/networks/${network.id}/map`);
  assert.equal(st.links.length, 2, 'still nothing changed');
  assert.deepEqual(st.proposal.same.map((l: any) => [l.from, l.to]), [[p3, p2]]);
  assert.deepEqual(st.proposal.missing.map((l: any) => [l.from, l.to, l.source]), [[p1, p2, 'you']]);
  assert.match(calls.filter((c) => c.schemaName === 'links').at(-1)!.user, /Links the user drew themselves \(treat as confirmed\):\n- 1 → 2/);
  st = await route('POST', `/api/networks/${network.id}/links/apply`, { remove: [{ from: p3, to: p2 }], add: [{ from: 99999, to: p2 }] });
  assert.deepEqual(st.applied, { added: 0, removed: 1, problemsAdded: 0, merged: 0 }, 'links to unknown problems are ignored');
  assert.ok(st.links.some((l: any) => l.source === 'you'));
  st = await route('POST', `/api/networks/${network.id}/links/apply`, { add: [{ from: p3, to: p2, why: 'back again' }] });

  st = await route('POST', `/api/networks/${network.id}/ideate`, {});
  assert.equal(st.solutions.length, 3);
  const s = st.solutions[0];
  assert.deepEqual(s.claimed, [p3], 'what the generator claimed, out-of-range dropped');
  assert.deepEqual(s.eases, [p3], 'what the jury granted');
  assert.equal(s.feasibility, 5, 'scores are clamped');
  assert.deepEqual(s.reach.sort(), [p2, p3].sort(), 'easing 3 also eases 2 downstream');
  assert.equal(s.leverage, Math.round((2 / 3) * (12 / 15) * 100));
  assert.ok(calls.some((c) => c.model === 'm:idea') && calls.some((c) => c.model === 'm:judge'));

  st = await route('POST', `/api/networks/${network.id}/cross`, { a: st.solutions[0].id, b: st.solutions[1].id });
  const fused = st.solutions.find((x: any) => x.kind === 'cross');
  assert.equal(fused.reach.length, 3);
  assert.equal(fused.parents.length, 2);
  assert.equal(fused.pitch, 'One pays for the other. The board sells tickets. Schools get free seats.');

  st = await route('POST', `/api/networks/${network.id}/step`);
  assert.ok(['ideate', 'cross'].includes(st.move.type));

  const md = nw.markdown(network.id);
  assert.match(md, /# Festival/);
  assert.match(md, /## Root causes/);
  assert.match(md, /### Fused — leverage 80/);

  st = await route('DELETE', `/api/problems/${p2}`);
  assert.ok(st.links.every((l: any) => l.from !== p2 && l.to !== p2), 'links go with their problem');
  await assert.rejects(() => route('POST', `/api/networks/${network.id}/cross`, { a: 1, b: 1 }), /two different/);
  assert.equal(route('GET', '/api/nothing'), undefined);
});

test('discussing a problem: questions first, then facts that reach every later prompt', async () => {
  const calls: ChatRequest[] = [];
  const sent: any[] = [];
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    const value =
      r.schemaName === 'discuss' ? (r.user.includes("Respond to the user's latest message")
        ? { reply: 'So May is fixed. Who sets the date?', detail: 'Exams clash with May, and the date cannot move.', facts: ['The festival must stay in May.'], newProblems: [{ title: 'No volunteer coordinator', detail: 'Nobody runs volunteers.' }, { title: 'High hall rent', detail: 'dup' }] }
        : { reply: 'I read this as a timing clash. What fixes the date?', detail: 'ignored on the opening', facts: ['should be ignored'], newProblems: [] })
      : r.schemaName === 'ideate' ? { ideas: [{ title: 'Move to June', pitch: 'P.', eases: [1] }] }
      : r.schemaName === 'judge' ? { reason: 'Breaks the May constraint.', eases: [1], originality: 2, feasibility: 1, impact: 2 }
      : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({
    repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }),
    sendToBoard: (a) => { sent.push(a); return { boardId: 42, added: a.solutions.length }; },
  });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'F' });
  await route('POST', `/api/networks/${network.id}/problems`, { title: 'Exam clash', detail: 'May is exam time.' });
  let st = await route('POST', `/api/networks/${network.id}/problems`, { title: 'High hall rent' });
  const [p1] = st.problems.map((p: any) => p.id);

  // Opening: the AI asks; nothing is learned, the statement is kept.
  st = await route('POST', `/api/networks/${network.id}/discuss`, { problemId: p1 });
  assert.equal(st.messages.length, 1);
  assert.equal(st.messages[0].role, 'ai');
  assert.equal(st.facts.length, 0);
  assert.equal(st.problems[0].detail, 'May is exam time.');

  // Answer: a fact is saved on the problem, the statement rewritten, a new problem suggested (duplicates dropped).
  st = await route('POST', `/api/networks/${network.id}/discuss`, { problemId: p1, text: 'We cannot move from May, the hall is only free then.' });
  assert.deepEqual(st.messages.map((m: any) => m.role), ['ai', 'you', 'ai']);
  assert.deepEqual(st.facts.map((f: any) => [f.problemId, f.text]), [[p1, 'The festival must stay in May.']]);
  assert.equal(st.problems[0].detail, 'Exams clash with May, and the date cannot move.');
  assert.deepEqual(st.messages[2].suggestions.map((s: any) => s.title), ['No volunteer coordinator']);
  assert.match(calls[1].user, /User: We cannot move from May/);

  // Accepting the suggestion adds the problem and clears it from the thread.
  st = await route('POST', `/api/networks/${network.id}/problems`, { title: 'No volunteer coordinator', detail: 'x', fromSuggestion: true });
  assert.equal(st.problems.length, 3);
  assert.equal(st.messages[2].suggestions.length, 0);

  // A fact about the whole situation, by hand; then both reach ideation and the jury.
  st = await route('POST', `/api/networks/${network.id}/facts`, { text: 'There is no paid staff.' });
  await route('POST', `/api/networks/${network.id}/ideate`, { problemId: p1 });
  const ideate = calls.find((c) => c.schemaName === 'ideate')!;
  const judge = calls.find((c) => c.schemaName === 'judge')!;
  for (const c of [ideate, judge]) {
    assert.match(c.user, /What the user has told us: The festival must stay in May\./);
    assert.match(c.user, /There is no paid staff\./);
  }
  assert.match(judge.system, /breaks one of those constraints scores 1 on feasibility/);

  // Facts can be removed.
  const fid = st.facts.find((f: any) => f.problemId == null).id;
  st = await route('DELETE', `/api/facts/${fid}`);
  assert.equal(st.facts.length, 1);

  // Positions are saved per problem; junk is ignored.
  await route('PUT', `/api/networks/${network.id}/positions`, { positions: [{ id: p1, x: 10.4, y: -5 }, { id: 'x', x: 1, y: 1 }] });
  st = nw.state(network.id);
  assert.deepEqual([st.problems[0].x, st.problems[0].y], [10.4, -5]);

  // Sending to a board passes the solutions and what we know, and remembers the board.
  st = await route('POST', `/api/networks/${network.id}/send`, { solutionIds: [st.solutions[0].id] });
  assert.equal(st.sent.boardId, 42);
  assert.equal(st.network.boardId, 42);
  assert.deepEqual(sent[0].facts, ['The festival must stay in May.']);
  assert.equal(sent[0].solutions[0].title, 'Move to June');
  await assert.rejects(async () => route('POST', `/api/networks/${network.id}/send`, { solutionIds: [] }), /Tick/);
  assert.match(nw.markdown(network.id), /## What we know\n\n- \(1\) The festival must stay in May\./);
});

test('an old networks database gains the new columns', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'nw-')), 'old.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE networks (id INTEGER PRIMARY KEY, title TEXT NOT NULL, context TEXT NOT NULL DEFAULT '', steps INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE problems (id INTEGER PRIMARY KEY, network_id INTEGER NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '');
    INSERT INTO networks (title) VALUES ('Old'); INSERT INTO problems (network_id, title) VALUES (1, 'P');`);
  old.close();
  const repo = openNetworkDb(file);
  assert.deepEqual(repo.problems(1).map((p) => [p.title, p.x]), [['P', null]]);
  assert.equal(repo.getNetwork(1).boardId, null);
});

// ---------------------------------------------------------------- hand-offs
import { parseResults, researchPrompt, projectSummary, planningPrompt } from '../server/handoff.ts';

test('RESULTS blocks are read from a pasted chat reply, markdown and all', () => {
  const pasted = `Here is what I found.

**RESULTS**
**ANSWER:** Band Day could fill two days.
- **FACT:** 26 choirs entered in 2025 | **SOURCE:** Entries 2025!A2:F310 | **CONFIDENCE:** High
* FACT: The hall seats 1,008 | SOURCE: https://example.org/hall
FACT: A guess about demand | CONFIDENCE: low
QUESTION: Would choirs pay for a second day?
END RESULTS

Thanks!`;
  const r = parseResults(pasted)!;
  assert.equal(r.answer, 'Band Day could fill two days.');
  assert.deepEqual(r.facts, [
    { text: '26 choirs entered in 2025', source: 'Entries 2025!A2:F310', confidence: 'high' },
    { text: 'The hall seats 1,008', source: 'https://example.org/hall', confidence: '' },
    { text: 'A guess about demand', source: '', confidence: 'low' },
  ]);
  assert.deepEqual(r.questions, ['Would choirs pay for a second day?']);
  assert.equal(parseResults('Just a report with no fact lines.'), null);
});

test('questions: discussed into being, prompted out, results read back, facts saved with sources, handed over', async () => {
  const calls: ChatRequest[] = [];
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    const value =
      r.schemaName === 'discuss' ? { reply: 'How many choirs?', detail: 'Band Day is one day.', facts: [], newProblems: [], researchQuestions: [
        { text: 'How many choirs entered each year since 2019?', why: 'Shows whether there is demand for two days.', kind: 'data' },
      ] }
      : r.schemaName === 'results' ? { answer: 'From the AI.', facts: [{ text: 'AI fact', source: 'report', confidence: 'Medium!' }], questions: [] }
      : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }), boardIdeas: () => [{ title: 'Board idea', pitch: 'P', sum: 11, reason: 'R' }] });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'Festival', context: 'A festival.' });
  let st = await route('POST', `/api/networks/${network.id}/problems`, { title: 'Band Day is small' });
  const pid = st.problems[0].id;
  await route('POST', `/api/networks/${network.id}/facts`, { problemId: pid, text: 'Band Day is the most profitable part.' });

  st = await route('POST', `/api/networks/${network.id}/discuss`, { problemId: pid, text: 'It is one day only.' });
  assert.equal(st.questions.length, 1);
  const q = st.questions[0];
  assert.deepEqual([q.kind, q.status, q.problemId], ['data', 'open', pid]);
  // The same question is not added twice.
  st = await route('POST', `/api/networks/${network.id}/discuss`, { problemId: pid, text: 'More.' });
  assert.equal(st.questions.length, 1);

  const out = await route('POST', `/api/questions/${q.id}/prompt`, { mode: 'sheets' });
  assert.match(out.prompt, /^Use my problem-research skill\./);
  assert.match(out.prompt, /THE PROBLEM THIS IS ABOUT: Band Day is small/);
  assert.match(out.prompt, /- Band Day is the most profitable part\. \(from you\)/);
  assert.match(out.prompt, /How many choirs entered each year since 2019\?/);
  assert.match(out.prompt, /analysis of our own data in this spreadsheet/);
  assert.match(out.prompt, /FACT: <one specific fact/);
  assert.equal(out.questions[0].status, 'researching');
  assert.match((await route('POST', `/api/questions/${q.id}/prompt`, { mode: 'research' })).prompt, /Prefer primary sources/);

  // With a RESULTS block no model is called; without one, the model extracts.
  const n = calls.length;
  let r = await route('POST', `/api/questions/${q.id}/results`, { text: 'RESULTS\nANSWER: 18 then 26.\nFACT: 26 choirs in 2025 | SOURCE: Entries!A:F | CONFIDENCE: high\nEND RESULTS' });
  assert.equal(r.via, 'format');
  assert.equal(calls.length, n);
  r = await route('POST', `/api/questions/${q.id}/results`, { text: 'A long report without the block.' });
  assert.equal(r.via, 'ai');
  assert.deepEqual(r.proposal.facts[0], { text: 'AI fact', source: 'report', confidence: 'medium', problemId: pid });

  st = await route('POST', `/api/questions/${q.id}/accept`, {
    answer: 'Entries rose from 18 to 26.',
    facts: [{ text: '26 choirs in 2025', source: 'Entries!A:F', confidence: 'high' }],
    questions: ['Would choirs pay for a second day?'],
  });
  const saved = st.facts.find((f: any) => f.text === '26 choirs in 2025');
  assert.deepEqual([saved.problemId, saved.source, saved.confidence, saved.questionId], [pid, 'Entries!A:F', 'high', q.id]);
  assert.equal(st.questions.find((x: any) => x.id === q.id).status, 'answered');
  assert.equal(st.questions.length, 2, 'the follow-up question was added');

  // Researched facts reach later prompts with their source.
  await route('POST', `/api/networks/${network.id}/discuss`, { problemId: pid, text: 'ok' });
  assert.match(calls[calls.length - 1].user, /26 choirs in 2025 \[research: Entries!A:F\]/);

  const h = nw.handover(network.id);
  assert.match(h.title, /^Festival — Problem to Plan project summary \(\d{4}-\d{2}-\d{2}\)$/);
  assert.match(h.summary, /## The problems/);
  assert.match(h.summary, /- 26 choirs in 2025 \(source: Entries!A:F; confidence high\)/);
  assert.match(h.summary, /## Questions researched\n\n\*\*How many choirs entered each year since 2019\?\*\* \(problem 1\)\n\nEntries rose from 18 to 26\./);
  assert.match(h.summary, /## Questions still open\n\n- Would choirs pay for a second day\?/);
  assert.ok(!h.summary.includes('idea board'), 'no board yet, so no board section');
  assert.match(projectSummary(nw.state(network.id) as any, [{ title: 'Board idea', pitch: 'P', sum: 11, reason: 'R' }]), /- \*\*Board idea\*\* \(11\/15\): P Jury: R/);
  assert.ok(h.planningPrompt.includes(`“${h.title}”`), 'the planning prompt names the summary exactly');
  assert.match(h.planningPrompt, /implementation plan for Festival/);

  st = await route('DELETE', `/api/questions/${q.id}`);
  assert.equal(st.questions.length, 1);
});

test('background documents: a Gemini reading prompt, facts tagged to problems, and pasted notes read locally', async () => {
  const calls: ChatRequest[] = [];
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    const value = r.schemaName === 'docfacts'
      ? { summary: 'An email about rent.', facts: [
          { text: 'Rent rises 5% in April.', problem: 2, source: 'para 2', confidence: 'high' },
          { text: 'The Trust wants more young audiences.', problem: 0, source: '', confidence: 'medium' },
          { text: 'Out of range', problem: 9, source: '', confidence: 'low' },
        ], newProblems: [{ title: 'Rent', detail: 'dup' }, { title: 'Box office fees are high', detail: 'x' }], questions: ['What do other hirers pay?'] }
      : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'Festival', context: 'A festival.' });
  await route('POST', `/api/networks/${network.id}/problems`, { title: 'Few schools' });
  let st = await route('POST', `/api/networks/${network.id}/problems`, { title: 'Rent' });
  const [p1, p2] = st.problems.map((p: any) => p.id);

  // A long document, read in Gemini.
  st = await route('POST', `/api/networks/${network.id}/documents`, { title: 'Town Hall spec v2', about: 'objectives' });
  const doc = st.documents[0];
  assert.deepEqual([doc.kind, doc.status], ['gemini', 'unread']);
  const { prompt } = await route('POST', `/api/documents/${doc.id}/prompt`);
  assert.match(prompt, /^Use my problem-research skill\./);
  assert.match(prompt, /THE PROBLEMS WE ARE WORKING ON \(use these numbers\):\n1\. Few schools\n2\. Rent/);
  assert.match(prompt, /Read the background document “Town Hall spec v2” \(objectives\)/);
  assert.match(prompt, /\| PROBLEM: <the number of the problem/);
  const pasted = `**RESULTS**
**SUMMARY:** The Trust's service specification.
FACT: The Trust must deliver 40 community events a year | SOURCE: section 4.2 | PROBLEM: 2 | CONFIDENCE: high
FACT: Priority is young people's access | SOURCE: p.3 | PROBLEM: general | CONFIDENCE: medium
NEW PROBLEM: Festival not counted in the Trust's targets — its events may not count towards the 40.
QUESTION: Do festival days count as community events?
END RESULTS`;
  let r = await route('POST', `/api/documents/${doc.id}/results`, { text: pasted });
  assert.equal(r.via, 'format');
  assert.equal(r.proposal.answer, "The Trust's service specification.");
  assert.deepEqual(r.proposal.facts.map((f: any) => [f.problemId, f.source]), [[p2, 'section 4.2'], [null, 'p.3']]);
  assert.deepEqual(r.proposal.problems, [{ title: 'Festival not counted in the Trust\'s targets', detail: 'its events may not count towards the 40.' }]);
  st = await route('POST', `/api/documents/${doc.id}/accept`, {
    answer: r.proposal.answer,
    facts: [{ ...r.proposal.facts[0] }, { ...r.proposal.facts[1], problemId: p1 }], // the user moved the second fact to problem 1
    problems: r.proposal.problems, questions: r.proposal.questions,
  });
  const kept = st.facts.filter((f: any) => f.documentId === doc.id);
  assert.deepEqual(kept.map((f: any) => [f.problemId, f.source]), [[p2, 'section 4.2'], [p1, 'p.3']]);
  assert.equal(st.documents[0].status, 'read');
  assert.equal(st.problems.length, 3, 'the revealed problem was added');
  assert.equal(st.questions[0].text, 'Do festival days count as community events?');
  assert.equal(calls.length, 0, 'a RESULTS block needs no model');

  // Short notes, read by the local model; nothing saved until accepted.
  st = await route('POST', `/api/networks/${network.id}/notes`, { title: 'Email 3 Nov', text: 'The rent goes up 5% in April. They want young audiences.' });
  assert.equal(calls[0].schemaName, 'docfacts');
  assert.match(calls[0].user, /1\. Few schools\n2\. Rent/);
  assert.deepEqual(st.proposal.facts.map((f: any) => [f.problemId, f.source]), [[p2, 'para 2'], [null, 'Email 3 Nov'], [null, 'Email 3 Nov']]);
  assert.deepEqual(st.proposal.problems.map((p: any) => p.title), ['Box office fees are high'], 'existing problems are not suggested again');
  // Issue 4: the document is created only on save, so closing the page first leaves nothing behind.
  const proposal = st.proposal;
  st = await route('GET', `/api/networks/${network.id}`);
  assert.equal(st.documents.length, 1, 'no document until saved');
  assert.equal(st.facts.length, 2, 'nothing saved yet');
  st = await route('POST', `/api/networks/${network.id}/notes/accept`, { title: proposal.docTitle, answer: 'Email', facts: [proposal.facts[0]] });
  assert.equal(st.facts.length, 3);
  assert.equal(st.documents.length, 2);
  assert.deepEqual([st.documents[1].kind, st.documents[1].title, st.documents[1].status], ['pasted', 'Email 3 Nov', 'read']);

  // Without a RESULTS block, a Gemini reply is read by the local model.
  r = await route('POST', `/api/documents/${doc.id}/results`, { text: 'Gemini wrote prose without the block.' });
  assert.equal(r.via, 'ai');

  // Removing a document keeps its facts; the summary lists documents.
  const h = nw.handover(network.id);
  assert.match(h.summary, /## Background documents\n\n- \*\*Town Hall spec v2\*\* \(objectives\): The Trust's service specification\./);
  assert.match(h.summary, /- The Trust must deliver 40 community events a year \(source: section 4\.2; confidence high\)/);
  st = await route('DELETE', `/api/documents/${doc.id}`);
  assert.equal(st.documents.length, 1);
  assert.equal(st.facts.length, 3);
});

test('Ollama gets a context window big enough for the prompt', async () => {
  const { ollamaContext } = await import('../server/providers.ts');
  assert.equal(ollamaContext({ system: 's', user: 'u', maxTokens: 400 }), 16384);
  assert.equal(ollamaContext({ system: 's', user: 'x'.repeat(60_000), maxTokens: 2000 }), 32768);
});

test('root causes start chains; key links sit mid-chain with wide reach; a circle counts as one', () => {
  // The MFBB map: 4→2→1, 5/6/7→1, 1↔3 (a circle), 8→9.
  const a = analyze(P(1, 2, 3, 4, 5, 6, 7, 8, 9), L([4, 2], [2, 1], [5, 1], [6, 1], [7, 1], [1, 3], [3, 1], [8, 9]));
  assert.deepEqual(a.rootCauses, [4, 5, 6, 7, 8], 'nothing drives them; widest reach first');
  assert.deepEqual(a.keyLinks, [2], '2 is driven by 4 but reaches 1 and 3');
  assert.ok(!a.rootCauses.includes(3), '3 is driven only by its circle partner, but the circle is driven from outside');
  assert.equal(a.nodes.get(4)!.drives, 1);
  assert.equal(a.nodes.get(4)!.downstream.length, 3);
  // A circle nothing outside drives is itself the root.
  const b = analyze(P(1, 2, 3), L([1, 2], [2, 1], [2, 3]));
  assert.deepEqual(b.rootCauses.sort(), [1, 2]);
  // An unlinked problem is neither.
  const c = analyze(P(1, 2, 3), L([1, 2]));
  assert.deepEqual([c.rootCauses, c.keyLinks], [[1], []]);
});

test('readiness: a checklist scored 0–100; the Ready tick is the user\'s; a reviewed map is a confirmed map', async () => {
  const st = {
    facts: [{ problemId: 1, text: 'a', source: '' }, { problemId: 1, text: 'b', source: '' }, { problemId: 1, text: 'c', source: 'spec p.3' }, { problemId: 2, text: 'd', source: '' }],
    messages: [{ problemId: 1, role: 'you' }, { problemId: 2, role: 'ai' }],
    questions: [{ problemId: 1, status: 'answered' }, { problemId: 2, status: 'open' }],
    links: [{ from: 1, to: 2, confirmed: true }, { from: 3, to: 2, confirmed: false }],
  };
  assert.equal(readiness(1, st).score, 100);
  const r2 = readiness(2, st);
  assert.equal(r2.score, 0, 'only the AI spoke; 1 fact; no evidence; a question open; one link unreviewed');
  assert.match(r2.items.find((i: any) => i.key === 'links').hint, /1 of 2 not yet reviewed/);
  assert.match(r2.items.find((i: any) => i.key === 'questions').hint, /1 of 1 still open/);
  assert.match(readiness(4, st).items.find((i: any) => i.key === 'links').hint, /Not linked/);

  const chat = async (r: ChatRequest) => ({ value: r.schemaName === 'links' ? { links: [{ from: 1, to: 2, mechanism: 'm', ifFixed: 'f', kind: 'causes' }] } : {}, costUsd: 0 });
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'N' });
  await route('POST', `/api/networks/${network.id}/problems`, { title: 'A' });
  let s = await route('POST', `/api/networks/${network.id}/problems`, { title: 'B' });
  const [a, b] = s.problems.map((p: any) => p.id);
  assert.equal(s.problems[0].ready, false);
  s = await route('PATCH', `/api/problems/${a}`, { ready: true });
  assert.equal(s.problems[0].ready, true);
  assert.equal(s.problems[0].title, 'A', 'ticking Ready leaves the title alone');
  s = await route('PATCH', `/api/problems/${a}`, { ready: false });
  assert.equal(s.problems[0].ready, false);
  // A link you draw is confirmed; applying a review confirms everything left on the map.
  s = await route('POST', `/api/networks/${network.id}/links`, { from: b, to: a });
  assert.equal(s.links[0].confirmed, true);
  const p = await route('POST', `/api/networks/${network.id}/map`);
  s = await route('POST', `/api/networks/${network.id}/links/apply`, {});
  assert.ok(s.links.every((l: any) => l.confirmed));
  assert.equal(p.proposal.add.length, 1, 'nothing applied, so the proposed link was not added');
  assert.equal(s.links.length, 1);
});

test('groups: suggested by the AI, saved only when added; overlapping; editable; never duplicated', async () => {
  const calls: ChatRequest[] = [];
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    const value = r.schemaName === 'groups' ? { groups: [
      { members: [1, 2], why: 'Same venue.', kind: 'theme', name: '"Venue."' },
      { members: [2, 3], why: 'A chain.', kind: 'chain', name: 'Money chain' },
      { members: [2, 1], why: 'duplicate set', kind: 'theme', name: 'Again' },
      { members: [1], why: 'too small', kind: 'theme', name: 'Solo' },
      { members: [1, 2, 3, 4], why: 'everything', kind: 'theme', name: 'All' },
      { members: [1, 99], why: 'out of range leaves one', kind: 'theme', name: 'Bad' },
    ] } : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'N' });
  for (const t of ['A', 'B', 'C', 'D']) await route('POST', `/api/networks/${network.id}/problems`, { title: t });
  let st = await route('POST', `/api/networks/${network.id}/links`, { from: 1, to: 2 });
  const [a, b, c] = st.problems.map((p: any) => p.id);

  const s1 = await route('POST', `/api/networks/${network.id}/groups/suggest`);
  assert.equal(s1.groups.length, 0, 'suggesting saves nothing');
  assert.deepEqual(s1.proposal.map((g: any) => [g.name, g.kind, g.members]), [['Venue', 'theme', [a, b]], ['Money chain', 'chain', [b, c]]],
    'duplicates, one-problem groups, all-problem groups and out-of-range numbers are dropped');
  assert.match(calls[0].user, /Groups may overlap/);
  assert.match(calls[0].user, /Chains on the map/);

  for (const g of s1.proposal) st = await route('POST', `/api/networks/${network.id}/groups`, g);
  assert.equal(st.groups.length, 2);
  assert.ok(st.groups.filter((g: any) => g.members.includes(b)).length === 2, 'B is in both: groups overlap');

  const again = await route('POST', `/api/networks/${network.id}/groups/suggest`);
  assert.equal(again.proposal.length, 0, 'groups you already have are not suggested again');

  const gid = st.groups[0].id;
  st = await route('PATCH', `/api/groups/${gid}`, { name: 'Venue and rent', members: [a, c, 999] });
  assert.deepEqual([st.groups[0].name, st.groups[0].members], ['Venue and rent', [a, c]], 'unknown problems are ignored');
  st = await route('DELETE', `/api/problems/${c}`);
  assert.deepEqual(st.groups[0].members, [a], 'deleting a problem takes it out of its groups');
  st = await route('DELETE', `/api/groups/${gid}`);
  assert.equal(st.groups.length, 1);
  assert.equal(st.problems.length, 3, 'deleting a group keeps its problems');
});

test('briefs: only for ready problems (a group needs all of them); AI drafts, you edit and agree; they reach the hand-over', async () => {
  const calls: ChatRequest[] = [];
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    const value = r.schemaName === 'brief'
      ? { challenge: 'How might we fill the hall in May?', constraints: ['- Stay in May', 'No paid staff'], criteria: ['More schools enter'], openings: ['The Trust wants under-25s'] }
      : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'Festival', context: 'A festival.' });
  await route('POST', `/api/networks/${network.id}/problems`, { title: 'Exam clash' });
  let st = await route('POST', `/api/networks/${network.id}/problems`, { title: 'Rent' });
  const [a, b] = st.problems.map((p: any) => p.id);
  await route('POST', `/api/networks/${network.id}/facts`, { problemId: a, text: 'The festival stays in May.' });
  st = await route('POST', `/api/networks/${network.id}/groups`, { name: 'Both', members: [a, b] });
  const gid = st.groups[0].id;

  await assert.rejects(() => route('POST', `/api/networks/${network.id}/briefs`, { problemId: a }), /Tick problem 1 as ready/);
  await route('PATCH', `/api/problems/${a}`, { ready: true });
  st = await route('POST', `/api/networks/${network.id}/briefs`, { problemId: a });
  assert.deepEqual(st.briefs.map((x: any) => [x.problemId, x.challenge, x.constraints, x.status]),
    [[a, 'How might we fill the hall in May?', ['Stay in May', 'No paid staff'], 'draft']], 'bullets are tidied');
  const call = calls.find((c) => c.schemaName === 'brief')!;
  assert.match(call.user, /Write the brief for problem 1: Exam clash/);
  assert.match(call.user, /The festival stays in May\./);
  assert.match(call.user, /must not contain a solution/);

  await assert.rejects(() => route('POST', `/api/networks/${network.id}/briefs`, { groupId: gid }), /Tick problems 2 as ready/);
  await route('PATCH', `/api/problems/${b}`, { ready: true });
  st = await route('POST', `/api/networks/${network.id}/briefs`, { groupId: gid });
  assert.equal(st.briefs.length, 2);
  assert.match(calls.at(-1)!.user, /Write ONE brief for the group "Both"/);

  const bid = st.briefs[0].id;
  st = await route('PATCH', `/api/briefs/${bid}`, { challenge: 'How might we grow entries without moving from May?', criteria: ['A', '', 'B'], status: 'agreed' });
  assert.deepEqual([st.briefs[0].challenge, st.briefs[0].criteria, st.briefs[0].status], ['How might we grow entries without moving from May?', ['A', 'B'], 'agreed']);
  assert.deepEqual(st.briefs[0].constraints, ['Stay in May', 'No paid staff'], 'fields not sent are kept');

  // Rewriting replaces the brief and sets it back to draft; there is still one per problem.
  st = await route('POST', `/api/networks/${network.id}/briefs`, { problemId: a });
  assert.equal(st.briefs.filter((x: any) => x.problemId === a).length, 1);
  assert.equal(st.briefs.find((x: any) => x.problemId === a).status, 'draft');

  const h = nw.handover(network.id);
  assert.match(h.summary, /## Challenge briefs/);
  assert.match(h.summary, /### Group: Both \(problems 1, 2\) \(draft\)/);
  assert.match(h.summary, /\*\*How might we fill the hall in May\?\*\*/);

  st = await route('DELETE', `/api/groups/${gid}`);
  assert.equal(st.briefs.length, 1, 'a group brief goes with its group');
  st = await route('DELETE', `/api/briefs/${st.briefs[0].id}`);
  assert.equal(st.briefs.length, 0);
});

test('focused evolve stays inside a brief: ideate while few, then cross different ideas, branch every third step', () => {
  const a = analyze(P(1, 2, 3, 4), L([1, 2], [3, 4]));
  const S = (id: number, briefId: number | null, eases: number[], q = 3, parents: number[] = []) => ({ id, briefId, eases, parents, originality: q, feasibility: q, impact: q });
  assert.deepEqual(nextBriefMove([S(1, 7, [1]), S(2, 7, [3]), S(3, 8, [1])], 7, a, 0), { type: 'ideate' }, 'only 2 ideas for brief 7');
  const three = [S(1, 7, [1]), S(2, 7, [3]), S(3, 7, [1], 2), S(9, 8, [3], 5)];
  assert.deepEqual(nextBriefMove(three, 7, a, 0), { type: 'cross', a: 1, b: 2 }, 'cross the pair easing the most different problems; other briefs ignored');
  assert.deepEqual(nextBriefMove(three, 7, a, 2), { type: 'branch', id: 1 }, 'every third step branches the strongest');
  const done = [...three, S(10, 7, [1], 3, [1]), S(11, 7, [1, 3], 3, [1, 2]), S(12, 7, [1], 3, [1, 3]), S(13, 7, [1], 3, [2, 3])];
  const m = nextBriefMove(done, 7, a, 0);
  assert.ok(m.type === 'cross' || m.type === 'branch');
  if (m.type === 'cross') assert.notDeepEqual([m.a, m.b].sort(), [1, 2], 'a pair is not crossed twice');
});

test('ideas from an agreed brief; branch; cross keeps a shared brief; the jury reads the brief', async () => {
  const calls: ChatRequest[] = [];
  let n = 0;
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    n++;
    const value =
      r.schemaName === 'brief' ? { challenge: 'How might we grow entries in May?', constraints: ['Stay in May'], criteria: ['More schools'], openings: ['The Trust wants under-25s'] }
      : r.schemaName === 'ideate' ? { ideas: [1, 2, 3].map((k) => ({ title: `Idea ${n}.${k}`, pitch: 'P.', eases: [1, 2] })) }
      : r.schemaName === 'cross' ? { title: 'Fused', connection: 'c', actions: ['a'], eases: [1, 2] }
      : r.schemaName === 'judge' ? { reason: 'ok', eases: [1, 2], originality: 3, feasibility: 3, impact: 3 }
      : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'Festival' });
  await route('POST', `/api/networks/${network.id}/problems`, { title: 'Exam clash' });
  let st = await route('POST', `/api/networks/${network.id}/problems`, { title: 'Rent' });
  const [p1] = st.problems.map((p: any) => p.id);
  await route('PATCH', `/api/problems/${p1}`, { ready: true });
  st = await route('POST', `/api/networks/${network.id}/briefs`, { problemId: p1 });
  const bid = st.briefs[0].id;

  await assert.rejects(() => route('POST', `/api/networks/${network.id}/ideate`, { briefId: bid }), /Agree the brief first/);
  await route('PATCH', `/api/briefs/${bid}`, { status: 'agreed' });
  st = await route('POST', `/api/networks/${network.id}/ideate`, { briefId: bid });
  assert.equal(st.solutions.length, 3);
  assert.ok(st.solutions.every((s: any) => s.briefId === bid && s.targetId === p1));
  const gen = calls.find((c) => c.schemaName === 'ideate')!;
  assert.match(gen.user, /Challenge: How might we grow entries in May\?/);
  assert.match(gen.user, /Constraints \(hard limits\):\n- Stay in May/);
  assert.match(gen.user, /list the numbers of ALL the problems it would directly ease/);
  const jury = calls.find((c) => c.schemaName === 'judge')!;
  assert.match(jury.user, /written for a brief\. Treat its constraints as hard limits/);
  assert.match(jury.user, /Still list every problem on the map/);

  st = await route('POST', `/api/solutions/${st.solutions[0].id}/branch`);
  const branched = st.solutions.filter((s: any) => s.parents.length === 1);
  assert.equal(branched.length, 3);
  assert.ok(branched.every((s: any) => s.briefId === bid && s.parents[0] === st.solutions[0].id), 'branches keep the brief and remember their parent');
  assert.match(calls.filter((c) => c.schemaName === 'ideate').at(-1)!.user, /A sharper version/);

  st = await route('POST', `/api/networks/${network.id}/cross`, { a: st.solutions[0].id, b: st.solutions[1].id });
  assert.equal(st.solutions.find((s: any) => s.kind === 'cross').briefId, bid, 'a cross of two ideas from one brief stays in it');

  st = await route('POST', `/api/networks/${network.id}/step`, { briefId: bid });
  assert.ok(['ideate', 'branch', 'cross'].includes(st.move.type));
});

test('discussing one idea: questions first, facts kept for the situation, a rewrite only when accepted', async () => {
  const calls: ChatRequest[] = [];
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    const value =
      r.schemaName === 'discussIdea' ? (r.user.includes("Respond to the user's latest message")
        ? { reply: 'So staff are limited. Who else could run it?', changed: false, title: 'Volunteer-run Band Day', pitch: 'Volunteers run Band Day with one paid coordinator.', facts: ['Town Hall staff work only three events a year.', 'Town hall staff only work three events a year'] }
        : { reply: 'Its weak point is staff time. Who runs it?', changed: true, title: 'x', pitch: 'should be ignored', facts: ['ignored'] })
      : r.schemaName === 'discuss' ? { reply: 'Tell me about the hall.', detail: '', facts: [], newProblems: [], researchQuestions: [] }
      : r.schemaName === 'judge' ? { reason: 'Fine.', eases: [1], originality: 3, feasibility: 3, impact: 3 }
      : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }), sendToBoard: () => ({ boardId: 1, added: 0 }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'F' });
  await route('POST', `/api/networks/${network.id}/problems`, { title: 'Band Day loses money' });
  let st = await route('POST', `/api/networks/${network.id}/solutions`, { title: 'Staff-run Band Day', pitch: 'Town Hall staff run Band Day.' });
  const sid = st.solutions[0].id;

  // Opening: questions only; nothing learned, nothing offered.
  st = await route('POST', `/api/solutions/${sid}/discuss`);
  assert.equal(st.messages.length, 1);
  assert.equal(st.messages[0].solutionId, sid);
  assert.equal(st.messages[0].problemId, null);
  assert.equal(st.facts.length, 0);
  assert.equal(st.messages[0].suggestions.length, 0);

  // Answer: a fact for the whole situation (a repeat is dropped); the rewrite is offered even though
  // the model said changed: false, and the idea itself is unchanged.
  st = await route('POST', `/api/solutions/${sid}/discuss`, { text: 'Staff only do three events a year.' });
  assert.deepEqual(st.facts.map((f: any) => [f.problemId, f.text]), [[null, 'Town Hall staff work only three events a year.']]);
  assert.equal(st.messages[2].suggestions[0].kind, 'revision');
  assert.equal(st.solutions[0].pitch, 'Town Hall staff run Band Day.');
  assert.match(calls.at(-1)!.user, /The idea we are discussing:\nStaff-run Band Day/);

  // The whole-situation thread does not pick up the idea's messages.
  await route('POST', `/api/networks/${network.id}/discuss`, {});
  assert.doesNotMatch(calls.at(-1)!.user, /Staff only do three events/);

  // Keep both: a new idea grown from the original, judged; the offer is cleared.
  st = await route('POST', `/api/solutions/${sid}/revise`, { title: 'Volunteer-run Band Day', pitch: 'Volunteers run it.', asNew: true });
  assert.equal(st.solutions.length, 2);
  const grown = st.solutions.find((s: any) => s.id === st.selected);
  assert.deepEqual(grown.parents, [sid]);
  assert.equal(grown.quality, 9);
  assert.ok(st.messages.every((m: any) => m.suggestions.length === 0));

  // Update in place.
  st = await route('POST', `/api/solutions/${sid}/revise`, { title: 'Volunteer-run Band Day', pitch: 'Volunteers run it.' });
  assert.equal(st.solutions.find((s: any) => s.id === sid).title, 'Volunteer-run Band Day');

  // The thread goes with its idea.
  st = await route('DELETE', `/api/solutions/${sid}`);
  assert.ok(st.messages.every((m: any) => m.solutionId !== sid));
});

test('combine several overlapping ideas into one; the originals can be set aside and brought back', async () => {
  const calls: ChatRequest[] = [];
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    const value =
      r.schemaName === 'combine' ? { title: 'One shared room plan', core: 'The festival and the Trust share one booking calendar.', actions: ['The office books the Pillar Room;', 'Schools get weekday slots'], eases: [1, 2] }
      : r.schemaName === 'judge' ? { reason: 'ok', eases: [1, 2], originality: 3, feasibility: 4, impact: 4 }
      : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'Festival' });
  await route('POST', `/api/networks/${network.id}/problems`, { title: 'Rent' });
  await route('POST', `/api/networks/${network.id}/problems`, { title: 'Exam clash' });
  for (const t of ['Room swap A', 'Room swap B', 'Room swap C']) await route('POST', `/api/networks/${network.id}/solutions`, { title: t, pitch: 'Swap rooms.' });
  let st = await route('GET', `/api/networks/${network.id}`);
  const ids = st.solutions.map((s: any) => s.id);

  await assert.rejects(() => route('POST', `/api/networks/${network.id}/combine`, { ids: [ids[0]] }), /2 to 8/);
  st = await route('POST', `/api/networks/${network.id}/combine`, { ids, aside: true });
  const merged = st.solutions.find((s: any) => s.id === st.selected);
  assert.equal(merged.title, 'One shared room plan');
  assert.ok(merged.combined && merged.kind === 'cross');
  assert.deepEqual(merged.parents, ids, 'it remembers every idea it came from');
  assert.match(merged.pitch, /share one booking calendar\.\n• The office books the Pillar Room\.\n• Schools get weekday slots\./);
  assert.equal(merged.quality, 11, 'judged straight away');
  assert.ok(st.solutions.filter((s: any) => ids.includes(s.id)).every((s: any) => s.aside), 'the originals are set aside, not deleted');
  const prompt = calls.find((c) => c.schemaName === 'combine')!.user;
  assert.match(prompt, /These 3 ideas overlap/);
  assert.match(prompt, /Room swap C/);

  st = await route('POST', `/api/solutions/${ids[1]}/aside`, { aside: false });
  assert.equal(st.solutions.find((s: any) => s.id === ids[1]).aside, false, 'brought back');

  // Without the tick, the originals stay in play.
  st = await route('POST', `/api/networks/${network.id}/combine`, { ids: [ids[1], merged.id] });
  assert.equal(st.solutions.find((s: any) => s.id === ids[1]).aside, false);
});

test('core ideas for an agreed brief: brainstorm wide, gather into a few distinct strategies, keep the rough ones aside', async () => {
  const calls: ChatRequest[] = [];
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    const value =
      r.schemaName === 'brief' ? { challenge: 'How might we cut venue costs?', constraints: ['No subsidy from the Trust'], criteria: ['Lower costs'], openings: ['Empty weekday slots'] }
      : r.schemaName === 'brainstorm' ? { ideas: Array.from({ length: 10 }, (_, i) => ({ title: `Rough ${i + 1}`, pitch: `Do thing ${i + 1}.` })) }
      : r.schemaName === 'cores' ? { cores: [
        { title: 'Barter the rooms', approach: 'Trade booking work for rooms.', actions: ['The office books the Pillar Room;', 'The Trust gives weekday slots'], gathers: [1, 2, 3], eases: [1] },
        { title: 'Move to schools', approach: 'Use school halls.', actions: ['Schools host sessions'], gathers: [4, 99], eases: [1, 2] },
        { title: 'Sponsored days', approach: 'Sponsors pay for days.', actions: ['Firms buy a day'], gathers: [], eases: [] },
      ] }
      : r.schemaName === 'judge' ? { reason: 'ok', eases: [1], originality: 3, feasibility: 3, impact: 3 }
      : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'Festival' });
  await route('POST', `/api/networks/${network.id}/problems`, { title: 'Venue costs' });
  let st = await route('POST', `/api/networks/${network.id}/problems`, { title: 'Few schools' });
  const pid = st.problems[0].id;
  await route('PATCH', `/api/problems/${pid}`, { ready: true });
  st = await route('POST', `/api/networks/${network.id}/briefs`, { problemId: pid });
  const bid = st.briefs[0].id;
  await assert.rejects(() => route('POST', `/api/networks/${network.id}/core`, { briefId: bid }), /Agree the brief first/);
  await route('PATCH', `/api/briefs/${bid}`, { status: 'agreed' });

  st = await route('POST', `/api/networks/${network.id}/core`, { briefId: bid });
  const cores = st.solutions.filter((s: any) => s.core);
  const rough = st.solutions.filter((s: any) => !s.core);
  assert.equal(cores.length, 3);
  assert.equal(rough.length, 10);
  assert.ok(rough.every((s: any) => s.aside && s.quality == null), 'rough ideas are kept aside and not judged');
  assert.ok(cores.every((s: any) => !s.aside && s.briefId === bid && s.quality === 9), 'core ideas are live, in the brief, and judged');
  const barter = cores.find((s: any) => s.title === 'Barter the rooms');
  assert.equal(barter.pitch, 'Trade booking work for rooms.\n• The office books the Pillar Room.\n• The Trust gives weekday slots.');
  assert.deepEqual(barter.parents, rough.slice(0, 3).map((s: any) => s.id), 'it remembers the rough ideas it gathered');
  assert.equal(cores.find((s: any) => s.title === 'Move to schools').parents.length, 1, 'a number that is not a rough idea is ignored');
  const gather = calls.find((c) => c.schemaName === 'cores')!.user;
  assert.match(gather, /Rough ideas:\n1\. Rough 1: Do thing 1\./);
  assert.match(gather, /Challenge: How might we cut venue costs\?/);
  assert.match(calls.find((c) => c.schemaName === 'brainstorm')!.user, /Constraints \(hard limits\):\n- No subsidy from the Trust/);
});

test('overlaps across briefs are flagged (only across briefs), and ideas remember the newest fact they were judged with', async () => {
  let quality = 3;
  let groups: any[] = [];
  const chat = async (r: ChatRequest) => {
    const value =
      r.schemaName === 'brief' ? { challenge: 'C', constraints: [], criteria: [], openings: [] }
      : r.schemaName === 'brainstorm' ? { ideas: [1, 2, 3, 4].map((i) => ({ title: `Rough ${i}`, pitch: 'P.' })) }
      : r.schemaName === 'cores' ? { cores: [{ title: 'Scale Band Day', approach: 'A.', actions: ['Do it'], gathers: [1], eases: [1] }, { title: 'Other', approach: 'B.', actions: ['Do'], gathers: [2], eases: [1] }] }
      : r.schemaName === 'overlaps' ? { groups }
      : r.schemaName === 'judge' ? { reason: 'ok', eases: [1], originality: quality, feasibility: quality, impact: quality }
      : r.schemaName === 'discuss' ? { reply: 'Noted.', problem: '', facts: ['The Trust will not move the dates'], questions: [], suggestions: [] }
      : {};
    return { value, costUsd: 0 };
  };
  const calls: string[] = [];
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat: async (r: ChatRequest) => { calls.push(r.schemaName + '\n' + r.user); return chat(r); }, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'Festival' });
  await route('POST', `/api/networks/${network.id}/problems`, { title: 'Costs' });
  let st = await route('POST', `/api/networks/${network.id}/problems`, { title: 'Choirs' });
  const [p1, p2] = st.problems.map((p: any) => p.id);
  const bids: number[] = [];
  for (const pid of [p1, p2]) {
    await route('PATCH', `/api/problems/${pid}`, { ready: true });
    st = await route('POST', `/api/networks/${network.id}/briefs`, { problemId: pid });
    const bid = st.briefs.find((b: any) => b.problemId === pid).id;
    await route('PATCH', `/api/briefs/${bid}`, { status: 'agreed' });
    bids.push(bid);
  }
  st = await route('POST', `/api/networks/${network.id}/core`, { briefId: bids[0] });
  assert.ok(!calls.some((c) => c.startsWith('overlaps')), 'no overlap check with only one brief');
  // Second brief: the gather step sees the first brief's cores; then the overlap check runs.
  // The model groups 1+3 (different briefs).
  groups = [{ ideas: [1, 3], why: 'Both grow Band Day.' }];
  st = await route('POST', `/api/networks/${network.id}/core`, { briefId: bids[1] });
  assert.match(calls.find((c) => c.startsWith('cores') && c.includes('already written for other briefs'))!, /- Scale Band Day/);
  const cores = st.solutions.filter((s: any) => s.core);
  const [a1, , b1] = [...cores].sort((x: any, y: any) => x.id - y.id);
  assert.deepEqual(a1.overlaps, [b1.id]);
  assert.deepEqual(b1.overlaps, [a1.id]);
  assert.equal(a1.overlapWhy, 'Both grow Band Day.');
  assert.equal(cores.filter((s: any) => s.overlaps.length).length, 2);
  // Issue 22: "Not the same" clears the marks between them, and leaves the ideas.
  const cleared = await route('POST', `/api/networks/${network.id}/overlaps/clear`, { ids: [a1.id, b1.id] });
  assert.ok(cleared.solutions.every((s: any) => !s.overlaps.length && !s.overlapWhy));
  assert.equal(cleared.solutions.filter((s: any) => !s.aside).length, st.solutions.filter((s: any) => !s.aside).length);
  st = await route('POST', `/api/networks/${network.id}/overlaps`);
  assert.equal(st.found, 1, 'a fresh check can find them again');
  // Issue 26: two ideas in the same brief can be the same idea too.
  groups = [{ ideas: [1, 2], why: 'Same brief, same idea.' }];
  st = await route('POST', `/api/networks/${network.id}/overlaps`);
  assert.equal(st.found, 1, 'a same-brief pair is flagged');
  // A fresh check replaces the flags.
  groups = [];
  st = await route('POST', `/api/networks/${network.id}/overlaps`);
  assert.equal(st.found, 0);
  assert.ok(st.solutions.every((s: any) => !s.overlaps.length));

  // Facts: an idea knows the newest fact it was judged with.
  const seen = st.solutions.find((s: any) => s.id === a1.id).factsSeen;
  st = await route('POST', `/api/networks/${network.id}/discuss`, { problemId: p1, text: 'They will not move the dates.' });
  const fact = st.facts.at(-1);
  assert.ok(fact.id > seen, 'a new fact is newer than the judgement');
  quality = 1;
  st = await route('POST', `/api/networks/${network.id}/rejudge`, { ids: [a1.id] });
  const after = st.solutions.find((s: any) => s.id === a1.id);
  assert.equal(after.factsSeen, fact.id, 'judging again takes in the new fact');
  assert.deepEqual(st.changes.map((c: any) => c.id), [a1.id]);
  assert.ok(st.changes[0].after < st.changes[0].before, 'the fall is reported');
});

test('your own idea (issue 17): for a brief or none, judged at once with the brief, and selected', async () => {
  const calls: ChatRequest[] = [];
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    const value = r.schemaName === 'brief' ? { challenge: 'How might we fill the hall in May?', constraints: ['Stay in May'], criteria: ['More schools'], openings: [] }
      : r.schemaName === 'judge' ? { reason: 'Fine.', eases: [1], originality: 3, feasibility: 4, impact: 3 }
      : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'Festival', context: 'A festival.' });
  let st = await route('POST', `/api/networks/${network.id}/problems`, { title: 'Exam clash' });
  const pid = st.problems[0].id;
  await route('PATCH', `/api/problems/${pid}`, { ready: true });
  st = await route('POST', `/api/networks/${network.id}/briefs`, { problemId: pid });
  const brief = st.briefs[0].id;
  await route('PATCH', `/api/briefs/${brief}`, { status: 'agreed' });

  st = await route('POST', `/api/networks/${network.id}/solutions`, { title: 'Schools week', pitch: 'A week just for schools.', briefId: brief });
  const mine = st.solutions.find((s: any) => s.id === st.selected);
  assert.deepEqual([mine.title, mine.kind, mine.briefId, mine.feasibility], ['Schools week', 'yours', brief, 4], 'judged at once, in its brief');
  assert.match(calls.filter((c) => c.schemaName === 'judge').at(-1)!.user, /How might we fill the hall in May\?/, 'the jury is given the brief');

  st = await route('POST', `/api/networks/${network.id}/solutions`, { title: 'Loose idea', pitch: '', briefId: null });
  assert.equal(st.solutions.find((s: any) => s.id === st.selected).briefId, null, 'no brief is allowed');
  const { network: other } = await route('POST', '/api/networks', { title: 'Other' });
  await assert.rejects(() => route('POST', `/api/networks/${other.id}/solutions`, { title: 'X', briefId: brief }), /not in this network/);
  await assert.rejects(() => route('POST', `/api/networks/${network.id}/solutions`, { title: '  ' }), /Write the idea/);
});

test('issue 3 and 21: a rewrite can be undone; a review drops held facts, marks near ones and skips known questions', async () => {
  const chat = async (r: ChatRequest) => ({
    value: r.schemaName === 'discuss'
      ? { reply: 'Noted.', detail: 'A worse wording.', facts: [], newProblems: [], researchQuestions: [], asked: [], answered: [], causeGuess: '', wouldDisprove: '' }
      : {},
    costUsd: 0,
  });
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'NEETs', context: 'Graduates out of work.' });
  let st = await route('POST', `/api/networks/${network.id}/problems`, { title: 'Hidden graduates', detail: 'The original wording, with the exam detail.' });
  const pid = st.problems[0].id;

  // Issue 3: Discuss rewrites the statement; the one before is kept and can be put back.
  st = await route('POST', `/api/networks/${network.id}/discuss`, { problemId: pid, text: 'They live at home.' });
  assert.deepEqual([st.problems[0].detail, st.problems[0].prevDetail], ['A worse wording.', 'The original wording, with the exam detail.']);
  st = await route('PATCH', `/api/problems/${pid}`, { undo: true });
  assert.deepEqual([st.problems[0].detail, st.problems[0].prevDetail], ['The original wording, with the exam detail.', '']);

  // Issue 21: the review screens what came back against what is held.
  await route('POST', `/api/networks/${network.id}/questions`, { problemId: pid, text: 'How can the programme reach the 46% of NEETs who do not claim benefits and are therefore invisible to DWP statistics?' });
  st = await route('POST', `/api/networks/${network.id}/questions`, { problemId: pid, text: 'What do employers in Marlbury say graduates lack?' });
  const q = st.questions.at(-1);
  await route('POST', `/api/questions/${q.id}/accept`, { answer: 'x', facts: [{ text: 'Westshire County Council holds a £1.575m Skills Bootcamps grant for 2026/27.', source: 'gov.uk' }, { text: 'About 54% of hidden NEETs are graduates living at home.', source: 'ons' }] });
  const reply = `RESULTS
ANSWER: Commercial awareness.
FACT: Westshire County Council holds a £1.575m Skills Bootcamps grant for 2026/27. | SOURCE: gov.uk | PROBLEM: 1 | CONFIDENCE: high
FACT: Around 54% of hidden NEETs are graduates who live at home with parents. | SOURCE: ons | PROBLEM: 1 | CONFIDENCE: high
FACT: Employers in Marlbury say graduates lack commercial awareness. | SOURCE: local survey | PROBLEM: 1 | CONFIDENCE: high
QUESTION: How can the programme reach the 46% of NEETs who do not claim benefits?
QUESTION: Which Marlbury SMEs would host a graduate for four weeks?
END RESULTS`;
  const r = await route('POST', `/api/questions/${q.id}/results`, { text: reply });
  assert.equal(r.proposal.repeats, 1, 'the grant, word for word, is dropped');
  assert.deepEqual(r.proposal.facts.map((f: any) => !!f.similar), [true, false], 'the 54% fact is marked as near one held');
  assert.deepEqual(r.proposal.questions, ['Which Marlbury SMEs would host a graduate for four weeks?']);
});

test('issue 48: merging problems keeps every word, and AI text ends cleanly', async () => {
  const repo = openNetworkDb(':memory:');
  const nw = createNetworks({ repo, chat: async () => { throw new Error('no model needed'); }, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as Promise<any>;
  const { network: { id } } = await route('POST', '/api/networks', { title: 'Merge' });
  const one = `First. ${'a '.repeat(350)}end of one.`, two = `Second. ${'b '.repeat(350)}end of two.`;
  await route('POST', `/api/networks/${id}/problems`, { title: 'One', detail: one });
  const st = await route('POST', `/api/networks/${id}/problems`, { title: 'Two', detail: two });
  const [a, b] = st.problems;
  repo.mergeProblems(a.id, b.id);
  assert.equal(repo.getProblem(a.id)!.detail, `${one} ${two}`);
  await route('PATCH', `/api/problems/${a.id}`, { title: 'Renamed' });
  assert.equal(repo.getProblem(a.id)!.detail, `${one} ${two}`, 'renaming leaves the statement alone');

  assert.equal(shorten('Short.', 400), 'Short.');
  assert.equal(shorten('It costs 3.5 million. Nobody knows why that is.', 40), 'It costs 3.5 million.');
  assert.equal(shorten('A sentence with no full stop anywhere in it', 20), 'A sentence with no…');
  assert.ok(shorten('x'.repeat(50), 20).length <= 20);
  assert.equal(shorten(undefined, 20), '');
});
