// Issue 21: research kept bringing back what the network already holds. Issue 3: a rewrite can be undone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { knownFacts, researchPrompt } from '../server/handoff.ts';
import { sameQuestion } from '../server/network.ts';

const words = (t: string) => new Set(t.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3));
const F = (problemId: number | null, text: string, source = 'web') => ({ problemId, text, source, confidence: 'high' });
const Q = (id: number, problemId: number | null, status: string, text = `Question ${id} about the funding of bootcamps`) =>
  ({ id, problemId, text, why: '', kind: 'research' as const, status, answer: status === 'answered' ? 'An answer' : '' });
const state = (facts: any[], questions: any[]) => ({
  network: { title: 'T', context: '' },
  problems: [1, 2, 3].map((id) => ({ id, title: `Problem ${id}`, detail: '' })),
  links: [{ from: 1, to: 2, why: '' }], facts, questions, solutions: [], analysis: { rootCauses: [], loops: [] },
});

test('a research prompt lists facts on other problems too: its own first, then linked ones, then the rest', () => {
  const s = state([F(3, 'Fact on an unlinked problem'), F(2, 'Fact on a linked problem'), F(1, 'Fact on this problem'), F(null, 'General fact', '')], []);
  const k = knownFacts(s as any, 1);
  assert.deepEqual(k.lines, ['- General fact (from you)', '- Fact on this problem', '- Fact on a linked problem', '- Fact on an unlinked problem']);
  assert.equal(knownFacts(s as any, 1, 60).lines.length, 2, 'the budget cuts from the far end');
  const p = researchPrompt(s as any, Q(9, 1, 'open'), 'research');
  assert.match(p, /Fact on an unlinked problem/);
  assert.match(p, /Report only what is NEW/);
});

test('the outside-view question is asked only until the problem has been researched once', () => {
  const first = researchPrompt(state([], []) as any, Q(9, 1, 'open'), 'research');
  assert.doesNotMatch(first, /already been researched/);
  const later = researchPrompt(state([], [Q(5, 1, 'answered')]) as any, Q(9, 1, 'open'), 'research');
  assert.match(later, /already been researched for this/);
  assert.match(later, /QUESTIONS ALREADY RESEARCHED[\s\S]*Question 5/);
  const otherProblem = researchPrompt(state([], [Q(5, 2, 'answered')]) as any, Q(9, 1, 'open'), 'research');
  assert.doesNotMatch(otherProblem, /already been researched for this/);
});

test('the same question in other words is caught; a different one on the same topic is not', () => {
  // NEETs questions 20 and 23, and 15 and 16 (2026-12-08).
  const q20 = 'What specific commercial AI tasks and entry-level roles are UK SMEs (particularly in Westshire and around Marlbury\'s cyber/tech cluster) struggling to fill right now that a 2–16 week graduate AI sprint could directly supply?';
  const q23 = 'What specific commercial AI workflows and entry-level roles do Westshire SMEs (particularly in Marlbury\'s cyber/tech cluster and non-tech sectors) struggle to hire for today that a 100-hour graduate AI Bootcamp could directly supply?';
  assert.ok(sameQuestion(words(q20), words(q23)));
  const reach = 'How can the programme reach the 46% of NEETs who do not claim benefits and are therefore invisible to DWP statistics?';
  const other = 'What is the maximum timeframe allowed between course completion and the verified job outcome for Milestone 3 payment?';
  assert.ok(!sameQuestion(words(reach), words(other)));
});
