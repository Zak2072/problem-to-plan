// Issue 20: "Research now" sends a question to Gemini with Google Search, in the background.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNetworks, openNetworkDb } from '../server/network.ts';
import { checkSources, createQueue, geminiSearch, ResearchError, type Grounded } from '../server/research.ts';

const REPLY = `Here is what I found.

RESULTS
ANSWER: About 40 schools enter each year.
FACT: 40 schools entered the festival in 2025. | SOURCE: https://www.marlburyfestival.org.uk/results | PROBLEM: 1 | CONFIDENCE: high
FACT: Westshire has 260 primary schools. | SOURCE: https://made-up-stats.example.com/west | PROBLEM: 1 | CONFIDENCE: medium
FACT: Marlbury Town Hall charges £1,200 a day to charities. | SOURCE: Marlbury Trust price list | PROBLEM: 2 | CONFIDENCE: medium
FACT: The festival has run since 1926 with volunteer stewards. | SOURCE: https://www.marlburyfestival.org.uk/history | PROBLEM: general | CONFIDENCE: high
NEW PROBLEM: Schools lack music teachers — fewer teachers to prepare entrants
QUESTION: How many schools entered in 2019?
END RESULTS`;

function gemini(o: { status?: number; body?: any } = {}) {
  const calls: { url: string; body: any; key: string }[] = [];
  const fetchFn = (async (url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body), key: init.headers['x-goog-api-key'] });
    const body = o.body ?? {
      candidates: [{
        content: { parts: [{ text: REPLY }] },
        groundingMetadata: {
          webSearchQueries: ['marlbury festival schools entries 2025'],
          groundingChunks: [
            { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc', title: 'marlburyfestival.org.uk' } },
            { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/def', title: 'marlburytrust.org.uk' } },
          ],
          groundingSupports: [{ segment: { text: 'Marlbury Town Hall charges £1,200 a day to charities.' }, groundingChunkIndices: [1] }],
        },
      }],
    };
    return new Response(JSON.stringify(body), { status: o.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

test('Gemini is asked with Google Search on, and the sites come from its grounding, not its text', async () => {
  const g = gemini();
  const r = await geminiSearch({ key: 'k', system: 'SKILL', prompt: 'Q', fetchFn: g.fetchFn });
  assert.equal(g.calls[0].key, 'k');
  assert.match(g.calls[0].url, /\/models\/gemini-flash-latest:generateContent$/);
  assert.deepEqual(g.calls[0].body.tools, [{ google_search: {} }]);
  assert.equal(g.calls[0].body.system_instruction.parts[0].text, 'SKILL');
  assert.deepEqual(r.sites.map((s) => s.domain), ['marlburyfestival.org.uk', 'marlburytrust.org.uk']);
  assert.match(r.text, /^Here is what I found/);
});

test('Gemini errors come back in plain words', async () => {
  const quota = gemini({ status: 429, body: { error: { message: 'Resource has been exhausted' } } });
  await assert.rejects(geminiSearch({ key: 'k', system: '', prompt: 'Q', fetchFn: quota.fetchFn }), (e: any) => e instanceof ResearchError && e.code === 'quota' && /free Gemini allowance/.test(e.message));
  const bad = gemini({ status: 400, body: { error: { message: 'API key not valid. Please pass a valid API key.' } } });
  await assert.rejects(geminiSearch({ key: 'k', system: '', prompt: 'Q', fetchFn: bad.fetchFn }), (e: any) => e.code === 'bad_key' && /Settings/.test(e.message));
});

test('a source the search did not return is flagged; one it backs is confirmed', () => {
  const g: Grounded = {
    text: '', queries: [],
    sites: [{ domain: 'ons.gov.uk', uri: '' }],
    supports: [{ text: 'Youth unemployment rose to 14.8% in 2026', domains: ['ons.gov.uk'] }],
  };
  const [a, b, c, d] = checkSources([
    { text: 'x', source: 'https://www.ons.gov.uk/labour' },
    { text: 'y', source: 'https://www.madeup.org/report' },
    { text: 'Youth unemployment rose to 14.8% in 2026.', source: 'ONS Labour Force Survey' },
    { text: 'Something nobody backs.', source: 'A report' },
  ], g);
  assert.equal(a.unconfirmed, '');
  assert.deepEqual(a.sites, ['ons.gov.uk']);
  assert.match(b.unconfirmed, /did not return this source/);
  assert.equal(c.unconfirmed, '');
  assert.deepEqual(c.sites, ['ons.gov.uk']);
  assert.match(d.unconfirmed, /No source from the search/);
});

test('the queue runs a few at a time', async () => {
  let now = 0, most = 0;
  const q = createQueue(2, async () => { now++; most = Math.max(most, now); await new Promise((r) => setTimeout(r, 10)); now--; });
  for (let i = 1; i <= 5; i++) q.add(i);
  assert.equal(q.add(1), false, 'a question already waiting is not added twice');
  await q.idle();
  assert.equal(most, 2);
});

function setup(key: string | undefined, fetchFn?: typeof fetch) {
  let localCalls = 0;
  const repo = openNetworkDb(':memory:');
  const nw = createNetworks({
    repo, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }),
    chat: async () => { localCalls++; return { value: {}, costUsd: 0 }; },
    research: { key: () => key, fetchFn },
  });
  const { network } = nw.create({ title: 'MFBB', context: 'A brass band festival' });
  nw.addProblem(network.id, { title: 'Few schools enter' });
  nw.addProblem(network.id, { title: 'High hall rent' });
  const [p1, p2] = nw.state(network.id).problems.map((p: any) => p.id);
  return { repo, nw, id: network.id as number, p1, p2, local: () => localCalls };
}
const until = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); };

test('Research now: queued at once, researched in the background, and the review is waiting', async () => {
  const g = gemini();
  const t = setup('key', g.fetchFn);
  t.repo.addFact(t.id, null, 'The festival has run since 1926 with volunteer stewards.', {});
  const st: any = t.nw.addQuestion(t.id, { text: 'How many schools enter?', problemId: t.p1 });
  const qid = st.questions.at(-1).id;
  assert.equal(st.research.available, true);

  const now: any = t.nw.researchNow(qid);
  assert.equal(now.questions.find((q: any) => q.id === qid).autoStatus, 'queued', 'it returns before Gemini answers');
  await until(() => t.repo.getQuestion(qid)!.autoStatus === 'done');
  const q = t.repo.getQuestion(qid)!;
  const r = q.autoResult;
  assert.equal(r.via, 'gemini');
  assert.equal(r.repeats, 1, 'a fact the network already holds is dropped');
  assert.equal(r.facts.length, 3);
  const [school, made, hall] = r.facts;
  assert.equal(school.unconfirmed, '');
  assert.equal(school.problemId, t.p1);
  assert.match(made.unconfirmed, /did not return/, 'a made-up source is flagged');
  assert.equal(hall.unconfirmed, '', 'no address, but the search backs it');
  assert.equal(hall.problemId, t.p2);
  assert.deepEqual(r.problems.map((x: any) => x.title), ['Schools lack music teachers']);
  assert.equal(q.status, 'researching');
  assert.equal(t.local(), 0, 'the local model is not used when the reply has a RESULTS block with problems');

  const sent = g.calls[0].body;
  assert.match(sent.contents[0].parts[0].text, /THE QUESTION\nHow many schools enter\?/);
  assert.match(sent.contents[0].parts[0].text, /THE PROBLEMS WE ARE WORKING ON/);
  assert.match(sent.system_instruction.parts[0].text, /problem/i, 'the problem-research skill is the standing instruction');

  const done: any = t.nw.acceptResults(qid, { facts: [school], answer: r.answer });
  const after = done.questions.find((x: any) => x.id === qid);
  assert.equal(after.autoStatus, '');
  assert.equal(after.status, 'answered');
});

test('Research all sends every waiting research question; data questions stay for Sheets', async () => {
  const g = gemini();
  const t = setup('key', g.fetchFn);
  for (const text of ['Q one?', 'Q two?', 'Q three?']) t.nw.addQuestion(t.id, { text, problemId: t.p1 });
  t.nw.addQuestion(t.id, { text: 'Our entries by year?', problemId: t.p1, kind: 'data' });
  const r: any = t.nw.researchAll(t.id);
  assert.equal(r.queued, 3);
  await until(() => t.repo.questions(t.id).filter((q) => q.autoStatus === 'done').length === 3);
  assert.equal(g.calls.length, 3);
  const data = t.repo.questions(t.id).find((q) => q.kind === 'data')!;
  assert.throws(() => t.nw.researchNow(data.id), /Sheets/);
});

test('Research this: one click makes the question and starts it; without a key it just waits in the list', async () => {
  const g = gemini();
  const t = setup('key', g.fetchFn);
  const st: any = t.nw.addQuestion(t.id, { text: 'How many schools enter?', problemId: t.p1, research: true });
  assert.equal(st.researching, true);
  assert.equal(st.questions.find((q: any) => q.id === st.questionId).autoStatus, 'queued');
  const again: any = t.nw.addQuestion(t.id, { text: 'how many schools enter?', problemId: t.p1, research: true });
  assert.equal(again.questionId, st.questionId, 'the same question is not made twice');

  const none = setup(undefined);
  const s2: any = none.nw.addQuestion(none.id, { text: 'How many schools enter?', problemId: none.p1, research: true });
  assert.equal(s2.researching, false);
  assert.equal(s2.research.available, false);
  assert.throws(() => none.nw.researchNow(s2.questionId), /Gemini API key/);
});

test('a failure is kept in plain words, and dismissing clears it', async () => {
  const g = gemini({ status: 429, body: { error: { message: 'quota' } } });
  const t = setup('key', g.fetchFn);
  const st: any = t.nw.addQuestion(t.id, { text: 'How many?', problemId: t.p1 });
  const qid = st.questions.at(-1).id;
  t.nw.researchNow(qid);
  await until(() => t.repo.getQuestion(qid)!.autoStatus === 'failed');
  assert.match(t.repo.getQuestion(qid)!.autoError, /free Gemini allowance/);
  t.nw.dismissResearch(qid);
  assert.equal(t.repo.getQuestion(qid)!.autoStatus, '');
});
