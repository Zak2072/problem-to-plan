// Issue 20, step 1: the questions Discuss asks reach the Research tab by themselves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNetworks, NOT_WORTH, openNetworkDb } from '../server/network.ts';
import type { ChatRequest } from '../server/providers.ts';

function setup(reply: (r: ChatRequest, turn: number) => any) {
  const calls: ChatRequest[] = [];
  const nw = createNetworks({
    repo: openNetworkDb(':memory:'), models: () => ({ map: 'm', ideate: 'm', judge: 'm' }),
    chat: async (r: ChatRequest) => { calls.push(r); return { value: reply(r, calls.length), costUsd: 0 }; },
  });
  const { network } = nw.create({ title: 'MFBB', context: 'A brass band festival' });
  nw.addProblem(network.id, { title: 'Few schools enter' });
  const pid = nw.state(network.id).problems[0].id;
  return { nw, calls, id: network.id as number, pid };
}
const base = { detail: '', facts: [], newProblems: [], researchQuestions: [], causeGuess: '', wouldDisprove: '', answered: [] };

test('"Let it ask me questions": each question asked goes into Research for that problem, no button', async () => {
  const t = setup(() => ({ ...base, reply: 'I see. How many schools entered in 2025? Which schools stopped entering? What do schools pay to enter?',
    asked: ['How many schools entered the Marlbury festival in 2025?', 'Which schools stopped entering the Marlbury festival since 2019?', 'What entry fee does the Marlbury festival charge schools?'],
    researchQuestions: [{ text: 'How many schools entered the Marlbury festival in 2025?', why: 'x', kind: 'research' }] }));
  const st: any = await t.nw.discuss(t.id, { problemId: t.pid, text: '' });
  assert.deepEqual(st.questions.map((q: any) => [q.text, q.problemId, q.status, q.kind]), [
    ['How many schools entered the Marlbury festival in 2025?', t.pid, 'open', 'research'],
    ['Which schools stopped entering the Marlbury festival since 2019?', t.pid, 'open', 'research'],
    ['What entry fee does the Marlbury festival charge schools?', t.pid, 'open', 'research'],
  ], 'the extra research question repeated one asked, so it was skipped');
  // Asked again in other words: not added twice.
  await t.nw.discuss(t.id, { problemId: t.pid, text: '' });
  assert.equal(t.nw.state(t.id).questions.length, 3);
});

test('an answer in Discuss marks the questions it answers; only ids that were offered count', async () => {
  let qids: number[] = [];
  const t = setup((r, turn) => (turn === 1
    ? { ...base, reply: 'Two questions?', asked: ['How many schools entered the Marlbury festival in 2025?', 'What entry fee does the Marlbury festival charge schools?'] }
    : { ...base, reply: 'Thanks.', asked: [], answered: [qids[0], 99999] }));
  const st: any = await t.nw.discuss(t.id, { problemId: t.pid, text: '' });
  qids = st.questions.map((q: any) => q.id);
  const after: any = await t.nw.discuss(t.id, { problemId: t.pid, text: 'About 40 schools entered last year.' });
  const prompt = t.calls[1].user;
  assert.match(prompt, new RegExp(`OPEN QUESTIONS[^\\n]*\\n#${qids[0]}: How many schools`));
  const [a, b] = after.questions;
  assert.equal(a.status, 'answered');
  assert.match(a.answer, /^Answered in Discuss: About 40 schools/);
  assert.equal(b.status, 'open', 'a question skipped stays waiting for research');
});

test('QUESTION lines from a review go into Research when it is saved, without ticking', async () => {
  const t = setup(() => ({}));
  const st: any = t.nw.addQuestion(t.id, { text: 'How many schools enter?', problemId: t.pid });
  const qid = st.questions[0].id;
  const r: any = await t.nw.readResults(qid, { text: 'RESULTS\nFACT: 40 schools entered in 2025.\nQUESTION: How many schools entered in 2019?\nQUESTION: how many schools enter?\nEND RESULTS' });
  const done: any = t.nw.acceptResults(qid, { facts: r.proposal.facts, questions: r.proposal.questions });
  assert.deepEqual(done.questions.map((q: any) => q.text), ['How many schools enter?', 'How many schools entered in 2019?']);
  assert.equal(done.questions[1].problemId, t.pid);
});

test('"Not worth researching" takes a question off the list, and it is not added again', async () => {
  const t = setup(() => ({ ...base, reply: 'One question?', asked: ['What entry fee does the Marlbury festival charge schools?'] }));
  const st: any = await t.nw.discuss(t.id, { problemId: t.pid, text: '' });
  const qid = st.questions[0].id;
  const after: any = t.nw.skipQuestion(qid);
  assert.equal(after.questions[0].status, 'answered');
  assert.equal(after.questions[0].answer, NOT_WORTH);
  await t.nw.discuss(t.id, { problemId: t.pid, text: '' });
  assert.equal(t.nw.state(t.id).questions.length, 1);
});

test('an echoed list of open questions in "asked" is split and its labels dropped, so nothing is added twice', async () => {
  const t = setup((r, turn) => (turn === 1
    ? { ...base, reply: 'Q?', asked: ['How many schools entered the Marlbury festival in 2025?'] }
    : { ...base, reply: 'Thanks.', asked: ['#1: How many schools entered the Marlbury festival in 2025?\n#2: What entry fee does the Marlbury festival charge schools?'] }));
  await t.nw.discuss(t.id, { problemId: t.pid, text: '' });
  const st: any = await t.nw.discuss(t.id, { problemId: t.pid, text: 'Not sure.' });
  assert.deepEqual(st.questions.map((q: any) => q.text), ['How many schools entered the Marlbury festival in 2025?', 'What entry fee does the Marlbury festival charge schools?']);
});
