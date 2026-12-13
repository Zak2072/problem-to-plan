// Issue 23: the jury sees every fact, but "facts learned since" lists only those about the idea's own problems.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNetworks, networkRoute, openNetworkDb } from '../server/network.ts';
import { ollamaContext } from '../server/providers.ts';
import type { ChatRequest } from '../server/providers.ts';

test('judging: every fact goes in; facts learned since are only those about the idea’s problems or the situation', async () => {
  const judged: string[] = [];
  const chat = async (r: ChatRequest) => {
    if (r.schemaName === 'judge') judged.push(r.user);
    const value = r.schemaName === 'judge' ? { reason: 'ok', eases: [1], originality: 3, feasibility: 3, impact: 3 } : {};
    return { value, costUsd: 0 };
  };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }) } as any);
  const route = (method: string, path: string, body: any = {}) => networkRoute(nw, method, path, body) as any;
  const { network } = await route('POST', '/api/networks', { title: 'NEETs' });
  await route('POST', `/api/networks/${network.id}/problems`, { title: 'Debt' });
  let st = await route('POST', `/api/networks/${network.id}/problems`, { title: 'Confidence' });
  const [debt, conf] = st.problems.map((p: any) => p.id);
  await route('POST', `/api/networks/${network.id}/facts`, { text: 'Graduates owe 45k on average', problemId: debt });
  await route('POST', `/api/networks/${network.id}/facts`, { text: 'Rejections erode confidence', problemId: conf });
  await route('POST', `/api/networks/${network.id}/facts`, { text: 'The budget is fixed', problemId: null });
  st = await route('POST', `/api/networks/${network.id}/solutions`, { title: 'Debt advice', pitch: 'Advice on repayments.' });
  const id = st.solutions[0].id;
  assert.match(judged[0], /45k/); assert.match(judged[0], /Rejections/);
  // It eased problem 1 (Debt): newer facts about Debt are named; a newer one about Confidence is not.
  await route('POST', `/api/networks/${network.id}/facts`, { text: 'Interest rose to 6%', problemId: debt });
  await route('POST', `/api/networks/${network.id}/facts`, { text: 'Mentoring helps confidence', problemId: conf });
  await route('POST', `/api/solutions/${id}/judge`);
  const again = judged.at(-1)!;
  assert.match(again, /45k/);
  assert.match(again, /The budget is fixed/);
  assert.match(again, /Rejections/, 'every fact is still in the shared part of the prompt');
  const since = again.slice(again.indexOf('Facts learned since'));
  assert.match(since, /Interest rose to 6%/);
  assert.doesNotMatch(since, /Mentoring/, 'a newer fact about another problem is not listed');
});

test('Ollama context: 2.5 characters a token, so a 45,000-character prompt gets the 32k context', () => {
  assert.equal(ollamaContext({ system: 's', user: 'x'.repeat(36_000), maxTokens: 600 }), 16384);
  assert.equal(ollamaContext({ system: 's', user: 'x'.repeat(45_000), maxTokens: 600 }), 32768);
});
