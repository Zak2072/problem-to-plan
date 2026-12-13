// Issue 40: problems that drop out of sight (no idea in play, no links), and "Not solving this".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uncoveredProblems, droppedProblems } from '../public/js/network.js';
import { createNetworks, networkRoute, openNetworkDb } from '../server/network.ts';
import { projectSummary } from '../server/handoff.ts';
import type { ChatRequest } from '../server/providers.ts';

test('problems no idea in play eases are listed, with the set-aside ideas that did, strongest first', () => {
  const problems = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4, outOfScope: 'Not ours' }];
  const solutions = [
    { id: 10, aside: false, eases: [1] },
    { id: 11, aside: true, eases: [2], leverage: 20 },
    { id: 12, aside: true, eases: [2, 3], leverage: 40 },
    { id: 13, aside: true, eases: [4] },
  ];
  assert.deepEqual(uncoveredProblems(problems, solutions), [{ id: 2, aside: [12, 11] }, { id: 3, aside: [12] }], 'out of scope is left out');
});

test('combining: problems the originals eased that the combined idea does not', () => {
  const originals = [{ id: 1, eases: [1, 2, 5] }, { id: 2, eases: [2, 3] }];
  assert.deepEqual(droppedProblems(originals, { eases: [1, 2] }, [{ id: 5, outOfScope: 'x' }]), [{ id: 3, from: [2] }]);
  assert.deepEqual(droppedProblems(originals, { eases: [1, 2, 3, 5] }), []);
});

function setup(chatFor: (r: ChatRequest) => any) {
  const calls: ChatRequest[] = [];
  const chat = async (r: ChatRequest) => { calls.push(r); return { value: chatFor(r), costUsd: 0 }; };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm:map', ideate: 'm:idea', judge: 'm:judge', expand: 'm:x' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  return { calls, route };
}

test('"Not solving this" needs a reason, can be undone, and the planning summary says so', async () => {
  const { route } = setup(() => ({}));
  const { network } = await route('POST', '/api/networks', { title: 'T', context: 'C' });
  let st = await route('POST', `/api/networks/${network.id}/problems`, { title: 'Council funding is uncertain', detail: 'D' });
  const pid = st.problems[0].id;
  assert.throws(() => route('PATCH', `/api/problems/${pid}`, { outOfScope: '  ' }), /why/);
  st = await route('PATCH', `/api/problems/${pid}`, { outOfScope: 'Outside our control' });
  assert.equal(st.problems[0].outOfScope, 'Outside our control');
  const md = projectSummary(st);
  assert.match(md, /Council funding is uncertain \(out of scope/);
  assert.match(md, /\*\*Not being solved here:\*\* Outside our control/);
  st = await route('PATCH', `/api/problems/${pid}`, { outOfScope: null });
  assert.equal(st.problems[0].outOfScope, null);
  st = await route('PATCH', `/api/problems/${pid}`, { title: 'Renamed' });
  assert.equal(st.problems[0].outOfScope, null, 'other edits leave it alone');
});

test('Map links with AI asks about each unlinked problem on its own, and keeps only links touching it', async () => {
  const { calls, route } = setup((r) => {
    if (r.schemaName !== 'links') return {};
    if (r.user.includes('Problem 3 is not linked')) return { links: [
      { from: 3, to: 1, mechanism: 'Low confidence keeps them out of work.', ifFixed: 'More apply.', kind: 'worsens' },
      { from: 1, to: 2, mechanism: 'not about 3', ifFixed: 'x', kind: 'causes' },
    ] };
    if (r.user.includes('is not linked')) return { links: [] };
    return { links: [{ from: 1, to: 2, mechanism: 'M', ifFixed: 'F', kind: 'causes' }] };
  });
  const { network } = await route('POST', '/api/networks', { title: 'T', context: 'C' });
  for (const t of ['High NEET numbers', 'Debt', 'Confidence after rejection', 'Council funding']) await route('POST', `/api/networks/${network.id}/problems`, { title: t, detail: 'D' });
  let st = await route('GET', `/api/networks/${network.id}`);
  await route('PATCH', `/api/problems/${st.problems[3].id}`, { outOfScope: 'Not ours' });
  st = await route('POST', `/api/networks/${network.id}/map`);
  const [p1, p2, p3] = st.problems.map((p: any) => p.id);
  const focus = calls.filter((c) => c.schemaName === 'links' && c.user.includes('is not linked'));
  assert.equal(focus.length, 1, 'only problem 3: 1 and 2 are linked, 4 is out of scope');
  assert.deepEqual(st.proposal.add.map((l: any) => [l.from, l.to]), [[p1, p2], [p3, p1]]);
});

test('combining reports the problems the combined idea dropped', async () => {
  const { route } = setup((r) => {
    if (r.schemaName === 'combine') return { title: 'Combined', pitch: 'P', actions: ['a'], eases: [1] };
    if (r.schemaName === 'judge') return { reason: 'R', eases: r.user.includes('Combined') ? [1] : [1, 2], originality: 3, feasibility: 3, impact: 3 };
    return {};
  });
  const { network } = await route('POST', '/api/networks', { title: 'T', context: 'C' });
  for (const t of ['A', 'B']) await route('POST', `/api/networks/${network.id}/problems`, { title: t, detail: 'D' });
  let st = await route('POST', `/api/networks/${network.id}/solutions`, { title: 'One', pitch: 'P' });
  st = await route('POST', `/api/networks/${network.id}/solutions`, { title: 'Two', pitch: 'P' });
  const ids = st.solutions.map((s: any) => s.id);
  st = await route('POST', `/api/networks/${network.id}/combine`, { ids, aside: true });
  assert.deepEqual(st.dropped, [{ id: st.problems[1].id, from: ids }]);
});

test('issue 44: the planning summary takes forward only ideas in play, shortlist first, with pieces; set-aside ideas get a line', () => {
  const sol = (id: number, title: string, x: any = {}) => ({ id, title, pitch: `${title} pitch.`, leverage: 50, quality: 10, reach: [1], eases: [1], reason: null, originality: 3, feasibility: 3, impact: 4, aside: false, pick: '', role: '', rank: 0, pieceOf: null, ...x });
  const md = projectSummary({
    network: { title: 'T', context: 'C' }, problems: [{ id: 1, title: 'P', detail: '' }] as any, links: [], facts: [], questions: [],
    analysis: { rootCauses: [], loops: [] },
    solutions: [
      sol(1, 'Dropped star', { aside: true, leverage: 90 }),
      sol(2, 'Second pick', { pick: 'keep', role: 'main', rank: 2, leverage: 40 }),
      sol(3, 'Lead pick', { pick: 'keep', role: 'main', rank: 1, leverage: 30 }),
      sol(4, 'Peer mentors', { role: 'learning', pieceOf: 3 }),
      sol(5, 'Unsorted idea', { leverage: 60 }),
    ],
  } as any);
  const forward = md.slice(md.indexOf('## The ideas we are taking forward'), md.indexOf('## Considered and set aside'));
  assert.ok(forward.indexOf('Lead idea: Lead pick') < forward.indexOf('Shortlist 2: Second pick'));
  assert.ok(forward.indexOf('Second pick') < forward.indexOf('### Other ideas still in play'));
  assert.match(forward, /Other ideas still in play\n\n### Unsorted idea/);
  assert.match(forward, /Supporting pieces that go with it:\n- \*\*Peer mentors\*\* \(How they learn\): Peer mentors pitch\./);
  assert.doesNotMatch(forward, /Dropped star/);
  assert.doesNotMatch(forward, /### Peer mentors/, 'a piece is not listed as an idea of its own');
  assert.match(md, /## Considered and set aside\n\n1 idea was weighed[^\n]*\n\n- Dropped star \(leverage 90\)/);
});
