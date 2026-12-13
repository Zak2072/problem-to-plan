// Issue 26: sorting ideas into themes, a shortlist, and supporting pieces that go with a main idea.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNetworks, networkRoute, openNetworkDb } from '../server/network.ts';
import type { ChatRequest } from '../server/providers.ts';

function setup(themes: any) {
  const calls: ChatRequest[] = [];
  const chat = async (r: ChatRequest) => {
    calls.push(r);
    const value =
      r.schemaName === 'judge' ? { reason: 'Fine.', eases: [1], originality: 3, feasibility: 3, impact: 3 }
      : r.schemaName === 'themes' ? themes
      : r.schemaName === 'combine' ? { title: 'Managed service', core: 'One managed service.', actions: ['Set it up'], eases: [1] }
      : r.schemaName === 'overlaps' ? { groups: [] }
      : r.schemaName === 'dials' ? { dials: [] }
      : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'ollama:gemma', ideate: 'ollama:gemma', judge: 'ollama:gemma' }) });
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  return { calls, route };
}

async function network(route: any, titles: string[]) {
  let st = await route('POST', '/api/networks', { title: 'NEETs' });
  const nid = st.network.id;
  await route('POST', `/api/networks/${nid}/problems`, { title: 'Graduates are hidden' });
  for (const t of titles) st = await route('POST', `/api/networks/${nid}/solutions`, { title: t, pitch: `${t}, in full.` });
  return { nid, ids: st.solutions.map((s: any) => s.id) as number[] };
}

test('sorting: the proposal places every idea once, with a known role, and nothing is saved until it is', async () => {
  const { route, calls } = setup({
    themes: [
      { name: '**Managed service**', approach: 'A CIC employs them.', ideas: [{ idea: 1, role: 'main' }, { idea: 2, role: 'main' }, { idea: 9, role: 'main' }] },
      { name: 'Money', approach: 'Paying for it.', ideas: [{ idea: 3, role: 'funding' }, { idea: 1, role: 'funding' }] },
      { name: 'Empty', approach: '', ideas: [] },
    ],
  });
  const { nid, ids } = await network(route, ['Service A', 'Service B', 'Risk pool', 'Outreach']);
  const r = await route('POST', `/api/networks/${nid}/themes/suggest`);
  const prompt = calls.find((c) => c.schemaName === 'themes')!.user;
  assert.match(prompt, /1\. Service A: Service A, in full\./);
  assert.deepEqual(r.themes.map((t: any) => t.name), ['Managed service', 'Money', 'Not placed'], 'bold stripped, empty theme dropped, missing ideas gathered');
  assert.deepEqual(r.themes[0].ideas.map((i: any) => i.id), [ids[0], ids[1]], 'an idea number that does not exist is dropped');
  assert.deepEqual(r.themes[1].ideas, [{ id: ids[2], role: 'funding' }], 'an idea already placed is not placed again');
  assert.deepEqual(r.themes[2].ideas.map((i: any) => i.id), [ids[3]]);
  let st = await route('GET', `/api/networks/${nid}`);
  assert.equal(st.themes.length, 0, 'suggesting saves nothing');

  st = await route('PUT', `/api/networks/${nid}/themes`, { themes: [
    { name: 'Managed service', approach: 'A CIC.', ideas: [{ id: ids[0], role: 'main' }, { id: ids[1], role: 'main' }, { id: 9999, role: 'main' }] },
    { name: 'Support', approach: '', ideas: [{ id: ids[2], role: 'funding' }, { id: ids[3], role: 'nonsense' }, { id: ids[0], role: 'people' }] },
  ] });
  assert.deepEqual(st.themes.map((t: any) => t.name), ['Managed service', 'Support']);
  const by = (id: number) => st.solutions.find((s: any) => s.id === id);
  assert.equal(by(ids[0]).themeId, st.themes[0].id);
  assert.equal(by(ids[0]).role, 'main', 'an idea listed twice stays in its first theme');
  assert.equal(by(ids[3]).role, 'other', 'an unknown role becomes other');
  assert.equal(by(ids[2]).themeId, st.themes[1].id);

  // Sorting again replaces the themes.
  st = await route('PUT', `/api/networks/${nid}/themes`, { themes: [{ name: 'All', approach: '', ideas: [{ id: ids[0], role: 'main' }] }] });
  assert.equal(st.themes.length, 1);
  assert.equal(st.solutions.find((s: any) => s.id === ids[2]).themeId, null);
  assert.equal(st.solutions.find((s: any) => s.id === ids[2]).role, 'funding', 'its role stays');
});

test('sorting: too few ideas is refused in plain words', async () => {
  const { route } = setup({ themes: [] });
  const { nid } = await network(route, ['One', 'Two']);
  await assert.rejects(async () => route('POST', `/api/networks/${nid}/themes/suggest`), /at least four ideas/);
});

test('shortlist and pieces: picks, order, a piece goes with a main idea, and the board is told', async () => {
  const { route, calls } = setup({ themes: [] });
  const { nid, ids } = await network(route, ['Service A', 'Service B', 'Risk pool', 'Outreach']);
  const [a, b, pool, out] = ids;
  let st = await route('PATCH', `/api/solutions/${a}/sort`, { pick: 'keep' });
  st = await route('PATCH', `/api/solutions/${b}/sort`, { pick: 'maybe' });
  st = await route('PATCH', `/api/solutions/${pool}/sort`, { pick: 'rubbish' });
  const by = (id: number) => st.solutions.find((s: any) => s.id === id);
  assert.equal(by(a).pick, 'keep');
  assert.equal(by(b).pick, 'maybe');
  assert.equal(by(pool).pick, '', 'an unknown pick clears it');

  st = await route('POST', `/api/networks/${nid}/shortlist`, { ids: [b, a, 9999] });
  assert.equal(by(b).rank, 1);
  assert.equal(by(a).rank, 2);

  st = await route('PATCH', `/api/solutions/${pool}/sort`, { pieceOf: a, role: 'funding' });
  st = await route('PATCH', `/api/solutions/${out}/sort`, { pieceOf: a, role: 'people' });
  assert.equal(by(pool).pieceOf, a);
  assert.equal(by(pool).role, 'funding');
  await assert.rejects(async () => route('PATCH', `/api/solutions/${a}/sort`, { pieceOf: a }), /main idea/, 'not with itself');
  await assert.rejects(async () => route('PATCH', `/api/solutions/${b}/sort`, { pieceOf: pool }), /main idea/, 'not with another piece');
  await assert.rejects(async () => route('PATCH', `/api/solutions/${a}/sort`, { themeId: 12345 }), /No such theme/);

  // The board for the main idea knows its pieces; a set-aside piece drops out.
  st = await route('POST', `/api/solutions/${out}/aside`, { aside: true });
  st = await route('POST', `/api/networks/${nid}/develop`, { solutionId: a });
  const prompt = calls.find((c) => c.schemaName === 'dials')!.user;
  assert.match(prompt, /supporting pieces[\s\S]*\(paying for it\) Risk pool: Risk pool, in full\./);
  assert.doesNotMatch(prompt, /Outreach/);
  const paste = await route('POST', `/api/dev/${st.board}/prompt`, { kind: 'plan' });
  assert.match(JSON.stringify(paste), /SUPPORTING PIECES THAT GO WITH THE IDEA/, 'the paste-out prompt carries them too');

  // Unhooking a piece.
  st = await route('PATCH', `/api/solutions/${pool}/sort`, { pieceOf: null });
  assert.equal(by(pool).pieceOf, null);
});

test('combining rivals inside a theme keeps the theme and moves their pieces to the new idea', async () => {
  const { route } = setup({ themes: [] });
  const { nid, ids } = await network(route, ['Service A', 'Service B', 'Risk pool', 'Outreach']);
  const [a, b, pool] = ids;
  let st = await route('PUT', `/api/networks/${nid}/themes`, { themes: [{ name: 'Managed service', approach: '', ideas: [{ id: a, role: 'main' }, { id: b, role: 'main' }] }] });
  const tid = st.themes[0].id;
  st = await route('PATCH', `/api/solutions/${pool}/sort`, { pieceOf: b });
  st = await route('POST', `/api/networks/${nid}/combine`, { ids: [a, b], aside: true });
  const made = st.solutions.find((s: any) => s.id === st.selected);
  assert.equal(made.themeId, tid);
  assert.equal(made.role, 'main');
  assert.equal(st.solutions.find((s: any) => s.id === pool).pieceOf, made.id);
});

test('the overlap check compares every idea in play, combined ones and same-brief ones included', async () => {
  const { route, calls } = setup({ themes: [] });
  const { nid } = await network(route, ['Service A', 'Service B']);
  await route('POST', `/api/networks/${nid}/overlaps`);
  const prompt = calls.find((c) => c.schemaName === 'overlaps')!.user;
  assert.match(prompt, /1\. \[no brief\] Service A/);
  assert.match(prompt, /2\. \[no brief\] Service B/);
});
