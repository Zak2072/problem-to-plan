// Dictation (issue 35): filler words go, and a rambling note can be tidied on this computer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropFillers } from '../public/js/fillers.js';
import { createNetworks, networkRoute, openNetworkDb } from '../server/network.ts';
import type { ChatRequest } from '../server/providers.ts';

test('spoken fillers are dropped, words that contain them are not', () => {
  assert.equal(dropFillers('um I think er we should um, er, pay them'), 'I think we should pay them');
  assert.equal(dropFillers('Erm, the hall is free'), 'the hall is free');
  assert.equal(dropFillers('Er. The hall'), 'The hall');
  assert.equal(dropFillers('well, ah, maybe hmm'), 'well, maybe');
  assert.equal(dropFillers('summer umbrella error herb ahead'), 'summer umbrella error herb ahead');
  assert.equal(dropFillers('um'), '');
});

test('a note is tidied only by a local model, and comes back as the model wrote it', async () => {
  const calls: ChatRequest[] = [];
  const chat = async (r: ChatRequest) => { calls.push(r); return { value: { text: '  Graduates are paid from week one.  ' }, costUsd: 0 }; };
  let models = { map: 'ollama:gemma', ideate: 'ollama:gemma', judge: 'ollama:gemma' };
  const nw = createNetworks({ repo: openNetworkDb(':memory:'), chat, models: () => models });
  const route = (body: any) => networkRoute(nw, 'POST', '/api/tidy', body) as any;

  assert.deepEqual(await route({ text: 'so basically the graduates, they should, like, get paid from, from week one really' }), { text: 'Graduates are paid from week one.' });
  assert.equal(calls[0].model, 'ollama:gemma');
  assert.match(calls[0].user, /^The note:\nso basically the graduates/);
  await assert.rejects(async () => route({ text: '   ' }), /Nothing to tidy/);

  models = { map: 'openrouter:x', ideate: 'openrouter:x', judge: 'openrouter:x' };
  await assert.rejects(async () => route({ text: 'a private thought' }), /only uses an AI model on this computer/);
  assert.equal(calls.length, 1, 'nothing is sent to a cloud model');
});
