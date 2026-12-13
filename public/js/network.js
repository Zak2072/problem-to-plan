// Problem networks: pure graph logic shared by the server, the browser and the tests.
//
// A link {from, to} means "problem `from` drives problem `to`" (causes it or
// makes it worse). Easing a problem therefore also eases everything downstream
// of it, which is what makes a root cause a leverage point.

/** Tarjan's strongly connected components. Returns an array of id arrays. */
function components(ids, out) {
  let index = 0;
  const idx = new Map(), low = new Map(), onStack = new Set(), stack = [], comps = [];
  function visit(v) {
    idx.set(v, index); low.set(v, index); index++;
    stack.push(v); onStack.add(v);
    for (const w of out.get(v) ?? []) {
      if (!idx.has(w)) { visit(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
    }
    if (low.get(v) === idx.get(v)) {
      const c = [];
      let w;
      do { w = stack.pop(); onStack.delete(w); c.push(w); } while (w !== v);
      comps.push(c);
    }
  }
  for (const v of ids) if (!idx.has(v)) visit(v);
  return comps;
}

/**
 * Everything the page and the autopilot need to know about the network's shape.
 * - downstream: problems this one drives, directly or further along
 * - loop: an id shared by problems that feed each other in a cycle (null if none)
 * - level: 0 for problems nothing drives, rising toward the symptoms
 * - rootCauses: the problems that drive the most of the network
 */
export function analyze(problems, links) {
  const ids = problems.map((p) => p.id);
  const known = new Set(ids);
  const out = new Map(ids.map((id) => [id, []]));
  const inc = new Map(ids.map((id) => [id, []]));
  for (const l of links) {
    if (!known.has(l.from) || !known.has(l.to) || l.from === l.to) continue;
    out.get(l.from).push(l.to);
    inc.get(l.to).push(l.from);
  }

  const downstream = new Map();
  for (const id of ids) {
    const seen = new Set();
    const todo = [...out.get(id)];
    while (todo.length) {
      const v = todo.pop();
      if (seen.has(v) || v === id) continue;
      seen.add(v);
      todo.push(...out.get(v));
    }
    downstream.set(id, seen);
  }

  const comps = components(ids, out);
  const compOf = new Map();
  comps.forEach((c, i) => c.forEach((v) => compOf.set(v, i)));
  const loops = comps.filter((c) => c.length > 1);
  const loopOf = new Map();
  loops.forEach((c, i) => c.forEach((v) => loopOf.set(v, i + 1)));

  // Levels on the graph of components (a loop sits on one level), longest path from a source.
  const compLevel = new Map();
  const levelOf = (ci) => {
    if (compLevel.has(ci)) return compLevel.get(ci);
    compLevel.set(ci, 0); // guard; the component graph has no cycles
    let lv = 0;
    for (const v of comps[ci]) for (const u of inc.get(v)) {
      const cu = compOf.get(u);
      if (cu !== ci) lv = Math.max(lv, levelOf(cu) + 1);
    }
    compLevel.set(ci, lv);
    return lv;
  };

  const nodes = new Map(ids.map((id) => [id, {
    id,
    downstream: [...downstream.get(id)],
    drives: out.get(id).length,
    drivenBy: inc.get(id).length,
    loop: loopOf.get(id) ?? null,
    level: levelOf(compOf.get(id)),
  }]));

  // A root cause is where a chain starts: nothing outside its own vicious circle
  // drives it, and it drives at least one other problem. Widest reach first.
  // A key link sits mid-chain (something drives it) but still reaches two or more:
  // easing it eases a lot even though it is not where the trouble starts.
  // A vicious circle counts as one unit: it is driven if anything outside drives any member.
  const members = (n) => (n.loop ? loops[n.loop - 1] : [n.id]);
  const drivenFromOutside = (n) => members(n).some((m) => inc.get(m).some((u) => !(n.loop && loopOf.get(u) === n.loop)));
  const byReach = (a, b) => b.downstream.length - a.downstream.length || a.id - b.id;
  const all = [...nodes.values()];
  const rootCauses = all.filter((n) => n.downstream.length > 0 && !drivenFromOutside(n)).sort(byReach).map((n) => n.id);
  const keyLinks = all.filter((n) => drivenFromOutside(n) && n.downstream.length >= 2).sort(byReach).map((n) => n.id);

  return { nodes, rootCauses, keyLinks, loops, size: ids.length };
}

/**
 * The candidates for a brief's bottleneck (issue 19): root causes and key links that are in the
 * brief or upstream of it, best first. `covers` counts the brief's problems each one is or drives;
 * ties go to the wider reach on the whole map. The model may only pick from these.
 */
export function bottleneckCandidates(analysis, members, max = 3) {
  const mem = new Set(members);
  const covers = (n) => (mem.has(n.id) ? 1 : 0) + n.downstream.filter((d) => mem.has(d)).length;
  return [...new Set([...analysis.rootCauses, ...analysis.keyLinks])]
    .map((id) => analysis.nodes.get(id))
    .filter((n) => n && covers(n) > 0)
    .map((n) => ({ id: n.id, covers: covers(n), reach: n.downstream.length, root: analysis.rootCauses.includes(n.id), loop: n.loop != null }))
    .sort((a, b) => b.covers - a.covers || b.reach - a.reach || a.id - b.id)
    .slice(0, max);
}

/** Problems a solution eases directly, plus everything downstream of them. */
export function reachOf(eases, analysis) {
  const set = new Set();
  for (const id of eases ?? []) {
    const n = analysis.nodes.get(id);
    if (!n) continue;
    set.add(id);
    n.downstream.forEach((d) => set.add(d));
  }
  return [...set];
}

export const quality = (s) =>
  s.originality == null ? null : s.originality + s.feasibility + s.impact;

/**
 * Leverage, 0–100: how much of the network a solution reaches, times how good
 * the jury thinks it is. A brilliant fix for one leaf and a vague fix for
 * everything both score low.
 */
export function leverage(s, analysis) {
  const q = quality(s);
  if (q == null || !analysis.size) return null;
  const reach = reachOf(s.eases, analysis).length / analysis.size;
  return Math.round(reach * (q / 15) * 100);
}

/**
 * The autopilot's next move on a network:
 * 1. a root cause no solution eases yet → ideate on it
 * 2. every third step, the problem the fewest solutions reach → ideate on it
 * 3. otherwise cross two strong solutions that reach different parts of the network
 */
export function nextNetworkMove(problems, analysis, solutions, step = 0, random = Math.random) {
  if (!problems.length) return null;
  const judged = solutions.filter((s) => quality(s) != null);
  const eased = new Set(judged.flatMap((s) => s.eases ?? []));
  const untouched = analysis.rootCauses.find((id) => !eased.has(id));
  if (untouched != null) return { type: 'ideate', problemId: untouched };

  const crossed = new Set(solutions.filter((s) => s.parents?.length === 2).map((s) => [...s.parents].sort((a, b) => a - b).join('-')));
  const strong = [...judged].sort((a, b) => (leverage(b, analysis) ?? 0) - (leverage(a, analysis) ?? 0)).slice(0, 6);
  const pairs = [];
  for (let i = 0; i < strong.length; i++) for (let j = i + 1; j < strong.length; j++) {
    const a = strong[i], b = strong[j];
    if (crossed.has([a.id, b.id].sort((x, y) => x - y).join('-'))) continue;
    const ra = new Set(reachOf(a.eases, analysis)), rb = reachOf(b.eases, analysis);
    const fresh = rb.filter((x) => !ra.has(x)).length + [...ra].filter((x) => !rb.includes(x)).length;
    pairs.push({ a, b, score: fresh * 10 + (leverage(a, analysis) ?? 0) + (leverage(b, analysis) ?? 0) });
  }

  if (step % 3 === 2 || !pairs.length) {
    const count = new Map(problems.map((p) => [p.id, 0]));
    for (const s of judged) for (const id of reachOf(s.eases, analysis)) count.set(id, (count.get(id) ?? 0) + 1);
    const least = [...count.entries()].sort((x, y) => x[1] - y[1] || random() - 0.5)[0][0];
    return { type: 'ideate', problemId: least };
  }
  pairs.sort((x, y) => y.score - x.score);
  const pick = pairs[Math.floor(random() * Math.min(3, pairs.length))];
  return { type: 'cross', a: pick.a.id, b: pick.b.id };
}

/**
 * How completely a problem is defined: a checklist the user can see, scored
 * 0–100. It only advises; the user ticks a problem Ready themselves.
 * st: { facts, messages, questions, links } as the page and server hold them.
 */
export function readiness(pid, st) {
  const facts = (st.facts ?? []).filter((f) => f.problemId === pid);
  const yours = facts.filter((f) => !f.source);
  const evidence = facts.filter((f) => f.source);
  const said = (st.messages ?? []).filter((m) => m.problemId === pid && m.role === 'you').length;
  const qs = (st.questions ?? []).filter((q) => q.problemId === pid);
  const unanswered = qs.filter((q) => q.status !== 'answered').length;
  const links = (st.links ?? []).filter((l) => l.from === pid || l.to === pid);
  const unconfirmed = links.filter((l) => !l.confirmed).length;
  const items = [
    { key: 'discussed', label: 'Discussed', done: said > 0,
      hint: said ? `${said} answer${said > 1 ? 's' : ''} in the discussion` : 'Open Discuss and answer its questions' },
    { key: 'facts', label: 'Your facts and constraints', done: yours.length >= 2,
      hint: yours.length >= 2 ? `${yours.length} from you` : `${yours.length} so far; add at least 2` },
    { key: 'evidence', label: 'Evidence', done: evidence.length > 0,
      hint: evidence.length ? `${evidence.length} from research or documents` : 'No facts from research or documents yet' },
    { key: 'questions', label: 'Research questions answered', done: unanswered === 0,
      hint: !qs.length ? 'None raised' : unanswered ? `${unanswered} of ${qs.length} still open` : `All ${qs.length} answered` },
    { key: 'links', label: 'Links confirmed', done: links.length > 0 && unconfirmed === 0,
      hint: !links.length ? 'Not linked to any other problem' : unconfirmed ? `${unconfirmed} of ${links.length} not yet reviewed (Map links with AI, then apply)` : `${links.length} confirmed` },
  ];
  return { score: Math.round((items.filter((i) => i.done).length / items.length) * 100), items };
}

/**
 * The next evolve move inside one brief, so evolving never wanders off:
 * 1. fewer than 3 judged ideas for the brief → write new ideas for it
 * 2. every third step → branch the strongest idea not yet branched
 * 3. otherwise → cross the two strong ideas that ease the most different problems
 *    (not crossed before); if there is no such pair, branch instead
 */
export function nextBriefMove(solutions, briefId, analysis, step = 0) {
  const lev = (s) => leverage(s, analysis) ?? 0;
  const mine = solutions.filter((s) => s.briefId === briefId && quality(s) != null).sort((a, b) => lev(b) - lev(a) || a.id - b.id);
  if (mine.length < 3) return { type: 'ideate' };
  const branched = new Set(solutions.filter((s) => s.parents?.length === 1).map((s) => s.parents[0]));
  const toBranch = mine.find((s) => !branched.has(s.id));
  const crossed = new Set(solutions.filter((s) => s.parents?.length === 2).map((s) => [...s.parents].sort((a, b) => a - b).join('-')));
  let best = null;
  const top = mine.slice(0, 5);
  for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) {
    const a = top[i], b = top[j];
    if (crossed.has([a.id, b.id].sort((x, y) => x - y).join('-'))) continue;
    const ra = new Set(reachOf(a.eases, analysis)), rb = new Set(reachOf(b.eases, analysis));
    const differ = [...ra].filter((x) => !rb.has(x)).length + [...rb].filter((x) => !ra.has(x)).length;
    const score = differ * 10 + lev(a) + lev(b);
    if (!best || score > best.score) best = { a: a.id, b: b.id, score };
  }
  if (step % 3 === 2 && toBranch) return { type: 'branch', id: toBranch.id };
  if (best) return { type: 'cross', a: best.a, b: best.b };
  if (toBranch) return { type: 'branch', id: toBranch.id };
  return { type: 'ideate' };
}

/**
 * Issue 22: ideas the overlap check says are the same idea, as groups. Only ideas in play count; an
 * idea joins every idea it is linked to, directly or through another. Each group is strongest first,
 * and the groups go strongest first too.
 */
export function sameIdeaGroups(solutions) {
  const live = new Map(solutions.filter((s) => !s.aside).map((s) => [s.id, s]));
  const lev = (s) => s.leverage ?? -1;
  const seen = new Set();
  const groups = [];
  for (const s of live.values()) {
    if (seen.has(s.id) || !(s.overlaps ?? []).some((id) => live.has(id))) continue;
    const members = [];
    const todo = [s.id];
    while (todo.length) {
      const id = todo.pop();
      if (seen.has(id) || !live.has(id)) continue;
      seen.add(id);
      members.push(live.get(id));
      todo.push(...(live.get(id).overlaps ?? []));
      // Links are kept both ways, but follow ones written only one way too.
      for (const x of live.values()) if ((x.overlaps ?? []).includes(id)) todo.push(x.id);
    }
    if (members.length < 2) continue;
    members.sort((a, b) => lev(b) - lev(a) || a.id - b.id);
    groups.push({ ids: members.map((m) => m.id), members, why: members.map((m) => m.overlapWhy).find(Boolean) ?? '' });
  }
  return groups.sort((a, b) => lev(b.members[0]) - lev(a.members[0]) || a.ids[0] - b.ids[0]);
}

/**
 * Issue 22: stack blocks of cards into columns without splitting a block. A block is n cards plus
 * `pad` pixels above and below (room for a group's outline). Returns each block's column and top.
 */
export function stackBlocks(blocks, { cardH, gap, colH }) {
  let col = 0, y = 0;
  return blocks.map(({ n, pad = 0 }) => {
    const need = pad * 2 + n * (cardH + gap);
    if (y > 0 && y + need > colH) { col++; y = 0; }
    const at = { col, y: y + pad };
    y += need;
    return at;
  });
}

/**
 * Issue 40: problems no idea in play eases directly (left out: problems marked "not solving this"),
 * each with the set-aside ideas that did ease it, strongest first.
 */
export function uncoveredProblems(problems, solutions) {
  const live = solutions.filter((s) => !s.aside);
  return problems.filter((p) => !p.outOfScope && !live.some((s) => s.eases.includes(p.id)))
    .map((p) => ({ id: p.id, aside: solutions.filter((s) => s.aside && s.eases.includes(p.id)).sort((a, b) => (b.leverage ?? -1) - (a.leverage ?? -1)).map((s) => s.id) }));
}

/** Issue 40: problems the originals eased that the combined idea doesn't, and which original eased each. */
export function droppedProblems(originals, combined, problems = []) {
  const out = new Set(problems.filter((p) => p.outOfScope).map((p) => p.id));
  const by = new Map();
  for (const o of originals) for (const pid of o.eases) if (!combined.eases.includes(pid) && !out.has(pid)) by.set(pid, [...(by.get(pid) ?? []), o.id]);
  return [...by].map(([id, from]) => ({ id, from }));
}
