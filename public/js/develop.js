// ③ Develop: one board per chosen idea. Pure logic shared by the server, the
// page and the tests: the dials, how two-order comparisons settle, which
// version is best, anonymising text for a paste-out prompt, and reading the
// RESULTS / PLAN blocks that come back.

/** The general dials: each asks for versions that change one thing. Nothing here is specific to one kind of project. */
export const DIALS = [
  { key: 'who', label: 'Who runs it', hint: 'Change who does the work and who is in charge: the organisation itself, a partner, someone else, or a mix.' },
  { key: 'pay', label: 'Who pays', hint: 'Change what it costs and where the money comes from.' },
  { key: 'small', label: 'Start small', hint: 'The smallest first version or pilot that would prove it works, before committing to the whole thing.' },
  { key: 'drop', label: 'Drop something', hint: 'Cut a part of it that adds cost or effort, and still close the gap.' },
  { key: 'weak', label: 'Fix a weakness', hint: 'Name the weakest assumption in it, then change it so that weakness is fixed.' },
];

/** The three tests, in the order they are shown. */
export const TESTS = [
  { key: 'delivery', label: 'Can it be delivered?' },
  { key: 'gap', label: 'Does it close the gap?' },
  { key: 'focus', label: 'Is it focused?' },
];

/**
 * One comparison is asked twice, the second time with the versions swapped.
 * first: the verdicts with X shown as A; second: with Y shown as A. Each verdict is 'A' | 'B' | 'same'.
 * Returns, per test, 'x' | 'y' | 'tie': a side wins only when both orders agree.
 */
export function settle(first, second) {
  const out = {};
  for (const { key } of TESTS) {
    const a = first?.[key], b = second?.[key];
    const one = a === 'A' ? 'x' : a === 'B' ? 'y' : 'tie';
    const two = b === 'A' ? 'y' : b === 'B' ? 'x' : 'tie';
    out[key] = one === two ? one : 'tie';
  }
  // A version that breaks a known fact in both orders cannot be delivered, whatever else was said.
  const xBreaks = !!(first?.breaksA && second?.breaksB), yBreaks = !!(first?.breaksB && second?.breaksA);
  if (xBreaks && !yBreaks) out.delivery = 'y';
  if (yBreaks && !xBreaks) out.delivery = 'x';
  out.overall = overall(out);
  return out;
}

/** A verdict given once (for example by another AI, pasted back): taken as given, in both orders. */
export function single(r) {
  const flip = (v) => (v === 'A' ? 'B' : v === 'B' ? 'A' : 'same');
  return settle(r, { breaksA: r.breaksB, breaksB: r.breaksA, delivery: flip(r.delivery), gap: flip(r.gap), focus: flip(r.focus) });
}

/** Overall: more tests won than lost. Delivery decides an even split, because a board is about getting it done. */
export function overall(r) {
  let x = 0, y = 0;
  for (const { key } of TESTS) { if (r[key] === 'x') x++; else if (r[key] === 'y') y++; }
  if (x > y) return 'x';
  if (y > x) return 'y';
  return r.delivery === 'x' || r.delivery === 'y' ? r.delivery : 'tie';
}

/**
 * The best version: start from the first (the original idea) and let every comparison it
 * loses hand the title over. A tie keeps the holder. A version chosen by hand overrides.
 */
export function bestVersion(versions, compares, chosenId = null) {
  const live = versions.filter((v) => !v.aside);
  if (chosenId && live.some((v) => v.id === chosenId)) return chosenId;
  if (!live.length) return null;
  let best = live[0].id;
  for (const c of [...compares].sort((p, q) => p.id - q.id)) {
    const w = c.overall === 'x' ? c.xId : c.overall === 'y' ? c.yId : null;
    const l = c.overall === 'x' ? c.yId : c.overall === 'y' ? c.xId : null;
    if (w && l === best && live.some((v) => v.id === w)) best = w;
  }
  return best;
}

/** The dial to try next in "Run 3 rounds": the one used least, general dials first. */
export function nextDial(dials, versions) {
  const used = new Map();
  for (const v of versions) used.set(v.dial, (used.get(v.dial) ?? 0) + 1);
  return [...dials].sort((a, b) => (used.get(a.key) ?? 0) - (used.get(b.key) ?? 0))[0] ?? null;
}

// ---------------------------------------------------------------- anonymising

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const KIND_WORD = { person: 'Person', organisation: 'Organisation', place: 'Place', product: 'Product', event: 'Event', other: 'Name' };

/** Give each term a neutral label: Organisation A, Place 1, Person 2… Labels already given are kept. */
export function labelTerms(terms) {
  const counts = {};
  const taken = new Set(terms.map((t) => t.label).filter(Boolean));
  const out = terms.map((t) => {
    if (t.label || t.sameAs) return t;
    const kind = KIND_WORD[t.kind] ? t.kind : 'other';
    let label;
    do {
      const n = (counts[kind] = (counts[kind] ?? 0) + 1);
      label = kind === 'organisation' || kind === 'product' ? `${KIND_WORD[kind]} ${n <= 26 ? LETTERS[n - 1] : n}` : `${KIND_WORD[kind]} ${n}`;
    } while (taken.has(label));
    taken.add(label);
    return { ...t, kind, label };
  });
  // A short form or other name ("MFBB") gets the label of the name it stands for.
  const main = new Map(out.filter((t) => !t.sameAs).map((t) => [t.term.trim().toLowerCase(), t.label]));
  return out.map((t) => {
    if (!t.sameAs) return t;
    const label = main.get(String(t.sameAs).trim().toLowerCase());
    return label ? { ...t, label } : labelTerms([{ ...t, sameAs: '' }].concat(out.filter((x) => x !== t && x.label))).at(0);
  });
}

const SMALL = new Set(['of', 'the', 'and', 'for', 'in', 'on', 'at', 'to', '&']);
const initials = (name) => name.split(/[\s-]+/).filter((w) => w && !SMALL.has(w.toLowerCase())).map((w) => w[0]).join('').toUpperCase();
/**
 * Link short forms to the names they stand for, when the model has not: initials in capitals
 * ("MFBB" → "Marlbury Festival of Brass Bands"), and a shorter name that ends a longer
 * one of the same kind ("Town Hall" → "Marlbury Town Hall"). Gemma leaves sameAs empty (2026-11-26).
 */
export function linkShortForms(terms) {
  return terms.map((t) => {
    if (t.sameAs) return t;
    const name = t.term.trim();
    let full = null;
    if (/^[A-Z&]{2,7}$/.test(name)) full = terms.find((o) => o !== t && o.term.trim().split(/\s+/).length >= 2 && initials(o.term) === name.replace('&', ''));
    if (!full && name.includes(' ')) full = terms.filter((o) => o !== t && o.kind === t.kind && o.term.trim().length > name.length && o.term.trim().toLowerCase().endsWith(` ${name.toLowerCase()}`)).sort((a, b) => a.term.length - b.term.length)[0];
    return full ? { ...t, sameAs: full.term.trim() } : t;
  });
}

/** Swap each term for its label, longest first, whole words only, any case. */
export function mask(text, terms) {
  let out = String(text ?? '');
  for (const t of [...terms].filter((t) => t.on !== false && t.term?.trim()).sort((a, b) => b.term.length - a.term.length)) {
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${esc(t.term.trim())}(?:'s|’s)?(?![\\p{L}\\p{N}])`, 'giu'), (m) => (/['’]s$/i.test(m) ? `${t.label}'s` : t.label));
  }
  return out;
}

/** Put the real names back, longest label first so "Person 12" is not read as "Person 1". */
export function unmask(text, terms) {
  let out = String(text ?? '');
  // Several names can share a label (a name and its short form): the main name is the one put back.
  const seen = new Set();
  for (const t of [...terms].filter((t) => t.label && t.on !== false).sort((a, b) => b.label.length - a.label.length || (a.sameAs ? 1 : 0) - (b.sameAs ? 1 : 0))) {
    if (seen.has(t.label)) continue;
    seen.add(t.label);
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${esc(t.label)}(?![\\p{L}\\p{N}])`, 'gu'), t.term.trim());
  }
  return out;
}

const band = (c, v) => (v < 1000 ? `under ${c}1k` : v < 10_000 ? `${c}1k–10k` : v < 100_000 ? `${c}10k–100k` : v < 1_000_000 ? `${c}100k–1m` : `over ${c}1m`);
/** Amounts of money become rough bands: "£4,500" → "£1k–10k". */
export function blurMoney(text) {
  return String(text ?? '').replace(/([£$€])\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(?:\s?(k|m|bn|million|thousand)\b)?/gi, (_m, cur, n, dec, unit) => {
    let v = Number(n.replace(/,/g, '') + (dec ?? ''));
    const u = (unit ?? '').toLowerCase();
    if (u === 'k' || u === 'thousand') v *= 1e3; else if (u === 'm' || u === 'million') v *= 1e6; else if (u === 'bn') v *= 1e9;
    return band(cur, v);
  });
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const part = (d) => (d <= 10 ? 'early' : d <= 20 ? 'mid' : 'late');
/** Exact dates become rough ones: "14 March 2026" or "2026-03-14" → "mid March 2026". Months and years are kept. */
export function blurDates(text) {
  const m = MONTHS.join('|');
  return String(text ?? '')
    .replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (_x, y, mo, d) => `${part(+d)} ${MONTHS[+mo - 1] ?? mo} ${y}`)
    .replace(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${m})\\b`, 'gi'), (_x, d, mo) => `${part(+d)} ${mo}`)
    .replace(new RegExp(`\\b(${m})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!,?\\s*\\d{3})`, 'gi'), (_x, mo, d) => `${part(+d)} ${mo}`)
    .replace(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/g, (_x, d, mo) => `${part(+d)} ${MONTHS[+mo - 1] ?? 'month ' + mo}`);
}

/** Everything a paste-out prompt goes through: names out, then money and dates blurred if asked. */
export function anonymise(text, terms, blur = {}) {
  let out = mask(text, terms);
  if (blur.money) out = blurMoney(out);
  if (blur.dates) out = blurDates(out);
  return out;
}

// ---------------------------------------------------------------- reading what comes back

const verdict = (s) => {
  const t = String(s ?? '').trim().toUpperCase();
  if (/^A\b/.test(t) || t === 'VERSION A') return 'A';
  if (/^B\b/.test(t) || t === 'VERSION B') return 'B';
  return 'same';
};
const none = (s) => { const t = String(s ?? '').trim(); return /^(none|no|n\/a|-|–|nothing)\.?$/i.test(t) ? '' : t; };

/** The block pasted back after judging elsewhere. Returns null when there is no block. */
export function parseCompareResults(text) {
  const m = String(text ?? '').match(/RESULTS\s*\n([\s\S]*?)(?:\n\s*END RESULTS|$)/i);
  if (!m) return null;
  const get = (k) => (m[1].match(new RegExp(`^\\s*[*_-]*\\s*${k}\\s*[*_]*\\s*:\\s*(.*)$`, 'im')) ?? [])[1]?.replace(/\*\*/g, '').trim() ?? '';
  const r = { breaksA: none(get('BREAKS A')), breaksB: none(get('BREAKS B')), delivery: verdict(get('DELIVERY')), gap: verdict(get('GAP')), focus: verdict(get('FOCUS')), reason: get('REASON') };
  if (!get('DELIVERY') && !get('GAP') && !get('FOCUS')) return null;
  return r;
}

/** A delivery plan as editable text, the same format a pasted-back plan uses. */
export function planToText(p) {
  if (!p) return '';
  const out = ['PLAN', `OUTCOME: ${p.outcome ?? ''}`];
  for (const ph of p.phases ?? []) {
    out.push(`PHASE: ${ph.name}${ph.when ? ` | ${ph.when}` : ''}`);
    for (const s of ph.steps ?? []) out.push(`STEP: ${s.what} | ${s.who ?? ''} | ${s.cost ?? ''}`);
  }
  if (p.funding) out.push(`FUNDING: ${p.funding}`);
  for (const r of p.risks ?? []) out.push(`RISK: ${r.risk} | ${r.response ?? ''}`);
  for (const d of p.decisions ?? []) out.push(`DECISION: ${d.when ?? ''} | ${d.question}`);
  for (const f of p.firstMoves ?? []) out.push(`FIRST: ${f}`);
  out.push('END PLAN');
  return out.join('\n');
}

/** Read a PLAN block (pasted back, or edited by hand). Returns null when there is none. */
export function parsePlan(text) {
  const m = String(text ?? '').match(/PLAN\s*\n([\s\S]*?)(?:\n\s*END PLAN|$)/i);
  if (!m) return null;
  const p = { outcome: '', phases: [], funding: '', risks: [], decisions: [], firstMoves: [] };
  const cells = (s) => s.split('|').map((x) => x.replace(/\*\*/g, '').trim());
  for (const raw of m[1].split('\n')) {
    const line = raw.replace(/^\s*[*_•-]+\s*/, '');
    const k = line.match(/^([A-Z ]+?)\s*[*_]*\s*:\s*(.*)$/i);
    if (!k) continue;
    const key = k[1].trim().toUpperCase(), v = k[2].trim();
    if (!v) continue;
    if (key === 'OUTCOME') p.outcome = v;
    else if (key === 'PHASE') { const [name, when] = cells(v); p.phases.push({ name, when: when ?? '', steps: [] }); }
    else if (key === 'STEP') {
      const [what, who, cost] = cells(v);
      if (!p.phases.length) p.phases.push({ name: 'Steps', when: '', steps: [] });
      p.phases.at(-1).steps.push({ what, who: who ?? '', cost: cost ?? '' });
    } else if (key === 'FUNDING') p.funding = p.funding ? `${p.funding} ${v}` : v;
    else if (key === 'RISK') { const [risk, response] = cells(v); p.risks.push({ risk, response: response ?? '' }); }
    else if (key === 'DECISION') { const [when, question] = cells(v); p.decisions.push(question ? { when, question } : { when: '', question: when }); }
    else if (key === 'FIRST') p.firstMoves.push(v);
  }
  if (!p.outcome && !p.phases.length) return null;
  return p;
}

/** The steps numbered through the whole plan, as the fact check and the page refer to them. */
export function planSteps(p) {
  const out = [];
  for (const ph of p?.phases ?? []) for (const s of ph.steps ?? []) out.push({ n: out.length + 1, phase: ph.name, ...s });
  return out;
}

/** A plan as Markdown, for the export and the hand-over summary. */
export function planMarkdown(title, p, conflicts = []) {
  if (!p) return '';
  const out = [`## Delivery plan: ${title}`, ''];
  if (p.outcome) out.push(`**Outcome:** ${p.outcome}`, '');
  let n = 0;
  for (const ph of p.phases ?? []) {
    out.push(`### ${ph.name}${ph.when ? ` (${ph.when})` : ''}`, '');
    for (const s of ph.steps ?? []) {
      n++;
      const flag = conflicts.filter((c) => c.step === n);
      out.push(`${n}. ${s.what}${s.who ? ` — **${s.who}**` : ''}${s.cost ? ` · ${s.cost}` : ''}${flag.length ? ` ⚠ ${flag.map((c) => c.why).join('; ')}` : ''}`);
    }
    out.push('');
  }
  if (p.funding) out.push('### Cost and funding', '', p.funding, '');
  if (p.risks?.length) out.push('### Risks', '', ...p.risks.map((r) => `- ${r.risk}${r.response ? ` → ${r.response}` : ''}`), '');
  if (p.decisions?.length) out.push('### Decision points', '', ...p.decisions.map((d) => `- ${d.when ? `${d.when}: ` : ''}${d.question}`), '');
  if (p.firstMoves?.length) out.push('### First moves', '', ...p.firstMoves.map((f) => `- ${f}`), '');
  return out.join('\n');
}
