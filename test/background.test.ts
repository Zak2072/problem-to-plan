// Issue 24: out-of-date ideas are judged in the background while the local model is free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BACKGROUND, createNetworks, networkRoute, openNetworkDb } from '../server/network.ts';
import type { ChatRequest } from '../server/providers.ts';

async function setup(judgeModel = 'ollama:gemma4:12b') {
  const judged: string[] = [];
  let feas = 3;
  const chat = async (r: ChatRequest) => {
    if (r.schemaName === 'judge') judged.push(r.user.slice(r.user.indexOf('The solution:')).split('\n')[1].split(':')[0]);
    const value = r.schemaName === 'judge' ? { reason: 'ok', eases: [1], originality: 3, feasibility: feas, impact: 3 }
      : r.schemaName === 'discuss' ? { reply: 'Noted.', problem: '', facts: [], questions: [], suggestions: [] } : {};
    return { value, costUsd: 0 };
  };
  const models = { map: 'ollama:gemma4:12b', ideate: 'ollama:gemma4:12b', judge: judgeModel };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => models } as any);
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'NEETs' });
  const st = await route('POST', `/api/networks/${network.id}/problems`, { title: 'Debt' });
  const pid = st.problems[0].id;
  await route('POST', `/api/networks/${network.id}/solutions`, { title: 'Weak', pitch: 'W.' });
  feas = 5;
  await route('POST', `/api/networks/${network.id}/solutions`, { title: 'Strong', pitch: 'S.' });
  judged.length = 0;
  return { nw, route, nid: network.id, pid, judged, models, setFeas: (f: number) => { feas = f; } };
}
const later = () => Date.now() + BACKGROUND.idleMs + 1000;

test('background: waits for the model to be free, then judges out-of-date ideas strongest first', async () => {
  const { nw, route, nid, pid, judged, setFeas } = await setup();
  assert.equal((await route('GET', `/api/networks/${nid}`)).background.left, 0, 'nothing out of date yet');
  await route('POST', `/api/networks/${nid}/facts`, { text: 'Interest rose to 6%', problemId: pid });
  let st = await route('GET', `/api/networks/${nid}`);
  assert.equal(st.background.left, 2);
  assert.equal(await nw.backgroundTick(Date.now()), null, 'the user just used the model: not yet');
  setFeas(1);
  const first = await nw.backgroundTick(later());
  assert.equal(judged.at(-1), 'Strong', 'the strongest goes first');
  st = await route('GET', `/api/networks/${nid}`);
  assert.equal(st.background.left, 1);
  assert.equal(st.background.judged, 1);
  // Its leverage fell from feasibility 5 to 1: listed as a change, by the background.
  const c = st.background.changes.find((x: any) => x.id === first);
  assert.ok(c && c.after < c.before && c.by === 'background');
  // The background's own call doesn't count as the user's: the next one goes straight on.
  await nw.backgroundTick(later());
  assert.equal(judged.at(-1), 'Weak');
  assert.equal((await route('GET', `/api/networks/${nid}`)).background.left, 0);
  assert.equal(await nw.backgroundTick(later()), null, 'nothing left to do');
  st = await route('POST', `/api/networks/${nid}/changes/clear`);
  assert.equal(st.background.changes.length, 0);
});

test('background: never with a cloud jury, and not on a paused network', async () => {
  const cloud = await setup('openrouter:anthropic/claude-sonnet-5.5');
  await cloud.route('POST', `/api/networks/${cloud.nid}/facts`, { text: 'New', problemId: null });
  assert.equal(await cloud.nw.backgroundTick(later()), null);
  assert.equal(cloud.judged.length, 0);
  assert.equal((await cloud.route('GET', `/api/networks/${cloud.nid}`)).background.local, false);

  const local = await setup();
  await local.route('POST', `/api/networks/${local.nid}/facts`, { text: 'New', problemId: null });
  let st = await local.route('PATCH', `/api/networks/${local.nid}`, { bgJudge: false });
  assert.equal(st.background.on, false);
  assert.equal(await local.nw.backgroundTick(later()), null);
  st = await local.route('PATCH', `/api/networks/${local.nid}`, { bgJudge: true });
  assert.ok(await local.nw.backgroundTick(later()));
});

test('background: a fact about another problem leaves an idea up to date; Judge again records its changes too', async () => {
  const { route, nid, setFeas } = await setup();
  let st = await route('POST', `/api/networks/${nid}/problems`, { title: 'Confidence' });
  const other = st.problems.find((p: any) => p.title === 'Confidence').id;
  await route('POST', `/api/networks/${nid}/facts`, { text: 'Rejections hurt', problemId: other });
  st = await route('GET', `/api/networks/${nid}`);
  assert.equal(st.background.left, 0, 'both ideas ease Debt only');
  setFeas(1);
  st = await route('POST', `/api/networks/${nid}/rejudge`, { ids: st.solutions.map((s: any) => s.id) });
  assert.ok(st.background.changes.some((c: any) => c.by === 'you' && c.after < c.before));
});
