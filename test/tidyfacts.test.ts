// Tidy facts: repeats are found, merged only when applied, and never added again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNetworks, lostFigures, nearSame, openNetworkDb, repeatOf } from '../server/network.ts';
import type { ChatRequest } from '../server/providers.ts';

test('near-exact needs the same words and no figure the other lacks', () => {
  assert.ok(nearSame('46% of NEETs aged 18–24 are economically inactive.', '46% of NEETs aged 18-24 are economically inactive (ONS).'));
  assert.ok(!nearSame('Skills Bootcamps last 60 guided learning hours.', 'Skills Bootcamps last 100 guided learning hours.'), 'a different figure is a different fact');
  const levy = 'The Growth and Skills Levy raised £3.9bn from employers in 2024';
  assert.ok(repeatOf(`${levy}.`, `${levy}, says HMRC.`));
  assert.ok(!repeatOf(`${levy} and £4.1bn in 2025.`, `${levy}.`), 'a new figure is worth keeping');
  assert.deepEqual(lostFigures('About 46.3% of them, in 2024.', ['46% of them', 'in 2024', '12,000 people']), ['12000']);
});

function setup(answer: (r: ChatRequest) => any) {
  const calls: ChatRequest[] = [];
  const repo = openNetworkDb(':memory:');
  const nw = createNetworks({ repo, models: () => ({ map: 'm', ideate: 'm', judge: 'm' }), chat: async (r: ChatRequest) => { calls.push(r); return { value: answer(r), costUsd: 0 }; } });
  const { network } = nw.create({ title: 'NEETs', context: '' });
  nw.addProblem(network.id, { title: 'Young people out of work' });
  nw.addProblem(network.id, { title: 'Employers do not train' });
  const [p1, p2] = nw.state(network.id).problems.map((p: any) => p.id);
  return { calls, repo, nw, id: network.id as number, p1, p2 };
}

test('tidy facts: plain repeats are ticked, the model judges the rest, and nothing is saved until applied', async () => {
  const t = setup((r) => {
    if (r.schemaName === 'samefacts') {
      // Pair order follows the facts: the Milburn pair and the bootcamp pair.
      const pairs = [...r.user.matchAll(/Pair (\d+):\nA: (.*)\nB: (.*)/g)].map((m) => ({ pair: Number(m[1]), same: /Milburn/.test(m[2]) }));
      return { pairs };
    }
    if (r.schemaName === 'mergefacts') return { groups: [{ group: 1, text: 'Alan Milburn’s review found 946,000 young people NEET in 2025.' }] };
    return {};
  });
  const add = (pid: number | null, text: string, source: string, confidence: string) => t.repo.addFact(t.id, pid, text, { source, confidence });
  add(t.p1, '46% of 18–24 NEETs are economically inactive.', 'ONS', 'medium');
  add(t.p1, '46% of 18-24 NEETs are economically inactive.', 'DfE', 'high');
  add(t.p1, 'Alan Milburn’s review found 946,000 young people were NEET in 2025.', 'Gov.uk', 'high');
  add(t.p2, 'The Milburn review found 946,000 young people were not in education, employment or training (NEET).', 'BBC', 'medium');
  add(t.p2, 'Skills Bootcamps run for 60 guided learning hours.', 'DfE', 'high');
  add(t.p2, 'Digital Skills Bootcamps run for 100 guided learning hours.', 'DfE', 'high');
  const before = t.nw.state(t.id).facts.length;

  const r: any = await t.nw.tidyFacts(t.id);
  assert.equal(t.nw.state(t.id).facts.length, before, 'checking saves nothing');
  assert.equal(r.proposal.merges.length, 2);
  const [exact, milburn] = r.proposal.merges;
  assert.ok(exact.exact && exact.ticked, 'a plain repeat is ticked');
  assert.ok(!milburn.exact && !milburn.ticked, 'a set the model judged is left for you to tick');
  assert.equal(milburn.text, 'Alan Milburn’s review found 946,000 young people NEET in 2025.');
  assert.ok(!r.proposal.merges.some((m: any) => m.facts.some((f: any) => /Bootcamps/.test(f.text))), 'the two bootcamp facts stay apart');
  assert.ok(t.calls.every((c) => c.schemaName !== 'samefacts' || !/46%/.test(c.user)), 'plain repeats are not asked about');

  const st: any = t.nw.applyTidy(t.id, { merges: [exact, { ...milburn, problemId: t.p2 }] });
  assert.deepEqual(st.tidied, { merged: 2, removed: 2 });
  const facts = st.facts;
  assert.equal(facts.length, before - 2);
  const f1 = facts.find((f: any) => f.id === exact.keep);
  assert.equal(f1.source, 'ONS; DfE');
  assert.equal(f1.confidence, 'high', 'the surest confidence is kept');
  const f2 = facts.find((f: any) => f.id === milburn.keep);
  assert.equal(f2.problemId, t.p2, 'the problem you chose');
  assert.equal(f2.source, 'Gov.uk; BBC');
  assert.ok(Math.min(...exact.drop) > exact.keep, 'the lowest id is kept, so "facts seen" stays right');
});

test('a merged wording that loses a figure is flagged and left unticked; your own word stands', async () => {
  const t = setup((r) => (r.schemaName === 'samefacts' ? { pairs: [{ pair: 1, same: true }] } : r.schemaName === 'mergefacts' ? { groups: [{ group: 1, text: 'Nearly half of NEETs are inactive.' }] } : {}));
  t.repo.addFact(t.id, null, 'Most NEETs, 46% of them, are economically inactive rather than looking for work.', { source: 'ONS', confidence: 'low' });
  t.repo.addFact(t.id, null, 'Almost half of NEETs (46%) are economically inactive, not looking for work.', {});
  const r: any = await t.nw.tidyFacts(t.id);
  const [m] = r.proposal.merges;
  assert.ok(!m.ticked);
  assert.match(m.warning, /leaves out 46/);
  const st: any = t.nw.applyTidy(t.id, { merges: [{ ...m, text: 'Almost half of NEETs (46%) are economically inactive.' }] });
  assert.equal(st.facts.length, 1);
  assert.equal(st.facts[0].source, '', 'you said it, so it stays your fact');
});

test('apply ignores facts from another network and facts used twice', () => {
  const t = setup(() => ({}));
  const other = t.nw.create({ title: 'Other', context: '' }).network.id;
  t.repo.addFact(t.id, null, 'A', {});
  t.repo.addFact(t.id, null, 'B', {});
  t.repo.addFact(other, null, 'C', {});
  const [a, b] = t.nw.state(t.id).facts.map((f: any) => f.id);
  const c = t.nw.state(other).facts[0].id;
  const st: any = t.nw.applyTidy(t.id, { merges: [{ keep: a, drop: [c], text: 'x' }, { keep: a, drop: [b], text: 'AB' }, { keep: a, drop: [b], text: 'again' }] });
  assert.deepEqual(st.tidied, { merged: 1, removed: 1 });
  assert.equal(t.nw.state(other).facts.length, 1);
  assert.equal(st.facts[0].text, 'AB');
});

test('the same research pasted twice does not add its facts twice', async () => {
  const t = setup(() => ({}));
  const st: any = t.nw.addQuestion(t.id, { text: 'How many NEETs?', problemId: t.p1 });
  const qid = st.questions.at(-1).id;
  const reply = 'RESULTS\nANSWER: x\nFACT: 946,000 young people were NEET in 2025. | SOURCE: ONS | CONFIDENCE: high\nFACT: Skills Bootcamps run for 60 hours. | SOURCE: DfE\nEND RESULTS';
  for (let i = 0; i < 2; i++) {
    const r: any = await t.nw.readResults(qid, { text: reply });
    await t.nw.acceptResults(qid, { facts: r.proposal.facts, answer: 'x' });
  }
  const r: any = await t.nw.readResults(qid, { text: 'RESULTS\nFACT: Skills Bootcamps run for 100 hours. | SOURCE: DfE\nEND RESULTS' });
  await t.nw.acceptResults(qid, { facts: r.proposal.facts });
  assert.deepEqual(t.nw.state(t.id).facts.map((f: any) => f.text), ['946,000 young people were NEET in 2025.', 'Skills Bootcamps run for 60 hours.', 'Skills Bootcamps run for 100 hours.']);
});
