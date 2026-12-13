// Hand-offs to the tools around Problem to Plan. Plain templates, no model calls:
// - research and data-analysis prompts to paste into Gemini (chat or Sheets),
//   built for the `problem-research` skill but complete on their own;
// - reading the RESULTS block that comes back;
// - the project summary for the second brain, and the prompt that turns it
//   into an implementation plan in Claude or Gemini.

import { MOVES } from './principles.ts';

export const SKILL_NAME = 'problem-research';

type P = { id: number; title: string; detail: string };
type F = { problemId: number | null; text: string; source: string; confidence: string };
type Q = { id: number; problemId: number | null; text: string; why: string; kind: 'research' | 'data'; status: string; answer: string };
type L = { from: number; to: number; why: string };
type Sol = { id?: number; aside?: boolean; pick?: string; role?: string; rank?: number; pieceOf?: number | null; title: string; pitch: string; leverage: number | null; quality: number | null; reach: number[]; eases: number[]; reason: string | null; originality: number | null; feasibility: number | null; impact: number | null };
export type HandoffState = {
  network: { title: string; context: string };
  problems: P[]; links: L[]; facts: F[]; questions: Q[]; solutions: Sol[];
  documents?: { title: string; about: string; status: string; summary: string }[];
  groups?: { id: number; name: string; why: string; members: number[] }[];
  briefs?: { problemId: number | null; groupId: number | null; challenge: string; constraints: string[]; criteria: string[]; openings: string[]; status: string; bottleneckId?: number | null; bottleneck?: string }[];
  analysis: { rootCauses: number[]; loops: number[][] };
};
export type BoardIdea = { title: string; pitch: string; sum: number | null; reason: string | null };

const ROLE_NAMES: Record<string, string> = { main: 'Main offer', funding: 'Paying for it', people: 'Finding people', learning: 'How they learn', other: 'Other' };
const today = () => new Date().toISOString().slice(0, 10);
const short = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
/** Characters of known facts in a research prompt. Gemini takes far more, but a paste this size is still easy to handle. */
export const RESEARCH_FACT_BUDGET = 60_000;
/**
 * The facts for a research prompt: the question's own problem and the whole situation first, then problems
 * linked to it on the map, then the rest; the user's own and the surest first within each, until the budget is used.
 */
export function knownFacts(s: HandoffState, problemId: number | null, budget = RESEARCH_FACT_BUDGET) {
  const near = new Set<number>();
  if (problemId != null) for (const l of s.links) { if (l.from === problemId) near.add(l.to); if (l.to === problemId) near.add(l.from); }
  const tier = (f: F) => (f.problemId == null || f.problemId === problemId ? 0 : near.has(f.problemId) ? 1 : 2);
  const sure = (f: F) => (f.source ? 3 : 0) + (({ high: 0, medium: 1, '': 1, low: 2 } as Record<string, number>)[f.confidence] ?? 1);
  const sorted = s.facts.map((f, i) => ({ f, i })).sort((a, b) => tier(a.f) - tier(b.f) || sure(a.f) - sure(b.f) || b.i - a.i);
  const lines: string[] = [];
  let used = 0;
  for (const { f } of sorted) {
    const t = `- ${f.text}${f.source ? "" : " (from you)"}`; // no sources: they doubled the size, and Gemini needs only the fact to avoid it
    if (used + t.length > budget) continue;
    lines.push(t);
    used += t.length + 1;
  }
  return { lines, left: s.facts.length - lines.length };
}
const factLine = (f: F) => `- ${f.text}${f.source ? ` (source: ${f.source}${f.confidence ? `; confidence ${f.confidence}` : ''})` : ' (from you)'}`;

export const RESULTS_FORMAT = `RESULTS
ANSWER: <the answer in 1–3 sentences; say plainly if it could not be answered>
FACT: <one specific fact, with its numbers and names> | SOURCE: <URL, document, or sheet and range> | PROBLEM: <the number of the problem it bears on most, or "general"> | CONFIDENCE: <high, medium or low>
FACT: <…one line per fact, 2–10 lines…>
NEW PROBLEM: <a problem the research reveals that is not on our list> — <one sentence on why> (0–3 lines; only one the facts plainly show)
QUESTION: <a new question worth researching next, if any (0–3 lines)>
END RESULTS`;

/** The prompt to paste into Gemini. mode "sheets" is for Gemini in Google Sheets, working on our own data. */
export function researchPrompt(s: HandoffState, q: Q, mode: 'research' | 'sheets') {
  const num = (id: number) => s.problems.findIndex((p) => p.id === id) + 1;
  const p = q.problemId != null ? s.problems.find((x) => x.id === q.problemId) : null;
  const out = [`Use my ${SKILL_NAME} skill.`, '', `PROJECT: ${s.network.title}`];
  if (s.network.context) out.push(`SITUATION: ${s.network.context}`);
  if (p) {
    out.push('', `THE PROBLEM THIS IS ABOUT: ${p.title}${p.detail ? `. ${p.detail}` : ''}`);
    const drives = s.links.filter((l) => l.from === p.id).map((l) => s.problems.find((x) => x.id === l.to)?.title).filter(Boolean);
    const driven = s.links.filter((l) => l.to === p.id).map((l) => s.problems.find((x) => x.id === l.from)?.title).filter(Boolean);
    if (driven.length) out.push(`It is made worse by: ${driven.join('; ')}.`);
    if (drives.length) out.push(`It makes these worse: ${drives.join('; ')}.`);
  }
  // Numbered, so each fact that comes back says which problem it is about (the PROBLEM field).
  if (s.problems.length) out.push('', 'THE PROBLEMS WE ARE WORKING ON (use these numbers in PROBLEM):', ...s.problems.map((x, i) => `${i + 1}. ${x.title}`));
  // Issue 21: Gemini was shown only this problem's facts, so it found the others again.
  const known = knownFacts(s, q.problemId);
  if (known.lines.length) {
    out.push('', 'WHAT WE ALREADY KNOW (treat as fact; do not research it again, and do not report it again):', ...known.lines);
    if (known.left) out.push(`(${known.left} older or less certain facts left out for space.)`);
  }
  const done = s.questions.filter((x) => x.id !== q.id && x.status === 'answered' && x.kind !== 'data');
  if (done.length) {
    out.push('', 'QUESTIONS ALREADY RESEARCHED (do not cover them again):',
      ...done.slice(-30).map((x) => `- ${short(x.text, 200)}${x.answer && !x.answer.startsWith('Answered in Discuss') ? ` → ${short(x.answer, 200)}` : ''}`));
  }
  out.push('', 'THE QUESTION', q.text);
  if (q.why) out.push(`Why it matters: ${q.why}`);
  out.push('');
  if (mode === 'sheets') {
    out.push(
      'HOW TO WORK: this is analysis of our own data in this spreadsheet. Work with me step by step.',
      '1. First tell me which sheets and columns you would use, and what you are assuming about them. Ask me before you assume anything about messy or missing data.',
      '2. Show the formulas, pivot tables or charts you used, so I can check and reuse them.',
      '3. Point out anything surprising in the data, even if it was not asked.',
      '4. Iterate with me until the question is answered properly.',
    );
  } else {
    out.push(
      'HOW TO WORK: research this question properly.',
      '1. Prefer primary sources: official statistics, the organisations’ own sites and reports, published accounts, credible press. Assume a UK context unless stated.',
      '2. Give specific numbers, names and dates, with a source for each.',
      '3. Say what you could not find, and where the evidence is weak or conflicting.',
      '4. Report only what is NEW: leave out anything already listed under what we already know. If you find nothing new, say so; that is a useful answer.',
    );
    // Issue 19, principle 4: the outside view. Issue 21: asked only until it has been researched for this problem
    // (every web-research prompt asked it, so any answered research question on the problem means it was), or the
    // same comparable cases came back with every reply.
    const asked = s.questions.some((x) => x.id !== q.id && x.status === 'answered' && x.kind !== 'data' && x.problemId === q.problemId);
    out.push('', asked
      ? 'How similar organisations got on has already been researched for this; the comparable cases are under what we already know. Do not research that again unless the question asks for it.'
      : MOVES['outside-view'].replace('this problem', p ? 'this problem' : 'the problems in this situation'));
  }
  out.push('', 'WHEN WE ARE DONE, finish with this block exactly, so I can paste it back into Problem to Plan:', '', RESULTS_FORMAT);
  return out.join('\n');
}

export const DOCUMENT_RESULTS_FORMAT = `RESULTS
SUMMARY: <what the document is and why it matters to this project, in 1–3 sentences>
FACT: <one specific fact from the document> | SOURCE: <document name, section or page> | PROBLEM: <the number of the problem it bears on, or "general"> | CONFIDENCE: <high, medium or low>
FACT: <…one line per fact, 3–20 lines…>
NEW PROBLEM: <a problem the document reveals that is not on the list> — <one sentence> (0–3 lines)
QUESTION: <a question the document raises that is worth researching (0–3 lines)>
END RESULTS`;

/** The prompt to paste into Gemini with a background document attached (or in Drive). */
export function documentPrompt(s: HandoffState, d: { title: string; about: string }) {
  const out = [`Use my ${SKILL_NAME} skill.`, '', `PROJECT: ${s.network.title}`];
  if (s.network.context) out.push(`SITUATION: ${s.network.context}`);
  out.push('', 'THE PROBLEMS WE ARE WORKING ON (use these numbers):', ...s.problems.map((p, i) => `${i + 1}. ${p.title}`));
  const known = s.facts;
  if (known.length) out.push('', 'WHAT WE ALREADY KNOW (no need to repeat it):', ...known.slice(-40).map(factLine));
  out.push(
    '', 'THE TASK',
    `Read the background document “${d.title}”${d.about ? ` (${d.about})` : ''}. I have attached it, or it is in my Drive; ask me for it if you cannot see it.`,
    'It may be long and unstructured. Pick out what bears on the problems above: objectives, obligations, targets, rules, dates, money, people and who decides.',
    'Look especially for what the document reveals that is not on the list yet, such as an objective of the other organisation that this project could help it meet.',
    'Quote numbers and wording exactly where they matter. Note the section or page for every fact.',
    '', 'WHEN YOU ARE DONE, finish with this block exactly, so I can paste it back into Problem to Plan:', '', DOCUMENT_RESULTS_FORMAT,
  );
  return out.join('\n');
}

/**
 * Read a RESULTS block (or loose ANSWER/FACT/QUESTION lines anywhere in a pasted
 * report). Markdown decoration from a chat window is tolerated. Returns null when
 * the text has no FACT lines, so the caller can fall back to a model.
 */
export function parseResults(text: string) {
  // The heading may come decorated from a chat window ("**RESULTS**", "## RESULTS").
  const block = text.match(/^[\W_]*RESULTS[\W_]*$([\s\S]*?)(?:^[\W_]*END RESULTS|$(?![\s\S]))/im)?.[1] ?? text;
  const clean = (l: string) => l.replace(/^[\s>*_\-•\d.)]+/, '').replace(/\*\*/g, '').replace(/__/g, '').trim();
  const answer: string[] = [];
  const facts: { text: string; source: string; confidence: string; problem?: number }[] = [];
  const questions: string[] = [];
  const problems: { title: string; detail: string }[] = [];
  for (const raw of block.split(/\r?\n/)) {
    const l = clean(raw);
    let m;
    if ((m = l.match(/^(?:ANSWER|SUMMARY)\s*:\s*(.+)$/i))) answer.push(m[1].trim());
    else if ((m = l.match(/^FACT\s*:\s*(.+)$/i))) {
      const parts = m[1].split(/\s*\|\s*/);
      const fact: { text: string; source: string; confidence: string; problem?: number } = { text: parts[0].trim(), source: '', confidence: '' };
      for (const part of parts.slice(1)) {
        const kv = part.match(/^(SOURCE|CONFIDENCE|PROBLEM)\s*:\s*(.*)$/i);
        if (!kv) { fact.text += ` ${part}`; continue; }
        const key = kv[1].toUpperCase();
        if (key === 'SOURCE') fact.source = kv[2].trim();
        else if (key === 'CONFIDENCE') fact.confidence = kv[2].trim().toLowerCase().replace(/[^a-z]/g, '');
        else { const n = parseInt(kv[2], 10); fact.problem = n > 0 ? n : 0; } // "general" or 0 = the whole situation
      }
      if (fact.text) facts.push(fact);
    } else if ((m = l.match(/^NEW PROBLEM\s*:\s*(.+)$/i))) {
      const [title, ...rest] = m[1].split(/\s+[—–-]\s+/);
      if (title.trim()) problems.push({ title: title.trim().slice(0, 140), detail: rest.join(' — ').trim().slice(0, 400) });
    } else if ((m = l.match(/^QUESTION\s*:\s*(.+)$/i))) questions.push(m[1].trim());
  }
  if (!facts.length) return null;
  return { answer: answer.join(' '), facts: facts.slice(0, 30), questions: questions.slice(0, 5), problems: problems.slice(0, 5) };
}

export const summaryTitle = (s: HandoffState) => `${s.network.title} — Problem to Plan project summary (${today()})`;

/** Everything the planner needs, in one document for the second brain. */
export function projectSummary(s: HandoffState, boardIdeas: BoardIdea[] = []) {
  const num = new Map(s.problems.map((p, i) => [p.id, i + 1]));
  const name = (id: number) => `${num.get(id)}. ${s.problems.find((p) => p.id === id)?.title}`;
  const out = [`# ${summaryTitle(s)}`, ''];
  out.push('This is the problem-definition and ideation work on this project, exported from Problem to Plan to be used for implementation planning.', '');
  out.push('## The situation', '', s.network.context || '(not written yet)', '');
  const general = s.facts.filter((f) => f.problemId == null);
  if (general.length) out.push('## What we know about the situation', '', ...general.map(factLine), '');

  out.push('## The problems', '');
  for (const p of s.problems) {
    const tags = [(p as any).outOfScope ? 'out of scope' : '', s.analysis.rootCauses.includes(p.id) ? 'root cause' : '', s.analysis.loops.some((c) => c.includes(p.id)) ? 'in a vicious circle' : ''].filter(Boolean);
    out.push(`### ${num.get(p.id)}. ${p.title}${tags.length ? ` (${tags.join(', ')})` : ''}`, '');
    // Issue 40: a problem left on purpose says so, and why, so the plan doesn't count on it being solved.
    if ((p as any).outOfScope) out.push(`**Not being solved here:** ${(p as any).outOfScope}`, '');
    if (p.detail) out.push(p.detail, '');
    const driven = s.links.filter((l) => l.to === p.id);
    const drives = s.links.filter((l) => l.from === p.id);
    if (driven.length) out.push('Made worse by:', ...driven.map((l) => `- ${name(l.from)}${l.why ? ` — ${l.why}` : ''}`), '');
    if (drives.length) out.push('Makes worse:', ...drives.map((l) => `- ${name(l.to)}${l.why ? ` — ${l.why}` : ''}`), '');
    const known = s.facts.filter((f) => f.problemId === p.id);
    if (known.length) out.push('What we know:', ...known.map(factLine), '');
  }
  if (s.analysis.loops.length) out.push('## Vicious circles', '', ...s.analysis.loops.map((c) => `- ${c.map(name).join(' ↔ ')}`), '');

  const answered = s.questions.filter((q) => q.status === 'answered');
  const open = s.questions.filter((q) => q.status !== 'answered');
  if (answered.length) {
    out.push('## Questions researched', '');
    for (const q of answered) out.push(`**${q.text}**${q.problemId ? ` (problem ${num.get(q.problemId)})` : ''}`, '', q.answer || '(answered; see the facts above)', '');
  }
  const docs = s.documents ?? [];
  if (docs.length) out.push('## Background documents', '', ...docs.map((d) => `- **${d.title}**${d.about ? ` (${d.about})` : ''}${d.summary ? `: ${d.summary}` : d.status === 'unread' ? ' — not read yet' : ''}`), '');
  if (open.length) out.push('## Questions still open', '', ...open.map((q) => `- ${q.text}${q.why ? ` — ${q.why}` : ''}${q.status === 'researching' ? ' (being researched)' : ''}`), '');

  const briefs = s.briefs ?? [];
  if (briefs.length) {
    out.push('## Challenge briefs', '', 'The problems defined well enough to look for ideas, each framed as a challenge.', '');
    for (const b of briefs) {
      const g = b.groupId != null ? (s.groups ?? []).find((x) => x.id === b.groupId) : null;
      const about = g ? `Group: ${g.name} (problems ${g.members.map((m) => num.get(m)).join(', ')})` : b.problemId != null ? name(b.problemId) : '';
      out.push(`### ${about}${b.status === 'agreed' ? ' (agreed)' : ' (draft)'}`, '', `**${b.challenge}**`, '');
      if (b.bottleneck) out.push(`The bottleneck: ${b.bottleneckId != null && num.has(b.bottleneckId) ? `${name(b.bottleneckId)}. ` : ''}${b.bottleneck}`, '');
      if (b.constraints.length) out.push('Constraints:', ...b.constraints.map((x) => `- ${x}`), '');
      if (b.criteria.length) out.push('What good looks like:', ...b.criteria.map((x) => `- ${x}`), '');
      if (b.openings.length) out.push('Openings:', ...b.openings.map((x) => `- ${x}`), '');
    }
  }

  // Issue 44: only ideas in play, the shortlist first (lead first), each as its board honed it, with its
  // supporting pieces. Set-aside ideas get one line each, so they read as weighed and dropped, not as picks.
  const lev = (x: Sol) => x.leverage ?? -1;
  const inPlay = s.solutions.filter((x) => !x.aside);
  const pieces = (id?: number) => inPlay.filter((x) => id != null && x.pieceOf === id);
  const mains = inPlay.filter((x) => x.pieceOf == null || !inPlay.some((y) => y.id === x.pieceOf));
  const shortlist = mains.filter((x) => x.pick === 'keep' && (!x.role || x.role === 'main')).sort((a, b) => (a.rank || 1e9) - (b.rank || 1e9) || lev(b) - lev(a));
  const rest = mains.filter((x) => !shortlist.includes(x)).sort((a, b) => lev(b) - lev(a));
  const ideaBlock = (x: Sol, heading: string) => {
    out.push(`### ${heading}${x.leverage != null ? ` — leverage ${x.leverage}` : ''}`, '', x.pitch, '');
    if (x.quality != null) out.push(`Quality ${x.quality}/15 (originality ${x.originality}, feasibility ${x.feasibility}, impact ${x.impact}). Eases directly: ${x.eases.map(name).join('; ') || 'none'}. Reaches ${x.reach.length} of ${s.problems.length} problems.`, '');
    if (x.reason) out.push(`Jury: ${x.reason}`, '');
    const ps = pieces(x.id);
    if (ps.length) out.push('Supporting pieces that go with it:', ...ps.map((p) => `- **${p.title}**${p.role && ROLE_NAMES[p.role] ? ` (${ROLE_NAMES[p.role]})` : ''}: ${p.pitch}`), '');
  };
  if (shortlist.length || rest.length) {
    out.push('## The ideas we are taking forward', '', 'Leverage (0–100) = the share of the problem network an idea reaches × the jury’s quality score (originality, feasibility, impact; each 1–5). Where an idea was developed on a board, this is its best version.', '');
    shortlist.forEach((x, i) => ideaBlock(x, `${i === 0 ? 'Lead idea' : `Shortlist ${i + 1}`}: ${x.title}`));
    if (rest.length) {
      if (shortlist.length) out.push('### Other ideas still in play', '');
      rest.forEach((x) => ideaBlock(x, x.title));
    }
  }
  const aside = s.solutions.filter((x) => x.aside && x.leverage != null).sort((a, b) => lev(b) - lev(a));
  if (aside.length) {
    out.push('## Considered and set aside', '', `${aside.length} idea${aside.length > 1 ? 's were' : ' was'} weighed and set aside, or combined into the ideas above. Don’t bring them back unless the plan needs one. The strongest:`, '');
    out.push(...aside.slice(0, 15).map((x) => `- ${x.title} (leverage ${x.leverage})`), '');
  }
  if (boardIdeas.length) {
    out.push('## Ideas developed further on the idea board', '');
    for (const i of boardIdeas) out.push(`- **${i.title}**${i.sum != null ? ` (${i.sum}/15)` : ''}: ${i.pitch}${i.reason ? ` Jury: ${i.reason}` : ''}`);
    out.push('');
  }
  return out.join('\n');
}

/** Paste into Claude or Gemini: load the summary from the second brain, then plan. */
export function planningPrompt(s: HandoffState) {
  return [
    `Look in my second brain for the note “${summaryTitle(s)}” (filed from Problem to Plan) and read all of it. If you cannot find it, ask me to paste it in.`,
    '',
    `Then help me develop an implementation plan for ${s.network.title}.`,
    '',
    'Ground rules:',
    '- Work from the strongest solutions and the problem network in the summary. Prefer moves that ease root causes or break vicious circles.',
    '- Everything under “What we know” is first-hand fact or researched evidence. Do not contradict it; build on it.',
    '- Before you write the plan, ask me up to five questions about anything critical that is missing (budget, people, dates, decision-makers).',
    '',
    'The plan should cover:',
    '1. The case in brief: what we are changing and why, in half a page.',
    '2. Which solutions we take forward, which we combine, and which we park, with reasons.',
    '3. Workstreams: for each, the objective, the actions (owner role, start, duration) and dependencies.',
    '4. Timeline: the next 30 days, the next 90 days and the next 12 months, fitted to the organisation’s calendar.',
    '5. Resources and costs, and the income or savings each workstream should bring.',
    '6. Risks, with how we reduce each one.',
    '7. How we will know it is working: a few measurable success measures.',
    '8. The questions still open, and how and when we resolve each.',
    '',
    'Write in British English, plainly, for trustees and the people who will do the work.',
  ].join('\n');
}
