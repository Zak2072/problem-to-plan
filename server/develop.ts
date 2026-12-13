// ③ Develop: one board per chosen idea. On a board the idea is honed (versions
// that change one thing at a time, compared side by side by a local jury), then
// the best version goes back to the network and becomes a delivery plan.
//
// Everything on a board runs on a model on this computer. Nothing is sent to a
// cloud model unless the user copies an anonymised prompt out themselves.

import type { DatabaseSync } from 'node:sqlite';
import { DIALS, anonymise, bestVersion, labelTerms, linkShortForms, nextDial, parseCompareResults, parsePlan, planMarkdown, planSteps, planToText, settle, single, unmask } from '../public/js/develop.js';
import { PROVIDERS, ProviderError, parseModel, type ChatFn } from './providers.ts';
import { AppError } from './engine.ts';
import type { NetworkRepo } from './network.ts';

// ---------------------------------------------------------------- storage

export function migrateDevelop(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS dev_boards (
    id INTEGER PRIMARY KEY,
    network_id INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
    solution_id INTEGER NOT NULL UNIQUE REFERENCES solutions(id) ON DELETE CASCADE,
    chosen_id INTEGER,
    sent_id INTEGER,
    dials TEXT NOT NULL DEFAULT '[]',
    plan TEXT NOT NULL DEFAULT '',
    plan_status TEXT NOT NULL DEFAULT 'none' CHECK (plan_status IN ('none', 'draft', 'agreed')),
    conflicts TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS dev_versions (
    id INTEGER PRIMARY KEY,
    board_id INTEGER NOT NULL REFERENCES dev_boards(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    pitch TEXT NOT NULL DEFAULT '',
    dial TEXT NOT NULL DEFAULT '',
    change TEXT NOT NULL DEFAULT '',
    parent_id INTEGER,
    aside INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS dev_compares (
    id INTEGER PRIMARY KEY,
    board_id INTEGER NOT NULL REFERENCES dev_boards(id) ON DELETE CASCADE,
    x_id INTEGER NOT NULL REFERENCES dev_versions(id) ON DELETE CASCADE,
    y_id INTEGER NOT NULL REFERENCES dev_versions(id) ON DELETE CASCADE,
    delivery TEXT NOT NULL, gap TEXT NOT NULL, focus TEXT NOT NULL, overall TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    breaks_x TEXT NOT NULL DEFAULT '',
    breaks_y TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'elsewhere')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS dev_messages (
    id INTEGER PRIMARY KEY,
    board_id INTEGER NOT NULL REFERENCES dev_boards(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('you', 'ai')),
    text TEXT NOT NULL,
    suggestions TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  -- Names to hide in paste-out prompts, per network. The swaps never leave this computer.
  CREATE TABLE IF NOT EXISTS anon_terms (
    id INTEGER PRIMARY KEY,
    network_id INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
    term TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'other',
    label TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    same_as TEXT NOT NULL DEFAULT ''
  );`);
  // Added after the table first shipped: a short form shares the label of the name it stands for.
  const cols = (db.prepare('PRAGMA table_info(anon_terms)').all() as any[]).map((c) => c.name);
  if (!cols.includes('same_as')) db.exec("ALTER TABLE anon_terms ADD COLUMN same_as TEXT NOT NULL DEFAULT ''");
  // Issue 36: a board whose idea was combined into another is merged into that idea's board; kept, not shown.
  const bcols = (db.prepare('PRAGMA table_info(dev_boards)').all() as any[]).map((c) => c.name);
  if (!bcols.includes('merged_into')) db.exec('ALTER TABLE dev_boards ADD COLUMN merged_into INTEGER');
  // Issue 43: every plan written or pasted back is kept as a version; dev_boards.plan is the one in use (plan_id).
  db.exec(`CREATE TABLE IF NOT EXISTS dev_plans (
    id INTEGER PRIMARY KEY,
    board_id INTEGER NOT NULL REFERENCES dev_boards(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    plan TEXT NOT NULL,
    conflicts TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );`);
  if (!bcols.includes('plan_id')) {
    db.exec('ALTER TABLE dev_boards ADD COLUMN plan_id INTEGER');
    // A plan written before versions existed becomes Plan v1.
    for (const r of db.prepare("SELECT id, plan, conflicts, created_at FROM dev_boards WHERE plan <> ''").all() as any[]) {
      const pid = Number(db.prepare("INSERT INTO dev_plans (board_id, title, source, plan, conflicts) VALUES (?, 'Plan v1', 'earlier', ?, ?)").run(r.id, r.plan, r.conflicts).lastInsertRowid);
      db.prepare('UPDATE dev_boards SET plan_id = ? WHERE id = ?').run(pid, r.id);
    }
  }
}

export type Version = { id: number; boardId: number; title: string; pitch: string; dial: string; change: string; parentId: number | null; aside: boolean };
export type Compare = { id: number; xId: number; yId: number; delivery: string; gap: string; focus: string; overall: string; reason: string; breaksX: string; breaksY: string; source: 'local' | 'elsewhere' };
export type Term = { term: string; kind: string; label: string; on: boolean; sameAs?: string };
export type Plan = ReturnType<typeof parsePlan>;

export function developRepo(db: DatabaseSync) {
  const version = (r: any): Version => ({ id: r.id, boardId: r.board_id, title: r.title, pitch: r.pitch, dial: r.dial, change: r.change, parentId: r.parent_id ?? null, aside: !!r.aside });
  const compare = (r: any): Compare => ({
    id: r.id, xId: r.x_id, yId: r.y_id, delivery: r.delivery, gap: r.gap, focus: r.focus, overall: r.overall,
    reason: r.reason, breaksX: r.breaks_x, breaksY: r.breaks_y, source: r.source,
  });
  const board = (r: any) => ({
    id: r.id as number, networkId: r.network_id as number, solutionId: r.solution_id as number, chosenId: (r.chosen_id ?? null) as number | null, sentId: (r.sent_id ?? null) as number | null,
    dials: JSON.parse(r.dials) as { key: string; label: string; hint: string }[],
    plan: (r.plan ? JSON.parse(r.plan) : null) as Plan, planStatus: r.plan_status as 'none' | 'draft' | 'agreed',
    conflicts: JSON.parse(r.conflicts) as { step: number; fact: string; why: string }[], createdAt: r.created_at as string,
    mergedInto: (r.merged_into ?? null) as number | null, planId: (r.plan_id ?? null) as number | null,
  });
  const planVersion = (r: any) => ({ id: r.id as number, boardId: r.board_id as number, title: r.title as string, source: r.source as string, plan: JSON.parse(r.plan) as Plan,
    conflicts: JSON.parse(r.conflicts) as { step: number; fact: string; why: string }[], createdAt: r.created_at as string });
  return {
    boards: (nid: number) => (db.prepare('SELECT * FROM dev_boards WHERE network_id = ? ORDER BY id').all(nid) as any[]).map(board),
    getBoard: (bid: number) => { const r = db.prepare('SELECT * FROM dev_boards WHERE id = ?').get(bid); return r ? board(r) : undefined; },
    boardFor: (sid: number) => { const r = db.prepare('SELECT * FROM dev_boards WHERE solution_id = ?').get(sid); return r ? board(r) : undefined; },
    /** Issue 36: mark a board as merged into another (null: back on its own). */
    setMerged: (bid: number, into: number | null) => db.prepare('UPDATE dev_boards SET merged_into = ? WHERE id = ?').run(into, bid),
    createBoard: (nid: number, sid: number) => Number(db.prepare('INSERT INTO dev_boards (network_id, solution_id) VALUES (?, ?)').run(nid, sid).lastInsertRowid),
    // Issue 36: boards merged into it go with it.
    deleteBoard: (bid: number) => { db.prepare('DELETE FROM dev_boards WHERE merged_into = ?').run(bid); db.prepare('DELETE FROM dev_boards WHERE id = ?').run(bid); },
    setDials: (bid: number, dials: unknown[]) => db.prepare('UPDATE dev_boards SET dials = ? WHERE id = ?').run(JSON.stringify(dials), bid),
    setChosen: (bid: number, vid: number | null) => db.prepare('UPDATE dev_boards SET chosen_id = ? WHERE id = ?').run(vid, bid),
    setSent: (bid: number, vid: number) => db.prepare('UPDATE dev_boards SET sent_id = ? WHERE id = ?').run(vid, bid),
    setPlan: (bid: number, plan: Plan, status: 'draft' | 'agreed', conflicts: unknown[] = []) =>
      db.prepare('UPDATE dev_boards SET plan = ?, plan_status = ?, conflicts = ? WHERE id = ?').run(plan ? JSON.stringify(plan) : '', status, JSON.stringify(conflicts), bid),
    setPlanStatus: (bid: number, status: 'draft' | 'agreed') => db.prepare('UPDATE dev_boards SET plan_status = ? WHERE id = ?').run(status, bid),
    // Issue 43: the version in use carries the same conflicts as the board.
    setConflicts: (bid: number, conflicts: unknown[]) => {
      db.prepare('UPDATE dev_boards SET conflicts = ? WHERE id = ?').run(JSON.stringify(conflicts), bid);
      db.prepare('UPDATE dev_plans SET conflicts = ? WHERE id = (SELECT plan_id FROM dev_boards WHERE id = ?)').run(JSON.stringify(conflicts), bid);
    },
    planVersions: (bid: number) => (db.prepare('SELECT * FROM dev_plans WHERE board_id = ? ORDER BY id').all(bid) as any[]).map(planVersion),
    getPlanVersion: (pid: number) => { const r = db.prepare('SELECT * FROM dev_plans WHERE id = ?').get(pid); return r ? planVersion(r) : undefined; },
    addPlanVersion: (bid: number, title: string, source: string, plan: Plan) =>
      Number(db.prepare('INSERT INTO dev_plans (board_id, title, source, plan) VALUES (?, ?, ?, ?)').run(bid, title, source, JSON.stringify(plan)).lastInsertRowid),
    updatePlanVersion: (pid: number, plan: Plan) => db.prepare("UPDATE dev_plans SET plan = ?, conflicts = '[]' WHERE id = ?").run(JSON.stringify(plan), pid),
    renamePlanVersion: (pid: number, title: string) => db.prepare('UPDATE dev_plans SET title = ? WHERE id = ?').run(title, pid),
    setPlanId: (bid: number, pid: number | null) => db.prepare('UPDATE dev_boards SET plan_id = ? WHERE id = ?').run(pid, bid),

    versions: (bid: number) => (db.prepare('SELECT * FROM dev_versions WHERE board_id = ? ORDER BY id').all(bid) as any[]).map(version),
    getVersion: (vid: number) => { const r = db.prepare('SELECT * FROM dev_versions WHERE id = ?').get(vid); return r ? version(r) : undefined; },
    addVersion: (bid: number, v: { title: string; pitch: string; dial: string; change?: string; parentId?: number | null }) =>
      Number(db.prepare('INSERT INTO dev_versions (board_id, title, pitch, dial, change, parent_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run(bid, v.title, v.pitch, v.dial, v.change ?? '', v.parentId ?? null).lastInsertRowid),
    setVersionAside: (vid: number, aside: boolean) => db.prepare('UPDATE dev_versions SET aside = ? WHERE id = ?').run(aside ? 1 : 0, vid),

    compares: (bid: number) => (db.prepare('SELECT * FROM dev_compares WHERE board_id = ? ORDER BY id').all(bid) as any[]).map(compare),
    addCompare: (bid: number, c: Omit<Compare, 'id'>) =>
      Number(db.prepare('INSERT INTO dev_compares (board_id, x_id, y_id, delivery, gap, focus, overall, reason, breaks_x, breaks_y, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(bid, c.xId, c.yId, c.delivery, c.gap, c.focus, c.overall, c.reason, c.breaksX, c.breaksY, c.source).lastInsertRowid),

    messages: (bid: number) => (db.prepare('SELECT * FROM dev_messages WHERE board_id = ? ORDER BY id').all(bid) as any[])
      .map((r) => ({ id: r.id, role: r.role as 'you' | 'ai', text: r.text, suggestions: JSON.parse(r.suggestions), createdAt: r.created_at })),
    addMessage: (bid: number, role: 'you' | 'ai', text: string, suggestions: unknown[] = []) =>
      db.prepare('INSERT INTO dev_messages (board_id, role, text, suggestions) VALUES (?, ?, ?, ?)').run(bid, role, text, JSON.stringify(suggestions)),
    /** Drop the suggestions that match from every message on the board (others, such as a pending new problem, stay). */
    dropSuggestions(bid: number, drop: (s: any) => boolean) {
      for (const r of db.prepare("SELECT id, suggestions FROM dev_messages WHERE board_id = ? AND suggestions != '[]'").all(bid) as any[]) {
        const xs = JSON.parse(r.suggestions) as any[];
        const keep = xs.filter((x) => !drop(x));
        if (keep.length !== xs.length) db.prepare('UPDATE dev_messages SET suggestions = ? WHERE id = ?').run(JSON.stringify(keep), r.id);
      }
    },
    clearRevisions(bid: number) { this.dropSuggestions(bid, (x) => x.kind === 'revision'); },

    terms: (nid: number): Term[] => (db.prepare('SELECT * FROM anon_terms WHERE network_id = ? ORDER BY id').all(nid) as any[])
      .map((r) => ({ term: r.term, kind: r.kind, label: r.label, on: !!r.active, sameAs: r.same_as ?? '' })),
    saveTerms: (nid: number, terms: Term[]) => {
      db.exec('BEGIN');
      try {
        db.prepare('DELETE FROM anon_terms WHERE network_id = ?').run(nid);
        const ins = db.prepare('INSERT INTO anon_terms (network_id, term, kind, label, active, same_as) VALUES (?, ?, ?, ?, ?, ?)');
        for (const t of terms) ins.run(nid, t.term, t.kind, t.label, t.on ? 1 : 0, t.sameAs ?? '');
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}
export type DevRepo = ReturnType<typeof developRepo>;

// ---------------------------------------------------------------- prompts

const VERDICT = { type: 'string', enum: ['A', 'B', 'same'], description: '"A", "B", or "same" when the difference is small or you are unsure.' };
const VERSION = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'A concrete name, 2–8 words. No quotes, no trailing period.' },
    pitch: { type: 'string', description: 'The whole version, 3–5 sentences, at most 110 words: what is done, by whom, when, with what money, and why it works.' },
    change: { type: 'string', description: 'One sentence: what this version changes compared with the current one.' },
  },
  required: ['title', 'pitch', 'change'], additionalProperties: false,
};

export const DEV_SCHEMAS = {
  dials: {
    type: 'object',
    properties: { dials: { type: 'array', description: '1–3 extra angles worth trying for this particular idea.', items: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'A short name for the angle, 2–4 words, e.g. "Who signs it off".' },
        hint: { type: 'string', description: 'One sentence: what a version along this line would change.' },
      },
      required: ['label', 'hint'], additionalProperties: false,
    } } },
    required: ['dials'], additionalProperties: false,
  },
  // Issue 34: one version that takes the user's thought on board.
  thought: {
    type: 'object',
    properties: {
      ...VERSION.properties,
      thoughtSentence: { type: 'string', description: 'The first sentence of your pitch, copied exactly: it says how the user’s thought is put into practice.' },
    },
    required: [...VERSION.required, 'thoughtSentence'], additionalProperties: false,
  },
  // Issue 34: the user's thought, given a title and tidied, as a new idea of its own.
  newIdea: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'A concrete name for the idea, 2–8 words, in the user’s own terms. No quotes, no trailing period.' },
      pitch: { type: 'string', description: 'The user’s idea in their own words, tidied into clear sentences. Add nothing they did not say.' },
    },
    required: ['title', 'pitch'], additionalProperties: false,
  },
  variants: {
    type: 'object',
    properties: {
      weakness: { type: 'string', description: 'Only when asked to fix a weakness: the weakest assumption in the current version, in one sentence. Otherwise empty.' },
      versions: { type: 'array', description: 'Exactly 2 new versions.', items: VERSION },
    },
    required: ['weakness', 'versions'], additionalProperties: false,
  },
  compare: {
    type: 'object',
    properties: {
      breaksA: { type: 'string', description: 'The fact or constraint Version A explicitly breaks, quoted, or empty if none.' },
      breaksB: { type: 'string', description: 'The fact or constraint Version B explicitly breaks, quoted, or empty if none.' },
      reason: { type: 'string', description: 'At most 50 words: the difference that matters most, and why.' },
      delivery: VERDICT, gap: VERDICT, focus: VERDICT,
    },
    required: ['breaksA', 'breaksB', 'reason', 'delivery', 'gap', 'focus'], additionalProperties: false,
  },
  plan: {
    type: 'object',
    properties: {
      outcome: { type: 'string', description: 'One or two sentences: what will be true when it is done.' },
      phases: { type: 'array', description: '2–4 phases in order; the first covers roughly the first 90 days.', items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'A short name for the phase.' },
          when: { type: 'string', description: 'Roughly when, e.g. "first 90 days" or "months 4–9".' },
          steps: { type: 'array', description: '2–5 steps.', items: {
            type: 'object',
            properties: {
              what: { type: 'string', description: 'What is done, one plain sentence.' },
              who: { type: 'string', description: 'Who does it: a role or a named organisation from the situation.' },
              cost: { type: 'string', description: 'A rough cost, "staff time", or "unknown".' },
            },
            required: ['what', 'who', 'cost'], additionalProperties: false,
          } },
        },
        required: ['name', 'when', 'steps'], additionalProperties: false,
      } },
      funding: { type: 'string', description: 'How each phase is paid for, from what the facts say; "unknown" where they do not.' },
      risks: { type: 'array', description: '2–5 things that could stop it.', items: {
        type: 'object', properties: { risk: { type: 'string' }, response: { type: 'string', description: 'What to do about it.' } }, required: ['risk', 'response'], additionalProperties: false,
      } },
      decisions: { type: 'array', description: '1–4 points to decide whether to go on, change course or stop.', items: {
        type: 'object', properties: { when: { type: 'string' }, question: { type: 'string' } }, required: ['when', 'question'], additionalProperties: false,
      } },
      firstMoves: { type: 'array', description: 'Exactly 3 things to do next week.', items: { type: 'string' } },
    },
    required: ['outcome', 'phases', 'funding', 'risks', 'decisions', 'firstMoves'], additionalProperties: false,
  },
  planCheck: {
    type: 'object',
    properties: { conflicts: { type: 'array', description: 'Steps that break a fact. Empty if none.', items: {
      type: 'object',
      properties: {
        step: { type: 'integer', description: 'The step number.' },
        fact: { type: 'string', description: 'The fact it breaks, quoted.' },
        why: { type: 'string', description: 'One sentence: how the step breaks it.' },
      },
      required: ['step', 'fact', 'why'], additionalProperties: false,
    } } },
    required: ['conflicts'], additionalProperties: false,
  },
  names: {
    type: 'object',
    properties: { names: { type: 'array', items: {
      type: 'object',
      properties: {
        term: { type: 'string', description: 'The name exactly as written in the text.' },
        kind: { type: 'string', enum: ['person', 'organisation', 'place', 'product', 'event', 'other'] },
        sameAs: { type: 'string', description: 'If this is a short form or another name for another entry in the list, that entry exactly as written (e.g. "MFBB" → "Marlbury Festival of Brass Bands"); otherwise empty.' },
      },
      required: ['term', 'kind', 'sameAs'], additionalProperties: false,
    } } },
    required: ['names'], additionalProperties: false,
  },
  devDiscuss: {
    type: 'object',
    properties: {
      reply: { type: 'string', description: 'Your reply, at most 90 words: briefly reflect what you now understand about the idea, then ask 1–3 sharp questions.' },
      changed: { type: 'boolean', description: "true only if the user's LATEST message changes what is done, by whom, when or how." },
      title: { type: 'string', description: "The version's title, 2–8 words. Keep the current title unless the idea has really changed." },
      pitch: { type: 'string', description: 'The version rewritten to take in what the user has said, at most 110 words. If nothing has changed, repeat the current version.' },
      facts: { type: 'array', description: "New facts or constraints about the situation from the user's LATEST message only, each a short standalone sentence. Empty if none.", items: { type: 'string' } },
      newProblems: {
        type: 'array', description: "Problems the USER states in their LATEST message that are not on the list of problems and are not just a weakness of this idea. Never your own questions or worries. Usually empty.",
        items: {
          type: 'object',
          properties: {
            quote: { type: 'string', description: "The user's own words that state the problem, copied exactly from their latest message." },
            title: { type: 'string', description: 'The problem in 3–9 words.' }, detail: { type: 'string', description: 'One sentence.' },
          },
          required: ['quote', 'title', 'detail'], additionalProperties: false,
        },
      },
      newIdeas: {
        type: 'array', description: "A DIFFERENT idea the USER puts forward in their LATEST message: one that would replace or stand apart from this idea, not a change to it. Never your own suggestions. Usually empty.",
        items: {
          type: 'object',
          properties: {
            quote: { type: 'string', description: "The user's own words that put the idea forward, copied exactly from their latest message." },
            title: { type: 'string', description: 'The idea in 2–8 words.' }, detail: { type: 'string', description: 'What it is and how it would work, 1–3 sentences, in the user\'s terms.' },
          },
          required: ['quote', 'title', 'detail'], additionalProperties: false,
        },
      },
    },
    required: ['reply', 'changed', 'title', 'pitch', 'facts', 'newProblems', 'newIdeas'], additionalProperties: false,
  },
};

export const DEVELOP_SYSTEM = 'You are a practical delivery strategist. You take one chosen idea and work out how it could work best in the real world: who does the work, what it costs, what it starts with and what it can drop. You never swap it for a different idea. You are concrete and avoid buzzwords.';

export const DIALS_INSTRUCTIONS = `Suggest 1–3 extra angles for developing the idea above, beyond these, which are already covered: who runs it, who pays, starting small, dropping something, fixing a weakness.
Each angle names ONE thing about this idea that could be changed to make it work better, drawn from its brief and from what the user has told us: for example who must agree to it, when it happens, who it is for, or what it is built on.
- The label names what changes, not an answer: "Who signs it off", "When it runs", "Who it is for". Never a new idea or a solution ("Sponsorship swap" is a solution, not an angle).
- Do not add activities or expand the idea.`;

export const variantInstructions = (dial: { key: string; label: string; hint: string }) => `Write 2 new versions of the current version above. Each changes ONE thing, along this line:
${dial.label}: ${dial.hint}
${dial.key === 'weak' ? '\nFirst, in "weakness", name the weakest assumption in the current version in one sentence. Both versions must fix it, in different ways.\n' : '\n"weakness" must be empty.\n'}
- Keep the idea itself: the same core move, aimed at the same problems. This is about how it could work best, not a different idea.
- Make the two versions clearly different from each other and from the current version.
- Each must respect every constraint in the brief and everything the user has told us.
- Be concrete: who does what, when, and with what money.
- Do not bolt on extra activities. A version that does more is not better.`;

/** Issue 34: work the user's own thought into the idea. Their thought leads; the jury then compares. */
export const THOUGHT_INSTRUCTIONS = `Write ONE new version of the current version above that takes the user's thought on board.
- The user's thought leads: make the change it asks for, even if you would not have chosen it. Do not water it down.
- The pitch's FIRST sentence says plainly how the thought is put into practice: who does what differently. Copy that sentence into "thoughtSentence".
- Then rewrite the rest of the pitch so it fits the change. Do not copy the current version's text unchanged.
- Keep the idea where the thought does not touch it: the same core move, aimed at the same problems.
- Respect every constraint in the brief and everything the user has told us.
- Be concrete: who does what, when, and with what money.
- In "change", say in one sentence what the thought changed.`;

/** Issue 34: the user's thought as a new idea of its own, in their words. */
export const NEW_IDEA_INSTRUCTIONS = `The user has had a new idea while working on the idea above. It is a separate idea, not a version of that one.
Give it a short title in the user's own terms, and write it up as a pitch in their own words, tidied into clear sentences.
Add nothing they did not say: no extra activities, names, numbers or benefits. If it is short, keep it short.`;

export const COMPARE_SYSTEM ='You are a strict, practical jury. You compare two versions of the same idea and decide which would work better in the real world. You judge only what is written, and you are not impressed by a version just because it does more.';

export const COMPARE_INSTRUCTIONS = `Compare Version A and Version B on three tests. For each, answer "A", "B" or "same". Say "same" when the difference is small or you are unsure.

1. delivery: Can it be delivered? Who would do the work, and do they have the time, money, skills and permission? Does it respect every constraint in the brief and every fact the user has told us? A version that needs something a fact rules out cannot be delivered.
2. gap: Does it close the gap? Judge against what good looks like in the brief and the problems this idea was chosen to ease. More activity is not more impact.
3. focus: Is it focused? Does it do one clear thing well, rather than several things at once? A version that bundles extra activities is less focused.

First, in breaksA and breaksB, name any fact or constraint that version explicitly breaks (quote it), or leave it empty. Count only what the version says it needs or does; do not assume. If you are not sure it breaks it, leave it empty. Then give your reason, then the three verdicts.`;

export const PLAN_SYSTEM = 'You are an experienced delivery planner. You turn an agreed idea into a plan that real people could start on next week. You are concrete, you keep each organisation\'s duties as its own, and you never invent figures.';

export const PLAN_INSTRUCTIONS = `Write a delivery plan for the idea above (the best version from its board).
- outcome: one or two sentences: what will be true when it is done, tied to what good looks like in the brief.
- phases: 2–4 phases in order. The first covers roughly the first 90 days. Each has a name, roughly when, and 2–5 steps.
- each step: what is done (one plain sentence), who does it (a role, or a named organisation from the situation; another organisation's duties stay theirs), and a rough cost ("staff time" or "unknown" if not known).
- funding: how each phase is paid for, from what the facts say. Do not invent figures; say "unknown" where they are not known.
- risks: 2–5 things that could stop it, each with what to do about it. Include any fact that makes a step hard.
- decisions: 1–4 points where you decide to go ahead, change course or stop, and when.
- firstMoves: exactly 3 things to do next week.
Respect every constraint in the brief and everything the user has told us.`;

export const PLAN_CHECK_INSTRUCTIONS = `Check the plan's steps against what the user has told us. List each step that clearly breaks one of those facts or constraints: quote the fact and say in one sentence how the step breaks it. Count only what the step says; do not assume. Most plans have few or none. Return an empty list if there are none.`;

export const NAMES_INSTRUCTIONS = `List every name in the text above that could identify this project to an outsider: people; organisations (this one, partners, funders, venues, competitors); places (towns, streets, buildings, venues); products and brands; events; project names.
- Include short forms and initials as separate entries (for example both a full name and its abbreviation), and give each short form the full name it stands for in "sameAs".
- Copy each name exactly as it is written.
- Leave out ordinary words, job titles and roles ("the trustees", "a local school", "the council" with no name).`;

const DISCUSS_VERSION_SYSTEM = 'You are a candid, practical critical friend helping someone develop ONE idea until it could really be done. You take what the user tells you as fact. You probe what would stop it working: who must agree, who does the work, money, timing, each organisation\'s own duties and limits, and what has been tried before. You also look for what would make it stronger or cheaper. Stay with this idea: do not propose different ones. Keep replies short: at most 90 words, plain sentences, no headings.';

const LANG = 'Write in the language of the problems; if unclear, in British English.';

/** The block the user asks the outside AI to finish with. */
export const COMPARE_RESULTS_FORMAT = `RESULTS
BREAKS A: <the fact or constraint Version A breaks, quoted, or "none">
BREAKS B: <the fact or constraint Version B breaks, quoted, or "none">
DELIVERY: <A, B or SAME>
GAP: <A, B or SAME>
FOCUS: <A, B or SAME>
REASON: <at most 60 words: the difference that matters most>
END RESULTS`;

export const PLAN_RESULTS_FORMAT = `PLAN
OUTCOME: <what will be true when it is done>
PHASE: <name> | <roughly when>
STEP: <what is done> | <who does it> | <rough cost>
STEP: <…2–5 steps per phase…>
PHASE: <…2–4 phases…>
FUNDING: <how each phase is paid for>
RISK: <what could stop it> | <what to do about it>
DECISION: <when> | <the go / change / stop question>
FIRST: <one of three things to do next week>
END PLAN`;

// ---------------------------------------------------------------- engine

type Models = { map: string; ideate: string; judge: string };
type Helpers = {
  repo: NetworkRepo; dev: DevRepo; chat: ChatFn; models: () => Models;
  must: (id: number) => any;
  state: (id: number) => any;
  judge: (sid: number) => Promise<void>;
  briefInfo: (nid: number, briefId: number) => { text: string; members: number[] } | null;
  ctx: (context: string, facts?: any[]) => string;
  networkText: (problems: any[], links: any[], facts?: any[]) => string;
  fitFacts: (facts: any[], budget: number) => { kept: string[]; left: number };
};

const isLocal = (ref: string) => { try { return !!PROVIDERS[parseModel(ref).provider]?.local; } catch { return false; } };
// Gemma numbers its versions in the title ("Version 2: …"); a title is a name, so that is dropped.
const tidy = (s: unknown, max: number) => String(s ?? '').trim().replace(/^(?:version|option)\s*\d+\s*[:.–-]\s*/i, '').replace(/^["'“”]+|["'“”.]+$/g, '').replace(/\*\*/g, '').slice(0, max);
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
/**
 * Issue 31: shorten text to at most max letters without stopping mid-word: at the last full
 * sentence that fits, or (if that would lose most of it) at the last whole word, with "…".
 */
export function clip(v: unknown, max: number): string {
  const t = String(v ?? '').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const ends = [...cut.matchAll(/[.!?]["”’)]?(?=\s)/g)].map((m) => m.index + m[0].length);
  const end = ends.at(-1) ?? 0;
  if (end >= max * 0.5) return cut.slice(0, end);
  const space = /\s/.test(t[max]) ? max : cut.lastIndexOf(' '); // the cut may fall just after a whole word
  return `${(space > 0 ? cut.slice(0, space) : cut).replace(/[\s,;:–-]+$/, '')}…`;
}
const words = (t: string) => new Set(t.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3));
/**
 * Issue 34: does a version written from the user's thought carry it? Its stated sentence must be in
 * the pitch and share at least two words with the thought that the version it started from did not
 * have (or all such words, if fewer). Words of 3 letters or fewer, and common ones, don't count.
 */
const COMMON = new Set(['from', 'with', 'that', 'this', 'they', 'them', 'their', 'have', 'will', 'should', 'would', 'could', 'even', 'into', 'than', 'then', 'also', 'each', 'been', 'were', 'what', 'when', 'where', 'which', 'while', 'about', 'more', 'most', 'some', 'such', 'only', 'just', 'very', 'make', 'need', 'there']);
export function carriesThought(v: any, thought: string, before = ''): boolean {
  const said = String(v?.thoughtSentence ?? '').trim().replace(/[.!?]+$/, '');
  const pitch = String(v?.pitch ?? '');
  if (said.length < 10 || !pitch.toLowerCase().includes(said.toLowerCase())) return false;
  const stem = (w: string) => w.replace(/(?:s|ed|ing)$/, '');
  const content = (t: string) => new Set([...words(t)].filter((w) => !COMMON.has(w)).map(stem));
  const old = content(before);
  const mine = new Set([...content(thought)].filter((w) => !old.has(w)));
  const shared = [...content(said)].filter((w) => mine.has(w));
  return mine.size > 0 && shared.length >= Math.min(2, mine.size);
}
const similar = (a: string, b: string) => {
  const x = words(a), y = words(b);
  if (!x.size && !y.size) return 1;
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n / (x.size + y.size - n);
};

export function createDevelop(h: Helpers) {
  const { repo, dev } = h;

  /** Boards only use a model on this computer. The role's own model if it is local, else any local one set. */
  function localModel(role: keyof Models) {
    const m = h.models();
    const pick = [m[role], m.judge, m.map, m.ideate].find(isLocal);
    if (!pick) throw new AppError(400, 'no_local_model', 'Boards only use an AI model on this computer, so your ideas stay private. In Settings, choose a local model (for example Ollama) for the jury, or use "Judge elsewhere".');
    return pick;
  }

  async function ask(role: keyof Models, system: string, user: string, schemaName: keyof typeof DEV_SCHEMAS, temperature: number, maxTokens = 2000) {
    try {
      const { value } = await h.chat({ model: localModel(role), system, user, schemaName, schema: DEV_SCHEMAS[schemaName], temperature, maxTokens });
      return value;
    } catch (e: any) {
      if (e instanceof AppError) throw e;
      throw new AppError(502, e instanceof ProviderError ? e.code : 'llm_failed', e?.message ?? String(e));
    }
  }

  const mustBoard = (bid: number) => {
    const b = dev.getBoard(bid);
    if (!b) throw new AppError(404, 'not_found', 'Board not found');
    return b;
  };

  /** Everything about the boards of a network, for the page. */
  function boards(nid: number) {
    const all = dev.boards(nid);
    // Issue 36: merged boards are not listed; their talk shows, read-only, on the board they went into.
    // A board merged into one that was itself merged later still shows, under the board it ended up in.
    const earlier = (bid: number, seen = new Set<number>()): { boardId: number; title: string; messages: ReturnType<typeof dev.messages> }[] =>
      all.filter((x) => x.mergedInto === bid && !seen.has(x.id)).flatMap((x) => (seen.add(x.id), [
        { boardId: x.id, title: repo.getSolution(x.solutionId)?.title ?? 'another idea', messages: dev.messages(x.id) },
        ...earlier(x.id, seen),
      ]));
    return all.filter((b) => b.mergedInto == null).map((b) => {
      const versions = dev.versions(b.id);
      const compares = dev.compares(b.id);
      return { ...b, versions, compares, bestId: bestVersion(versions, compares, b.chosenId), messages: dev.messages(b.id), earlier: earlier(b.id), planVersions: dev.planVersions(b.id) };
    });
  }

  /** Issue 36: the live (not merged) board of an idea, if it has one. */
  function liveBoard(sid: number) {
    const b = dev.boardFor(sid);
    return b && b.mergedInto == null ? b : undefined;
  }

  /** Issue 36: an idea as its board has honed it (the board's best version), else as written. */
  function honed(sid: number): { title: string; pitch: string } | null {
    const b = liveBoard(sid);
    if (!b) return null;
    const v = best(b.id);
    return v ? { title: v.title, pitch: v.pitch } : null;
  }

  /**
   * Issue 36: the boards of ideas combined into sid go into sid's board (made if needed): each one's
   * best version comes across as a version, and the old board is marked merged (kept, not listed).
   */
  function absorb(sid: number, oldBoards: number[]) {
    const s = repo.getSolution(sid);
    if (!s) return null;
    let target = liveBoard(sid);
    if (!target) {
      const id = dev.createBoard(s.networkId, sid);
      dev.addVersion(id, { title: s.title, pitch: s.pitch, dial: 'original', change: 'The idea as it was chosen.' });
      target = dev.getBoard(id)!;
    }
    const original = dev.versions(target.id).find((v) => v.dial === 'original');
    for (const bid of oldBoards) {
      const old = dev.getBoard(bid);
      if (!old || old.id === target.id || old.mergedInto != null) continue;
      const v = best(bid);
      const from = repo.getSolution(old.solutionId)?.title ?? 'another idea';
      if (v) dev.addVersion(target.id, { title: v.title, pitch: v.pitch, dial: 'merged', change: clip(`From the board for “${from}”`, 300), parentId: original?.id ?? null });
      dev.setMerged(bid, target.id);
    }
    return target.id;
  }

  /**
   * Issue 36: boards left behind by an earlier combine (their idea set aside, combined into a live
   * idea that has a board) are merged into that board. Run on start; does nothing the second time.
   */
  function mergeOrphans(nid: number) {
    const sols = repo.solutions(nid);
    const byId = new Map(sols.map((x) => [x.id, x]));
    for (const b of dev.boards(nid)) {
      if (b.mergedInto != null || !byId.get(b.solutionId)?.aside) continue;
      const heir = sols.find((x) => x.combined && !x.aside && x.parents.includes(b.solutionId) && liveBoard(x.id));
      if (heir) absorb(heir.id, [b.id]);
    }
  }

  /** What every prompt on a board starts from: the situation, the map, the brief, and what the idea was chosen to ease. */
  function context(b: { networkId: number; solutionId: number }) {
    const n = h.must(b.networkId);
    const problems = repo.problems(b.networkId);
    const facts = repo.facts(b.networkId);
    const s = repo.getSolution(b.solutionId)!;
    const info = s.briefId != null ? h.briefInfo(b.networkId, s.briefId) : null;
    const num = (id: number) => problems.findIndex((p) => p.id === id) + 1;
    const eases = s.eases.map((pid) => `${num(pid)}. ${problems.find((p) => p.id === pid)?.title}`);
    const pieces = piecesText(b);
    return [
      h.ctx(n.context, facts),
      h.networkText(problems, repo.links(b.networkId), facts),
      info ? `${info.text}\nTreat its constraints as hard limits.` : '',
      eases.length ? `The problems this idea was chosen to ease (every version is measured against them):\n${eases.join('\n')}` : '',
      pieces ? `The user has chosen these supporting pieces to go with the idea. They are part of the package: every version must still fit with them.\n${pieces}` : '',
    ].filter(Boolean).join('\n\n');
  }

  /** Issue 26: the supporting pieces (funding, outreach, …) attached to the board's idea. */
  const ROLE_NAMES: Record<string, string> = { funding: 'paying for it', people: 'finding and supporting people', learning: 'how they learn', main: 'another offer', other: 'other' };
  function piecesText(b: { networkId: number; solutionId: number }) {
    return repo.solutions(b.networkId).filter((x) => x.pieceOf === b.solutionId && !x.aside)
      .map((x) => `- (${ROLE_NAMES[x.role] ?? 'other'}) ${x.title}: ${x.pitch.replace(/\s+/g, ' ')}`).join('\n');
  }

  const versionText = (v: Version) => `${v.title}: ${v.pitch}`;
  function best(bid: number) {
    const b = mustBoard(bid);
    const vs = dev.versions(bid);
    const id = bestVersion(vs, dev.compares(bid), b.chosenId);
    return vs.find((v) => v.id === id)!;
  }

  async function suggestDials(bid: number) {
    const b = mustBoard(bid);
    const v = await ask('ideate', DEVELOP_SYSTEM, [context(b), `The idea:\n${versionText(best(bid))}`, DIALS_INSTRUCTIONS, LANG].join('\n\n'), 'dials', 0.5, 800);
    const dials = (Array.isArray(v?.dials) ? v.dials : []).slice(0, 3)
      .map((d: any, i: number) => ({ key: `own${i + 1}`, label: tidy(d?.label, 40), hint: str(d?.hint, 240) }))
      .filter((d: any) => d.label && d.hint);
    dev.setDials(bid, dials);
  }

  /**
   * One comparison, asked twice with the order swapped. A side wins a test only when both
   * orders agree; otherwise it is too close to call.
   */
  async function compare(bid: number, xId: number, yId: number) {
    const b = mustBoard(bid);
    const x = dev.getVersion(xId), y = dev.getVersion(yId);
    if (!x || !y || x.boardId !== bid || y.boardId !== bid || xId === yId) throw new AppError(400, 'bad_pair', 'Pick two different versions on this board');
    const base = context(b);
    const prompt = (a: Version, bb: Version) => [base, `Version A:\n${versionText(a)}`, `Version B:\n${versionText(bb)}`, COMPARE_INSTRUCTIONS, LANG].join('\n\n');
    const [first, second] = await Promise.all([
      ask('judge', COMPARE_SYSTEM, prompt(x, y), 'compare', 0.1, 700),
      ask('judge', COMPARE_SYSTEM, prompt(y, x), 'compare', 0.1, 700),
    ]);
    // A "break" the model itself hedges ("does not explicitly…", "risks…") is not a break.
    // Only the model's own words count, not the quoted fact (a fact may well say "may not").
    const hedged = (t: unknown) => /\b(not explicitly|does not (?:explicitly )?(?:use|mention|say|break)|doesn't|might|may|could|risks?|potentially)\b/i
      .test(String(t ?? '').replace(/["“][^"”]*["”]/g, ''));
    const firm = (v: any) => ({ ...v, breaksA: hedged(v?.breaksA) ? '' : v?.breaksA, breaksB: hedged(v?.breaksB) ? '' : v?.breaksB });
    const f1 = firm(first), f2 = firm(second);
    const r = settle(f1, f2);
    // The page shows no A and B, so the reason names the versions (A is X in the first order).
    const named = (t: string) => t.replace(/\bVersion A\b/g, `“${x.title}”`).replace(/\bVersion B\b/g, `“${y.title}”`);
    return dev.addCompare(bid, {
      xId, yId, delivery: r.delivery, gap: r.gap, focus: r.focus, overall: r.overall,
      reason: clip(named(str(first?.reason, 4000)), 1200), breaksX: f1.breaksA && f2.breaksB ? str(f1.breaksA, 300) : '',
      breaksY: f1.breaksB && f2.breaksA ? str(f1.breaksB, 300) : '', source: 'local',
    });
  }

  /** Compare a new version with the best so far. The title moves only if the new one wins. */
  async function challenge(bid: number, vid: number) {
    const holder = best(bid);
    if (holder && holder.id !== vid) await compare(bid, vid, holder.id);
  }

  /** Two versions along one dial, each compared with the best so far. */
  async function variants(bid: number, dialKey?: string) {
    const b = mustBoard(bid);
    const all = [...DIALS, ...b.dials];
    const dial = dialKey ? all.find((d) => d.key === dialKey) : nextDial(all, dev.versions(bid));
    if (!dial) throw new AppError(400, 'bad_dial', 'Unknown angle');
    const cur = best(bid);
    const others = dev.versions(bid).filter((v) => v.id !== cur.id).slice(-12).map((v) => `- ${v.title}`);
    const user = [
      context(b),
      `The current version (the best so far):\n${versionText(cur)}`,
      others.length ? `Versions already tried (do not repeat them):\n${others.join('\n')}` : '',
      variantInstructions(dial), LANG,
    ].filter(Boolean).join('\n\n');
    const v = await ask('ideate', DEVELOP_SYSTEM, user, 'variants', 0.8, 2000);
    const weakness = str(v?.weakness, 300);
    const ids = (Array.isArray(v?.versions) ? v.versions : []).slice(0, 2)
      .filter((x: any) => tidy(x?.title, 140) && str(x?.pitch, 1200))
      .map((x: any) => dev.addVersion(bid, {
        title: tidy(x.title, 140), pitch: str(x.pitch, 1200), dial: dial.key, parentId: cur.id,
        change: [dial.key === 'weak' && weakness ? `Weakness: ${weakness}` : '', str(x.change, 300)].filter(Boolean).join(' '),
      }));
    if (!ids.length) throw new AppError(502, 'llm_failed', 'The model returned no versions');
    for (const id of ids) await challenge(bid, id);
    return { dial, ids };
  }

  /** Issue 34: a version of the best so far that takes the user's thought on board, compared with the best. */
  async function workIn(bid: number, thought: string) {
    const b = mustBoard(bid);
    const cur = best(bid);
    const user = [context(b), `The current version (the best so far):\n${versionText(cur)}`, `The user's thought:\n${thought}`, THOUGHT_INSTRUCTIONS, LANG].join('\n\n');
    let v = await ask('ideate', DEVELOP_SYSTEM, user, 'thought', 0.5, 1200);
    // Gemma 12B renamed the version and copied the old pitch, leaving the thought out (measured
    // 2026-12-08). So the pitch must carry it, in words of the thought's own; else ask once more.
    if (!carriesThought(v, thought, versionText(cur))) {
      v = await ask('ideate', DEVELOP_SYSTEM, `${user}\n\nYour first try left the user's thought out of the pitch. Start the pitch with how the thought is put into practice.`, 'thought', 0.5, 1200);
    }
    const title = tidy(v?.title, 140), pitch = clip(v?.pitch, 1500); // ends at a sentence (issue 31)
    if (!title || !pitch) throw new AppError(502, 'llm_failed', 'The model returned no version');
    const vid = dev.addVersion(bid, { title, pitch, dial: 'thought', parentId: cur.id, change: clip(`Your thought: ${thought}`, 300) });
    await challenge(bid, vid);
    return vid;
  }

  /** The board for an idea, made with its original version (and angles that suit it) if it has none. */
  async function boardOf(nid: number, sid: number) {
    const s = repo.getSolution(sid)!;
    let board = dev.boardFor(sid);
    // Issue 36: an idea brought back after its board was merged gets that board back.
    if (board?.mergedInto != null) dev.setMerged(board.id, null);
    if (!board) {
      const bid = dev.createBoard(nid, sid);
      dev.addVersion(bid, { title: s.title, pitch: s.pitch, dial: 'original', change: 'The idea as it was chosen.' });
      board = dev.getBoard(bid)!;
      // Extra angles that suit this idea. A board works without them, so a failure here is not fatal.
      try { await suggestDials(bid); } catch { /* the general dials are enough */ }
    }
    return board.id;
  }

  /**
   * Issue 34: a new idea in ② Ideas, under the board idea's brief, judged at once.
   * Issue 41: made from a board, it gets a board of its own too, since ② Ideas no longer develops ideas.
   */
  async function newIdea(board: { networkId: number; solutionId: number }, idea: { title: string; pitch: string; kind: 'yours' | 'ideate'; parents?: number[] }) {
    const sol = repo.getSolution(board.solutionId);
    const id = repo.addSolution({ networkId: board.networkId, title: idea.title, pitch: idea.pitch, kind: idea.kind, parents: idea.parents ?? [], briefId: sol?.briefId ?? null });
    await h.judge(id);
    await boardOf(board.networkId, id);
    return id;
  }

  /** A turn of the critical friend about the best version. A rewrite is offered as a new version, never applied. */
  async function discuss(bid: number, text: string) {
    const b = mustBoard(bid);
    if (text) dev.addMessage(bid, 'you', text);
    const cur = best(bid);
    const history = dev.messages(bid).slice(-16);
    const user = [
      context(b),
      `The version we are discussing (the best so far):\n${versionText(cur)}`,
      history.length ? `The conversation so far:\n${history.map((m) => `${m.role === 'you' ? 'User' : 'You'}: ${m.text}`).join('\n')}` : '',
      text
        ? "Respond to the user's latest message. Put any new facts about the situation in \"facts\". If it changes the idea, set changed to true and rewrite the version. If the user puts forward a different idea of their own, put it in \"newIdeas\" and do not rewrite this version into it. If the user states a new problem, put it in \"newProblems\". Your own questions and suggestions never go in either list."
        : 'Open the discussion: in one sentence say what you think is the weakest point of this version, then ask the 2–3 questions whose answers would most change whether it can be delivered. "changed" must be false and "facts" empty.',
      LANG,
    ].filter(Boolean).join('\n\n');
    const v = await ask('map', DISCUSS_VERSION_SYSTEM, user, 'devDiscuss', 0.5, 1500);
    const suggestions: { title: string; detail: string; kind: 'revision' | 'problem' | 'idea' }[] = [];
    if (text) {
      // Facts go to the whole network, so every other board sees them. Repeats are skipped.
      const known = repo.facts(b.networkId).map((f) => f.text);
      for (const f of (Array.isArray(v?.facts) ? v.facts : []).slice(0, 6)) {
        const t = String(f).trim().slice(0, 300);
        if (!t || known.some((k) => similar(k, t) >= 0.75)) continue;
        repo.addFact(b.networkId, null, t);
        known.push(t);
      }
      const title = tidy(v?.title, 140) || cur.title;
      const pitch = str(v?.pitch, 1200).replace(/^\s*(pitch|idea|revised|version)\s*:\s*/i, '');
      const differs = title.toLowerCase() !== cur.title.toLowerCase() || similar(pitch, cur.pitch) < (v?.changed === true ? 0.95 : 0.6);
      if (pitch && differs) suggestions.push({ title, detail: pitch, kind: 'revision' });
      // A new problem or a different idea the user raised (issue 18): offered, never added until accepted.
      // Each must quote the user: Gemma otherwise offers its own questions and ideas (measured 2026-11-30).
      const said = words(text);
      const quoted = (q: unknown) => { const w = [...words(String(q ?? ''))]; return w.length > 0 && w.filter((x) => said.has(x)).length / w.length >= 0.8; };
      const items = (x: unknown) => (Array.isArray(x) ? x : [])
        .filter((s: any) => quoted(s?.quote))
        .map((s: any) => ({ title: tidy(s?.title, 140), detail: str(s?.detail, 600) }))
        .filter((s) => s.title);
      const problems = repo.problems(b.networkId).map((p) => p.title);
      for (const p of items(v?.newProblems).slice(0, 2)) {
        if (!problems.some((t) => t.toLowerCase() === p.title.toLowerCase() || similar(t, p.title) >= 0.6)) suggestions.push({ ...p, kind: 'problem' });
      }
      const ideas = [...repo.solutions(b.networkId).map((x) => x.title), ...dev.versions(bid).map((x) => x.title)];
      for (const i of items(v?.newIdeas).slice(0, 2)) {
        // Not a new idea if it is this idea again (Gemma may put its own rewrite here too).
        if (similar(i.title + ' ' + i.detail, cur.title + ' ' + cur.pitch) >= 0.5) continue;
        if (!ideas.some((t) => t.toLowerCase() === i.title.toLowerCase())) suggestions.push({ ...i, kind: 'idea' });
      }
    }
    dev.addMessage(bid, 'ai', str(v?.reply, 1500) || 'Tell me more.', suggestions);
  }

  async function writePlan(bid: number) {
    const b = mustBoard(bid);
    const cur = best(bid);
    const v = await ask('ideate', PLAN_SYSTEM, [context(b), `The idea to plan:\n${versionText(cur)}`, PLAN_INSTRUCTIONS, LANG].join('\n\n'), 'plan', 0.4, 3500);
    const plan = cleanPlan(v);
    if (!plan.outcome && !plan.phases.length) throw new AppError(502, 'llm_failed', 'The model returned no plan');
    keepPlan(bid, plan, 'Gemma, on this computer');
    await checkPlan(bid);
  }

/**
   * Issue 43: a new plan never replaces an old one. It is kept as Plan vN (title editable) and becomes
   * the plan in use; the others stay, to compare and switch back to.
   */
  function keepPlan(bid: number, plan: NonNullable<Plan>, source: string, title = '') {
    const n = dev.planVersions(bid).length + 1;
    const pid = dev.addPlanVersion(bid, tidy(title, 60) ? `Plan v${n} · ${tidy(title, 60)}` : `Plan v${n}`, source, plan);
    dev.setPlan(bid, plan, 'draft', []);
    dev.setPlanId(bid, pid);
    return pid;
  }

  function cleanPlan(v: any): NonNullable<Plan> {
    const s = (x: unknown, n = 400) => String(x ?? '').replace(/\*\*/g, '').trim().slice(0, n);
    const arr = (x: unknown) => (Array.isArray(x) ? x : []);
    return {
      outcome: s(v?.outcome, 600),
      phases: arr(v?.phases).slice(0, 5).map((p: any) => ({ name: s(p?.name, 80) || 'Phase', when: s(p?.when, 60), steps: arr(p?.steps).slice(0, 8).map((x: any) => ({ what: s(x?.what), who: s(x?.who, 120), cost: s(x?.cost, 120) })).filter((x: any) => x.what) })),
      funding: s(v?.funding, 1200),
      risks: arr(v?.risks).slice(0, 8).map((r: any) => ({ risk: s(r?.risk), response: s(r?.response) })).filter((r: any) => r.risk),
      decisions: arr(v?.decisions).slice(0, 6).map((d: any) => ({ when: s(d?.when, 80), question: s(d?.question) })).filter((d: any) => d.question),
      firstMoves: arr(v?.firstMoves).map((x: unknown) => s(x)).filter(Boolean).slice(0, 5),
    };
  }

  /** The local model checks each step against the facts. Only steps that exist are kept. */
  async function checkPlan(bid: number) {
    const b = mustBoard(bid);
    if (!b.plan) throw new AppError(400, 'no_plan', 'Write the plan first');
    const steps = planSteps(b.plan);
    const facts = repo.facts(b.networkId);
    if (!facts.length || !steps.length) return dev.setConflicts(bid, []);
    const user = [
      `What the user has told us (first-hand facts and constraints):\n${h.fitFacts(facts, 30_000).kept.map((t) => `- ${t}`).join('\n')}`,
      `The plan's steps:\n${steps.map((s) => `${s.n}. ${s.what} (who: ${s.who || 'not said'})`).join('\n')}`,
      PLAN_CHECK_INSTRUCTIONS, LANG,
    ].join('\n\n');
    const v = await ask('judge', 'You are a careful reviewer who checks a plan against known facts. You flag only clear conflicts.', user, 'planCheck', 0.1, 1200);
    const conflicts = (Array.isArray(v?.conflicts) ? v.conflicts : [])
      .map((c: any) => ({ step: Number(c?.step), fact: str(c?.fact, 300), why: str(c?.why, 300) }))
      .filter((c: any) => Number.isInteger(c.step) && c.step >= 1 && c.step <= steps.length && c.why).slice(0, 12);
    dev.setConflicts(bid, conflicts);
  }

  // ---- anonymised hand-offs: no model calls; names are swapped by code from the list the user agreed

  /** Plain text of the network, for finding names and for paste-out prompts. Sources are left out: URLs give names away. */
  function plainContext(b: { networkId: number; solutionId: number }) {
    const n = h.must(b.networkId);
    const problems = repo.problems(b.networkId);
    const links = repo.links(b.networkId);
    const facts = repo.facts(b.networkId);
    const num = (id: number) => problems.findIndex((p) => p.id === id) + 1;
    const s = repo.getSolution(b.solutionId)!;
    const info = s.briefId != null ? h.briefInfo(b.networkId, s.briefId) : null;
    return [
      n.context ? `THE SITUATION\n${n.context}` : '',
      `THE PROBLEMS\n${problems.map((p, i) => `${i + 1}. ${p.title}${p.detail ? `: ${p.detail}` : ''}`).join('\n')}`,
      links.length ? `HOW THEY DRIVE EACH OTHER\n${links.map((l) => `- ${num(l.from)} drives ${num(l.to)}${l.why ? `: ${l.why}` : ''}`).join('\n')}` : '',
      facts.length ? `WHAT WE KNOW (treat as fact; these override any assumption)\n${facts.map((f) => `- ${f.problemId ? `(problem ${num(f.problemId)}) ` : ''}${f.text}`).join('\n')}` : '',
      info ? `THE BRIEF\n${info.text.replace(/^The brief[^\n]*\n/, '')}` : '',
      s.eases.length ? `THE PROBLEMS THIS IDEA WAS CHOSEN TO EASE\n${s.eases.map((pid) => `${num(pid)}. ${problems.find((p) => p.id === pid)?.title}`).join('\n')}` : '',
      piecesText(b) ? `SUPPORTING PIECES THAT GO WITH THE IDEA (part of the package; every version must fit with them)\n${piecesText(b)}` : '',
    ].filter(Boolean).join('\n\n');
  }

  function allText(nid: number) {
    const n = h.must(nid);
    const bits = [n.title, n.context, ...repo.problems(nid).flatMap((p) => [p.title, p.detail]), ...repo.facts(nid).map((f) => f.text),
      ...repo.briefs(nid).flatMap((b) => [b.challenge, ...b.constraints, ...b.criteria, ...b.openings])];
    for (const b of dev.boards(nid)) {
      const s = repo.getSolution(b.solutionId);
      if (s) bits.push(s.title, s.pitch);
      for (const x of repo.solutions(nid)) if (x.pieceOf === b.solutionId && !x.aside) bits.push(x.title, x.pitch);
      for (const v of dev.versions(b.id)) bits.push(v.title, v.pitch);
      if (b.plan) bits.push(planToText(b.plan));
    }
    return bits.filter(Boolean).join('\n');
  }

  /** The local model proposes names to hide. Nothing is saved: the user reviews them. Names not in the text are dropped. */
  async function findNames(nid: number) {
    const text = allText(nid).slice(0, 40_000);
    const v = await ask('map', 'You are a careful privacy reviewer. You find every name that could identify a project or the people in it.', `${text}\n\n${NAMES_INSTRUCTIONS}`, 'names', 0.1, 2500);
    const have = new Set(dev.terms(nid).map((t) => t.term.toLowerCase()));
    const lower = text.toLowerCase();
    const seen = new Set<string>();
    const found = (Array.isArray(v?.names) ? v.names : [])
      .map((x: any) => ({ term: tidy(x?.term, 100), kind: String(x?.kind ?? 'other'), sameAs: tidy(x?.sameAs, 100) }))
      .filter((x: any) => x.term.length >= 2 && lower.includes(x.term.toLowerCase()) && !have.has(x.term.toLowerCase()) && !seen.has(x.term.toLowerCase()) && seen.add(x.term.toLowerCase()))
      .slice(0, 80);
    const all = linkShortForms([...dev.terms(nid), ...found.map((f: any) => ({ ...f, label: '', on: true }))]);
    return { found: labelTerms(all).slice(dev.terms(nid).length) };
  }

  function terms(nid: number) { return dev.terms(nid); }

  function prompts(bid: number, b: any) {
    const board = mustBoard(bid);
    const tlist = labelTerms(dev.terms(board.networkId));
    const blur = { money: b?.money === true, dates: b?.dates === true };
    const anon = (t: string) => anonymise(t, tlist, blur);
    const intro = 'I would like your help with an idea. Names have been replaced with labels such as "Organisation A" or "Place 1". Keep using the labels exactly as written, and do not guess who they are.';
    if (b?.kind === 'plan') {
      const cur = best(bid);
      return {
        terms: tlist.filter((t) => t.on),
        prompt: anon([intro, plainContext(board), `THE IDEA TO PLAN\n${versionText(cur)}`, `HOW TO WORK\n${PLAN_INSTRUCTIONS}`,
          'WHEN WE ARE DONE, finish with this block exactly, one item per line, so I can paste it back into Problem to Plan:', PLAN_RESULTS_FORMAT].join('\n\n')),
      };
    }
    const x = dev.getVersion(Number(b?.x)), y = dev.getVersion(Number(b?.y));
    if (!x || !y || x.boardId !== bid || y.boardId !== bid) throw new AppError(400, 'bad_pair', 'Pick two versions on this board');
    return {
      terms: tlist.filter((t) => t.on),
      prompt: anon([intro, plainContext(board), `VERSION A\n${versionText(x)}`, `VERSION B\n${versionText(y)}`, `HOW TO JUDGE\n${COMPARE_INSTRUCTIONS}`,
        'Finish with this block exactly, so I can paste it back into Problem to Plan:', COMPARE_RESULTS_FORMAT].join('\n\n')),
    };
  }

  return {
    boards, absorb, honed, mergeOrphans, liveBoard,
    async create(nid: number, b: any) {
      h.must(nid);
      const s = repo.getSolution(Number(b?.solutionId));
      if (!s || s.networkId !== nid) throw new AppError(404, 'not_found', 'Idea not found');
      const board = await boardOf(nid, s.id);
      return { ...h.state(nid), board };
    },
    async remove(bid: number) {
      const b = mustBoard(bid);
      dev.deleteBoard(bid);
      return h.state(b.networkId);
    },
    async dials(bid: number) { const b = mustBoard(bid); await suggestDials(bid); return h.state(b.networkId); },
    async variants(bid: number, b: any) {
      const board = mustBoard(bid);
      const r = await variants(bid, typeof b?.dial === 'string' ? b.dial : undefined);
      return { ...h.state(board.networkId), round: { dial: r.dial.label, added: r.ids.length } };
    },
    async addVersion(bid: number, b: any) {
      const board = mustBoard(bid);
      const title = tidy(b?.title, 140), pitch = str(b?.pitch, 1200);
      if (!title || !pitch) throw new AppError(400, 'empty', 'Write the version');
      const parent = best(bid);
      const vid = dev.addVersion(bid, { title, pitch, dial: b?.dial === 'discussion' ? 'discussion' : 'yours', change: str(b?.change, 300), parentId: parent.id });
      if (b?.dial === 'discussion') dev.clearRevisions(bid);
      if (b?.compare !== false) await challenge(bid, vid);
      return { ...h.state(board.networkId), selected: vid };
    },
    async compare(bid: number, b: any) {
      const board = mustBoard(bid);
      await compare(bid, Number(b?.x), Number(b?.y));
      return h.state(board.networkId);
    },
    choose(bid: number, b: any) {
      const board = mustBoard(bid);
      const vid = b?.versionId == null ? null : Number(b.versionId);
      if (vid != null && dev.getVersion(vid)?.boardId !== bid) throw new AppError(400, 'bad_version', 'Not a version on this board');
      dev.setChosen(bid, vid);
      return h.state(board.networkId);
    },
    setAside(vid: number, b: any) {
      const v = dev.getVersion(vid);
      if (!v) throw new AppError(404, 'not_found', 'Version not found');
      const board = mustBoard(v.boardId);
      if (v.dial === 'original') throw new AppError(400, 'original', 'The original stays on the board');
      dev.setVersionAside(vid, b?.aside !== false);
      if (board.chosenId === vid) dev.setChosen(board.id, null);
      return h.state(board.networkId);
    },
    /**
     * Accept or ignore a new problem or idea offered in the discussion. A problem goes onto the map;
     * an idea goes into ② Ideas under the board idea's brief and the network jury judges it at once.
     */
    async suggestion(bid: number, b: any) {
      const board = mustBoard(bid);
      const kind = b?.kind === 'problem' ? 'problem' : b?.kind === 'idea' ? 'idea' : '';
      const title = tidy(b?.title, 140);
      if (!kind || !title) throw new AppError(400, 'bad_suggestion', 'Nothing to add');
      const same = (x: any) => x.kind === kind && String(x.title).toLowerCase() === title.toLowerCase();
      let selected: number | undefined;
      if (b?.accept !== false) {
        const detail = str(b?.detail, 800);
        if (kind === 'problem') repo.addProblem(board.networkId, title, detail.slice(0, 400));
        else {
          const sol = repo.getSolution(board.solutionId);
          selected = repo.addSolution({ networkId: board.networkId, title, pitch: detail, kind: 'yours', briefId: sol?.briefId ?? null });
        }
      }
      dev.dropSuggestions(bid, same);
      if (selected != null) { await h.judge(selected); await boardOf(board.networkId, selected); }
      return { ...h.state(board.networkId), added: selected };
    },
    /** Issue 34: the user's thought, worked into this idea as a new version and compared with the best. */
    async thought(bid: number, b: any) {
      const board = mustBoard(bid);
      const text = str(b?.text, 2000);
      if (!text) throw new AppError(400, 'empty', 'Write your thought first');
      const vid = await workIn(bid, text);
      return { ...h.state(board.networkId), selected: vid };
    },
    /**
     * Issue 34: a new idea in ② Ideas from this board: the user's own thought (given a title, in their
     * words) or one of the board's versions spun off (branched from the board's idea).
     */
    async idea(bid: number, b: any) {
      const board = mustBoard(bid);
      let added: number;
      if (b?.versionId != null) {
        const v = dev.getVersion(Number(b.versionId));
        if (!v || v.boardId !== bid) throw new AppError(400, 'bad_version', 'Not a version on this board');
        added = await newIdea(board, { title: v.title, pitch: v.pitch, kind: 'ideate', parents: [board.solutionId] });
      } else {
        const text = str(b?.text, 2000);
        if (!text) throw new AppError(400, 'empty', 'Write your idea first');
        let title = tidy(b?.title, 140), pitch = text;
        if (!title) {
          const sol = repo.getSolution(board.solutionId);
          const v = await ask('ideate', DEVELOP_SYSTEM, [`The idea being worked on:\n${sol?.title}: ${sol?.pitch}`, `The user's new idea:\n${text}`, NEW_IDEA_INSTRUCTIONS, LANG].join('\n\n'), 'newIdea', 0.2, 600);
          title = tidy(v?.title, 140) || clip(text, 60);
          pitch = str(v?.pitch, 1200) || text;
        }
        added = await newIdea(board, { title, pitch, kind: 'yours' });
      }
      return { ...h.state(board.networkId), added };
    },
    async discuss(bid: number, b: any) {
      const board = mustBoard(bid);
      await discuss(bid, str(b?.text, 4000));
      return h.state(board.networkId);
    },
    /** The best version goes back to the network as the idea's new version, and the network jury judges it again. */
    async sendBack(bid: number) {
      const board = mustBoard(bid);
      const cur = best(bid);
      // Issue 37: a name the user gave the idea stays; only the pitch is updated.
      const s = repo.getSolution(board.solutionId);
      repo.updateSolution(board.solutionId, s?.named ? s.title : cur.title, cur.pitch);
      await h.judge(board.solutionId);
      dev.setSent(bid, cur.id);
      return h.state(board.networkId);
    },
    async writePlan(bid: number) { const b = mustBoard(bid); await writePlan(bid); return h.state(b.networkId); },
    async checkPlan(bid: number) { const b = mustBoard(bid); await checkPlan(bid); return h.state(b.networkId); },
    savePlan(bid: number, b: any) {
      const board = mustBoard(bid);
      const plan = parsePlan(str(b?.text, 20_000));
      if (!plan) throw new AppError(400, 'no_plan', 'No plan found: it must start with PLAN and use lines such as OUTCOME:, PHASE: and STEP:');
      // Issue 43: edits change the version in use, not the others.
      const cur = board.planId != null ? dev.getPlanVersion(board.planId) : undefined;
      if (cur && cur.boardId === bid) { dev.setPlan(bid, cleanPlan(plan), 'draft', []); dev.updatePlanVersion(cur.id, cleanPlan(plan)); }
      else keepPlan(bid, cleanPlan(plan), 'typed in');
      return h.state(board.networkId);
    },
/** Issue 43: make another plan version the one in use. Nothing is lost; it goes back to draft. */
    usePlan(bid: number, b: any) {
      const board = mustBoard(bid);
      const v = dev.getPlanVersion(Number(b?.planId));
      if (!v || v.boardId !== bid) throw new AppError(400, 'bad_plan', 'Not a plan on this board');
      dev.setPlan(bid, v.plan, 'draft', v.conflicts);
      dev.setPlanId(bid, v.id);
      return h.state(board.networkId);
    },
    renamePlan(pid: number, b: any) {
      const v = dev.getPlanVersion(pid);
      if (!v) throw new AppError(404, 'not_found', 'Plan not found');
      const title = tidy(String(b?.title ?? '').replace(/\s+/g, ' '), 80);
      if (!title) throw new AppError(400, 'empty', 'Give the plan a name');
      dev.renamePlanVersion(pid, title);
      return h.state(mustBoard(v.boardId).networkId);
    },
    agreePlan(bid: number, b: any) {
      const board = mustBoard(bid);
      if (!board.plan) throw new AppError(400, 'no_plan', 'Write the plan first');
      dev.setPlanStatus(bid, b?.agreed === false ? 'draft' : 'agreed');
      return h.state(board.networkId);
    },

    // ---- judge or plan elsewhere
    terms,
    findNames,
    saveTerms(nid: number, b: any) {
      h.must(nid);
      const seen = new Set<string>();
      const list = (Array.isArray(b?.terms) ? b.terms : [])
        .map((t: any) => ({ term: tidy(t?.term, 100), kind: String(t?.kind ?? 'other'), label: tidy(t?.label, 40), on: t?.on !== false, sameAs: tidy(t?.sameAs, 100) }))
        .filter((t: any) => t.term.length >= 2 && !seen.has(t.term.toLowerCase()) && seen.add(t.term.toLowerCase()))
        .slice(0, 300);
      dev.saveTerms(nid, labelTerms(list));
      return { terms: dev.terms(nid) };
    },
    prompts,
    /** Results pasted back from another AI: names are put back, then read. One order only, so it is taken as given. */
    readCompare(bid: number, b: any) {
      const board = mustBoard(bid);
      const x = dev.getVersion(Number(b?.x)), y = dev.getVersion(Number(b?.y));
      if (!x || !y || x.boardId !== bid || y.boardId !== bid) throw new AppError(400, 'bad_pair', 'Pick two versions on this board');
      const r = parseCompareResults(unmask(str(b?.text, 30_000), dev.terms(board.networkId)));
      if (!r) throw new AppError(400, 'no_results', 'No RESULTS block found. Paste the whole answer, including the lines from RESULTS to END RESULTS.');
      const s = single(r);
      dev.addCompare(bid, { xId: x.id, yId: y.id, delivery: s.delivery, gap: s.gap, focus: s.focus, overall: s.overall, reason: clip(r.reason, 1200), breaksX: r.breaksA.slice(0, 300), breaksY: r.breaksB.slice(0, 300), source: 'elsewhere' });
      return h.state(board.networkId);
    },
    async readPlan(bid: number, b: any) {
      const board = mustBoard(bid);
      const plan = parsePlan(unmask(str(b?.text, 30_000), dev.terms(board.networkId)));
      if (!plan) throw new AppError(400, 'no_plan', 'No PLAN block found. Paste the whole answer, including the lines from PLAN to END PLAN.');
      keepPlan(bid, cleanPlan(plan), 'pasted back from another AI', str(b?.title, 80));
      // Issue 42: checked against the facts like a plan written here. A failed check keeps the plan; the button retries.
      let checked = true;
      try { await checkPlan(bid); } catch { checked = false; }
      return { ...h.state(board.networkId), checked };
    },
    planMarkdown(bid: number) {
      const b = mustBoard(bid);
      const cur = best(bid);
      return planMarkdown(cur.title, b.plan, b.conflicts) || `## Delivery plan: ${cur.title}\n\nNo plan written yet.\n`;
    },
    /** Agreed plans, for the hand-over summary. */
    plansMarkdown(nid: number) {
      return dev.boards(nid).filter((b) => b.plan && b.planStatus === 'agreed').map((b) => {
        const vs = dev.versions(b.id);
        const v = vs.find((x) => x.id === bestVersion(vs, dev.compares(b.id), b.chosenId));
        return planMarkdown(v?.title ?? 'idea', b.plan, b.conflicts);
      }).join('\n');
    },
  };
}
export type Develop = ReturnType<typeof createDevelop>;

/** Routes under /api/dev. Returns undefined when nothing matches. */
export function developRoute(d: Develop, method: string, path: string, body: any): Promise<unknown> | unknown | undefined {
  const m = (re: RegExp) => path.match(re);
  let p: RegExpMatchArray | null;
  if ((p = m(/^\/api\/networks\/(\d+)\/develop$/)) && method === 'POST') return d.create(+p[1], body);
  if ((p = m(/^\/api\/networks\/(\d+)\/terms$/))) {
    if (method === 'GET') return { terms: d.terms(+p[1]) };
    if (method === 'PUT') return d.saveTerms(+p[1], body);
  }
  if ((p = m(/^\/api\/networks\/(\d+)\/terms\/find$/)) && method === 'POST') return d.findNames(+p[1]);
  if ((p = m(/^\/api\/dev\/(\d+)$/)) && method === 'DELETE') return d.remove(+p[1]);
  if ((p = m(/^\/api\/dev\/versions\/(\d+)\/aside$/)) && method === 'POST') return d.setAside(+p[1], body);
  if ((p = m(/^\/api\/dev\/plans\/(\d+)$/)) && method === 'PATCH') return d.renamePlan(+p[1], body); // issue 43
  if ((p = m(/^\/api\/dev\/(\d+)\/(dials|variants|versions|compare|choose|discuss|thought|idea|suggestion|send|plan|plan\/check|plan\/save|plan\/agree|plan\/use|prompt|results|plan\/results)$/)) && method === 'POST') {
    const id = +p[1];
    switch (p[2]) {
      case 'dials': return d.dials(id);
      case 'variants': return d.variants(id, body);
      case 'versions': return d.addVersion(id, body);
      case 'compare': return d.compare(id, body);
      case 'choose': return d.choose(id, body);
      case 'discuss': return d.discuss(id, body);
      case 'thought': return d.thought(id, body);
      case 'idea': return d.idea(id, body);
      case 'suggestion': return d.suggestion(id, body);
      case 'send': return d.sendBack(id);
      case 'plan': return d.writePlan(id);
      case 'plan/check': return d.checkPlan(id);
      case 'plan/save': return d.savePlan(id, body);
      case 'plan/agree': return d.agreePlan(id, body);
      case 'plan/use': return d.usePlan(id, body);
      case 'prompt': return d.prompts(id, body);
      case 'results': return d.readCompare(id, body);
      case 'plan/results': return d.readPlan(id, body);
    }
  }
  return undefined;
}
