// Problem networks: a set of interrelated problems, the links between them,
// and solutions aimed at the network as a whole. Kept in its own database file
// so the idea boards are untouched.
//
// Flow: notes → problems (AI) → links "A drives B" (AI, editable) → root causes
// and loops (code, network.js) → solutions aimed at root causes → a jury that
// scores quality AND says which problems a solution really eases → reach and
// leverage computed in code → an autopilot that crosses solutions covering
// different parts of the network.

import { DatabaseSync } from 'node:sqlite';
import { clampScore } from '../public/js/score.js';
import { analyze, bottleneckCandidates, droppedProblems, leverage, nextBriefMove, nextNetworkMove, quality, reachOf } from '../public/js/network.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { parseModel, ProviderError, PROVIDERS, type ChatFn } from './providers.ts';
import { AppError } from './engine.ts';
import { clip, createDevelop, developRepo, developRoute, migrateDevelop } from './develop.ts';
import { MOVES } from './principles.ts';
import { checkSources, createQueue, geminiSearch, ResearchError, researchSkill } from './research.ts';
import { documentPrompt, parseResults, planningPrompt, projectSummary, researchPrompt, summaryTitle, type BoardIdea } from './handoff.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS networks (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT '',
  steps INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS problems (
  id INTEGER PRIMARY KEY,
  network_id INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS links (
  network_id INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
  from_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
  to_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
  why TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'ai' CHECK (source IN ('ai', 'you')),
  PRIMARY KEY (from_id, to_id)
);
CREATE TABLE IF NOT EXISTS solutions (
  id INTEGER PRIMARY KEY,
  network_id INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  pitch TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('ideate', 'cross', 'yours')),
  target_id INTEGER,
  parents TEXT NOT NULL DEFAULT '[]',
  claimed TEXT NOT NULL DEFAULT '[]',
  eases TEXT NOT NULL DEFAULT '[]',
  originality INTEGER,
  feasibility INTEGER,
  impact INTEGER,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- What we know: constraints and facts, from you (in discussion) or written by hand.
-- problem_id NULL = about the whole network.
CREATE TABLE IF NOT EXISTS facts (
  id INTEGER PRIMARY KEY,
  network_id INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
  problem_id INTEGER REFERENCES problems(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Discussion threads: per problem, or about the whole network (problem_id NULL).
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  network_id INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
  problem_id INTEGER REFERENCES problems(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('you', 'ai')),
  text TEXT NOT NULL,
  suggestions TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

/** Columns and tables added after the first release. */
function migrate(db: DatabaseSync) {
  const has = (table: string, col: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as any[]).some((c) => c.name === col);
  if (!has('problems', 'x')) db.exec('ALTER TABLE problems ADD COLUMN x REAL; ALTER TABLE problems ADD COLUMN y REAL;');
  if (!has('networks', 'board_id')) db.exec('ALTER TABLE networks ADD COLUMN board_id INTEGER;');
  // The newest fact id when the map was last checked (link review); facts after it prompt a re-check.
  if (!has('networks', 'mapped_fact_id')) db.exec('ALTER TABLE networks ADD COLUMN mapped_fact_id INTEGER NOT NULL DEFAULT 0;');
  // Ready: the user has ticked the problem as defined and ready for ideas.
  if (!has('problems', 'ready')) db.exec('ALTER TABLE problems ADD COLUMN ready INTEGER NOT NULL DEFAULT 0;');
  // Issue 3: the statement before Discuss last rewrote it, so a bad rewrite can be undone.
  if (!has('problems', 'prev_detail')) db.exec("ALTER TABLE problems ADD COLUMN prev_detail TEXT NOT NULL DEFAULT '';");
  // Issue 40: "Not solving this": out of scope on purpose, with the reason (null = in scope).
  if (!has('problems', 'out_of_scope')) db.exec('ALTER TABLE problems ADD COLUMN out_of_scope TEXT;');
  // Issue 24: judge out-of-date ideas in the background while the local model is free (on unless paused).
  if (!has('networks', 'bg_judge')) db.exec('ALTER TABLE networks ADD COLUMN bg_judge INTEGER NOT NULL DEFAULT 1;');
  // Confirmed: the user drew the link, or accepted it in a link review.
  if (!has('links', 'confirmed')) db.exec('ALTER TABLE links ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0;');
  // The brief an idea was written for (null: written before briefs, or a cross between briefs).
  if (!has('solutions', 'brief_id')) db.exec('ALTER TABLE solutions ADD COLUMN brief_id INTEGER;');
  // Groups of related problems. Labels only: a problem can be in several, and they never limit ideas.
  db.exec(`CREATE TABLE IF NOT EXISTS groups (
    id INTEGER PRIMARY KEY,
    network_id INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    why TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'theme',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS group_members (
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
    PRIMARY KEY (group_id, problem_id)
  );`);
  // Challenge briefs: the transition from a defined problem (or group) to ideas.
  db.exec(`CREATE TABLE IF NOT EXISTS briefs (
    id INTEGER PRIMARY KEY,
    network_id INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
    problem_id INTEGER UNIQUE REFERENCES problems(id) ON DELETE CASCADE,
    group_id INTEGER UNIQUE REFERENCES groups(id) ON DELETE CASCADE,
    challenge TEXT NOT NULL DEFAULT '',
    constraints TEXT NOT NULL DEFAULT '[]',
    criteria TEXT NOT NULL DEFAULT '[]',
    openings TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'agreed')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  // The bottleneck (issue 19): the problem, chosen from the map's root causes and key links, that limits the rest of the brief.
  if (!has('briefs', 'bottleneck')) db.exec("ALTER TABLE briefs ADD COLUMN bottleneck_id INTEGER REFERENCES problems(id) ON DELETE SET NULL; ALTER TABLE briefs ADD COLUMN bottleneck TEXT NOT NULL DEFAULT '';");
  // Where a fact came from: blank = you said it; otherwise a research source.
  if (!has('facts', 'source')) db.exec("ALTER TABLE facts ADD COLUMN source TEXT NOT NULL DEFAULT ''; ALTER TABLE facts ADD COLUMN confidence TEXT NOT NULL DEFAULT ''; ALTER TABLE facts ADD COLUMN question_id INTEGER;");
  // Background documents (a PDF read in Gemini, or text pasted in): their facts are kept, not their text.
  db.exec(`CREATE TABLE IF NOT EXISTS documents (
    id INTEGER PRIMARY KEY,
    network_id INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    about TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'gemini' CHECK (kind IN ('gemini', 'pasted')),
    status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read')),
    summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  if (!has('facts', 'document_id')) db.exec('ALTER TABLE facts ADD COLUMN document_id INTEGER;');
  // A discussion about one idea (problem_id is then NULL).
  if (!has('messages', 'solution_id')) db.exec('ALTER TABLE messages ADD COLUMN solution_id INTEGER REFERENCES solutions(id) ON DELETE CASCADE;');
  // Set aside: hidden from the lists, the map and evolve, but kept (and brought back on request).
  // Combined: written by combining several ideas into one (kind stays 'cross' for the CHECK).
  if (!has('solutions', 'aside')) db.exec('ALTER TABLE solutions ADD COLUMN aside INTEGER NOT NULL DEFAULT 0; ALTER TABLE solutions ADD COLUMN combined INTEGER NOT NULL DEFAULT 0;');
  // Core: one of the few distinct strategies written for a brief when it is agreed.
  if (!has('solutions', 'core')) db.exec('ALTER TABLE solutions ADD COLUMN core INTEGER NOT NULL DEFAULT 0;');
  // Ideas in other briefs that work the same way (found by checkOverlaps), and why.
  if (!has('solutions', 'overlaps')) db.exec("ALTER TABLE solutions ADD COLUMN overlaps TEXT NOT NULL DEFAULT '[]'; ALTER TABLE solutions ADD COLUMN overlap_why TEXT NOT NULL DEFAULT '';");
  // The newest fact the jury had when it last judged the idea: later facts make the judgement out of date.
  // Ideas judged before this column existed count as having seen every fact there was.
  if (!has('solutions', 'facts_seen')) db.exec('ALTER TABLE solutions ADD COLUMN facts_seen INTEGER NOT NULL DEFAULT 0; UPDATE solutions SET facts_seen = COALESCE((SELECT MAX(f.id) FROM facts f WHERE f.network_id = solutions.network_id), 0) WHERE originality IS NOT NULL;');
  // Issue 26: the themes ideas are sorted into, each idea's role in a package, the user's pick and
  // shortlist order, and the main idea a supporting piece goes with.
  db.exec(`CREATE TABLE IF NOT EXISTS themes (
    id INTEGER PRIMARY KEY,
    network_id INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    approach TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0
  );`);
  if (!has('solutions', 'theme_id')) db.exec("ALTER TABLE solutions ADD COLUMN theme_id INTEGER REFERENCES themes(id) ON DELETE SET NULL; ALTER TABLE solutions ADD COLUMN role TEXT NOT NULL DEFAULT ''; ALTER TABLE solutions ADD COLUMN pick TEXT NOT NULL DEFAULT ''; ALTER TABLE solutions ADD COLUMN rank INTEGER NOT NULL DEFAULT 0; ALTER TABLE solutions ADD COLUMN piece_of INTEGER REFERENCES solutions(id) ON DELETE SET NULL;");
  // Issue 37: a name the user gave; sending a board's best version back keeps it.
  if (!has('solutions', 'named')) db.exec('ALTER TABLE solutions ADD COLUMN named INTEGER NOT NULL DEFAULT 0');
  // Questions that need research or data analysis outside the app (Gemini, Sheets).
  db.exec(`CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY,
    network_id INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
    problem_id INTEGER REFERENCES problems(id) ON DELETE SET NULL,
    text TEXT NOT NULL,
    why TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'research' CHECK (kind IN ('research', 'data')),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'researching', 'answered')),
    answer TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  // Issue 20, "Research now": Gemini's run in the background. auto_status is '' | queued | running | done | failed;
  // auto_result is the review (JSON) waiting to be kept or discarded.
  if (!has('questions', 'auto_status')) db.exec("ALTER TABLE questions ADD COLUMN auto_status TEXT NOT NULL DEFAULT ''; ALTER TABLE questions ADD COLUMN auto_error TEXT NOT NULL DEFAULT ''; ALTER TABLE questions ADD COLUMN auto_result TEXT;");
  // A run cut off by a restart is not coming back.
  db.exec("UPDATE questions SET auto_status = 'failed', auto_error = 'Stopped when the app restarted. Press “Research now” again.' WHERE auto_status IN ('queued', 'running')");
}

export type Problem = { id: number; networkId: number; title: string; detail: string; x: number | null; y: number | null; ready: boolean; prevDetail: string; outOfScope?: string | null };
export type Fact = { id: number; problemId: number | null; text: string; source: string; confidence: string; questionId: number | null; documentId: number | null };
export type Group = { id: number; name: string; why: string; kind: string; members: number[] };
export type Brief = { id: number; problemId: number | null; groupId: number | null; challenge: string; constraints: string[]; criteria: string[]; openings: string[]; status: 'draft' | 'agreed'; bottleneckId: number | null; bottleneck: string };
export type Doc = { id: number; title: string; about: string; kind: 'gemini' | 'pasted'; status: 'unread' | 'read'; summary: string };
export type Question = {
  id: number; problemId: number | null; text: string; why: string; kind: 'research' | 'data'; status: 'open' | 'researching' | 'answered'; answer: string;
  /** "Research now" (issue 20): '' | queued | running | done | failed, the plain-words error, and the review waiting. */
  autoStatus: string; autoError: string; autoResult: any;
};
const questionRow = (r: any) => ({
  id: r.id, problemId: r.problem_id, text: r.text, why: r.why, kind: r.kind, status: r.status, answer: r.answer,
  autoStatus: r.auto_status ?? '', autoError: r.auto_error ?? '', autoResult: r.auto_result ? JSON.parse(r.auto_result) : null,
});
export type Message = { id: number; problemId: number | null; solutionId: number | null; role: 'you' | 'ai'; text: string; suggestions: { title: string; detail: string; kind?: 'revision' }[]; createdAt: string };
export type Link = { from: number; to: number; why: string; source: 'ai' | 'you'; confirmed: boolean };
export type Solution = {
  id: number; networkId: number; title: string; pitch: string; kind: string; targetId: number | null; briefId: number | null;
  parents: number[]; claimed: number[]; eases: number[]; aside: boolean; combined: boolean; core: boolean; overlaps: number[]; overlapWhy: string; factsSeen: number;
  themeId: number | null; role: string; pick: string; rank: number; pieceOf: number | null; named?: boolean;
  originality: number | null; feasibility: number | null; impact: number | null; reason: string | null;
};

const ints = (x: unknown): number[] => (Array.isArray(x) ? x.map(Number).filter(Number.isInteger) : []);
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
/** A problem statement the user has accepted or sent: never cut in normal use, only stopped from being absurd (issue 48). */
const STATEMENT_MAX = 8000;
/** Shorten the AI's text without stopping mid-sentence: end on a full sentence, or failing that a whole word and "…" (issue 48). */
export function shorten(v: unknown, max: number) {
  const s = String(v ?? '').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const ends = [...cut.matchAll(/[.!?]["'”’)]*(?=\s)/g)];
  const end = ends.length ? ends.at(-1)!.index + ends.at(-1)![0].length : 0;
  if (end >= max / 2) return cut.slice(0, end);
  const room = cut.slice(0, max - 1);
  const space = room.lastIndexOf(' ');
  return `${(space > 0 ? room.slice(0, space) : room).trimEnd()}…`;
}

export function openNetworkDb(file: string) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrate(db);
  migrateDevelop(db);

  const problem = (r: any): Problem => ({ id: r.id, networkId: r.network_id, title: r.title, detail: r.detail, x: r.x ?? null, y: r.y ?? null, ready: !!r.ready, prevDetail: r.prev_detail ?? '', outOfScope: r.out_of_scope ?? null });
  const solution = (r: any): Solution => ({
    id: r.id, networkId: r.network_id, title: r.title, pitch: r.pitch, kind: r.kind, targetId: r.target_id, briefId: r.brief_id ?? null,
    parents: JSON.parse(r.parents), claimed: JSON.parse(r.claimed), eases: JSON.parse(r.eases), aside: !!r.aside, combined: !!r.combined, core: !!r.core, overlaps: JSON.parse(r.overlaps ?? '[]'), overlapWhy: r.overlap_why ?? '', factsSeen: r.facts_seen ?? 0,
    themeId: r.theme_id ?? null, role: r.role ?? '', pick: r.pick ?? '', rank: r.rank ?? 0, pieceOf: r.piece_of ?? null, named: !!r.named,
    originality: r.originality, feasibility: r.feasibility, impact: r.impact, reason: r.reason,
  });

  return {
    dev: developRepo(db),
    listNetworks: () =>
      db.prepare(`SELECT n.id, n.title, n.context, n.created_at AS createdAt,
        (SELECT COUNT(*) FROM problems p WHERE p.network_id = n.id) AS problemCount,
        (SELECT COUNT(*) FROM solutions s WHERE s.network_id = n.id) AS solutionCount
        FROM networks n ORDER BY n.id DESC`).all() as any[],
    getNetwork: (id: number) => db.prepare('SELECT id, title, context, steps, board_id AS boardId, mapped_fact_id AS mappedFactId, bg_judge AS bgJudge FROM networks WHERE id = ?').get(id) as any,
    setBgJudge: (id: number, on: boolean) => db.prepare('UPDATE networks SET bg_judge = ? WHERE id = ?').run(on ? 1 : 0, id),
    markMapped: (id: number) => db.prepare('UPDATE networks SET mapped_fact_id = (SELECT COALESCE(MAX(id), 0) FROM facts WHERE network_id = ?) WHERE id = ?').run(id, id),
    setBoard: (id: number, boardId: number) => db.prepare('UPDATE networks SET board_id = ? WHERE id = ?').run(boardId, id),
    createNetwork: (title: string, context: string) =>
      Number(db.prepare('INSERT INTO networks (title, context) VALUES (?, ?)').run(title, context).lastInsertRowid),
    updateNetwork: (id: number, p: { title?: string; context?: string }) => {
      if (p.title) db.prepare('UPDATE networks SET title = ? WHERE id = ?').run(p.title, id);
      if (p.context != null) db.prepare('UPDATE networks SET context = ? WHERE id = ?').run(p.context, id);
    },
    bumpSteps: (id: number) => (db.prepare('UPDATE networks SET steps = steps + 1 WHERE id = ? RETURNING steps').get(id) as any).steps - 1,
    deleteNetwork: (id: number) => db.prepare('DELETE FROM networks WHERE id = ?').run(id).changes > 0,

    problems: (nid: number): Problem[] => (db.prepare('SELECT * FROM problems WHERE network_id = ? ORDER BY id').all(nid) as any[]).map(problem),
    getProblem: (id: number) => {
      const r = db.prepare('SELECT * FROM problems WHERE id = ?').get(id);
      return r ? problem(r) : undefined;
    },
    setPositions: (nid: number, ps: { id: number; x: number; y: number }[]) => {
      const up = db.prepare('UPDATE problems SET x = ?, y = ? WHERE id = ? AND network_id = ?');
      for (const p of ps) up.run(p.x, p.y, p.id, nid);
    },

    facts: (nid: number): Fact[] =>
      (db.prepare('SELECT * FROM facts WHERE network_id = ? ORDER BY id').all(nid) as any[]).map((r) => ({
        id: r.id, problemId: r.problem_id, text: r.text, source: r.source ?? '', confidence: r.confidence ?? '', questionId: r.question_id ?? null, documentId: r.document_id ?? null,
      })),
    addFact: (nid: number, problemId: number | null, text: string, extra: { source?: string; confidence?: string; questionId?: number | null; documentId?: number | null } = {}) =>
      db.prepare('INSERT INTO facts (network_id, problem_id, text, source, confidence, question_id, document_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(nid, problemId, text, extra.source ?? '', extra.confidence ?? '', extra.questionId ?? null, extra.documentId ?? null),

    documents: (nid: number): Doc[] =>
      (db.prepare('SELECT * FROM documents WHERE network_id = ? ORDER BY id').all(nid) as any[]).map((r) => ({
        id: r.id, title: r.title, about: r.about, kind: r.kind, status: r.status, summary: r.summary,
      })),
    getDocument: (id: number) => {
      const r = db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as any;
      return r ? { id: r.id, networkId: r.network_id as number, title: r.title, about: r.about, kind: r.kind, status: r.status, summary: r.summary } as Doc & { networkId: number } : undefined;
    },
    addDocument: (nid: number, d: { title: string; about: string; kind: 'gemini' | 'pasted' }) =>
      Number(db.prepare('INSERT INTO documents (network_id, title, about, kind) VALUES (?, ?, ?, ?)').run(nid, d.title, d.about, d.kind).lastInsertRowid),
    markDocumentRead: (id: number, summary: string) => db.prepare("UPDATE documents SET status = 'read', summary = ? WHERE id = ?").run(summary, id),
    deleteDocument: (id: number) => db.prepare('DELETE FROM documents WHERE id = ?').run(id),

    questions: (nid: number): Question[] =>
      (db.prepare('SELECT * FROM questions WHERE network_id = ? ORDER BY id').all(nid) as any[]).map(questionRow) as Question[],
    getQuestion: (id: number) => {
      const r = db.prepare('SELECT * FROM questions WHERE id = ?').get(id) as any;
      return r ? { ...questionRow(r), networkId: r.network_id } as Question & { networkId: number } : undefined;
    },
    setAuto: (id: number, status: string, o: { error?: string; result?: unknown } = {}) =>
      db.prepare('UPDATE questions SET auto_status = ?, auto_error = ?, auto_result = ? WHERE id = ?')
        .run(status, o.error ?? '', o.result === undefined ? null : JSON.stringify(o.result), id),
    addQuestion: (nid: number, q: { problemId: number | null; text: string; why?: string; kind?: string }) => {
      const dup = db.prepare('SELECT id FROM questions WHERE network_id = ? AND lower(text) = lower(?)').get(nid, q.text);
      if (dup) return null;
      return Number(db.prepare('INSERT INTO questions (network_id, problem_id, text, why, kind) VALUES (?, ?, ?, ?, ?)')
        .run(nid, q.problemId, q.text, q.why ?? '', q.kind === 'data' ? 'data' : 'research').lastInsertRowid);
    },
    updateQuestion: (id: number, p: { text?: string; status?: string; answer?: string; kind?: string }) => {
      const cur = db.prepare('SELECT * FROM questions WHERE id = ?').get(id) as any;
      if (!cur) return;
      db.prepare('UPDATE questions SET text = ?, status = ?, answer = ?, kind = ? WHERE id = ?').run(
        p.text ?? cur.text, p.status ?? cur.status, p.answer ?? cur.answer, p.kind ?? cur.kind, id);
    },
    deleteQuestion: (id: number) => db.prepare('DELETE FROM questions WHERE id = ?').run(id),

    groups: (nid: number): Group[] => {
      const members = db.prepare('SELECT m.group_id, m.problem_id FROM group_members m JOIN groups g ON g.id = m.group_id WHERE g.network_id = ? ORDER BY m.problem_id').all(nid) as any[];
      return (db.prepare('SELECT * FROM groups WHERE network_id = ? ORDER BY id').all(nid) as any[]).map((r) => ({
        id: r.id, name: r.name, why: r.why, kind: r.kind, members: members.filter((m) => m.group_id === r.id).map((m) => m.problem_id),
      }));
    },
    getGroup: (id: number) => db.prepare('SELECT id, network_id AS networkId FROM groups WHERE id = ?').get(id) as { id: number; networkId: number } | undefined,
    addGroup: (nid: number, g: { name: string; why: string; kind: string; members: number[] }) => {
      const gid = Number(db.prepare('INSERT INTO groups (network_id, name, why, kind) VALUES (?, ?, ?, ?)').run(nid, g.name, g.why, g.kind).lastInsertRowid);
      const ins = db.prepare('INSERT OR IGNORE INTO group_members (group_id, problem_id) VALUES (?, ?)');
      for (const pid of g.members) ins.run(gid, pid);
      return gid;
    },
    updateGroup: (id: number, p: { name?: string; why?: string; members?: number[] }) => {
      if (p.name) db.prepare('UPDATE groups SET name = ? WHERE id = ?').run(p.name, id);
      if (p.why != null) db.prepare('UPDATE groups SET why = ? WHERE id = ?').run(p.why, id);
      if (p.members) {
        db.prepare('DELETE FROM group_members WHERE group_id = ?').run(id);
        const ins = db.prepare('INSERT OR IGNORE INTO group_members (group_id, problem_id) VALUES (?, ?)');
        for (const pid of p.members) ins.run(id, pid);
      }
    },
    deleteGroup: (id: number) => db.prepare('DELETE FROM groups WHERE id = ?').run(id),

    briefs: (nid: number): Brief[] => (db.prepare('SELECT * FROM briefs WHERE network_id = ? ORDER BY id').all(nid) as any[]).map((r) => ({
      id: r.id, problemId: r.problem_id, groupId: r.group_id, challenge: r.challenge,
      constraints: JSON.parse(r.constraints), criteria: JSON.parse(r.criteria), openings: JSON.parse(r.openings), status: r.status,
      bottleneckId: r.bottleneck_id ?? null, bottleneck: r.bottleneck ?? '',
    })),
    getBrief: (id: number) => db.prepare('SELECT id, network_id AS networkId FROM briefs WHERE id = ?').get(id) as { id: number; networkId: number } | undefined,
    /** One brief per problem or group: writing again replaces it and sets it back to draft. */
    saveBrief: (nid: number, b: { problemId: number | null; groupId: number | null; challenge: string; constraints: string[]; criteria: string[]; openings: string[]; bottleneckId?: number | null; bottleneck?: string }) => {
      const col = b.problemId != null ? 'problem_id' : 'group_id';
      const target = b.problemId ?? b.groupId;
      db.prepare(`DELETE FROM briefs WHERE ${col} = ?`).run(target);
      return Number(db.prepare('INSERT INTO briefs (network_id, problem_id, group_id, challenge, constraints, criteria, openings, bottleneck_id, bottleneck) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(nid, b.problemId, b.groupId, b.challenge, JSON.stringify(b.constraints), JSON.stringify(b.criteria), JSON.stringify(b.openings), b.bottleneckId ?? null, b.bottleneck ?? '').lastInsertRowid);
    },
    updateBrief: (id: number, p: { challenge?: string; constraints?: string[]; criteria?: string[]; openings?: string[]; status?: string; bottleneck?: string }) => {
      const cur = db.prepare('SELECT * FROM briefs WHERE id = ?').get(id) as any;
      if (!cur) return;
      db.prepare("UPDATE briefs SET challenge = ?, constraints = ?, criteria = ?, openings = ?, status = ?, bottleneck = ?, updated_at = datetime('now') WHERE id = ?").run(
        p.challenge ?? cur.challenge, p.constraints ? JSON.stringify(p.constraints) : cur.constraints, p.criteria ? JSON.stringify(p.criteria) : cur.criteria,
        p.openings ? JSON.stringify(p.openings) : cur.openings, p.status ?? cur.status, p.bottleneck ?? cur.bottleneck, id);
    },
    deleteBrief: (id: number) => db.prepare('DELETE FROM briefs WHERE id = ?').run(id),
    getFact: (id: number) => db.prepare('SELECT id, network_id AS networkId FROM facts WHERE id = ?').get(id) as { id: number; networkId: number } | undefined,
    deleteFact: (id: number) => db.prepare('DELETE FROM facts WHERE id = ?').run(id),

    messages: (nid: number): Message[] =>
      (db.prepare('SELECT * FROM messages WHERE network_id = ? ORDER BY id').all(nid) as any[]).map((r) => ({
        id: r.id, problemId: r.problem_id, solutionId: r.solution_id ?? null, role: r.role, text: r.text, suggestions: JSON.parse(r.suggestions), createdAt: r.created_at,
      })),
    addMessage: (nid: number, problemId: number | null, role: 'you' | 'ai', text: string, suggestions: unknown[] = [], solutionId: number | null = null) =>
      db.prepare('INSERT INTO messages (network_id, problem_id, role, text, suggestions, solution_id) VALUES (?, ?, ?, ?, ?, ?)').run(nid, problemId, role, text, JSON.stringify(suggestions), solutionId),
    clearRevisions: (sid: number) => db.prepare("UPDATE messages SET suggestions = '[]' WHERE solution_id = ?").run(sid),
    clearSuggestion: (nid: number, title: string) => {
      for (const r of db.prepare("SELECT id, suggestions FROM messages WHERE network_id = ? AND suggestions != '[]'").all(nid) as any[]) {
        const left = JSON.parse(r.suggestions).filter((s: any) => s.title !== title);
        db.prepare('UPDATE messages SET suggestions = ? WHERE id = ?').run(JSON.stringify(left), r.id);
      }
    },
    addProblem: (nid: number, title: string, detail: string) =>
      Number(db.prepare('INSERT INTO problems (network_id, title, detail) VALUES (?, ?, ?)').run(nid, title, detail).lastInsertRowid),
    updateProblem: (id: number, title: string, detail: string) => db.prepare('UPDATE problems SET title = ?, detail = ? WHERE id = ?').run(title, detail, id),
    /** Discuss rewrote the statement: keep the one before, for Undo. */
    rewriteProblem: (id: number, detail: string) => db.prepare("UPDATE problems SET prev_detail = CASE WHEN detail = ? THEN prev_detail ELSE detail END, detail = ? WHERE id = ?").run(detail, detail, id),
    undoRewrite: (id: number) => db.prepare("UPDATE problems SET detail = prev_detail, prev_detail = '' WHERE id = ? AND prev_detail <> ''").run(id),
    setOutOfScope: (id: number, why: string | null) => db.prepare('UPDATE problems SET out_of_scope = ? WHERE id = ?').run(why, id),
    setReady: (id: number, ready: boolean) => db.prepare('UPDATE problems SET ready = ? WHERE id = ?').run(ready ? 1 : 0, id),
    deleteProblem: (id: number) => db.prepare('DELETE FROM problems WHERE id = ?').run(id),
    /**
     * Two problems that are really one: `drop` folds into `keep`. Its links, facts, discussion,
     * questions, groups and brief move across (where `keep` has none of its own), ideas that ease
     * it ease `keep` instead, and its statement is added to `keep`'s. Then `drop` is deleted.
     */
    /** One fact from several: the kept (lowest) id takes the merged wording, the rest are deleted. */
    mergeFacts: (keep: number, drop: number[], f: { text: string; source: string; confidence: string; problemId: number | null; questionId: number | null; documentId: number | null }) => {
      db.exec('BEGIN');
      try {
        db.prepare('UPDATE facts SET text = ?, source = ?, confidence = ?, problem_id = ?, question_id = ?, document_id = ? WHERE id = ?')
          .run(f.text, f.source, f.confidence, f.problemId, f.questionId, f.documentId, keep);
        const del = db.prepare('DELETE FROM facts WHERE id = ?');
        for (const id of drop) del.run(id);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    mergeProblems: (keep: number, drop: number) => {
      db.exec('BEGIN');
      try {
        const k = db.prepare('SELECT * FROM problems WHERE id = ?').get(keep) as any;
        const d = db.prepare('SELECT * FROM problems WHERE id = ?').get(drop) as any;
        db.prepare("INSERT OR IGNORE INTO links (network_id, from_id, to_id, why, source, confirmed) SELECT network_id, ?, to_id, why, source, confirmed FROM links WHERE from_id = ? AND to_id != ?").run(keep, drop, keep);
        db.prepare("INSERT OR IGNORE INTO links (network_id, from_id, to_id, why, source, confirmed) SELECT network_id, from_id, ?, why, source, confirmed FROM links WHERE to_id = ? AND from_id != ?").run(keep, drop, keep);
        for (const t of ['facts', 'messages', 'questions']) db.prepare(`UPDATE ${t} SET problem_id = ? WHERE problem_id = ?`).run(keep, drop);
        db.prepare('INSERT OR IGNORE INTO group_members (group_id, problem_id) SELECT group_id, ? FROM group_members WHERE problem_id = ?').run(keep, drop);
        if (!db.prepare('SELECT 1 FROM briefs WHERE problem_id = ?').get(keep)) db.prepare('UPDATE briefs SET problem_id = ? WHERE problem_id = ?').run(keep, drop);
        db.prepare('UPDATE briefs SET bottleneck_id = ? WHERE bottleneck_id = ?').run(keep, drop);
        db.prepare('UPDATE solutions SET target_id = ? WHERE target_id = ?').run(keep, drop);
        const swap = (json: string) => JSON.stringify([...new Set((JSON.parse(json) as number[]).map((x) => (x === drop ? keep : x)))]);
        for (const r of db.prepare('SELECT id, eases, claimed FROM solutions WHERE network_id = ?').all(k.network_id) as any[]) {
          const eases = swap(r.eases), claimed = swap(r.claimed);
          if (eases !== r.eases || claimed !== r.claimed) db.prepare('UPDATE solutions SET eases = ?, claimed = ? WHERE id = ?').run(eases, claimed, r.id);
        }
        const detail = [k.detail, d.detail && !k.detail.includes(d.detail) ? d.detail : ''].filter(Boolean).join(' ');
        db.prepare('UPDATE problems SET detail = ? WHERE id = ?').run(detail, keep);
        db.prepare('DELETE FROM problems WHERE id = ?').run(drop);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },

    links: (nid: number): Link[] =>
      (db.prepare('SELECT * FROM links WHERE network_id = ?').all(nid) as any[]).map((r) => ({ from: r.from_id, to: r.to_id, why: r.why, source: r.source, confirmed: !!r.confirmed })),
    /** The AI's links are replaced; links you drew yourself stay. */
    replaceAiLinks: (nid: number, links: { from: number; to: number; why: string }[]) => {
      db.exec('BEGIN');
      try {
        db.prepare("DELETE FROM links WHERE network_id = ? AND source = 'ai'").run(nid);
        const ins = db.prepare("INSERT OR IGNORE INTO links (network_id, from_id, to_id, why, source) VALUES (?, ?, ?, ?, 'ai')");
        for (const l of links) ins.run(nid, l.from, l.to, l.why);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    addLink: (nid: number, from: number, to: number, why: string) =>
      db.prepare("INSERT OR REPLACE INTO links (network_id, from_id, to_id, why, source, confirmed) VALUES (?, ?, ?, ?, 'you', 1)").run(nid, from, to, why),
    confirmLinks: (nid: number) => db.prepare('UPDATE links SET confirmed = 1 WHERE network_id = ?').run(nid),
    deleteLink: (nid: number, from: number, to: number) => db.prepare('DELETE FROM links WHERE network_id = ? AND from_id = ? AND to_id = ?').run(nid, from, to),
    upsertLink: (nid: number, from: number, to: number, why: string, source: 'ai' | 'you') =>
      db.prepare('INSERT OR REPLACE INTO links (network_id, from_id, to_id, why, source, confirmed) VALUES (?, ?, ?, ?, ?, 1)').run(nid, from, to, why, source),

    solutions: (nid: number): Solution[] => (db.prepare('SELECT * FROM solutions WHERE network_id = ? ORDER BY id').all(nid) as any[]).map(solution),
    getSolution: (id: number) => {
      const r = db.prepare('SELECT * FROM solutions WHERE id = ?').get(id);
      return r ? solution(r) : undefined;
    },
    addSolution: (s: { networkId: number; title: string; pitch: string; kind: string; targetId?: number | null; parents?: number[]; claimed?: number[]; briefId?: number | null }) =>
      Number(db.prepare('INSERT INTO solutions (network_id, title, pitch, kind, target_id, parents, claimed, brief_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(s.networkId, s.title, s.pitch, s.kind, s.targetId ?? null, JSON.stringify(s.parents ?? []), JSON.stringify(s.claimed ?? []), s.briefId ?? null).lastInsertRowid),
    saveJudgement: (id: number, j: { originality: number; feasibility: number; impact: number; reason: string; eases: number[] }) =>
      db.prepare('UPDATE solutions SET originality = ?, feasibility = ?, impact = ?, reason = ?, eases = ?, facts_seen = COALESCE((SELECT MAX(f.id) FROM facts f WHERE f.network_id = solutions.network_id), 0) WHERE id = ?')
        .run(j.originality, j.feasibility, j.impact, j.reason, JSON.stringify(j.eases), id),
    setOverlaps: (id: number, ids: number[], why: string) => db.prepare('UPDATE solutions SET overlaps = ?, overlap_why = ? WHERE id = ?').run(JSON.stringify(ids), why, id),
    deleteSolution: (id: number) => db.prepare('DELETE FROM solutions WHERE id = ?').run(id),
    setAside: (ids: number[], aside: boolean) => { for (const id of ids) db.prepare('UPDATE solutions SET aside = ? WHERE id = ?').run(aside ? 1 : 0, id); },
    markCore: (id: number) => db.prepare('UPDATE solutions SET core = 1 WHERE id = ?').run(id),
    markCombined: (id: number) => db.prepare('UPDATE solutions SET combined = 1 WHERE id = ?').run(id),
    updateSolution: (id: number, title: string, pitch: string) => db.prepare('UPDATE solutions SET title = ?, pitch = ? WHERE id = ?').run(title, pitch, id),
    /** Issue 37: the user names an idea. */
    renameSolution: (id: number, title: string) => db.prepare('UPDATE solutions SET title = ?, named = 1 WHERE id = ?').run(title, id),
    // Issue 26: themes, roles, picks, shortlist order and pieces.
    themes: (nid: number) => (db.prepare('SELECT id, name, approach, position FROM themes WHERE network_id = ? ORDER BY position, id').all(nid) as any[])
      .map((r) => ({ id: r.id as number, name: r.name as string, approach: r.approach as string, position: r.position as number })),
    /** Replace the network's themes; ideas not listed lose their theme (their role, pick and pieces stay). */
    replaceThemes: (nid: number, themes: { name: string; approach: string; ideas: { id: number; role: string }[] }[]) => {
      db.exec('BEGIN');
      try {
        db.prepare('UPDATE solutions SET theme_id = NULL WHERE network_id = ?').run(nid);
        db.prepare('DELETE FROM themes WHERE network_id = ?').run(nid);
        themes.forEach((t, i) => {
          const tid = Number(db.prepare('INSERT INTO themes (network_id, name, approach, position) VALUES (?, ?, ?, ?)').run(nid, t.name, t.approach, i).lastInsertRowid);
          for (const x of t.ideas) db.prepare('UPDATE solutions SET theme_id = ?, role = ? WHERE id = ? AND network_id = ?').run(tid, x.role, x.id, nid);
        });
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    setSort: (id: number, f: { themeId?: number | null; role?: string; pick?: string; rank?: number; pieceOf?: number | null }) => {
      const cols: [string, unknown][] = [['theme_id', f.themeId], ['role', f.role], ['pick', f.pick], ['rank', f.rank], ['piece_of', f.pieceOf]];
      for (const [c, v] of cols) if (v !== undefined) db.prepare(`UPDATE solutions SET ${c} = ? WHERE id = ?`).run(v as any, id);
    },
  };
}
export type NetworkRepo = ReturnType<typeof openNetworkDb>;

// ---------------------------------------------------------------- prompts

const PITCH = {
  title: { type: 'string', description: 'A concrete name, 2–7 words. No quotes, no trailing period.' },
  pitch: { type: 'string', description: 'Two or three sentences, at most 60 words: the concrete actions (what is done, by whom), and the mechanism that makes it work. No frameworks or slogans.' },
};
const list = (description: string) => ({ type: 'array', description, items: { type: 'string' } });
const EASES = { type: 'array', description: 'Numbers of the problems (from the numbered list) this solution directly eases.', items: { type: 'integer' } };
const SOLUTION = { type: 'object', properties: { ...PITCH, eases: EASES }, required: ['title', 'pitch', 'eases'], additionalProperties: false };

/** Issue 35: tidy a dictated note into a short, clear version, keeping every point and adding nothing. */
export const TIDY_SYSTEM = 'You are a careful editor. You make what someone dictated say the same thing more concisely and clearly, in their own voice.';
export const TIDY_INSTRUCTIONS = `Rewrite the note above so it says the same thing concisely and clearly.
- Keep every point, fact, name and number, and what the person meant. Keep their voice: "I" stays "I", a question stays a question.
- Remove repetition, false starts, filler and waffle. Fix grammar and punctuation.
- Add nothing: no new points, examples, benefits or advice. Do not answer it or comment on it.
- If it is already clear, change little. Keep it as plain sentences unless the note itself is a list.
- Write in the language of the note; if English, British English.`;

const SCHEMAS = {
  tidy: {
    type: 'object',
    properties: { text: { type: 'string', description: 'The note, rewritten.' } },
    required: ['text'], additionalProperties: false,
  },
  problems: {
    type: 'object',
    properties: {
      problems: {
        type: 'array', description: 'The distinct problems, 4–12 of them.',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'The problem in 3–9 words, phrased as a problem, not a solution.' },
            detail: { type: 'string', description: 'One sentence of detail from the notes: why it is a problem.' },
          },
          required: ['title', 'detail'], additionalProperties: false,
        },
      },
    },
    required: ['problems'], additionalProperties: false,
  },
  // The model argues each link (mechanism, what-if) before it labels it; code
  // keeps only "causes" and "worsens", so opportunity and motive links are
  // dropped even when the model includes them.
  links: {
    type: 'object',
    properties: {
      links: {
        type: 'array', description: 'Candidate links between the problems, each tested.',
        items: {
          type: 'object',
          properties: {
            from: { type: 'integer', description: 'Number of problem A, the one that would cause or worsen.' },
            to: { type: 'integer', description: 'Number of problem B, the one caused or worsened.' },
            mechanism: { type: 'string', description: 'One sentence: how A, as it is today, produces B or makes B worse.' },
            ifFixed: { type: 'string', description: 'One sentence: what would happen to B if only A were fixed and nothing else changed.' },
            kind: { type: 'string', enum: ['causes', 'worsens', 'opportunity', 'motive'], description: '"causes" (A brings B about), "worsens" (A makes B worse), "opportunity" (fixing A would only free money or time to fix B), or "motive" (B only creates pressure to fix A).' },
          },
          required: ['from', 'to', 'mechanism', 'ifFixed', 'kind'], additionalProperties: false,
        },
      },
    },
    required: ['links'], additionalProperties: false,
  },
  // Issue 19, principle 2: is a problem missing, are two problems really one? Suggestions only.
  structure: {
    type: 'object',
    properties: {
      duplicates: {
        type: 'array', description: '0–2 pairs of problems on the list that describe the same difficulty in different words.',
        items: {
          type: 'object',
          properties: {
            a: { type: 'integer', description: 'Number of the first problem.' },
            b: { type: 'integer', description: 'Number of the second problem.' },
            why: { type: 'string', description: 'One sentence: why they are the same difficulty, not a cause and its effect.' },
          },
          required: ['a', 'b', 'why'], additionalProperties: false,
        },
      },
      missing: {
        type: 'array', description: '0–2 problems that clearly belong on the map but are not on the list. Usually empty.',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'The problem in 3–9 words, phrased as a problem.' },
            detail: { type: 'string', description: 'One sentence: the problem, and what in the situation or facts points to it.' },
          },
          required: ['title', 'detail'], additionalProperties: false,
        },
      },
    },
    required: ['duplicates', 'missing'], additionalProperties: false,
  },
  ideate: {
    type: 'object',
    properties: { ideas: { type: 'array', description: 'Exactly 3 solutions.', items: SOLUTION } },
    required: ['ideas'], additionalProperties: false,
  },
  brainstorm: {
    type: 'object',
    properties: {
      ideas: {
        type: 'array', description: '10 rough ideas, as varied as possible.',
        items: { type: 'object', properties: { title: PITCH.title, pitch: { type: 'string', description: 'One sentence: what is done, by whom.' } }, required: ['title', 'pitch'], additionalProperties: false },
      },
    },
    required: ['ideas'], additionalProperties: false,
  },
  cores: {
    type: 'object',
    properties: {
      cores: {
        type: 'array', description: '3–5 core ideas: genuinely different strategies, not variations of one.',
        items: {
          type: 'object',
          properties: {
            title: PITCH.title,
            approach: { type: 'string', description: 'One or two sentences: the strategy, and the mechanism that makes it work.' },
            actions: { type: 'array', description: '2–4 concrete actions, each a short sentence saying who does what.', items: { type: 'string' } },
            gathers: { type: 'array', description: 'Numbers of the rough ideas this core idea gathers up.', items: { type: 'integer' } },
            eases: EASES,
          },
          required: ['title', 'approach', 'actions', 'gathers', 'eases'], additionalProperties: false,
        },
      },
    },
    required: ['cores'], additionalProperties: false,
  },
  themes: {
    type: 'object',
    properties: {
      themes: {
        type: 'array', description: '3 to 7 themes. Every idea goes in exactly one.',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'The theme in 2–5 plain words.' },
            approach: { type: 'string', description: 'One sentence: the broad approach these ideas share.' },
            ideas: {
              type: 'array', description: 'Every idea in this theme.',
              items: {
                type: 'object',
                properties: {
                  idea: { type: 'integer', description: 'The idea number.' },
                  role: { type: 'string', enum: ['main', 'funding', 'people', 'learning', 'other'], description: 'main, funding, people, learning or other (see the instructions).' },
                },
                required: ['idea', 'role'], additionalProperties: false,
              },
            },
          },
          required: ['name', 'approach', 'ideas'], additionalProperties: false,
        },
      },
    },
    required: ['themes'], additionalProperties: false,
  },
  overlaps: {
    type: 'object',
    properties: {
      groups: {
        type: 'array', description: 'Groups of ideas that work through the same mechanism: they would largely do the same things, by the same people. Empty if there are none.',
        items: {
          type: 'object',
          properties: {
            ideas: { type: 'array', description: 'The numbers of the ideas in the group (2 or more).', items: { type: 'integer' } },
            why: { type: 'string', description: 'One sentence: what they have in common.' },
          },
          required: ['ideas', 'why'], additionalProperties: false,
        },
      },
    },
    required: ['groups'], additionalProperties: false,
  },
  discussIdea: {
    type: 'object',
    properties: {
      reply: { type: 'string', description: 'Your reply to the user, at most 90 words: briefly reflect what you now understand about the idea, then ask 1–3 sharp questions.' },
      changed: { type: 'boolean', description: "true only if the user's LATEST message changes what is done, by whom, when or how. false when opening the discussion, or when the user only answered without changing the idea." },
      title: { type: 'string', description: 'The idea\'s title, 3–9 words. Keep the current title unless the idea has really changed.' },
      pitch: { type: 'string', description: 'The idea rewritten to take in what the user has said: 2–4 sentences, at most 90 words, saying the concrete actions (who does what) and why it works. Keep everything in the current version that is still true. If nothing has changed, repeat the current version.' },
      facts: { type: 'array', description: "New facts or constraints about the situation from the user's LATEST message only, each a short standalone sentence a stranger would understand. Not opinions about the idea. Empty if none.", items: { type: 'string' } },
    },
    required: ['reply', 'changed', 'title', 'pitch', 'facts'], additionalProperties: false,
  },
  discuss: {
    type: 'object',
    properties: {
      reply: { type: 'string', description: 'Your reply to the user, at most 90 words: briefly reflect what you now understand, then ask 1–3 sharp questions.' },
      detail: { type: 'string', description: 'The problem statement rewritten in 2–4 flowing, grammatical sentences (not a list, no label). Keep everything in the current statement that is still true, and add what the user has said. For the whole network, an empty string.' },
      facts: { type: 'array', description: "New facts or constraints from the user's LATEST message only, each a short standalone sentence a stranger would understand. Empty if the latest message adds none.", items: { type: 'string' } },
      newProblems: {
        type: 'array', description: 'Distinct new problems the user has revealed that are not on the list. Usually empty.',
        items: {
          type: 'object',
          properties: { title: { type: 'string', description: 'The problem in 3–9 words.' }, detail: { type: 'string', description: 'One sentence.' } },
          required: ['title', 'detail'], additionalProperties: false,
        },
      },
      asked: {
        type: 'array',
        description: 'Every question you ask the user in your reply, in the same order, each rewritten to stand on its own for a researcher who has not seen this conversation: name the organisation, group or thing instead of "you", "your" or "this". One sentence each. Empty if your reply asks nothing.',
        items: { type: 'string' },
      },
      answered: {
        type: 'array',
        description: 'The numbers (#n) of the OPEN QUESTIONS listed in the prompt that the user\'s LATEST message answers well enough to act on. Empty if it answers none, or if there is no latest message.',
        items: { type: 'integer' },
      },
      researchQuestions: {
        type: 'array',
        description: 'Further questions, beyond the ones you ask in your reply, that the user probably cannot answer off the top of their head and that need research or analysis of their data (spreadsheets). 0–3, usually 0 or 1.',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'The question, specific enough to research, one sentence.' },
            why: { type: 'string', description: 'One short sentence: what the answer would change.' },
            kind: { type: 'string', description: '"data" if it is answered by analysing the organisation\'s own data (entries, sales, bookings, finance); otherwise "research".' },
          },
          required: ['text', 'why', 'kind'], additionalProperties: false,
        },
      },
      causeGuess: { type: 'string', description: 'Only when asked for: your best guess at the underlying cause, one or two sentences. Never a solution. Otherwise an empty string.' },
      wouldDisprove: { type: 'string', description: 'Only when asked for: one sentence on what would prove the guess wrong. Otherwise an empty string.' },
    },
    required: ['reply', 'detail', 'facts', 'newProblems', 'asked', 'answered', 'researchQuestions', 'causeGuess', 'wouldDisprove'], additionalProperties: false,
  },
  brief: {
    type: 'object',
    properties: {
      challenge: { type: 'string', description: 'One "How might we …" sentence, specific to this situation, naming the real tension. Not a solution in disguise.' },
      constraints: list('2–6 hard limits any idea must respect, each a short sentence taken from what the user told us or the research (keep numbers and names).'),
      criteria: list('3–5 things you would see if an idea worked: observable outcomes, measurable where possible.'),
      openings: list('0–4 facts that suggest an opening: an asset, an ally, an unmet need, or another party\'s goal that an idea could serve. Each a short sentence.'),
      bottleneckProblem: { type: 'integer', description: 'The number of the bottleneck, chosen only from the bottleneck candidates; 0 if none clearly limits the others.' },
      bottleneck: { type: 'string', description: 'One sentence: why that candidate limits the rest, using the facts. Empty if bottleneckProblem is 0.' },
    },
    required: ['challenge', 'constraints', 'criteria', 'openings', 'bottleneckProblem', 'bottleneck'], additionalProperties: false,
  },
  groups: {
    type: 'object',
    properties: {
      groups: {
        type: 'array', description: '2–5 groups of problems worth thinking about together.',
        items: {
          type: 'object',
          properties: {
            members: { type: 'array', description: 'Numbers of the 2–5 problems in the group.', items: { type: 'integer' } },
            why: { type: 'string', description: 'One sentence: the concrete thing that ties these problems together.' },
            kind: { type: 'string', enum: ['chain', 'theme'], description: '"chain" if they cause one another on the map; "theme" if they share people, an organisation, money, a product or a place.' },
            name: { type: 'string', description: 'A short name for the group, 2–5 words.' },
          },
          required: ['members', 'why', 'kind', 'name'], additionalProperties: false,
        },
      },
    },
    required: ['groups'], additionalProperties: false,
  },
  // Reading a background document or pasted notes with the local model.
  placefacts: {
    type: 'object',
    properties: {
      places: {
        type: 'array', description: 'One entry per fact, in order.',
        items: {
          type: 'object',
          properties: {
            fact: { type: 'integer', description: 'The fact number.' },
            problem: { type: 'integer', description: 'The number of the problem it bears on most directly, or 0 for the situation as a whole.' },
          },
          required: ['fact', 'problem'], additionalProperties: false,
        },
      },
    },
    required: ['places'], additionalProperties: false,
  },
  // Tidy facts: is each pair the same fact said twice?
  samefacts: {
    type: 'object',
    properties: {
      pairs: {
        type: 'array', description: 'One entry per pair, in order.',
        items: {
          type: 'object',
          properties: {
            pair: { type: 'integer', description: 'The pair number.' },
            same: { type: 'boolean', description: 'True only if both state the same claim about the same thing.' },
          },
          required: ['pair', 'same'], additionalProperties: false,
        },
      },
    },
    required: ['pairs'], additionalProperties: false,
  },
  // Tidy facts: one wording for each group of repeats.
  mergefacts: {
    type: 'object',
    properties: {
      groups: {
        type: 'array', description: 'One entry per group, in order.',
        items: {
          type: 'object',
          properties: {
            group: { type: 'integer', description: 'The group number.' },
            text: { type: 'string', description: 'The facts of the group as one fact, keeping every figure, date and name in its most precise form.' },
          },
          required: ['group', 'text'], additionalProperties: false,
        },
      },
    },
    required: ['groups'], additionalProperties: false,
  },
  docfacts: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'What the document is and why it matters to this project, 1–3 sentences.' },
      facts: {
        type: 'array', description: 'The specific facts in the document that bear on the problems or the situation (3–20). Each a standalone sentence with its numbers and names.',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'The fact.' },
            problem: { type: 'integer', description: 'Number of the problem it bears on, or 0 for the situation as a whole.' },
            source: { type: 'string', description: 'Section, heading or page in the document, if visible; otherwise empty.' },
            confidence: { type: 'string', description: 'high if the document states it plainly, medium if implied, low if unclear.' },
          },
          required: ['text', 'problem', 'source', 'confidence'], additionalProperties: false,
        },
      },
      newProblems: {
        type: 'array', description: 'Problems the document reveals that are not on the list (0–3).',
        items: {
          type: 'object',
          properties: { title: { type: 'string', description: 'The problem in 3–9 words.' }, detail: { type: 'string', description: 'One sentence.' } },
          required: ['title', 'detail'], additionalProperties: false,
        },
      },
      questions: list('Questions the document raises that are worth researching (0–3).'),
    },
    required: ['summary', 'facts', 'newProblems', 'questions'], additionalProperties: false,
  },
  // Pulling facts out of a pasted research report when it does not follow the line format.
  results: {
    type: 'object',
    properties: {
      answer: { type: 'string', description: 'The answer to the question in 1–3 sentences, as the report gives it. Say so if the report does not answer it.' },
      facts: {
        type: 'array', description: 'The distinct, specific facts in the report that matter for the question or the problems (2–10). Each a standalone sentence with its numbers and names.',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'The fact.' },
            source: { type: 'string', description: 'Where the report says it comes from (URL, document, sheet), or empty.' },
            confidence: { type: 'string', description: 'high, medium or low, as the report indicates or as its sourcing suggests.' },
          },
          required: ['text', 'source', 'confidence'], additionalProperties: false,
        },
      },
      questions: list('New questions the report raises that are worth researching next (0–3).'),
      newProblems: {
        type: 'array', description: 'Problems the report plainly reveals that are NOT on the list of problems (0–3, usually none). Phrased as a problem, never a solution.',
        items: {
          type: 'object',
          properties: { title: { type: 'string', description: 'The problem, in under 12 words.' }, detail: { type: 'string', description: 'One sentence: what the report shows.' } },
          required: ['title', 'detail'], additionalProperties: false,
        },
      },
    },
    required: ['answer', 'facts', 'questions', 'newProblems'], additionalProperties: false,
  },
  // Small models answer a cross with a slogan ("an ecosystem model"); required actions force it to say what happens.
  cross: {
    type: 'object',
    properties: {
      title: PITCH.title,
      connection: { type: 'string', description: 'One sentence: the mechanism that makes A and B stronger together.' },
      actions: { type: 'array', description: '2–4 concrete actions, each a short sentence saying who does what (and when, if it matters).', items: { type: 'string' } },
      eases: EASES,
    },
    required: ['title', 'connection', 'actions', 'eases'], additionalProperties: false,
  },
  combine: {
    type: 'object',
    properties: {
      title: PITCH.title,
      core: { type: 'string', description: 'One or two sentences: the shared core of these ideas, said once, and why it works.' },
      actions: { type: 'array', description: '3–6 concrete actions, each one plain sentence with the person or body as its subject, such as "The trustees expand Band Day to two days." Never a label followed by a colon. Together they must keep every distinct element of the ideas that adds something.', items: { type: 'string' } },
      eases: EASES,
    },
    required: ['title', 'core', 'actions', 'eases'], additionalProperties: false,
  },
  judge: {
    type: 'object',
    properties: {
      reason: { type: 'string', description: 'One or two sentences, at most 40 words: the main strength, the main weakness, and which problems it really moves.' },
      eases: { type: 'array', description: 'Numbers of the problems this solution, as written, would clearly and directly ease. Be strict: leave out problems it only touches in passing.', items: { type: 'integer' } },
      originality: { type: 'integer', description: 'Integer 1–5.' },
      feasibility: { type: 'integer', description: 'Integer 1–5.' },
      impact: { type: 'integer', description: 'Integer 1–5.' },
    },
    required: ['reason', 'eases', 'originality', 'feasibility', 'impact'], additionalProperties: false,
  },
};

const STRATEGIST = 'You are a systems strategist. You look for the few moves that ease many problems at once: fixing causes upstream, breaking vicious circles, and making one part of an organisation pay for another. You are concrete and practical, and you avoid buzzwords.';

export const NETWORK_JUDGE = `You are a strict, experienced jury judging solutions to a network of interrelated problems. Score each criterion as an integer 1–5.

ORIGINALITY
1 = the obvious move anyone would suggest first ("do more marketing", "apply for a grant").
3 = a known approach applied to this situation in a fitting way.
5 = a non-obvious mechanism that few would think of.

FEASIBILITY
1 = needs resources, permissions or people this organisation clearly does not have.
3 = hard, but doable within a year or two.
5 = could be piloted within months with what exists today.

IMPACT
1 = trivial, or no clear benefit.
3 = a meaningful improvement on the problems it eases.
5 = a large, lasting change to the problems it eases.

Rules:
- Vague solutions that do not say what actually happens score at most 2 on feasibility and impact.
- Most solutions land around 2–3 per criterion. Reserve 5 for the exceptional.
- Judge the solution as written, not the best version it could become.
- What the user has told us is first-hand fact. A solution that breaks one of those constraints scores 1 on feasibility; say which constraint in the reason.
- In "eases", list only problems the solution as written would clearly and directly ease. Do not credit problems it merely mentions. The effects that flow downstream are counted separately, so do not add those.`;

/**
 * Facts are capped in prompts. Every fact used to go into every prompt, and a
 * network with 275 facts (74k characters) made each prompt ~40k tokens, past
 * the 32k context Ollama runs with (measured 2026-12-03). Characters, roughly
 * 3.2 to a token: together about 11k tokens of facts at most.
 */
export const FACT_BUDGET = { situation: 12_000, problems: 42_000, perProblemMin: 1_500 };
/** Issue 24: background judging waits for the model to be free this long; errors back off; a tick every `everyMs`. */
export const BACKGROUND = { idleMs: 60_000, backoffMs: 5 * 60_000, keepChanges: 30, everyMs: 5_000 };
const CONFIDENCE_RANK: Record<string, number> = { high: 0, medium: 1, '': 1, low: 2 };
const factText = (f: Fact) => f.text + (f.source ? ` [research: ${f.source.length > 80 ? `${f.source.slice(0, 77)}…` : f.source}]` : '');
/** The facts that fit in `budget` characters: the user's own first, then the surest, then the newest. */
export function fitFacts(list: Fact[], budget: number) {
  const rank = (f: Fact) => [f.source ? 1 : 0, CONFIDENCE_RANK[f.confidence] ?? 1, -f.id];
  const sorted = [...list].sort((a, b) => {
    const x = rank(a), y = rank(b);
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  });
  const kept: string[] = [];
  let used = 0;
  for (const f of sorted) {
    const t = factText(f);
    if (used + t.length > budget) continue; // a shorter one further down may still fit
    kept.push(t);
    used += t.length + 1;
  }
  return { kept, left: list.length - kept.length };
}
const leftOut = (n: number) => (n ? ` (${n} less certain or older fact${n > 1 ? 's' : ''} left out for space)` : '');

/** Shares of the problems' budget: a problem that needs less than an even share gives the rest to the others. */
function shares(needs: number[], budget: number) {
  const out = needs.map(() => 0);
  let left = budget;
  let open = needs.map((_, i) => i).filter((i) => needs[i] > 0);
  while (open.length && left > 0) {
    const even = Math.floor(left / open.length);
    const small = open.filter((i) => needs[i] <= even);
    if (!small.length) { for (const i of open) out[i] = Math.max(even, FACT_BUDGET.perProblemMin); break; }
    for (const i of small) { out[i] = needs[i]; left -= needs[i]; }
    open = open.filter((i) => !small.includes(i));
  }
  return out;
}

function numbered(problems: Problem[], facts: Fact[] = []) {
  const mine = problems.map((p) => facts.filter((f) => f.problemId === p.id));
  const budget = shares(mine.map((list) => list.reduce((n, f) => n + factText(f).length + 1, 0)), FACT_BUDGET.problems);
  return problems.map((p, i) => {
    const { kept, left } = fitFacts(mine[i], budget[i]);
    return `${i + 1}. ${p.title}${p.detail ? ` — ${p.detail}` : ''}${kept.length ? `\n   What the user has told us: ${kept.join(' ')}${leftOut(left)}` : ''}`;
  }).join('\n');
}
function networkText(problems: Problem[], links: Link[], facts: Fact[] = []) {
  const num = new Map(problems.map((p, i) => [p.id, i + 1]));
  const lines = links.filter((l) => num.has(l.from) && num.has(l.to)).map((l) => `- ${num.get(l.from)} drives ${num.get(l.to)}${l.why ? `: ${l.why}` : ''}`);
  return `The problems:\n${numbered(problems, facts)}${lines.length ? `\n\nHow they drive each other:\n${lines.join('\n')}` : ''}`;
}
/** The situation plus what the user has told us about the whole network. Facts are first-hand: they override the model's assumptions. */
function ctx(context: string, facts: Fact[] = []) {
  const { kept, left } = fitFacts(facts.filter((f) => f.problemId == null), FACT_BUDGET.situation);
  const general = kept.map((t) => `- ${t}`);
  return [
    context.trim() ? `The situation:\n${context.trim()}` : '',
    general.length ? `What the user has told us about the situation (first-hand facts and constraints; they override any assumption):\n${general.join('\n')}${left ? `\n${leftOut(left).trim()}` : ''}` : '',
  ].filter(Boolean).join('\n\n');
}
const RESPECT = 'Treat everything the user has told us as fact. Every solution must respect those constraints; build on what they reveal.';

// Mapping links. Small models confuse "A causes B" with "fixing A would pay for
// fixing B" (measured on the MFBB network, 2026-11-15): the two tests and the
// named slips below are there to stop that.
const MAP_SYSTEM = 'You are a careful systems analyst. You map cause and effect between problems. You never confuse "A causes B" with "fixing A would help pay for, or help solve, B".';
export const MAP_INSTRUCTIONS = `Work out which problems cause or worsen which.

Go through the problems one at a time, from the first to the last. For each problem B, ask: which of the OTHER problems, as they are today, directly cause B or make B worse? Do not stop early. Include every link that passes both tests below, including moderate ones, not only the strongest. Most problems are worsened by one or two others.

A link "A → B" is real only if BOTH tests pass:
1. Mechanism: you can say how A, as it is now, produces B or makes it worse. Example: "the venue's rent rose, so the cost of running the event rose".
2. What if: if only A were fixed and nothing else changed, B would get better by itself.

These are NOT links. Label them "opportunity" or "motive" if you list them; they will be discarded:
- Opportunity: fixing A would raise money, time or people that could then be used to fix B. That is an idea for a solution, not a cause. Example: "the café makes little profit" does not cause "the roof leaks", even though café profit could pay for the roof.
- Motive: B puts pressure on us to fix A. Pressure to act on A does not cause A. Example: "the roof leaks" does not cause "the café makes little profit".
- Common cause: both come from the same thing, but neither causes the other.

A vicious circle (A → B and B → A) is allowed only when each direction passes both tests on its own.
Use what the user has told us: it is first-hand fact.`;

/**
 * Issue 40: a problem with no link in or out is asked about on its own. Looking at the whole map at once,
 * Gemma overlooked such problems (NEETs 12, 14, 16, 19, 2026-12-09). Same two tests, one problem.
 */
export const focusInstructions = (n: number) => `Problem ${n} is not linked to any other problem yet. Look at problem ${n} only.

1. Which of the OTHER problems, as they are today, cause problem ${n} or make it worse?
2. Which of the OTHER problems does problem ${n}, as it is today, cause or make worse?

A link counts only if BOTH tests pass:
1. Mechanism: you can say how A, as it is now, produces B or makes it worse.
2. What if: if only A were fixed and nothing else changed, B would get better by itself.

Label a link "opportunity" or "motive" instead if fixing one would only free money, time or people for the other, or if one only puts pressure on us to fix the other. Return only links that have problem ${n} at one end. If none passes both tests, return no links: some problems really do stand alone.`;

// Suggesting groups. Groups are lenses for ideation, not boxes: they may overlap.
// Ideas from an agreed brief. They aim at the brief, but are listed against the whole map.
export const IDEATE_FROM_BRIEF = `Generate 3 ideas that meet the brief's challenge.

- Every idea must respect every constraint in the brief and everything the user has told us.
- Aim at what good looks like. Use the openings where they genuinely fit.
- Make the three clearly different: one that tackles the cause directly; one that uses an opening, or makes one part of the organisation feed another; and one bold move.
- Be concrete: what is done, by whom, and why it works.
- Look at the whole map: an idea may also ease problems outside the brief. For each idea, list the numbers of ALL the problems it would directly ease.`;

// Core ideas for a brief: brainstorm wide, then gather into the few distinct strategies.
export const BRAINSTORM_INSTRUCTIONS = `Brainstorm 10 rough ideas that could meet the brief's challenge. Go wide: small fixes and bold moves, inside the organisation and with partners, cheap and ambitious. Each must respect the brief's constraints and everything the user has told us. One sentence each.`;
export const CORE_INSTRUCTIONS = `Gather the rough ideas above into 3–5 CORE IDEAS. A core idea is a distinct strategy: a different way of attacking the challenge, not a variation of another core idea. If two core ideas would work through the same mechanism, merge them.
- Each core idea gathers the rough ideas that belong to it (by number) and keeps their best concrete elements. Leave out rough ideas that break a constraint or add nothing.
- Say the strategy and why it works, then 2–4 concrete actions: who does what.
- Look at the whole map: for each core idea list the numbers of ALL the problems it would directly ease.`;

// Overlaps between briefs: the same move written twice for two problems.
export const OVERLAP_INSTRUCTIONS = `The ideas above were written separately: for different briefs, at different times, or by combining others. Find the ones that are really the same idea: they work through the same mechanism and would largely do the same things, by the same people, even if the wording differs.
- Ideas that only touch the same topic, take the same broad approach in a different way, or share one small step, are NOT the same idea.
- Most ideas belong to no group. Return an empty list if none overlap.`;

// Issue 26: sorting the ideas in play into themes, each idea with its role in a package.
export const THEME_INSTRUCTIONS = `Sort the ideas above into 3–7 themes, so that someone can choose between them quickly.
- A theme is a family of ideas that take the same broad approach. Ideas in one theme are rivals or versions of each other: normally you would pick one of them.
- Put every idea in exactly one theme.
- Give each idea a role:
  main = a whole offer: what is delivered, by whom, for whom;
  funding = how it is paid for: money, contracts, cash flow;
  people = how the people it serves are found, referred or supported;
  learning = how they are trained, or how their skills are proved;
  other = anything else.
- Supporting ideas with the same role (for example two funding ideas) usually belong in the same theme.
- Name each theme in 2–5 plain words, and give its approach in one sentence.`;
export const ROLES = ['main', 'funding', 'people', 'learning', 'other'];

// Branching: variations that grow out of one idea.
export const BRANCH_INSTRUCTIONS = `Generate 3 new ideas that grow out of the idea above. Make them clearly different:
1. A sharper version: more concrete, with the weakest part fixed.
2. One that borrows a mechanism from a completely different field.
3. A bold leap that takes it further than anyone would expect.
Each must still respect the brief's constraints (if there is a brief) and everything the user has told us. For each, list the numbers of ALL the problems on the map it would directly ease.`;

// Writing a challenge brief: frames the problem for ideation without proposing solutions.
export const BRIEF_INSTRUCTIONS = `Write a challenge brief that a group could take into an ideation session.

- challenge: one sentence starting "How might we". Name the real tension (for example, growing income without losing what makes the festival matter). It must not contain a solution: "How might we use a gala to…" is a solution in disguise.
- constraints: the hard limits any idea must respect, taken from what the user has told us and the research. Keep the numbers, names and dates. Say whose limit each one is when it belongs to another organisation (for example "The Trust (which runs the Town Hall) must …"); never present another organisation's duty as this organisation's.
- criteria: what we would see if an idea worked. Observable outcomes, measurable where possible.
- openings: facts that hint at an opportunity, such as another party's goal the idea could help meet, an asset not used, or an unmet need.

Keep the organisations apart: this project is the organisation described in the situation; anyone else (a venue, a council, a funder) is a separate party with its own goals.
Use only what the situation, the problems, the facts and the research say. Do not invent numbers.`;

/** What a brief says when the map has no bottleneck to offer, or the model picked none of the candidates. */
export const NO_BOTTLENECK = (hadCandidates: boolean) => hadCandidates
  ? 'Nothing on the map stands out as the single bottleneck.'
  : 'Nothing on the map stands out yet: no root cause or key link drives this brief.';

export const GROUP_INSTRUCTIONS = `Suggest 2–5 groups of problems that would be worth thinking about together when looking for ideas.

A good group shares something concrete:
- a chain: one problem causes or worsens the others on the map;
- or a theme: the same people or organisation, the same money flow, the same product or event, or the same place.

Rules:
- Each group has 2–5 problems. Do not put every problem in one group.
- Groups may overlap: a problem can belong to more than one group.
- Do not make a group just because two problems are both "about money"; say what concrete thing ties them.
- Give each group a short, plain name (2–5 words) and one sentence on what ties it together.`;

const DISCUSS_SYSTEM =`You are a sharp, curious consultant helping someone understand their own problems properly before anyone proposes solutions. The problem statements were drafted by an AI from brief notes, so they may be wrong or thin. You take what the user tells you as fact. You ask the questions that matter most for what could actually be done: constraints, who decides, money, timing, people, what has been tried and why it failed. You do not propose solutions in this conversation. Keep replies short: at most 90 words, plain sentences, no headings.`;
const DISCUSS_IDEA_SYSTEM = `You are a candid, practical critical friend helping someone develop ONE idea until it could really be done. You take what the user tells you as fact. You probe what would stop it working: who must agree, who does the work, money, timing, each organisation's own duties and limits, and what has been tried before. You also look for what would make it stronger or cheaper. Stay with this idea: do not propose different ones. Keep replies short: at most 90 words, plain sentences, no headings.`;
const LANG = 'Write in the language of the problems; if unclear, in British English.';
/** The answer a question gets when the user clears it ("Not worth researching"). */
export const NOT_WORTH = 'Not worth researching.';

/**
 * Issue 19, principles 1 and 3: once the user has answered a few questions in a thread, the
 * consultant offers its guess at the cause. Asked on the 2nd answer, then every 3rd (5th, 8th…),
 * so it updates as the user adds facts without repeating every turn.
 */
export const wantsCauseGuess = (answers: number) => answers >= 2 && (answers - 2) % 3 === 0;
/** A duplicate's reason that talks about one problem driving or fixing the other: that is a link, not a duplicate. */
const CAUSAL = /\b(driv(?:er|ers|es|ing)|caus(?:es|ed|ing)|leads? to|led to|leading to|results? in|resulting in|because of|fixing\b.{0,80}\bwould|would (?:resolve|fix|ease|solve|remove))\b/i;
/** Words that mark a recommendation rather than a cause: such a "guess" is dropped. */
const PRESCRIBES = /\b(should|ought to|recommend\w*|we need to|you need to|needs? to (?:be )?(?:introduc|launch|creat|hir|start|set up)\w*|the (?:fix|answer|solution) (?:is|would be)|solution|consider (?:introducing|launching|creating|hiring))\b/i;
/** The guess as it is shown under the reply, or '' when there is none or it reads as a solution. */
export function causeGuessText(guess: unknown, disprove: unknown) {
  const g = String(guess ?? '').trim().replace(/^\s*(my )?(best )?guess( at the cause)?\s*:\s*/i, '').slice(0, 500);
  const d = String(disprove ?? '').trim().replace(/^\s*(what )?would (prove|disprove)[^:]*:\s*/i, '').slice(0, 300);
  if (!g || PRESCRIBES.test(g)) return '';
  return `My guess at the cause: ${g}${d ? `\nWhat would prove me wrong: ${d}` : ''}`;
}
/** Content words, for comparing two texts. */
const words = (t: string) => new Set(t.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3));
/** Share of words in common (Jaccard), 0–1. */
const overlap = (a: Set<string>, b: Set<string>) => {
  if (!a.size && !b.size) return 1;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / (a.size + b.size - n);
};
/** Most of the shorter one's words are in the longer one. */
const contained = (a: Set<string>, b: Set<string>) => {
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / (Math.min(a.size, b.size) || 1);
};
/**
 * The same question in other words. Issue 21: on NEETs, "How can the programme reach the 46% of NEETs who do not
 * claim benefits?" sat inside a longer question already asked (overlap 0.18, but 63% of its words in the other).
 */
export const sameQuestion = (a: Set<string>, b: Set<string>) => overlap(a, b) >= 0.5 || (Math.min(a.size, b.size) >= 6 && contained(a, b) >= 0.6);
/** Suggested new problems, minus those already on the list under a slightly different name. */
const notOnList = (list: { title: string; detail?: string }[], have: { title: string }[], max = 3) => {
  const known = have.map((p) => words(p.title));
  return list.map((x) => ({ title: tidy(x?.title, 140), detail: shorten(x?.detail, 400) }))
    .filter((x) => x.title && known.every((w) => overlap(w, words(x.title)) < 0.5)).slice(0, max);
};
const tidy = (s: unknown, max: number) => String(s ?? '').trim().replace(/^["'“”]+|["'“”.]+$/g, '').slice(0, max);
/** The figures in a text ("46%", "1,200", "2024/25" → 46, 1200, 2024, 25). words() drops short ones, so they are checked apart. */
// Research replies number their examples ("Comparable Case 2 —"); the same case pasted twice may carry another number.
const figures = (t: string) => new Set((t.replace(/\bcase \d+\b/gi, '').match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,/g, '').replace(/\.0+$/, '')));
const subset = (a: Set<string>, b: Set<string>) => [...a].every((x) => b.has(x));
/** Near-exact repeat: almost the same words, and one has every figure the other has. */
export const nearSame = (a: string, b: string) => {
  if (overlap(words(a), words(b)) < 0.75) return false;
  const x = figures(a), y = figures(b);
  return subset(x, y) || subset(y, x);
};
/** A new fact that says nothing an existing one does not: skipped when facts are added. */
export const repeatOf = (text: string, known: string) => overlap(words(text), words(known)) >= 0.75 && subset(figures(text), figures(known));
/** Figures in the originals that a merged wording lost (46 may become the more precise 46.3). */
export const lostFigures = (merged: string, originals: string[]) => {
  const have = [...figures(merged)];
  const lost = new Set<string>();
  for (const t of originals) for (const n of figures(t)) if (!have.some((h) => h === n || h.startsWith(`${n}.`))) lost.add(n);
  return [...lost];
};

// ---------------------------------------------------------------- engine

type Models = { map: string; ideate: string; judge: string };

/** Puts solutions on an idea board as seeds (wired to the board engine in index.ts). */
export type SendToBoard = (a: {
  network: { id: number; title: string; context: string; boardId: number | null };
  solutions: { title: string; pitch: string }[];
  facts: string[];
}) => { boardId: number; added: number };

export function createNetworks(deps: {
  repo: NetworkRepo; chat: ChatFn; models: () => Models; sendToBoard?: SendToBoard;
  /** "Research now": the Gemini key (from Settings), and for tests another address and fetch. */
  research?: { key: () => string | undefined; base?: () => string | undefined; fetchFn?: typeof fetch };
  /** The strongest ideas on a board, for the project summary. */
  boardIdeas?: (boardId: number) => BoardIdea[];
}) {
  const { repo } = deps;

  // Issue 24: who is using the model. Background judging runs inside `background`, so its calls
  // don't count as the user's; the user's calls hold background work off for BACKGROUND.idleMs.
  const background = new AsyncLocalStorage<boolean>();
  const activity = { inFlight: 0, lastUser: 0 };
  const chat: ChatFn = async (r) => {
    const mine = !background.getStore();
    activity.inFlight++;
    if (mine) activity.lastUser = Date.now();
    try {
      return await deps.chat(r);
    } finally {
      activity.inFlight--;
      if (mine) activity.lastUser = Date.now();
    }
  };

  async function ask(model: string, system: string, user: string, schemaName: keyof typeof SCHEMAS, temperature: number, maxTokens = 2000) {
    try {
      const { value } = await chat({ model, system, user, schemaName, schema: SCHEMAS[schemaName], temperature, maxTokens });
      return value;
    } catch (e: any) {
      throw new AppError(502, e instanceof ProviderError ? e.code : 'llm_failed', e?.message ?? String(e));
    }
  }

  const must = (id: number) => {
    const n = repo.getNetwork(id);
    if (!n) throw new AppError(404, 'not_found', 'Network not found');
    return n;
  };

  function state(id: number) {
    const network = must(id);
    const problems = repo.problems(id);
    const links = repo.links(id);
    const a = analyze(problems, links);
    const solutions = repo.solutions(id).map((s) => ({ ...s, quality: quality(s), reach: reachOf(s.eases, a), leverage: leverage(s, a) }));
    return {
      network, problems, links, solutions,
      facts: repo.facts(id),
      messages: repo.messages(id),
      questions: repo.questions(id),
      groups: repo.groups(id),
      themes: repo.themes(id),
      briefs: repo.briefs(id),
      documents: repo.documents(id),
      boards: develop.boards(id),
      research: { available: canResearch() },
      background: backgroundStatus(id),
      analysis: { rootCauses: a.rootCauses, keyLinks: a.keyLinks, loops: a.loops, nodes: [...a.nodes.values()] },
    };
  }

  // ---------------------------------------------------------------- issue 24: judging in the background

  type ScoreChange = { id: number; title: string; before: number | null; after: number | null; at: number; by: 'background' | 'you' };
  const bg = {
    running: null as null | { nid: number; id: number },
    error: '', errorAt: 0,
    viewed: 0,
    judged: new Map<number, number>(),
    changes: new Map<number, ScoreChange[]>(),
  };
  const isLocal = (ref: string) => { try { return !!PROVIDERS[parseModel(ref).provider]?.local; } catch { return false; } };

  /**
   * Ideas whose judgement is out of date, strongest first: facts added since, about the idea's brief
   * or what it eases, or the whole situation (as the page's newFacts() counts them); or never judged.
   */
  function outOfDate(nid: number) {
    const facts = repo.facts(nid);
    const newest = facts.reduce((m, f) => Math.max(m, f.id), 0);
    const a = analyze(repo.problems(nid), repo.links(nid));
    const members = new Map<number, number[]>();
    const scopeOf = (s: Solution) => {
      if (s.briefId != null && !members.has(s.briefId)) members.set(s.briefId, briefInfo(nid, s.briefId)?.members ?? []);
      return new Set([...s.eases, ...(s.briefId != null ? members.get(s.briefId)! : [])]);
    };
    return repo.solutions(nid)
      .filter((s) => !s.aside)
      .filter((s) => {
        if (quality(s) == null) return true;
        if (s.factsSeen >= newest) return false;
        const scope = scopeOf(s);
        return facts.some((f) => f.id > s.factsSeen && (f.problemId == null || scope.has(f.problemId)));
      })
      .map((s) => ({ s, lev: leverage(s, a) as number | null }))
      .sort((x, y) => (y.lev ?? -1) - (x.lev ?? -1) || x.s.id - y.s.id);
  }
  const leverageOf = (nid: number, sid: number) => {
    const s = repo.getSolution(sid);
    return s ? (leverage(s, analyze(repo.problems(nid), repo.links(nid))) as number | null) : null;
  };
  /** Ideas whose leverage moved by 5 or more, newest last; the page lists the ones it hasn't shown. */
  function recordChange(nid: number, c: ScoreChange) {
    if (c.before != null && c.after != null && Math.abs(c.after - c.before) < 5) return;
    const list = [...(bg.changes.get(nid) ?? []).filter((x) => x.id !== c.id), c];
    bg.changes.set(nid, list.slice(-BACKGROUND.keepChanges));
  }
  function backgroundStatus(nid: number) {
    const n = repo.getNetwork(nid);
    const local = isLocal(deps.models().judge);
    return {
      on: !!n?.bgJudge, local,
      left: outOfDate(nid).length,
      running: bg.running?.nid === nid ? bg.running.id : null,
      judged: bg.judged.get(nid) ?? 0,
      changes: bg.changes.get(nid) ?? [],
      error: bg.error && Date.now() - bg.errorAt < BACKGROUND.backoffMs ? bg.error : '',
    };
  }

  /**
   * One step: if the local model has been free for a minute, judge the strongest out-of-date idea
   * (the network last opened first). Returns the idea judged, or null. Errors back off for 5 minutes.
   */
  async function backgroundTick(now = Date.now()) {
    if (bg.running || activity.inFlight) return null;
    if (now - activity.lastUser < BACKGROUND.idleMs) return null;
    if (bg.error && now - bg.errorAt < BACKGROUND.backoffMs) return null;
    if (!isLocal(deps.models().judge)) return null;
    const ids = repo.listNetworks().map((n: any) => n.id as number).sort((a, b) => Number(b === bg.viewed) - Number(a === bg.viewed));
    for (const nid of ids) {
      if (!repo.getNetwork(nid)?.bgJudge) continue;
      const next = outOfDate(nid)[0];
      if (!next) continue;
      bg.running = { nid, id: next.s.id };
      try {
        await background.run(true, () => judge(next.s.id));
        recordChange(nid, { id: next.s.id, title: next.s.title, before: next.lev, after: leverageOf(nid, next.s.id), at: Date.now(), by: 'background' });
        bg.judged.set(nid, (bg.judged.get(nid) ?? 0) + 1);
        bg.error = '';
      } catch (e: any) {
        bg.error = e?.message ?? String(e);
        bg.errorAt = Date.now();
      } finally {
        bg.running = null;
      }
      return next.s.id;
    }
    return null;
  }

  /**
   * One turn of a discussion, about one problem or (problemId null) the whole network.
   * With no text, the AI opens: how it understands the problem, and its questions.
   * Facts the user gives are saved and from then on reach every prompt; the problem
   * statement is rewritten to include them.
   */
  async function discuss(nid: number, problemId: number | null, text: string) {
    const n = must(nid);
    const problems = repo.problems(nid);
    const p = problemId != null ? problems.find((x) => x.id === problemId) : null;
    if (problemId != null && !p) throw new AppError(404, 'not_found', 'Problem not found');
    if (text) repo.addMessage(nid, problemId, 'you', text);
    const facts = repo.facts(nid);
    const history = repo.messages(nid).filter((m) => m.problemId === problemId && m.solutionId == null).slice(-16);
    const num = p ? problems.indexOf(p) + 1 : 0;
    const guess = text && wantsCauseGuess(repo.messages(nid).filter((m) => m.problemId === problemId && m.solutionId == null && m.role === 'you').length);
    // Questions still waiting in this thread's scope, so the model can say which the user just answered.
    const open = text ? repo.questions(nid).filter((q) => q.problemId === problemId && q.status !== 'answered').slice(-12) : [];
    const user = [
      ctx(n.context, facts),
      networkText(problems, repo.links(nid), facts),
      p ? `We are discussing problem ${num}: ${p.title}\nCurrent statement: ${p.detail || '(none)'}` : 'We are discussing the situation and the network as a whole.',
      history.length ? `The conversation so far:\n${history.map((m) => `${m.role === 'you' ? 'User' : 'You'}: ${m.text}`).join('\n')}` : '',
      open.length ? `OPEN QUESTIONS (waiting for an answer or for research):\n${open.map((q) => `#${q.id}: ${q.text}`).join('\n')}` : '',
      text
        ? `Respond to the user's latest message. Put any new facts or constraints it contains in "facts".${open.length ? ' In "answered", give the numbers of the open questions it answers.' : ' "answered" must be empty.'}`
        : `Open the discussion: in one sentence say how you currently understand ${p ? 'this problem' : 'the situation'}, then ask the 2–3 questions whose answers would most change which solutions are possible. "facts" must be empty.`,
      guess ? MOVES['cause-guess'] : '"causeGuess" and "wouldDisprove" must be empty strings this turn.',
      LANG,
    ].filter(Boolean).join('\n\n');
    const v = await ask(deps.models().map, DISCUSS_SYSTEM, user, 'discuss', 0.5, 1500);
    if (text) {
      // A fact already known (near-exact, no new figure) is not added again.
      const known = repo.facts(nid).map((f) => f.text);
      for (const f of (Array.isArray(v?.facts) ? v.facts : []).slice(0, 6)) {
        const t = String(f).trim().slice(0, 300);
        if (!t || known.some((k) => repeatOf(t, k))) continue;
        repo.addFact(nid, problemId, t);
        known.push(t);
      }
      // Small models sometimes label the field ("facts: …"); keep only the statement.
      const detail = shorten(String(v?.detail ?? '').trim().replace(/^\s*(facts|detail|statement|problem|restated)\s*:\s*/i, ''), 600);
      if (p && detail) repo.rewriteProblem(p.id, detail);
    }
    const have = new Set(problems.map((x) => x.title.toLowerCase()));
    const suggestions = (Array.isArray(v?.newProblems) ? v.newProblems : [])
      .map((s: any) => ({ title: tidy(s?.title, 140), detail: shorten(s?.detail, 400) }))
      .filter((s: any) => s.title && !have.has(s.title.toLowerCase()))
      .slice(0, 3);
    // Issue 20: what the user answered here leaves the waiting list (only ids that were offered count).
    if (text) {
      const offered = new Set(open.map((q) => q.id));
      for (const id of ints(v?.answered)) {
        if (offered.has(id)) repo.updateQuestion(id, { status: 'answered', answer: `Answered in Discuss: ${text.slice(0, 1000)}` });
      }
    }
    // The questions asked in the reply go straight into Research, as do any extra research questions.
    // Gemma 12B sometimes echoes the OPEN QUESTIONS list into "asked" as one item ("#64: …\n#65: …"): split it, strip the labels.
    const asked = (Array.isArray(v?.asked) ? v.asked : []).flatMap((t: unknown) => String(t ?? '').split(/\n+/))
      .map((t: string) => t.replace(/^\s*(?:#\d+\s*[:.)-]|\d+[.)]|[-•*])\s*/, '').trim())
      .filter((t: string) => t.length > 10).slice(0, 4)
      .map((t: string) => ({ text: t.slice(0, 400), why: 'Asked in Discuss.', kind: 'research' }));
    const extra = (Array.isArray(v?.researchQuestions) ? v.researchQuestions : []).slice(0, 3)
      .map((q: any) => ({ text: String(q?.text ?? '').trim().slice(0, 400), why: String(q?.why ?? '').trim().slice(0, 300), kind: q?.kind === 'data' ? 'data' : 'research' }));
    addQuestions(nid, problemId, [...asked, ...extra]);
    const said = String(v?.reply ?? '').trim().slice(0, 1500);
    const cause = guess ? causeGuessText(v?.causeGuess, v?.wouldDisprove) : '';
    const reply = [said, cause].filter(Boolean).join('\n\n') || 'Tell me more.';
    repo.addMessage(nid, problemId, 'ai', reply, suggestions);
    return state(nid);
  }

  /**
   * Issue 19, principle 2, run with the link review: is a problem missing from the map, and are
   * two problems really one? Suggestions only; nothing changes until the user ticks them.
   * A failure here never costs the user the link review, so it returns empty lists instead.
   */
  async function checkStructure(n: { context: string; id: number }, problems: Problem[], links: Link[]) {
    if (problems.length < 3) return { newProblems: [], duplicates: [] };
    const facts = repo.facts(n.id);
    const user = [ctx(n.context, facts), networkText(problems, links, facts), MOVES.structure, LANG].filter(Boolean).join('\n\n');
    let v: any;
    try { v = await ask(deps.models().map, MAP_SYSTEM, user, 'structure', 0.2, 1500); } catch { return { newProblems: [], duplicates: [] }; }
    const have = problems.map((p) => words(p.title));
    const newProblems = (Array.isArray(v?.missing) ? v.missing : [])
      .map((x: any) => ({ title: tidy(x?.title, 140), detail: shorten(x?.detail, 400) }))
      // Not one already on the list under a slightly different name.
      .filter((x: any) => x.title && have.every((w) => overlap(w, words(x.title)) < 0.5))
      .slice(0, 2);
    const seen = new Set<string>();
    const duplicates = (Array.isArray(v?.duplicates) ? v.duplicates : [])
      .map((x: any) => ({ a: problems[Number(x?.a) - 1]?.id, b: problems[Number(x?.b) - 1]?.id, why: String(x?.why ?? '').trim().slice(0, 300) }))
      .filter((x: any) => x.a && x.b && x.a !== x.b)
      // A cause and its effect are not one problem. Gemma 12B offered such pairs on the clean MFBB map,
      // either already linked or with a causal reason ("primary driver", "fixing 8 would resolve 7"), 2026-11-30.
      .filter((x: any) => !links.some((l) => (l.from === x.a && l.to === x.b) || (l.from === x.b && l.to === x.a)) && !CAUSAL.test(x.why))
      .filter((x: any) => { const k = [x.a, x.b].sort((p, q) => p - q).join('-'); return !seen.has(k) && !!seen.add(k); })
      .slice(0, 2);
    return { newProblems, duplicates };
  }

  /**
   * One turn of a discussion about one idea. With no text, the AI opens: the idea's weakest
   * point and its questions. Facts the user gives are saved for the whole situation. When the
   * user's answer changes the idea, the AI's rewrite is offered as a revision, never applied.
   */
  async function discussIdea(sid: number, text: string) {
    const s = repo.getSolution(sid);
    if (!s) throw new AppError(404, 'not_found', 'Idea not found');
    const nid = s.networkId;
    const n = must(nid);
    if (text) repo.addMessage(nid, null, 'you', text, [], sid);
    const problems = repo.problems(nid);
    const facts = repo.facts(nid);
    const num = (id: number) => problems.findIndex((p) => p.id === id) + 1;
    const info = s.briefId != null ? briefInfo(nid, s.briefId) : null;
    const history = repo.messages(nid).filter((m) => m.solutionId === sid).slice(-16);
    const q = s.originality != null ? `The jury's view: originality ${s.originality}/5, feasibility ${s.feasibility}/5, impact ${s.impact}/5. ${s.reason ?? ''}` : '';
    const user = [
      ctx(n.context, facts),
      networkText(problems, repo.links(nid), facts),
      info ? info.text : '',
      `The idea we are discussing:\n${s.title}: ${s.pitch}${s.eases.length ? `\nThe jury says it directly eases problem${s.eases.length > 1 ? 's' : ''} ${s.eases.map(num).join(', ')}.` : ''}`,
      q,
      history.length ? `The conversation so far:\n${history.map((m) => `${m.role === 'you' ? 'User' : 'You'}: ${m.text}`).join('\n')}` : '',
      text
        ? "Respond to the user's latest message. Put any new facts about the situation in \"facts\". If it changes the idea, set changed to true and rewrite the idea."
        : 'Open the discussion: in one sentence say what you think is the weakest point of this idea, then ask the 2–3 questions whose answers would most change whether it can work. "changed" must be false and "facts" empty.',
      LANG,
    ].filter(Boolean).join('\n\n');
    const v = await ask(deps.models().map, DISCUSS_IDEA_SYSTEM, user, 'discussIdea', 0.5, 1500);
    const suggestions: { title: string; detail: string; kind: 'revision' }[] = [];
    if (text) {
      // Gemma repeats facts from earlier turns despite "LATEST message only": skip what is already known.
      const known = facts.map((f) => f.text);
      for (const f of (Array.isArray(v?.facts) ? v.facts : []).slice(0, 6)) {
        const t = String(f).trim().slice(0, 300);
        if (!t || known.some((k) => repeatOf(t, k))) continue;
        repo.addFact(nid, null, t);
        known.push(t);
      }
      const title = tidy(v?.title, 140) || s.title;
      const pitch = String(v?.pitch ?? '').trim().replace(/^\s*(pitch|idea|revised)\s*:\s*/i, '').slice(0, 800);
      // The model's "changed" flag is unreliable (Gemma 12B rewrote title and pitch and said false,
      // measured 2026-11-15), so the rewrite itself decides: a new title, or a pitch that differs.
      const sim = overlap(words(pitch), words(s.pitch));
      const differs = title.toLowerCase() !== s.title.toLowerCase() || sim < (v?.changed === true ? 0.95 : 0.6);
      if (pitch && differs) suggestions.push({ title, detail: pitch, kind: 'revision' });
    }
    const reply = String(v?.reply ?? '').trim().slice(0, 1500) || 'Tell me more.';
    repo.addMessage(nid, null, 'ai', reply, suggestions, sid);
    return state(nid);
  }

  /** Accept a revision from a discussion: change the idea, or keep both (a new idea branched from it). Judged again either way. */
  async function reviseIdea(sid: number, title: string, pitch: string, asNew: boolean) {
    const s = repo.getSolution(sid);
    if (!s) throw new AppError(404, 'not_found', 'Idea not found');
    if (!title || !pitch) throw new AppError(400, 'empty', 'The revision is empty');
    let target = sid;
    if (asNew) {
      target = repo.addSolution({ networkId: s.networkId, title, pitch, kind: 'ideate', targetId: s.targetId, parents: [sid], briefId: s.briefId });
    } else {
      repo.updateSolution(sid, title, pitch);
    }
    repo.clearRevisions(sid);
    await judge(target);
    return { ...state(s.networkId), selected: target };
  }

  /** Facts read from results: problem numbers → ids (none or "general" → the default). */
  function resolveFacts(nid: number, facts: { text: string; source: string; confidence: string; problem?: number }[], defaultPid: number | null, defaultSource = '') {
    const problems = repo.problems(nid);
    return facts.map((f) => ({
      text: f.text, source: f.source || defaultSource, confidence: f.confidence,
      problemId: f.problem === 0 ? null : f.problem && problems[f.problem - 1] ? problems[f.problem - 1].id : defaultPid,
    }));
  }

  /**
   * Facts that came back without a problem, when no default applies: the local
   * model says which problem each bears on (0 = the situation as a whole).
   * On failure they stay on the whole situation, to be placed by hand.
   */
  async function placeFacts(nid: number, facts: { text: string; problemId: number | null }[], untagged: boolean[]) {
    const problems = repo.problems(nid);
    const todo = facts.map((f, i) => i).filter((i) => untagged[i] && facts[i].problemId == null);
    if (!problems.length || !todo.length) return facts;
    const user = [
      ctx(must(nid).context),
      `The problems (use these numbers):\n${problems.map((p, i) => `${i + 1}. ${p.title}${p.detail ? ` — ${p.detail.slice(0, 200)}` : ''}`).join('\n')}`,
      `The facts:\n${todo.map((i, k) => `${k + 1}. ${facts[i].text}`).join('\n')}`,
      'For each fact, give the number of the problem it bears on most directly. Give 0 only if it is about the situation as a whole and no one problem more than the others.',
    ].filter(Boolean).join('\n\n');
    const v = await ask(deps.models().map, 'You sort facts under the problems they bear on. You add nothing.', user, 'placefacts', 0, 800);
    for (const t of Array.isArray(v?.places) ? v.places : []) {
      const i = todo[Number(t?.fact) - 1];
      const p = problems[Number(t?.problem) - 1];
      if (i != null && p) facts[i] = { ...facts[i], problemId: p.id };
    }
    return facts;
  }

  /**
   * Tidy facts: find facts said more than once and propose one wording for each set.
   * Word overlap only picks the pairs worth asking about (Jaccard ≥ 0.35, across problems
   * too); near-exact repeats (≥ 0.75, no figure the other lacks) need no model. The model
   * judges the rest pair by pair and writes the merged wording. Nothing is saved here.
   */
  async function findRepeats(nid: number) {
    must(nid);
    const facts = repo.facts(nid);
    const w = facts.map((f) => words(f.text));
    const sure: [number, number][] = [], ask_: [number, number][] = [];
    for (let i = 0; i < facts.length; i++) for (let j = i + 1; j < facts.length; j++) {
      const o = overlap(w[i], w[j]);
      if (o < 0.35) continue;
      (nearSame(facts[i].text, facts[j].text) ? sure : ask_).push([i, j]);
    }
    const same = [...sure];
    const model = deps.models().map;
    for (let k = 0; k < ask_.length; k += 15) {
      const chunk = ask_.slice(k, k + 15);
      const user = [
        `Below are pairs of facts gathered for the same piece of work. For each pair, say whether they are the SAME fact said twice.`,
        `Same: they make the same claim about the same thing (the same measure, group, place and time), even if worded differently or one is more precise or adds a source.`,
        `Different: they measure different things, or are about a different group or scheme (for example "Skills Bootcamps" and "Digital Skills Bootcamps" are different schemes), a different year, a different place, or give different figures for the same thing. One fact that only contains part of the other is different unless it adds nothing. When in doubt, say different.`,
        chunk.map(([i, j], n) => `Pair ${n + 1}:\nA: ${facts[i].text}\nB: ${facts[j].text}`).join('\n\n'),
      ].join('\n\n');
      const v = await ask(model, 'You compare facts carefully and only call two facts the same when they truly are.', user, 'samefacts', 0, 1200);
      for (const r of Array.isArray(v?.pairs) ? v.pairs : []) {
        const p = chunk[Number(r?.pair) - 1];
        if (p && r?.same === true) same.push(p);
      }
    }
    // Join pairs into sets (A=B and B=C makes one set).
    const root = facts.map((_, i) => i);
    const find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i])));
    for (const [i, j] of same) root[find(i)] = find(j);
    const sets = new Map<number, number[]>();
    for (const [i, j] of same) for (const x of [i, j]) {
      const r = find(x);
      if (!sets.has(r)) sets.set(r, []);
      if (!sets.get(r)!.includes(x)) sets.get(r)!.push(x);
    }
    const groups = [...sets.values()].map((g) => g.sort((a, b) => a - b).map((i) => facts[i]));
    // A set is "exact" when every member is a near-exact repeat of the fullest one.
    const fullest = (g: Fact[]) => [...g].sort((a, b) => figures(b.text).size - figures(a.text).size || b.text.length - a.text.length)[0];
    const exact = groups.map((g) => g.every((f) => f === fullest(g) || nearSame(f.text, fullest(g).text)));
    const texts = groups.map((g, k) => (exact[k] ? fullest(g).text : ''));
    const need = groups.map((_, k) => k).filter((k) => !exact[k]);
    for (let k = 0; k < need.length; k += 8) {
      const chunk = need.slice(k, k + 8);
      const user = [
        'Each group below is the same fact said more than once. Write each group as ONE fact: keep every figure, date, name and qualifier, in its most precise form (46.3% rather than "almost half"). Add nothing that is not in the group. One or two sentences. British English.',
        chunk.map((g, n) => `Group ${n + 1}:\n${groups[g].map((f) => `- ${f.text}`).join('\n')}`).join('\n\n'),
      ].join('\n\n');
      const v = await ask(model, 'You merge repeated facts into one without losing or adding anything.', user, 'mergefacts', 0, 2000);
      for (const r of Array.isArray(v?.groups) ? v.groups : []) {
        const g = chunk[Number(r?.group) - 1];
        if (g != null) texts[g] = String(r?.text ?? '').trim().slice(0, 400);
      }
    }
    const merges = groups.map((g, k) => {
      const text = texts[k] || fullest(g).text;
      const lost = lostFigures(text, g.map((f) => f.text));
      const pids = g.map((f) => f.problemId).filter((p): p is number => p != null);
      return {
        keep: g[0].id,
        drop: g.slice(1).map((f) => f.id),
        facts: g.map((f) => ({ id: f.id, text: f.text, source: f.source, problemId: f.problemId })),
        text,
        problemId: g[0].problemId ?? pids[0] ?? null,
        exact: exact[k],
        ticked: exact[k] && !lost.length,
        warning: lost.length ? `The merged wording leaves out ${lost.join(', ')}. Check it before ticking.` : g.length > 4 ? 'A big set: check these really are all the same.' : '',
      };
    });
    return { proposal: { merges, facts: facts.length } };
  }

  /** How the facts of a set combine: the user's own word stands; otherwise every source and the surest confidence. */
  function combined(g: Fact[]) {
    const own = g.some((f) => !f.source);
    const sources = [...new Set(g.map((f) => f.source).filter(Boolean))].join('; ').slice(0, 300);
    const conf = own ? '' : [...g].sort((a, b) => (CONFIDENCE_RANK[a.confidence] ?? 1) - (CONFIDENCE_RANK[b.confidence] ?? 1))[0].confidence;
    return {
      source: own ? '' : sources,
      confidence: conf,
      questionId: g.find((f) => f.questionId != null)?.questionId ?? null,
      documentId: g.find((f) => f.documentId != null)?.documentId ?? null,
    };
  }

  /**
   * Issue 21: research kept bringing back what the network already holds. Before a review is shown, facts already
   * held (`repeatOf()`) are dropped and counted; facts sharing about half their words with one held (and adding no
   * figure) are marked `similar`, with that fact, and the page leaves them unticked; questions already on the list
   * in other words are dropped.
   */
  function screen<T extends { facts: any[]; questions?: string[] }>(nid: number, p: T) {
    const held = repo.facts(nid).map((f) => ({ text: f.text, w: words(f.text) }));
    const facts: any[] = [];
    let repeats = 0;
    for (const f of p.facts) {
      if (held.some((k) => repeatOf(f.text, k.text))) { repeats++; continue; }
      const w = words(f.text);
      let best = 0, like = '';
      for (const k of held) { const o = overlap(w, k.w); if (o > best) { best = o; like = k.text; } }
      facts.push(best >= 0.4 && subset(figures(f.text), figures(like)) ? { ...f, similar: like } : f);
    }
    const asked = repo.questions(nid).map((q) => words(q.text));
    const questions = p.questions?.filter((t) => !asked.some((h) => sameQuestion(h, words(t))));
    return { ...p, facts, repeats: ((p as any).repeats ?? 0) + repeats, ...(questions ? { questions } : {}) };
  }

  /** Read pasted results, screened against what the network already holds. Nothing is saved yet. */
  async function readResults(qid: number, b: any) {
    const r = await readRaw(qid, b);
    const q = repo.getQuestion(qid)!;
    return { ...r, proposal: screen(q.networkId, r.proposal as any) };
  }

  /** Read pasted results: the RESULTS block if there is one, otherwise the model pulls the facts out. */
  async function readRaw(qid: number, b: any) {
    const q = repo.getQuestion(qid);
    if (!q) throw new AppError(404, 'not_found', 'Question not found');
    const text = str(b.text, 60_000);
    if (!text) throw new AppError(400, 'empty', 'Paste the results first');
    const parsed = parseResults(text);
    if (parsed) {
      const facts = resolveFacts(q.networkId, parsed.facts, q.problemId);
      return { proposal: { ...parsed, problems: notOnList(parsed.problems, repo.problems(q.networkId)), facts: await placeFacts(q.networkId, facts, parsed.facts.map((f) => f.problem === undefined)) }, via: 'format' };
    }
    const n = must(q.networkId);
    const user = [
      ctx(n.context),
      `The question that was researched:\n${q.text}`,
      `The report:\n---\n${text.slice(0, 30_000)}\n---`,
      `The problems we are working on:\n${repo.problems(q.networkId).map((p, i) => `${i + 1}. ${p.title}`).join('\n') || '(none yet)'}`,
      'Pull out the answer, the specific facts that matter, with their sources, and any new questions worth researching. Note any problem the report plainly reveals that is not on the list above (usually none). Only what the report says; add nothing.',
      LANG,
    ].filter(Boolean).join('\n\n');
    const v = await ask(deps.models().map, 'You are a careful analyst who extracts facts from research reports without adding anything.', user, 'results', 0.1, 2500);
    const facts = (Array.isArray(v?.facts) ? v.facts : []).map((f: any) => ({
      text: String(f?.text ?? '').trim().slice(0, 400), source: String(f?.source ?? '').trim().slice(0, 300),
      confidence: String(f?.confidence ?? '').trim().toLowerCase().replace(/[^a-z]/g, '').slice(0, 10),
      problemId: q.problemId,
    })).filter((f: any) => f.text).slice(0, 15);
    await placeFacts(q.networkId, facts, facts.map(() => true));
    return {
      proposal: { problems: notOnList(Array.isArray(v?.newProblems) ? v.newProblems : [], repo.problems(q.networkId)), answer: String(v?.answer ?? '').trim().slice(0, 1200), facts, questions: (Array.isArray(v?.questions) ? v.questions : []).map((x: unknown) => String(x).trim()).filter(Boolean).slice(0, 5) },
      via: 'ai',
    };
  }

  // ---- "Research now" (issue 20): Gemini with Google Search, in the background
  const NO_KEY = '“Research now” needs a free Gemini API key. Open the idea boards, then Settings, and paste it under Google Gemini.';
  const canResearch = () => !!deps.research?.key();
  const researchQueue = createQueue(2, async (qid) => {
    const q = repo.getQuestion(qid);
    if (!q || q.autoStatus !== 'queued') return;
    repo.setAuto(qid, 'running');
    const t0 = Date.now();
    try {
      const key = deps.research?.key();
      if (!key) throw new ResearchError('no_key', NO_KEY);
      const prompt = researchPrompt(state(q.networkId) as any, q, 'research');
      const g = await geminiSearch({ key, system: researchSkill(), prompt, base: deps.research?.base?.(), fetchFn: deps.research?.fetchFn });
      const r: any = await readResults(qid, { text: g.text });
      // Facts whose source the search did not return are flagged; readResults() has already dropped facts held.
      const facts = checkSources(r.proposal.facts, g);
      if (repo.getQuestion(qid)?.autoStatus !== 'running') return; // dismissed or deleted meanwhile
      repo.setAuto(qid, 'done', { result: {
        ...r.proposal, facts, via: 'gemini',
        sites: g.sites.map((x) => x.domain), searched: g.queries, seconds: Math.round((Date.now() - t0) / 1000),
      } });
      if (q.status === 'open') repo.updateQuestion(qid, { status: 'researching' });
    } catch (e: any) {
      const plain = e instanceof ResearchError || e instanceof AppError ? e.message : 'Something went wrong while researching: ' + String(e?.message ?? e).slice(0, 200);
      if (repo.getQuestion(qid)) repo.setAuto(qid, 'failed', { error: plain });
    }
  });
  function queueResearch(qid: number) {
    repo.setAuto(qid, 'queued');
    researchQueue.add(qid);
  }

  /** The local model reads a document or notes and proposes facts tagged to problems. */
  async function extractFromText(nid: number, title: string, text: string) {
    const n = must(nid);
    const problems = repo.problems(nid);
    const user = [
      ctx(n.context),
      `The problems we are working on (use these numbers):\n${problems.map((p, i) => `${i + 1}. ${p.title}`).join('\n') || '(none yet)'}`,
      `The document “${title}”:\n---\n${text.slice(0, 40_000)}\n---`,
      'Pick out the facts in this document that bear on the problems or the situation: objectives, obligations, targets, rules, dates, money, people and who decides. Tag each with the number of the problem it bears on, or 0 for the situation as a whole. Note problems it reveals that are not on the list. Only what the document says; add nothing.',
      LANG,
    ].filter(Boolean).join('\n\n');
    const v = await ask(deps.models().map, 'You are a careful analyst who reads unstructured documents and extracts the facts that matter, without adding anything.', user, 'docfacts', 0.1, 3000);
    const facts = (Array.isArray(v?.facts) ? v.facts : []).map((f: any) => ({
      text: String(f?.text ?? '').trim().slice(0, 400),
      source: String(f?.source ?? '').trim().slice(0, 200) || title,
      confidence: String(f?.confidence ?? '').trim().toLowerCase().replace(/[^a-z]/g, '').slice(0, 10),
      problem: Number(f?.problem) || undefined,
    })).filter((f: any) => f.text).slice(0, 25);
    const have = new Set(problems.map((p) => p.title.toLowerCase()));
    return {
      answer: String(v?.summary ?? '').trim().slice(0, 1200),
      facts: resolveFacts(nid, facts, null, title),
      problems: (Array.isArray(v?.newProblems) ? v.newProblems : [])
        .map((p: any) => ({ title: tidy(p?.title, 140), detail: shorten(p?.detail, 400) }))
        .filter((p: any) => p.title && !have.has(p.title.toLowerCase())).slice(0, 5),
      questions: (Array.isArray(v?.questions) ? v.questions : []).map((x: unknown) => String(x).trim()).filter(Boolean).slice(0, 5),
    };
  }

  /** Save what was ticked in a review: facts (each on its problem, or the whole situation), new problems, new questions. */
  function saveTicked(nid: number, b: any, o: { defaultProblem: number | null; source: string; questionId?: number; documentId?: number; kind: string }) {
    const mine = (pid: unknown) => (Number.isInteger(pid) && repo.getProblem(pid as number)?.networkId === nid ? (pid as number) : null);
    // The same research pasted twice should not double the facts: near-exact repeats are skipped.
    const known = repo.facts(nid).map((f) => f.text);
    for (const f of (Array.isArray(b.facts) ? b.facts : []).slice(0, 40)) {
      const text = str(f?.text, 400);
      if (!text || known.some((k) => repeatOf(text, k))) continue;
      known.push(text);
      const pid = f && 'problemId' in f ? mine(f.problemId) : o.defaultProblem;
      repo.addFact(nid, pid, text, { source: str(f?.source, 300) || o.source, confidence: str(f?.confidence, 10), questionId: o.questionId, documentId: o.documentId });
    }
    for (const p of (Array.isArray(b.problems) ? b.problems : []).slice(0, 5)) {
      const title = str(p?.title, 140);
      if (title) repo.addProblem(nid, title, str(p?.detail, STATEMENT_MAX));
    }
    addQuestions(nid, o.defaultProblem, (Array.isArray(b.questions) ? b.questions : []).slice(0, 5).map((t: unknown) => ({ text: str(t, 400), kind: o.kind })));
  }

  /** Add research questions, skipping any already on the list in other words (answered or not). */
  function addQuestions(nid: number, problemId: number | null, list: { text: string; why?: string; kind?: string }[]) {
    const have = repo.questions(nid).map((q) => words(q.text));
    let added = 0;
    for (const q of list) {
      const w = words(q.text);
      if (!q.text || have.some((h) => sameQuestion(h, w))) continue;
      if (repo.addQuestion(nid, { problemId, text: q.text, why: q.why ?? '', kind: q.kind }) != null) { have.push(w); added++; }
    }
    return added;
  }

  /** Model numbers → problem ids; anything out of range is dropped. */
  const toIds = (problems: Problem[], nums: unknown) => [...new Set(ints(nums).filter((n) => n >= 1 && n <= problems.length).map((n) => problems[n - 1].id))];

  async function judge(solutionId: number) {
    const s = repo.getSolution(solutionId);
    if (!s) throw new AppError(404, 'not_found', 'Solution not found');
    const n = must(s.networkId);
    const problems = repo.problems(n.id);
    const brief = s.briefId != null ? briefInfo(n.id, s.briefId) : null;
    // Judged before? Then name the facts learned since, one by one: buried among sixty others,
    // Gemma 12B kept feasibility 5 for ideas that a new fact ruled out (measured 2026-11-15).
    // Issue 23: only the newer facts the page counts (newFacts()): about the idea's brief or what it
    // eased last time, or the whole situation. Everything before the brief is the same for every idea,
    // so Ollama reuses its reading of it and reads only what follows: keep that part short. Judging
    // NEETs ideas went from ~50 s each (25k tokens read every time) to ~16 s (2026-12-08).
    const scope = new Set([...(brief?.members ?? []), ...s.eases]);
    const newer = s.originality != null ? repo.facts(n.id).filter((f) => f.id > s.factsSeen && (!scope.size || f.problemId == null || scope.has(f.problemId))) : [];
    const user = [
      ctx(n.context, repo.facts(n.id)), networkText(problems, repo.links(n.id), repo.facts(n.id)),
      brief ? `This idea was written for a brief. Treat its constraints as hard limits and judge impact against what good looks like. Still list every problem on the map the idea would directly ease, not only the brief's.\n${brief.text}` : '',
      `The solution:\n${s.title}: ${s.pitch}`,
      newer.length ? `Facts learned since this solution was last judged. Check it against each one. If the solution, as written, explicitly needs something one of these rules out (a person, body, resource, date or permission it names), feasibility is 1 and the reason must start by naming that fact. Do not assume it needs anything it does not mention: a fact about something the solution does not use changes nothing:\n${newer.map((f) => `- ${f.text}`).join('\n')}` : '',
      LANG,
    ].filter(Boolean).join('\n\n');
    const v = await ask(deps.models().judge, NETWORK_JUDGE, user, 'judge', 0.2, 600);
    repo.saveJudgement(s.id, {
      originality: clampScore(v?.originality), feasibility: clampScore(v?.feasibility), impact: clampScore(v?.impact),
      reason: clip(v?.reason, 900), eases: toIds(problems, v?.eases),
    });
  }

  /** A brief as prompt text, with the problems it covers. */
  function briefInfo(nid: number, briefId: number) {
    const b = repo.briefs(nid).find((x) => x.id === briefId);
    if (!b) return null;
    const problems = repo.problems(nid);
    const num = (id: number) => problems.findIndex((p) => p.id === id) + 1;
    const g = b.groupId != null ? repo.groups(nid).find((x) => x.id === b.groupId) : null;
    const members = g ? g.members : b.problemId != null ? [b.problemId] : [];
    const list = (title: string, xs: string[]) => (xs.length ? `${title}:\n${xs.map((x) => `- ${x}`).join('\n')}` : '');
    const text = [
      `The brief (covers problem${members.length > 1 ? 's' : ''} ${members.map(num).join(', ')}${g ? `, the group "${g.name}"` : ''}):`,
      `Challenge: ${b.challenge}`,
      b.bottleneckId != null && num(b.bottleneckId) > 0 ? `The bottleneck (the constraint that limits the rest): problem ${num(b.bottleneckId)}. ${b.bottleneck}` : '',
      list('Constraints (hard limits)', b.constraints), list('What good looks like', b.criteria), list('Openings', b.openings),
    ].filter(Boolean).join('\n');
    return { brief: b, members, text };
  }

  /** Three ideas for an agreed brief. The jury then checks each against every problem on the map. */
  async function ideateFromBrief(nid: number, briefId: number) {
    const n = must(nid);
    const info = briefInfo(nid, briefId);
    if (!info) throw new AppError(404, 'not_found', 'Brief not found');
    if (info.brief.status !== 'agreed') throw new AppError(400, 'not_agreed', 'Agree the brief first');
    const problems = repo.problems(nid);
    const existing = repo.solutions(nid).filter((x) => x.briefId === briefId).map((x) => `- ${x.title}`).slice(-30);
    const user = [
      ctx(n.context, repo.facts(nid)),
      networkText(problems, repo.links(nid), repo.facts(nid)),
      info.text,
      IDEATE_FROM_BRIEF,
      existing.length ? `Ideas already written for this brief (do not repeat or lightly reword them):\n${existing.join('\n')}` : '',
      RESPECT, LANG,
    ].filter(Boolean).join('\n\n');
    const v = await ask(deps.models().ideate, STRATEGIST, user, 'ideate', 0.9, 2000);
    const ideas = (Array.isArray(v?.ideas) ? v.ideas : []).slice(0, 3).filter((i: any) => tidy(i?.title, 140));
    if (!ideas.length) throw new AppError(502, 'llm_failed', 'The model returned no ideas');
    const ids = ideas.map((i: any) => repo.addSolution({
      networkId: nid, title: tidy(i.title, 140), pitch: String(i.pitch ?? '').trim().slice(0, 800), kind: 'ideate',
      targetId: info.members[0] ?? null, claimed: toIds(problems, i.eases), briefId,
    }));
    await Promise.all(ids.map((id: number) => judge(id)));
    return ids;
  }

  /**
   * The core ideas for an agreed brief: a wide brainstorm, gathered into 3–5 distinct strategies.
   * The cores are judged; the rough ideas are kept set aside ("also considered"), never judged.
   */
  async function coreIdeas(nid: number, briefId: number) {
    const n = must(nid);
    const info = briefInfo(nid, briefId);
    if (!info) throw new AppError(404, 'not_found', 'Brief not found');
    if (info.brief.status !== 'agreed') throw new AppError(400, 'not_agreed', 'Agree the brief first');
    const problems = repo.problems(nid);
    const base = [ctx(n.context, repo.facts(nid)), networkText(problems, repo.links(nid), repo.facts(nid)), info.text];
    const b = await ask(deps.models().ideate, STRATEGIST, [...base, BRAINSTORM_INSTRUCTIONS, RESPECT, LANG].filter(Boolean).join('\n\n'), 'brainstorm', 1.0, 2000);
    const rough = (Array.isArray(b?.ideas) ? b.ideas : []).map((i: any) => ({ title: tidy(i?.title, 140), pitch: String(i?.pitch ?? '').trim().slice(0, 400) })).filter((i: any) => i.title).slice(0, 12);
    if (rough.length < 3) throw new AppError(502, 'llm_failed', 'The model returned too few ideas');
    const elsewhere = repo.solutions(nid).filter((x) => x.core && !x.aside && x.briefId !== briefId);
    const elsewhereText = elsewhere.length ? `Core ideas already written for other briefs:\n${elsewhere.map((x) => `- ${x.title}`).join('\n')}\nWhere one of these already does what this brief needs, do not write it again: give this brief the approaches that are distinct to it.` : '';
    const roughText = `Rough ideas:\n${rough.map((r: any, i: number) => `${i + 1}. ${r.title}: ${r.pitch}`).join('\n')}`;
    const c = await ask(deps.models().ideate, STRATEGIST, [...base, roughText, elsewhereText, CORE_INSTRUCTIONS, RESPECT, LANG].filter(Boolean).join('\n\n'), 'cores', 0.5, 2500);
    const cores = (Array.isArray(c?.cores) ? c.cores : []).filter((x: any) => tidy(x?.title, 140)).slice(0, 5);
    if (!cores.length) throw new AppError(502, 'llm_failed', 'The model returned no core ideas');
    const target = info.members[0] ?? null;
    const roughIds = rough.map((r: any) => repo.addSolution({ networkId: nid, title: r.title, pitch: r.pitch, kind: 'ideate', targetId: target, briefId }));
    repo.setAside(roughIds, true);
    const ids = cores.map((x: any) => {
      const actions = (Array.isArray(x.actions) ? x.actions : []).map((a: unknown) => String(a).replace(/\*\*|__/g, '').trim().replace(/[.;]+$/, '')).filter(Boolean).slice(0, 4);
      const pitch = [String(x.approach ?? '').trim(), ...actions.map((a: string) => `• ${a}.`)].filter(Boolean).join('\n').slice(0, 1500);
      const parents = ints(x.gathers).filter((k) => k >= 1 && k <= roughIds.length).map((k) => roughIds[k - 1]);
      const id = repo.addSolution({ networkId: nid, title: tidy(x.title, 140), pitch, kind: 'ideate', targetId: target, parents: [...new Set(parents)], claimed: toIds(problems, x.eases), briefId });
      repo.markCore(id);
      return id;
    });
    await Promise.all(ids.map((id: number) => judge(id)));
    if (elsewhere.length) await checkOverlaps(nid);
    return ids;
  }

  /**
   * Which ideas in play are the same idea. The model groups them, and every idea's flags are replaced.
   */
  async function checkOverlaps(nid: number) {
    const n = must(nid);
    // Issue 26: every idea in play, combined ones and ideas in the same brief included (it was only
    // core ideas, across briefs, so combined ideas were never compared with each other).
    const ideas = repo.solutions(nid).filter((x) => !x.aside);
    for (const x of repo.solutions(nid)) if (x.overlaps.length) repo.setOverlaps(x.id, [], '');
    if (ideas.length < 2) return 0;
    const problems = repo.problems(nid);
    const num = (id: number) => problems.findIndex((p) => p.id === id) + 1;
    const briefs = repo.briefs(nid);
    const label = (x: Solution) => {
      if (x.briefId == null) return x.combined ? 'combined from several briefs' : 'no brief';
      const b = briefs.find((y) => y.id === x.briefId);
      return `brief: ${b?.problemId != null ? `problem ${num(b.problemId)}` : 'a group'}`;
    };
    const list = ideas.map((x, i) => `${i + 1}. [${label(x)}] ${x.title}: ${x.pitch.replace(/\n/g, ' ')}`).join('\n\n');
    const v = await ask(deps.models().map, 'You are a careful analyst. You compare ideas by what they would actually do, not by their wording.', [ctx(n.context, []), `Ideas:\n${list}`, OVERLAP_INSTRUCTIONS, LANG].filter(Boolean).join('\n\n'), 'overlaps', 0.1, 1200);
    let found = 0;
    for (const g of Array.isArray(v?.groups) ? v.groups : []) {
      const members = [...new Set(ints(g?.ideas))].filter((k) => k >= 1 && k <= ideas.length).map((k) => ideas[k - 1]);
      if (members.length < 2) continue;
      // Asked for one sentence, Gemma writes three: keep whole sentences up to about 300 characters.
      const full = String(g?.why ?? '').trim();
      const cut = full.slice(0, 300);
      const why = full.length <= 300 ? full : (cut.slice(0, Math.max(cut.lastIndexOf('. ') + 1, cut.lastIndexOf('.') === cut.length - 1 ? cut.length : 0)) || `${cut.replace(/\s+\S*$/, '')}…`);
      for (const x of members) {
        const before = repo.getSolution(x.id)!.overlaps;
        repo.setOverlaps(x.id, [...new Set([...before, ...members.filter((y) => y.id !== x.id).map((y) => y.id)])], why);
      }
      found++;
    }
    return found;
  }

  /** Judge several ideas again (one at a time, so a local model is not swamped). */
  async function rejudgeMany(nid: number, ids: number[]) {
    for (const id of ids) {
      const x = repo.getSolution(id);
      if (x && x.networkId === nid) await judge(id);
    }
  }

  /** Branch: three variations that grow out of one idea (kept with its brief). */
  async function branch(nid: number, sid: number) {
    const n = must(nid);
    const parent = repo.getSolution(sid);
    if (!parent || parent.networkId !== nid) throw new AppError(404, 'not_found', 'Idea not found');
    const problems = repo.problems(nid);
    const info = parent.briefId != null ? briefInfo(nid, parent.briefId) : null;
    const user = [
      ctx(n.context, repo.facts(nid)),
      networkText(problems, repo.links(nid), repo.facts(nid)),
      info ? info.text : '',
      `The idea to branch from:\n${parent.title}: ${parent.pitch}`,
      BRANCH_INSTRUCTIONS,
      RESPECT, LANG,
    ].filter(Boolean).join('\n\n');
    const v = await ask(deps.models().ideate, STRATEGIST, user, 'ideate', 0.9, 2000);
    const ideas = (Array.isArray(v?.ideas) ? v.ideas : []).slice(0, 3).filter((i: any) => tidy(i?.title, 140));
    if (!ideas.length) throw new AppError(502, 'llm_failed', 'The model returned no ideas');
    const ids = ideas.map((i: any) => repo.addSolution({
      networkId: nid, title: tidy(i.title, 140), pitch: String(i.pitch ?? '').trim().slice(0, 800), kind: 'ideate',
      targetId: parent.targetId, parents: [sid], claimed: toIds(problems, i.eases), briefId: parent.briefId,
    }));
    await Promise.all(ids.map((id: number) => judge(id)));
    return ids;
  }

  async function ideate(nid: number, problemId?: number) {
    const n = must(nid);
    const problems = repo.problems(nid);
    if (!problems.length) throw new AppError(400, 'empty', 'Add some problems first');
    const links = repo.links(nid);
    const a = analyze(problems, links);
    const targetId = problemId ?? a.rootCauses[0] ?? problems[0].id;
    const target = problems.find((p) => p.id === targetId);
    if (!target) throw new AppError(404, 'not_found', 'Problem not found');
    const num = (id: number) => problems.findIndex((p) => p.id === id) + 1;
    const node = a.nodes.get(targetId)!;
    const existing = repo.solutions(nid).map((s) => `- ${s.title}`).slice(-30);
    const user = [
      ctx(n.context, repo.facts(nid)),
      networkText(problems, links, repo.facts(nid)),
      `Aim at problem ${num(targetId)}: ${target.title}.` +
        (node.downstream.length ? ` It drives ${node.downstream.length} other problem(s) (${node.downstream.map(num).sort((x, y) => x - y).join(', ')}), so easing it eases those too.` : '') +
        (node.loop ? ' It sits in a vicious circle with other problems; a solution that breaks the circle is worth most.' : ''),
      'Generate 3 solutions that tackle this problem in ways that also ease other problems in the network. Make them clearly different: one that fixes the cause directly, one that makes one part of the network pay for or feed another, and one bold move. For each, list the numbers of the problems it directly eases.',
      existing.length ? `Solutions already proposed (do not repeat or lightly reword them):\n${existing.join('\n')}` : '',
      RESPECT,
      LANG,
    ].filter(Boolean).join('\n\n');
    const v = await ask(deps.models().ideate, STRATEGIST, user, 'ideate', 0.9, 2000);
    const ideas = (Array.isArray(v?.ideas) ? v.ideas : []).slice(0, 3).filter((i: any) => tidy(i?.title, 140));
    if (!ideas.length) throw new AppError(502, 'llm_failed', 'The model returned no solutions');
    const ids = ideas.map((i: any) => repo.addSolution({
      networkId: nid, title: tidy(i.title, 140), pitch: String(i.pitch ?? '').trim().slice(0, 800), kind: 'ideate', targetId, claimed: toIds(problems, i.eases),
    }));
    await Promise.all(ids.map((id: number) => judge(id)));
    return ids;
  }

  async function cross(nid: number, aId: number, bId: number) {
    const n = must(nid);
    const a = repo.getSolution(aId), b = repo.getSolution(bId);
    if (!a || !b || a.networkId !== nid || b.networkId !== nid || aId === bId) throw new AppError(400, 'bad_pair', 'Pick two different solutions from this network');
    const problems = repo.problems(nid);
    const num = (id: number) => problems.findIndex((p) => p.id === id) + 1;
    const fmt = (s: Solution) => `${s.title}: ${s.pitch}${s.eases.length ? ` (eases ${s.eases.map(num).join(', ')})` : ''}`;
    const user = [
      ctx(n.context, repo.facts(nid)),
      networkText(problems, repo.links(nid), repo.facts(nid)),
      `Solution A:\n${fmt(a)}`,
      `Solution B:\n${fmt(b)}`,
      'Fuse A and B into ONE solution that keeps the mechanism of each and eases the problems of both, or more. Name what connects them; do not just list both. Then list the concrete actions: who does what. Do not name a model, framework or philosophy. List the numbers of the problems it directly eases.',
      RESPECT,
      LANG,
    ].filter(Boolean).join('\n\n');
    const v = await ask(deps.models().ideate, STRATEGIST, user, 'cross', 0.8, 1200);
    if (!tidy(v?.title, 140)) throw new AppError(502, 'llm_failed', 'The model returned no solution');
    const actions = (Array.isArray(v.actions) ? v.actions : []).map((x: unknown) => String(x).replace(/\*\*|__/g, '').trim().replace(/[.;]+$/, '')).filter(Boolean).slice(0, 4);
    const pitch = [String(v.connection ?? '').trim(), ...actions.map((x: string) => `${x}.`)].filter(Boolean).join(' ').slice(0, 2000);
    const id = repo.addSolution({ networkId: nid, title: tidy(v.title, 140), pitch, kind: 'cross', parents: [aId, bId], claimed: toIds(problems, v.eases), briefId: a.briefId != null && a.briefId === b.briefId ? a.briefId : null });
    await judge(id);
    return id;
  }

  /** Several overlapping ideas become one that embraces them all. The originals can be set aside. */
  async function combine(nid: number, ids: number[], asideOriginals: boolean) {
    const n = must(nid);
    const uniq = [...new Set(ids)];
    const sols = uniq.map((id) => repo.getSolution(id));
    if (uniq.length < 2 || uniq.length > 8 || sols.some((x) => !x || x.networkId !== nid)) throw new AppError(400, 'bad_set', 'Tick 2 to 8 ideas from this network');
    const problems = repo.problems(nid);
    const num = (id: number) => problems.findIndex((p) => p.id === id) + 1;
    // Issue 36: an idea with a board is described as its board has honed it.
    const list = (sols as Solution[]).map((x) => ({ ...x, ...(develop.honed(x.id) ?? {}) })).map((x, i) => `Idea ${i + 1}: ${x.title}: ${x.pitch}${x.eases.length ? ` (eases ${x.eases.map(num).join(', ')})` : ''}`);
    const user = [
      ctx(n.context, repo.facts(nid)),
      networkText(problems, repo.links(nid), repo.facts(nid)),
      `These ${sols.length} ideas overlap:\n${list.join('\n\n')}`,
      'Write ONE idea that embraces all of them. Say their shared core once. Keep every distinct element that adds something (a partner, a source of money, a step, a group of people it reaches), so nothing of value is lost, and drop what is only repeated. Where two ideas contradict each other, keep the version that respects the facts. Then list the concrete actions: who does what. Do not name a model, framework or philosophy. List the numbers of the problems it directly eases.',
      RESPECT,
      LANG,
    ].filter(Boolean).join('\n\n');
    const v = await ask(deps.models().ideate, STRATEGIST, user, 'combine', 0.6, 1600);
    if (!tidy(v?.title, 140)) throw new AppError(502, 'llm_failed', 'The model returned no idea');
    const actions = (Array.isArray(v.actions) ? v.actions : []).map((x: unknown) => String(x).replace(/\*\*|__/g, '').trim().replace(/[.;]+$/, '')).filter(Boolean).slice(0, 6);
    // One action per line: small models start each with "Trustees:" whatever they are told, which reads well as a list.
    const pitch = [String(v.core ?? '').trim(), ...actions.map((x: string) => `• ${x}.`)].filter(Boolean).join('\n').slice(0, 2000);
    const briefs = new Set((sols as Solution[]).map((x) => x.briefId));
    const briefId = briefs.size === 1 ? [...briefs][0] : null;
    const id = repo.addSolution({ networkId: nid, title: tidy(v.title, 140), pitch, kind: 'cross', parents: uniq, claimed: toIds(problems, v.eases), briefId });
    repo.markCombined(id);
    // Issue 26: rivals combined inside one theme stay in it, and pieces that went with them go with the new idea.
    const themes = new Set((sols as Solution[]).map((x) => x.themeId));
    if (themes.size === 1 && sols[0]!.themeId != null) repo.setSort(id, { themeId: sols[0]!.themeId, role: sols[0]!.role });
    for (const x of repo.solutions(nid)) if (x.pieceOf != null && uniq.includes(x.pieceOf) && !uniq.includes(x.id)) repo.setSort(x.id, { pieceOf: id });
    if (asideOriginals) {
      repo.setAside(uniq, true);
      // Issue 36: their boards go into one board for the combined idea, so ③ Develop matches ② Ideas.
      const old = uniq.map((x) => develop.liveBoard(x)).filter((b) => b != null).map((b) => b!.id);
      if (old.length) develop.absorb(id, old);
    }
    await judge(id);
    return id;
  }

  // ---------------------------------------------------------------- issue 26: sorting ideas

  /** The model sorts the ideas in play into themes and gives each a role. Nothing is saved. */
  async function suggestThemes(nid: number) {
    const n = must(nid);
    const ideas = repo.solutions(nid).filter((x) => !x.aside);
    if (ideas.length < 4) throw new AppError(400, 'too_few', 'Sorting needs at least four ideas in play');
    const list = ideas.map((x, i) => `${i + 1}. ${x.title}: ${x.pitch.replace(/\s+/g, ' ').slice(0, 500)}`).join('\n\n');
    const v = await ask(deps.models().map, 'You are a careful analyst. You sort ideas by what they would actually do, not by their wording.',
      [n.context ? `The situation:\n${n.context}` : '', `Ideas:\n${list}`, THEME_INSTRUCTIONS, LANG].filter(Boolean).join('\n\n'), 'themes', 0.2, 3000);
    return themeProposal(v, ideas);
  }

  /** Code makes the proposal whole: each idea once (its first theme), every idea placed, roles from the list. */
  function themeProposal(v: any, ideas: Solution[]) {
    const placed = new Set<number>();
    const themes: { name: string; approach: string; ideas: { id: number; role: string }[] }[] = [];
    for (const t of (Array.isArray(v?.themes) ? v.themes : []).slice(0, 8)) {
      const items: { id: number; role: string }[] = [];
      for (const it of Array.isArray(t?.ideas) ? t.ideas : []) {
        const k = Number(it?.idea);
        if (!Number.isInteger(k) || k < 1 || k > ideas.length || placed.has(ideas[k - 1].id)) continue;
        placed.add(ideas[k - 1].id);
        items.push({ id: ideas[k - 1].id, role: ROLES.includes(it?.role) ? it.role : 'other' });
      }
      const name = tidy(String(t?.name ?? '').replace(/\*\*|__/g, ''), 60);
      if (items.length) themes.push({ name: name || `Theme ${themes.length + 1}`, approach: str(String(t?.approach ?? '').replace(/\*\*|__/g, ''), 300), ideas: items });
    }
    const rest = ideas.filter((x) => !placed.has(x.id));
    if (rest.length) themes.push({ name: 'Not placed', approach: 'The AI left these out. Move each one to the theme it belongs in.', ideas: rest.map((x) => ({ id: x.id, role: ROLES.includes(x.role) ? x.role : 'main' })) });
    return themes;
  }

  // ③ Develop: one board per chosen idea (server/develop.ts).
  const develop = createDevelop({ repo, dev: repo.dev, chat, models: deps.models, must, state, judge, briefInfo, ctx, networkText, fitFacts });
  // Issue 36: boards left behind by combines made before merging existed go into the combined idea's board.
  for (const n of repo.listNetworks() as any[]) develop.mergeOrphans(n.id);

  return {
    state,
    dev: develop,
    list: () => repo.listNetworks(),
    create(b: any) {
      const title = str(b.title, 120) || 'New network';
      return state(repo.createNetwork(title, str(b.context, 4000)));
    },
    update(id: number, b: any) {
      must(id);
      repo.updateNetwork(id, { title: str(b.title, 120) || undefined, context: typeof b.context === 'string' ? str(b.context, 4000) : undefined });
      if (typeof b.bgJudge === 'boolean') repo.setBgJudge(id, b.bgJudge);
      return state(id);
    },
    /** The network being looked at: its ideas are judged first in the background. */
    view(id: number) {
      bg.viewed = id;
      return state(id);
    },
    background: (id: number) => (must(id), backgroundStatus(id)),
    backgroundTick,
    /** Issue 24: the page has shown these score changes; forget them. */
    clearChanges(id: number) {
      must(id);
      bg.changes.delete(id);
      return state(id);
    },
    remove: (id: number) => ({ ok: repo.deleteNetwork(id) }),

    discuss: (id: number, b: any) => discuss(id, Number.isInteger(b.problemId) ? b.problemId : null, str(b.text, 4000)),
    addFact(id: number, b: any) {
      must(id);
      const text = str(b.text, 300);
      if (!text) throw new AppError(400, 'empty', 'Write what you know');
      const pid = Number.isInteger(b.problemId) && repo.getProblem(b.problemId)?.networkId === id ? b.problemId : null;
      repo.addFact(id, pid, text);
      return state(id);
    },
    deleteFact(fid: number) {
      const f = repo.getFact(fid);
      if (!f) throw new AppError(404, 'not_found', 'Not found');
      repo.deleteFact(fid);
      return state(f.networkId);
    },
    positions(id: number, b: any) {
      must(id);
      const ps = (Array.isArray(b.positions) ? b.positions : [])
        .map((p: any) => ({ id: Number(p?.id), x: Number(p?.x), y: Number(p?.y) }))
        .filter((p: any) => Number.isInteger(p.id) && Number.isFinite(p.x) && Number.isFinite(p.y));
      repo.setPositions(id, ps);
      return { ok: true };
    },
    // ---- groups of related problems: suggested by the AI, kept only when the user accepts them
    async suggestGroups(id: number) {
      const n = must(id);
      const problems = repo.problems(id);
      if (problems.length < 3) throw new AppError(400, 'too_few', 'Add at least three problems first');
      const links = repo.links(id);
      const a = analyze(problems, links);
      const num = new Map(problems.map((p, i) => [p.id, i + 1]));
      const nums = (ids: number[]) => ids.map((x) => num.get(x)!).sort((x, y) => x - y).join(', ');
      const chains = a.rootCauses.map((r: number) => `- ${num.get(r)} leads on to ${nums(a.nodes.get(r).downstream)}`);
      const circles = a.loops.map((c: number[]) => `- ${nums(c)} feed each other`);
      const user = [
        ctx(n.context, repo.facts(id)),
        networkText(problems, links, repo.facts(id)),
        chains.length ? `Chains on the map (a root cause and what it leads on to):\n${chains.join('\n')}` : '',
        circles.length ? `Vicious circles:\n${circles.join('\n')}` : '',
        GROUP_INSTRUCTIONS,
        LANG,
      ].filter(Boolean).join('\n\n');
      const v = await ask(deps.models().map, 'You are a facilitator who organises related problems so that people can look for ideas that tackle them together.', user, 'groups', 0.3, 2500);
      const key = (ms: number[]) => [...ms].sort((x, y) => x - y).join('-');
      const existing = new Set(repo.groups(id).map((g) => key(g.members)));
      const seen = new Set<string>();
      const proposal = (Array.isArray(v?.groups) ? v.groups : [])
        .map((g: any) => ({
          name: tidy(g?.name, 60), why: String(g?.why ?? '').trim().slice(0, 300), kind: g?.kind === 'chain' ? 'chain' : 'theme',
          members: [...new Set(ints(g?.members).filter((x) => x >= 1 && x <= problems.length).map((x) => problems[x - 1].id))],
        }))
        .filter((g: any) => g.name && g.members.length >= 2 && g.members.length < problems.length)
        .filter((g: any) => { const k = key(g.members); if (seen.has(k) || existing.has(k)) return false; seen.add(k); return true; })
        .slice(0, 6);
      return { ...state(id), proposal };
    },
    addGroup(id: number, b: any) {
      must(id);
      const members = [...new Set(ints(b.members))].filter((pid) => repo.getProblem(pid)?.networkId === id);
      repo.addGroup(id, { name: str(b.name, 60) || 'New group', why: str(b.why, 300), kind: b.kind === 'chain' ? 'chain' : 'theme', members });
      return state(id);
    },
    updateGroup(gid: number, b: any) {
      const g = repo.getGroup(gid);
      if (!g) throw new AppError(404, 'not_found', 'Group not found');
      const members = Array.isArray(b.members) ? [...new Set(ints(b.members))].filter((pid) => repo.getProblem(pid)?.networkId === g.networkId) : undefined;
      repo.updateGroup(gid, { name: str(b.name, 60) || undefined, why: typeof b.why === 'string' ? str(b.why, 300) : undefined, members });
      return state(g.networkId);
    },
    deleteGroup(gid: number) {
      const g = repo.getGroup(gid);
      if (!g) throw new AppError(404, 'not_found', 'Group not found');
      repo.deleteGroup(gid);
      return state(g.networkId);
    },

    // ---- challenge briefs: the transition from defined problems to ideas
    /** Write (or rewrite) the brief for a ready problem, or for a group whose problems are all ready. */
    async writeBrief(id: number, b: any) {
      const n = must(id);
      const problems = repo.problems(id);
      const links = repo.links(id);
      const facts = repo.facts(id);
      const num = new Map(problems.map((p, i) => [p.id, i + 1]));
      const byId = new Map(problems.map((p) => [p.id, p]));
      let focus: string, problemId: number | null = null, groupId: number | null = null, members: number[];
      if (Number.isInteger(b.problemId)) {
        const p = byId.get(b.problemId);
        if (!p) throw new AppError(404, 'not_found', 'Problem not found');
        if (!p.ready) throw new AppError(400, 'not_ready', `Tick problem ${num.get(p.id)} as ready for ideas first`);
        problemId = p.id; members = [p.id];
        focus = `Write the brief for problem ${num.get(p.id)}: ${p.title}\nCurrent statement: ${p.detail}`;
      } else if (Number.isInteger(b.groupId)) {
        const g = repo.groups(id).find((x) => x.id === b.groupId);
        if (!g) throw new AppError(404, 'not_found', 'Group not found');
        const notReady = g.members.filter((pid) => !byId.get(pid)?.ready);
        if (notReady.length) throw new AppError(400, 'not_ready', `Tick problems ${notReady.map((x) => num.get(x)).join(', ')} as ready for ideas first`);
        groupId = g.id; members = g.members;
        focus = `Write ONE brief for the group "${g.name}" (${g.why}). It covers problems ${g.members.map((x) => num.get(x)).join(', ')}:\n` +
          g.members.map((pid) => `- ${num.get(pid)}. ${byId.get(pid)!.title}: ${byId.get(pid)!.detail}`).join('\n') +
          '\nThe challenge should invite ideas that tackle these problems together.';
      } else throw new AppError(400, 'bad_request', 'Say which problem or group');
      const answered = repo.questions(id).filter((q) => q.status === 'answered' && q.answer && (q.problemId == null || members.includes(q.problemId)));
      // The bottleneck comes from the map, not the model: it may only choose among these.
      const cands = bottleneckCandidates(analyze(problems, links), members);
      const candText = cands.length
        ? `Bottleneck candidates (from the map's root causes and key links):\n${cands.map((c) => `- ${num.get(c.id)}. ${byId.get(c.id)!.title} — ${c.root ? 'root cause' : 'key link'}${c.loop ? ', in a vicious circle' : ''}; ${members.includes(c.id) ? 'in this brief' : 'upstream of this brief'}; drives ${c.covers - (members.includes(c.id) ? 1 : 0)} of the brief's problems and ${c.reach} on the whole map`).join('\n')}`
        : 'Bottleneck candidates: none. The map shows no root cause or key link that drives this brief.';
      const user = [
        ctx(n.context, facts),
        networkText(problems, links, facts),
        answered.length ? `Research already answered:\n${answered.map((q) => `- ${q.text} → ${q.answer}`).join('\n')}` : '',
        focus,
        candText,
        BRIEF_INSTRUCTIONS,
        MOVES.bottleneck,
        LANG,
      ].filter(Boolean).join('\n\n');
      const v = await ask(deps.models().map, 'You are a facilitator preparing a focused ideation session. You frame challenges sharply and honestly, and you never propose solutions in a brief.', user, 'brief', 0.3, 2000);
      const lines = (x: unknown, max: number) => (Array.isArray(x) ? x.map((t) => String(t).trim().replace(/^[-•*]\s*/, '')).filter(Boolean).slice(0, max) : []);
      const challenge = String(v?.challenge ?? '').trim().slice(0, 400);
      if (!challenge) throw new AppError(502, 'llm_failed', 'The model returned no challenge');
      const picked = problems[Number(v?.bottleneckProblem) - 1]?.id;
      const isCand = picked != null && cands.some((c) => c.id === picked);
      const why = String(v?.bottleneck ?? '').trim().replace(/^\s*(the )?bottleneck\s*:\s*/i, '').slice(0, 400);
      repo.saveBrief(id, {
        problemId, groupId, challenge, constraints: lines(v?.constraints, 8), criteria: lines(v?.criteria, 6), openings: lines(v?.openings, 5),
        bottleneckId: isCand ? picked : null,
        bottleneck: isCand ? why || 'It drives the most of this brief on the map.' : NO_BOTTLENECK(cands.length > 0),
      });
      return state(id);
    },
    updateBrief(bid: number, b: any) {
      const br = repo.getBrief(bid);
      if (!br) throw new AppError(404, 'not_found', 'Brief not found');
      const lines = (x: unknown) => (Array.isArray(x) ? x.map((t) => str(t, 300)).filter(Boolean).slice(0, 10) : undefined);
      repo.updateBrief(bid, {
        challenge: typeof b.challenge === 'string' ? str(b.challenge, 400) || undefined : undefined,
        constraints: lines(b.constraints), criteria: lines(b.criteria), openings: lines(b.openings),
        bottleneck: typeof b.bottleneck === 'string' ? str(b.bottleneck, 400) : undefined,
        status: b.status === 'agreed' || b.status === 'draft' ? b.status : undefined,
      });
      return state(br.networkId);
    },
    deleteBrief(bid: number) {
      const br = repo.getBrief(bid);
      if (!br) throw new AppError(404, 'not_found', 'Brief not found');
      repo.deleteBrief(bid);
      return state(br.networkId);
    },

    // ---- questions handed off to research (Gemini) or data analysis (Gemini in Sheets)
    addQuestion(id: number, b: any) {
      must(id);
      const text = str(b.text, 400);
      if (!text) throw new AppError(400, 'empty', 'Write the question');
      const pid = Number.isInteger(b.problemId) && repo.getProblem(b.problemId)?.networkId === id ? b.problemId : null;
      const qid = repo.addQuestion(id, { problemId: pid, text, why: str(b.why, 300), kind: b.kind })
        ?? repo.questions(id).find((q) => q.text.toLowerCase() === text.toLowerCase())?.id;
      // "Research this": straight to Gemini when there is a key; otherwise it waits in the list.
      let researching = false;
      if (b.research && qid && canResearch()) {
        const q = repo.getQuestion(qid)!;
        if (q.kind === 'research' && q.status !== 'answered' && q.autoStatus !== 'queued' && q.autoStatus !== 'running') { queueResearch(qid); researching = true; }
      }
      return { ...state(id), questionId: qid, researching };
    },
    updateQuestion(qid: number, b: any) {
      const q = repo.getQuestion(qid);
      if (!q) throw new AppError(404, 'not_found', 'Question not found');
      const status = ['open', 'researching', 'answered'].includes(b.status) ? b.status : undefined;
      const kind = ['research', 'data'].includes(b.kind) ? b.kind : undefined;
      repo.updateQuestion(qid, { text: str(b.text, 400) || undefined, status, kind });
      return state(q.networkId);
    },
    deleteQuestion(qid: number) {
      const q = repo.getQuestion(qid);
      if (!q) throw new AppError(404, 'not_found', 'Question not found');
      repo.deleteQuestion(qid);
      return state(q.networkId);
    },
    /** The prompt to paste into Gemini; marks the question as being researched. */
    questionPrompt(qid: number, mode: string) {
      const q = repo.getQuestion(qid);
      if (!q) throw new AppError(404, 'not_found', 'Question not found');
      const m = mode === 'sheets' ? 'sheets' : 'research';
      const prompt = researchPrompt(state(q.networkId) as any, q, m);
      if (q.status === 'open') repo.updateQuestion(qid, { status: 'researching' });
      return { prompt, ...state(q.networkId) };
    },
    readResults: (qid: number, b: any) => readResults(qid, b),
    /** "Research now": queue the question for Gemini with Google Search. Returns at once. */
    researchNow(qid: number) {
      const q = repo.getQuestion(qid);
      if (!q) throw new AppError(404, 'not_found', 'Question not found');
      if (q.kind === 'data') throw new AppError(400, 'data_question', 'This question is about your own data, so it needs Gemini in Sheets: use “Copy Sheets prompt”.');
      if (!canResearch()) throw new AppError(400, 'no_key', NO_KEY);
      if (q.autoStatus !== 'queued' && q.autoStatus !== 'running') queueResearch(qid);
      return state(q.networkId);
    },
    /** Every research question still open, a few at a time. */
    researchAll(id: number) {
      must(id);
      if (!canResearch()) throw new AppError(400, 'no_key', NO_KEY);
      const todo = repo.questions(id).filter((q) => q.kind === 'research' && q.status !== 'answered' && (q.autoStatus === '' || q.autoStatus === 'failed'));
      for (const q of todo) queueResearch(q.id);
      return { ...state(id), queued: todo.length };
    },
    /** "Not worth researching": out of the waiting list, kept so the same question is not added again. */
    skipQuestion(qid: number) {
      const q = repo.getQuestion(qid);
      if (!q) throw new AppError(404, 'not_found', 'Question not found');
      repo.updateQuestion(qid, { status: 'answered', answer: NOT_WORTH });
      repo.setAuto(qid, '');
      return state(q.networkId);
    },
    /** Throw away a research result (or a failure) without saving anything. */
    dismissResearch(qid: number) {
      const q = repo.getQuestion(qid);
      if (!q) throw new AppError(404, 'not_found', 'Question not found');
      repo.setAuto(qid, '');
      return state(q.networkId);
    },
    /** Light poll for the page: where each background run stands. */
    researchStatus(id: number) {
      must(id);
      return { runs: repo.questions(id).filter((q) => q.autoStatus).map((q) => ({ id: q.id, status: q.autoStatus })) };
    },
    /** Save what you ticked: facts (with their source) on the question's problem, the answer, and follow-up questions. */
    acceptResults(qid: number, b: any) {
      const q = repo.getQuestion(qid);
      if (!q) throw new AppError(404, 'not_found', 'Question not found');
      repo.setAuto(qid, '');
      saveTicked(q.networkId, b, { defaultProblem: q.problemId, source: 'research', questionId: q.id, kind: q.kind });
      repo.updateQuestion(qid, { status: 'answered', answer: str(b.answer, 1200) });
      return state(q.networkId);
    },

    // ---- background documents: read in Gemini (long PDFs) or pasted in (short notes)
    addDocument(id: number, b: any) {
      must(id);
      const title = str(b.title, 200);
      if (!title) throw new AppError(400, 'empty', 'Give the document a name');
      repo.addDocument(id, { title, about: str(b.about, 400), kind: 'gemini' });
      return state(id);
    },
    deleteDocument(did: number) {
      const d = repo.getDocument(did);
      if (!d) throw new AppError(404, 'not_found', 'Document not found');
      repo.deleteDocument(did);
      return state(d.networkId);
    },
    documentPrompt(did: number) {
      const d = repo.getDocument(did);
      if (!d) throw new AppError(404, 'not_found', 'Document not found');
      return { prompt: documentPrompt(state(d.networkId) as any, d) };
    },
    /** Results pasted back from Gemini: the RESULTS block, or the model reads the reply. Nothing is saved yet. */
    async readDocument(did: number, b: any) {
      const d = repo.getDocument(did);
      if (!d) throw new AppError(404, 'not_found', 'Document not found');
      const text = str(b.text, 60_000);
      if (!text) throw new AppError(400, 'empty', 'Paste the results first');
      const parsed = parseResults(text);
      if (parsed) {
        const facts = resolveFacts(d.networkId, parsed.facts, null, d.title);
        return { proposal: screen(d.networkId, { ...parsed, facts: await placeFacts(d.networkId, facts, parsed.facts.map((f) => f.problem === undefined)) }), via: 'format' };
      }
      return { proposal: screen(d.networkId, await extractFromText(d.networkId, d.title, text)), via: 'ai' };
    },
    /**
     * Short notes pasted straight in: the local model picks out the facts. Issue 4: nothing is saved yet. The
     * document used to be created here, so closing the page before saving left it "not read yet" for good.
     */
    async pasteNotes(id: number, b: any) {
      must(id);
      const text = str(b.text, 40_000);
      if (!text) throw new AppError(400, 'empty', 'Paste some text first');
      const title = str(b.title, 200) || `Notes ${new Date().toISOString().slice(0, 10)}`;
      const proposal = screen(id, await extractFromText(id, title, text));
      return { proposal: { ...proposal, docTitle: title }, via: 'ai' };
    },
    /** Save ticked facts from pasted notes: the document is created only now. */
    acceptNotes(id: number, b: any) {
      must(id);
      const title = str(b.title, 200) || `Notes ${new Date().toISOString().slice(0, 10)}`;
      const did = repo.addDocument(id, { title, about: str(b.about, 400), kind: 'pasted' });
      saveTicked(id, b, { defaultProblem: null, source: title, documentId: did, kind: 'research' });
      repo.markDocumentRead(did, str(b.answer, 1200));
      return state(id);
    },
    acceptDocument(did: number, b: any) {
      const d = repo.getDocument(did);
      if (!d) throw new AppError(404, 'not_found', 'Document not found');
      saveTicked(d.networkId, b, { defaultProblem: null, source: d.title, documentId: d.id, kind: 'research' });
      repo.markDocumentRead(did, str(b.answer, 1200));
      return state(d.networkId);
    },

    // ---- hand-over at the end: a summary for the second brain, and the planning prompt
    handover(id: number) {
      const s = state(id) as any;
      // Issue 44: each idea as its board honed it.
      s.solutions = s.solutions.map((x: any) => ({ ...x, ...(develop.honed(x.id) ?? {}) }));
      const ideas = s.network.boardId && deps.boardIdeas ? deps.boardIdeas(s.network.boardId) : [];
      const plans = develop.plansMarkdown(id);
      return { title: summaryTitle(s), summary: projectSummary(s, ideas) + (plans ? `

# Agreed delivery plans

${plans}` : ''), planningPrompt: planningPrompt(s) };
    },

    /** Solutions → seeds on the network's own idea board, with what we know as the board's jury guidance. */
    send(id: number, b: any) {
      const n = must(id);
      if (!deps.sendToBoard) throw new AppError(501, 'unavailable', 'Idea boards are not connected');
      const wanted = new Set(ints(b.solutionIds));
      const sols = repo.solutions(id).filter((s) => wanted.has(s.id));
      if (!sols.length) throw new AppError(400, 'empty', 'Tick the solutions to send');
      const r = deps.sendToBoard({ network: n, solutions: sols, facts: repo.facts(id).map((f) => f.text) });
      repo.setBoard(id, r.boardId);
      return { ...state(id), sent: r };
    },

    /** Pull the problems out of pasted notes and add them. */
    async extract(id: number, b: any) {
      const n = must(id);
      const text = str(b.text, 30_000);
      if (!text) throw new AppError(400, 'empty', 'Paste some notes first');
      const have = repo.problems(id);
      const user = [
        ctx(n.context),
        `Notes:\n---\n${text}\n---`,
        have.length ? `Problems already listed (do not repeat them):\n${numbered(have)}` : '',
        'List the distinct problems in these notes. Split problems that are really two; merge ones that are the same. Phrase each as a problem, not as a solution, and keep the specifics (names, numbers, months) from the notes.',
        LANG,
      ].filter(Boolean).join('\n\n');
      const v = await ask(deps.models().map, 'You are an analyst who turns messy notes into a clear list of problems.', user, 'problems', 0.3, 2500);
      for (const p of (Array.isArray(v?.problems) ? v.problems : []).slice(0, 15)) {
        const title = tidy(p?.title, 140);
        if (title) repo.addProblem(id, title, shorten(p?.detail, 400));
      }
      return state(id);
    },

    addProblem(id: number, b: any) {
      must(id);
      const title = str(b.title, 140);
      if (!title) throw new AppError(400, 'empty', 'Write the problem');
      repo.addProblem(id, title, str(b.detail, STATEMENT_MAX));
      if (b.fromSuggestion) repo.clearSuggestion(id, title);
      return state(id);
    },
    updateProblem(pid: number, b: any) {
      const p = repo.getProblem(pid);
      if (!p) throw new AppError(404, 'not_found', 'Problem not found');
      repo.updateProblem(pid, str(b.title, 140) || p.title, typeof b.detail === 'string' ? str(b.detail, STATEMENT_MAX) : p.detail);
      if (typeof b.ready === 'boolean') repo.setReady(pid, b.ready);
      if (b.undo === true) repo.undoRewrite(pid);
      // Issue 40: {outOfScope: "why"} puts it out of scope (a reason is needed); {outOfScope: null} brings it back.
      if (b.outOfScope === null) repo.setOutOfScope(pid, null);
      else if (b.outOfScope !== undefined) {
        const why = str(b.outOfScope, 300);
        if (!why) throw new AppError(400, 'empty', 'Say briefly why you are not solving this');
        repo.setOutOfScope(pid, why);
      }
      return state(p.networkId);
    },
    deleteProblem(pid: number) {
      const p = repo.getProblem(pid);
      if (!p) throw new AppError(404, 'not_found', 'Problem not found');
      repo.deleteProblem(pid);
      return state(p.networkId);
    },

    /**
     * Ask the AI how the problems drive each other. Nothing is saved: the result is
     * a proposal compared with the current map, for the user to review.
     * - add: links it proposes that are not on the map
     * - same: links on the map it agrees with (its reason may differ)
     * - missing: links on the map it no longer proposes
     * - notCauses: pairs it considered and labelled opportunity or motive
     */
    async mapLinks(id: number) {
      const n = must(id);
      const problems = repo.problems(id);
      if (problems.length < 2) throw new AppError(400, 'too_few', 'Add at least two problems first');
      const current = repo.links(id);
      const num = new Map(problems.map((p, i) => [p.id, i + 1]));
      const yours = current.filter((l) => l.source === 'you');
      const theirs = current.filter((l) => l.source !== 'you');
      const user = [
        ctx(n.context, repo.facts(id)),
        `The problems:\n${numbered(problems, repo.facts(id))}`,
        yours.length ? `Links the user drew themselves (treat as confirmed):\n${yours.map((l) => `- ${num.get(l.from)} → ${num.get(l.to)}`).join('\n')}` : '',
        theirs.length ? `Links currently on the map from an earlier AI pass (test these too; include one only if it passes):\n${theirs.map((l) => `- ${num.get(l.from)} → ${num.get(l.to)}`).join('\n')}` : '',
        MAP_INSTRUCTIONS,
        LANG,
      ].filter(Boolean).join('\n\n');
      const v = await ask(deps.models().map, MAP_SYSTEM, user, 'links', 0.2, 4000);
      const seen = new Set<string>();
      const all = (Array.isArray(v?.links) ? v.links : [])
        .map((l: any) => ({
          from: problems[Number(l?.from) - 1]?.id as number, to: problems[Number(l?.to) - 1]?.id as number,
          why: String(l?.mechanism ?? '').trim().slice(0, 300), ifFixed: String(l?.ifFixed ?? '').trim().slice(0, 300),
          kind: String(l?.kind ?? '').trim().toLowerCase(),
        }))
        .filter((l: any) => l.from && l.to && l.from !== l.to && !seen.has(`${l.from}-${l.to}`) && seen.add(`${l.from}-${l.to}`));
      // Issue 40: problems still unlinked (not on the map, not in this proposal) are asked about one by one,
      // after the main pass, with the same start of prompt so Ollama reuses its reading of it. At most 6.
      const touched = new Set([...current, ...all].flatMap((l: any) => [l.from, l.to]));
      const lonely = problems.filter((p) => !touched.has(p.id) && !p.outOfScope).slice(0, 6);
      for (const p of lonely) {
        const k = num.get(p.id)!;
        const f = await ask(deps.models().map, MAP_SYSTEM, user.replace(MAP_INSTRUCTIONS, focusInstructions(k)), 'links', 0.2, 1500).catch(() => null);
        for (const l of Array.isArray(f?.links) ? f.links : []) {
          const x = { from: problems[Number(l?.from) - 1]?.id as number, to: problems[Number(l?.to) - 1]?.id as number,
            why: String(l?.mechanism ?? '').trim().slice(0, 300), ifFixed: String(l?.ifFixed ?? '').trim().slice(0, 300), kind: String(l?.kind ?? '').trim().toLowerCase() };
          if (x.from && x.to && x.from !== x.to && (x.from === p.id || x.to === p.id) && !seen.has(`${x.from}-${x.to}`)) { seen.add(`${x.from}-${x.to}`); all.push(x); }
        }
      }
      const isCause = (l: any) => !/opportun|motive|common/.test(l.kind);
      const key = (l: { from: number; to: number }) => `${l.from}-${l.to}`;
      const onMap = new Map(current.map((l) => [key(l), l]));
      const proposed = all.filter(isCause);
      const proposedKeys = new Set(proposed.map(key));
      const structure = await checkStructure(n, problems, current);
      repo.markMapped(id);
      return {
        ...state(id),
        proposal: {
          add: proposed.filter((l: any) => !onMap.has(key(l))),
          same: proposed.filter((l: any) => onMap.has(key(l))).map((l: any) => ({ ...l, oldWhy: onMap.get(key(l))!.why, source: onMap.get(key(l))!.source })),
          missing: current.filter((l) => !proposedKeys.has(key(l))),
          notCauses: all.filter((l: any) => !isCause(l) && !onMap.has(key(l))),
          ...structure,
        },
      };
    },
    /** Apply a reviewed proposal: add the links you accepted, remove the ones you chose to remove. */
    /** Tidy facts: a proposal of repeats to merge. Saves nothing. */
    tidyFacts: (id: number) => findRepeats(id),
    /** Apply the merges you ticked: {merges:[{keep, drop:[ids], text, problemId}]}. The lowest id is kept, so "facts seen" stays right. */
    applyTidy(id: number, b: any) {
      must(id);
      const facts = new Map(repo.facts(id).map((f) => [f.id, f]));
      const used = new Set<number>();
      const mine = (pid: unknown) => (Number.isInteger(pid) && repo.getProblem(pid as number)?.networkId === id ? (pid as number) : null);
      let merged = 0, removed = 0;
      for (const m of (Array.isArray(b?.merges) ? b.merges : []).slice(0, 200)) {
        const ids = [m?.keep, ...(Array.isArray(m?.drop) ? m.drop : [])].filter((x) => Number.isInteger(x));
        const g = [...new Set(ids as number[])].map((x) => facts.get(x)).filter((f): f is Fact => !!f && !used.has(f.id)).sort((a, c) => a.id - c.id);
        if (g.length < 2) continue;
        const text = str(m?.text, 400) || g[0].text;
        const pid = m && 'problemId' in m ? mine(m.problemId) : g[0].problemId;
        repo.mergeFacts(g[0].id, g.slice(1).map((f) => f.id), { text, problemId: pid, ...combined(g) });
        for (const f of g) used.add(f.id);
        merged++;
        removed += g.length - 1;
      }
      return { ...state(id), tidied: { merged, removed } };
    },
    applyLinks(id: number, b: any) {
      must(id);
      const ok = (pid: unknown) => Number.isInteger(pid) && repo.getProblem(pid as number)?.networkId === id;
      let added = 0, removed = 0;
      for (const l of (Array.isArray(b.remove) ? b.remove : []).slice(0, 200)) {
        if (ok(l?.from) && ok(l?.to)) { repo.deleteLink(id, l.from, l.to); removed++; }
      }
      for (const l of (Array.isArray(b.add) ? b.add : []).slice(0, 200)) {
        if (!ok(l?.from) || !ok(l?.to) || l.from === l.to) continue;
        repo.upsertLink(id, l.from, l.to, str(l.why, 300), l.source === 'you' ? 'you' : 'ai');
        added++;
      }
      repo.confirmLinks(id);
      // Ticked structure suggestions (issue 19): new problems, and pairs that are really one problem.
      let problemsAdded = 0, merged = 0;
      for (const p of (Array.isArray(b.newProblems) ? b.newProblems : []).slice(0, 5)) {
        const title = str(p?.title, 140);
        if (title) { repo.addProblem(id, title, str(p?.detail, STATEMENT_MAX)); problemsAdded++; }
      }
      for (const m of (Array.isArray(b.merge) ? b.merge : []).slice(0, 5)) {
        if (ok(m?.keep) && ok(m?.drop) && m.keep !== m.drop) { repo.mergeProblems(m.keep, m.drop); merged++; }
      }
      return { ...state(id), applied: { added, removed, problemsAdded, merged } };
    },
    addLink(id: number, b: any) {
      must(id);
      const from = Number(b.from), to = Number(b.to);
      const ok = (pid: number) => repo.getProblem(pid)?.networkId === id;
      if (!ok(from) || !ok(to) || from === to) throw new AppError(400, 'bad_link', 'Pick two different problems');
      repo.addLink(id, from, to, str(b.why, 300));
      return state(id);
    },
    deleteLink(id: number, from: number, to: number) {
      must(id);
      repo.deleteLink(id, from, to);
      return state(id);
    },

    async branch(sid: number) {
      const sol = repo.getSolution(sid);
      if (!sol) throw new AppError(404, 'not_found', 'Idea not found');
      await branch(sol.networkId, sid);
      return state(sol.networkId);
    },
    async overlaps(id: number) {
      must(id);
      const found = await checkOverlaps(id);
      return { ...state(id), found };
    },
    async rejudgeMany(id: number, b: any) {
      must(id);
      const ids = ints(b.ids).slice(0, 60);
      const before = new Map(state(id).solutions.map((x: any) => [x.id, x.leverage]));
      await rejudgeMany(id, ids);
      const st = state(id);
      const changes = ids.map((sid) => ({ id: sid, before: before.get(sid) ?? null, after: st.solutions.find((x: any) => x.id === sid)?.leverage ?? null }));
      for (const c of changes) recordChange(id, { ...c, title: repo.getSolution(c.id)?.title ?? '', at: Date.now(), by: 'you' });
      return { ...state(id), changes };
    },
    async core(id: number, b: any) {
      must(id);
      if (!Number.isInteger(b.briefId)) throw new AppError(400, 'bad_brief', 'Which brief?');
      await coreIdeas(id, b.briefId);
      return state(id);
    },
    async ideate(id: number, b: any) {
      if (Number.isInteger(b.briefId)) { await ideateFromBrief(id, b.briefId); return state(id); }
      await ideate(id, Number.isInteger(b.problemId) ? b.problemId : undefined);
      return state(id);
    },
    async combine(id: number, b: any) {
      const ids = ints(b.ids);
      const originals = ids.map((x) => repo.getSolution(x)).filter((x): x is Solution => !!x);
      const sid = await combine(id, ids, b.aside === true);
      // Issue 40: problems its originals eased that the combined idea no longer claims.
      const dropped = droppedProblems(originals, repo.getSolution(sid)!, repo.problems(id));
      return { ...state(id), selected: sid, dropped };
    },
    /** Issue 22: "Not the same": clear the ⧉ marks between these ideas; marks to other ideas stay. */
    clearOverlaps(id: number, b: any) {
      must(id);
      const ids = new Set(ints(b?.ids));
      for (const s of repo.solutions(id)) {
        if (!ids.has(s.id)) continue;
        const keep = s.overlaps.filter((x) => !ids.has(x));
        repo.setOverlaps(s.id, keep, keep.length ? s.overlapWhy : '');
      }
      return state(id);
    },
    // ---- issue 26: sorting ideas into themes, a shortlist, and pieces that go with a main idea
    async suggestThemes(id: number) {
      return { themes: await suggestThemes(id) };
    },
    saveThemes(id: number, b: any) {
      must(id);
      const mine = new Set(repo.solutions(id).map((x) => x.id));
      const seen = new Set<number>();
      const themes = (Array.isArray(b?.themes) ? b.themes : []).slice(0, 12).map((t: any) => ({
        name: tidy(t?.name, 60) || 'Theme',
        approach: str(t?.approach, 300),
        ideas: (Array.isArray(t?.ideas) ? t.ideas : [])
          .map((i: any) => ({ id: Number(i?.id), role: ROLES.includes(i?.role) ? i.role : 'other' }))
          .filter((i: any) => mine.has(i.id) && !seen.has(i.id) && seen.add(i.id)),
      })).filter((t: any) => t.ideas.length);
      repo.replaceThemes(id, themes);
      return state(id);
    },
    /** One idea's pick (keep / maybe / none), role, theme, or the main idea it goes with. */
    sortIdea(sid: number, b: any) {
      const s = repo.getSolution(sid);
      if (!s) throw new AppError(404, 'not_found', 'Idea not found');
      const f: Parameters<typeof repo.setSort>[1] = {};
      if (typeof b?.pick === 'string') f.pick = ['keep', 'maybe'].includes(b.pick) ? b.pick : '';
      if (ROLES.includes(b?.role)) f.role = b.role;
      if (b && 'themeId' in b) {
        if (b.themeId != null && !repo.themes(s.networkId).some((t) => t.id === b.themeId)) throw new AppError(400, 'bad_theme', 'No such theme');
        f.themeId = b.themeId ?? null;
      }
      if (b && 'pieceOf' in b) {
        if (b.pieceOf != null) {
          const main = repo.getSolution(Number(b.pieceOf));
          if (!main || main.networkId !== s.networkId || main.id === sid || main.pieceOf != null) throw new AppError(400, 'bad_main', 'A piece goes with a main idea in the same network');
        }
        f.pieceOf = b.pieceOf ?? null;
      }
      repo.setSort(sid, f);
      return state(s.networkId);
    },
    /** The shortlist's order, first = the lead. */
    shortlist(id: number, b: any) {
      must(id);
      const mine = new Set(repo.solutions(id).map((x) => x.id));
      ints(b?.ids).filter((x) => mine.has(x)).forEach((sid, i) => repo.setSort(sid, { rank: i + 1 }));
      return state(id);
    },
    /** Issue 37: rename an idea. One title, shown in ② Ideas and on its ③ Develop board; not judged again. */
    renameIdea(sid: number, b: any) {
      const s = repo.getSolution(sid);
      if (!s) throw new AppError(404, 'not_found', 'Idea not found');
      const title = tidy(String(b?.title ?? '').replace(/\s+/g, ' '), 140);
      if (!title) throw new AppError(400, 'empty', 'Give the idea a name');
      repo.renameSolution(sid, title);
      return state(s.networkId);
    },
    setAside(sid: number, b: any) {
      const s = repo.getSolution(sid);
      if (!s) throw new AppError(404, 'not_found', 'Idea not found');
      repo.setAside([sid], b.aside !== false);
      return state(s.networkId);
    },
    async cross(id: number, b: any) {
      await cross(id, Number(b.a), Number(b.b));
      return state(id);
    },
    async addSolution(id: number, b: any) {
      must(id);
      const title = str(b.title, 140);
      if (!title) throw new AppError(400, 'empty', 'Write the idea');
      const bid = b.briefId == null || b.briefId === '' ? null : Number(b.briefId);
      if (bid != null && repo.getBrief(bid)?.networkId !== id) throw new AppError(400, 'bad_brief', 'That brief is not in this network');
      const sid = repo.addSolution({ networkId: id, title, pitch: str(b.pitch, 800), kind: 'yours', briefId: bid });
      await judge(sid);
      return { ...state(id), selected: sid };
    },
    discussIdea: (sid: number, b: any) => discussIdea(sid, str(b.text, 4000)),
    reviseIdea: (sid: number, b: any) => reviseIdea(sid, tidy(b.title, 140), str(b.pitch, 800), b.asNew === true),
    /** Issue 35: a dictated note, tidied by a model on this computer only (it may be anything the user said). */
    async tidy(b: any) {
      const text = str(b?.text, 6000);
      if (!text) throw new AppError(400, 'empty', 'Nothing to tidy');
      const m = deps.models();
      const model = [m.judge, m.map, m.ideate].find(isLocal);
      if (!model) throw new AppError(400, 'no_local_model', 'Tidying only uses an AI model on this computer. In Settings, choose a local model (for example Ollama).');
      const v = await ask(model, TIDY_SYSTEM, `The note:\n${text}\n\n${TIDY_INSTRUCTIONS}`, 'tidy', 0.2, 1500);
      const out = String(v?.text ?? '').trim();
      if (!out) throw new AppError(502, 'llm_failed', 'The model returned nothing');
      return { text: out };
    },
    async rejudge(sid: number) {
      const s = repo.getSolution(sid);
      if (!s) throw new AppError(404, 'not_found', 'Solution not found');
      await judge(sid);
      return state(s.networkId);
    },
    deleteSolution(sid: number) {
      const s = repo.getSolution(sid);
      if (!s) throw new AppError(404, 'not_found', 'Solution not found');
      repo.deleteSolution(sid);
      return state(s.networkId);
    },

    /**
     * One evolve step. With a brief: stay inside it (new ideas while there are
     * few, then branch the best or cross two that ease different problems).
     * Without one: the older whole-map step.
     */
    async step(id: number, b: any = {}) {
      must(id);
      if (Number.isInteger(b.briefId)) {
        const problems = repo.problems(id);
        const a = analyze(problems, repo.links(id));
        const move = nextBriefMove(repo.solutions(id).filter((s) => !s.aside), b.briefId, a, repo.bumpSteps(id));
        if (move.type === 'ideate') await ideateFromBrief(id, b.briefId);
        else if (move.type === 'branch') await branch(id, move.id);
        else await cross(id, move.a, move.b);
        return { ...state(id), move };
      }
      const problems = repo.problems(id);
      const a = analyze(problems, repo.links(id));
      const move = nextNetworkMove(problems, a, repo.solutions(id).filter((s) => !s.aside), repo.bumpSteps(id));
      if (!move) throw new AppError(400, 'empty', 'Add some problems first');
      if (move.type === 'ideate') await ideate(id, move.problemId);
      else await cross(id, move.a, move.b);
      return { ...state(id), move };
    },

    markdown(id: number) {
      const s = state(id);
      const num = new Map(s.problems.map((p, i) => [p.id, i + 1]));
      const name = (pid: number) => `${num.get(pid)}. ${s.problems.find((p) => p.id === pid)?.title}`;
      const out = [`# ${s.network.title}`, ''];
      if (s.network.context) out.push(`> ${s.network.context.replace(/\n/g, '\n> ')}`, '');
      out.push('## Problems', '', ...s.problems.map((p) => `${num.get(p.id)}. **${p.title}**${p.detail ? ` — ${p.detail}` : ''}`), '');
      if (s.facts.length) {
        out.push('## What we know', '');
        for (const f of s.facts) out.push(`- ${f.problemId ? `(${num.get(f.problemId)}) ` : ''}${f.text}`);
        out.push('');
      }
      out.push('## How they drive each other', '', ...s.links.map((l) => `- ${num.get(l.from)} → ${num.get(l.to)}${l.why ? `: ${l.why}` : ''}`), '');
      if (s.analysis.rootCauses.length) out.push('## Root causes', '', ...s.analysis.rootCauses.map((id) => `- ${name(id)}`), '');
      if (s.analysis.loops.length) out.push('## Vicious circles', '', ...s.analysis.loops.map((c) => `- ${c.map((id) => num.get(id)).join(' ↔ ')}`), '');
      out.push('## Solutions, highest leverage first', '');
      for (const x of [...s.solutions].sort((p, q) => (q.leverage ?? -1) - (p.leverage ?? -1))) {
        out.push(`### ${x.title}${x.leverage != null ? ` — leverage ${x.leverage}` : ''}`, '', x.pitch, '');
        if (x.quality != null) out.push(`*Quality ${x.quality}/15 (originality ${x.originality}, feasibility ${x.feasibility}, impact ${x.impact}). Reaches ${x.reach.length} of ${s.problems.length} problems.* ${x.reason ?? ''}`, '');
        if (x.eases.length) out.push(`Eases directly: ${x.eases.map(name).join('; ')}`, '');
      }
      return out.join('\n');
    },
  };
}
export type Networks = ReturnType<typeof createNetworks>;

/** Routes under /api/networks, /api/problems and /api/solutions. Returns undefined when nothing matches. */
export function networkRoute(nw: Networks, method: string, path: string, body: any): Promise<unknown> | unknown | undefined {
  const m = (re: RegExp) => path.match(re);
  let p: RegExpMatchArray | null;
  const dev = developRoute(nw.dev, method, path, body);
  if (dev !== undefined) return dev;
  if (method === 'POST' && path === '/api/tidy') return nw.tidy(body); // issue 35
  if (method === 'GET' && path === '/api/networks') return { networks: nw.list() };
  if (method === 'POST' && path === '/api/networks') return nw.create(body);
  if ((p = m(/^\/api\/networks\/(\d+)$/))) {
    if (method === 'GET') return nw.view(+p[1]);
    if (method === 'PATCH') return nw.update(+p[1], body);
    if (method === 'DELETE') return nw.remove(+p[1]);
  }
  if ((p = m(/^\/api\/networks\/(\d+)\/positions$/)) && method === 'PUT') return nw.positions(+p[1], body);
  if ((p = m(/^\/api\/networks\/(\d+)\/links\/apply$/)) && method === 'POST') return nw.applyLinks(+p[1], body);
  if ((p = m(/^\/api\/networks\/(\d+)\/facts\/(check|tidy)$/)) && method === 'POST') return p[2] === 'check' ? nw.tidyFacts(+p[1]) : nw.applyTidy(+p[1], body);
  if ((p = m(/^\/api\/networks\/(\d+)\/handover$/)) && method === 'GET') return nw.handover(+p[1]);
  if ((p = m(/^\/api\/networks\/(\d+)\/questions$/)) && method === 'POST') return nw.addQuestion(+p[1], body);
  if ((p = m(/^\/api\/networks\/(\d+)\/research$/)) && method === 'POST') return nw.researchAll(+p[1]);
  if ((p = m(/^\/api\/networks\/(\d+)\/research$/)) && method === 'GET') return nw.researchStatus(+p[1]);
  if ((p = m(/^\/api\/networks\/(\d+)\/background$/)) && method === 'GET') return nw.background(+p[1]);
  if ((p = m(/^\/api\/networks\/(\d+)\/changes\/clear$/)) && method === 'POST') return nw.clearChanges(+p[1]);
  if ((p = m(/^\/api\/networks\/(\d+)\/groups\/suggest$/)) && method === 'POST') return nw.suggestGroups(+p[1]);
  if ((p = m(/^\/api\/networks\/(\d+)\/groups$/)) && method === 'POST') return nw.addGroup(+p[1], body);
  if ((p = m(/^\/api\/networks\/(\d+)\/briefs$/)) && method === 'POST') return nw.writeBrief(+p[1], body);
  if ((p = m(/^\/api\/briefs\/(\d+)$/))) {
    if (method === 'PATCH') return nw.updateBrief(+p[1], body);
    if (method === 'DELETE') return nw.deleteBrief(+p[1]);
  }
  if ((p = m(/^\/api\/groups\/(\d+)$/))) {
    if (method === 'PATCH') return nw.updateGroup(+p[1], body);
    if (method === 'DELETE') return nw.deleteGroup(+p[1]);
  }
  if ((p = m(/^\/api\/networks\/(\d+)\/documents$/)) && method === 'POST') return nw.addDocument(+p[1], body);
  if ((p = m(/^\/api\/networks\/(\d+)\/notes$/)) && method === 'POST') return nw.pasteNotes(+p[1], body);
  if ((p = m(/^\/api\/networks\/(\d+)\/notes\/accept$/)) && method === 'POST') return nw.acceptNotes(+p[1], body);
  if ((p = m(/^\/api\/documents\/(\d+)$/)) && method === 'DELETE') return nw.deleteDocument(+p[1]);
  if ((p = m(/^\/api\/documents\/(\d+)\/(prompt|results|accept)$/)) && method === 'POST') {
    if (p[2] === 'prompt') return nw.documentPrompt(+p[1]);
    if (p[2] === 'results') return nw.readDocument(+p[1], body);
    return nw.acceptDocument(+p[1], body);
  }
  if ((p = m(/^\/api\/questions\/(\d+)$/))) {
    if (method === 'PATCH') return nw.updateQuestion(+p[1], body);
    if (method === 'DELETE') return nw.deleteQuestion(+p[1]);
  }
  if ((p = m(/^\/api\/questions\/(\d+)\/(prompt|results|accept|research|dismiss|skip)$/)) && method === 'POST') {
    if (p[2] === 'prompt') return nw.questionPrompt(+p[1], body.mode);
    if (p[2] === 'skip') return nw.skipQuestion(+p[1]);
    if (p[2] === 'research') return nw.researchNow(+p[1]);
    if (p[2] === 'dismiss') return nw.dismissResearch(+p[1]);
    if (p[2] === 'results') return nw.readResults(+p[1], body);
    return nw.acceptResults(+p[1], body);
  }
  if ((p = m(/^\/api\/facts\/(\d+)$/)) && method === 'DELETE') return nw.deleteFact(+p[1]);
  if ((p = m(/^\/api\/networks\/(\d+)\/(extract|problems|map|links|ideate|core|overlaps|rejudge|cross|combine|solutions|step|discuss|facts|send)$/)) && method === 'POST') {
    const id = +p[1];
    switch (p[2]) {
      case 'discuss': return nw.discuss(id, body);
      case 'facts': return nw.addFact(id, body);
      case 'send': return nw.send(id, body);
      case 'extract': return nw.extract(id, body);
      case 'problems': return nw.addProblem(id, body);
      case 'map': return nw.mapLinks(id);
      case 'links': return nw.addLink(id, body);
      case 'ideate': return nw.ideate(id, body);
      case 'core': return nw.core(id, body);
      case 'overlaps': return nw.overlaps(id);
      case 'rejudge': return nw.rejudgeMany(id, body);
      case 'cross': return nw.cross(id, body);
      case 'combine': return nw.combine(id, body);
      case 'solutions': return nw.addSolution(id, body);
      case 'step': return nw.step(id, body);
    }
  }
  if ((p = m(/^\/api\/networks\/(\d+)\/links\/(\d+)\/(\d+)$/)) && method === 'DELETE') return nw.deleteLink(+p[1], +p[2], +p[3]);
  if ((p = m(/^\/api\/problems\/(\d+)$/))) {
    if (method === 'PATCH') return nw.updateProblem(+p[1], body);
    if (method === 'DELETE') return nw.deleteProblem(+p[1]);
  }
  if ((p = m(/^\/api\/solutions\/(\d+)$/)) && method === 'DELETE') return nw.deleteSolution(+p[1]);
  if ((p = m(/^\/api\/solutions\/(\d+)\/judge$/)) && method === 'POST') return nw.rejudge(+p[1]);
  if ((p = m(/^\/api\/solutions\/(\d+)\/branch$/)) && method === 'POST') return nw.branch(+p[1]);
  if ((p = m(/^\/api\/solutions\/(\d+)\/discuss$/)) && method === 'POST') return nw.discussIdea(+p[1], body);
  if ((p = m(/^\/api\/solutions\/(\d+)\/revise$/)) && method === 'POST') return nw.reviseIdea(+p[1], body);
  if ((p = m(/^\/api\/solutions\/(\d+)\/aside$/)) && method === 'POST') return nw.setAside(+p[1], body);
  if ((p = m(/^\/api\/networks\/(\d+)\/overlaps\/clear$/)) && method === 'POST') return nw.clearOverlaps(+p[1], body);
  if ((p = m(/^\/api\/networks\/(\d+)\/themes\/suggest$/)) && method === 'POST') return nw.suggestThemes(+p[1]);
  if ((p = m(/^\/api\/networks\/(\d+)\/themes$/)) && method === 'PUT') return nw.saveThemes(+p[1], body);
  if ((p = m(/^\/api\/networks\/(\d+)\/shortlist$/)) && method === 'POST') return nw.shortlist(+p[1], body);
  if ((p = m(/^\/api\/solutions\/(\d+)\/sort$/)) && method === 'PATCH') return nw.sortIdea(+p[1], body);
  if ((p = m(/^\/api\/solutions\/(\d+)\/title$/)) && method === 'PATCH') return nw.renameIdea(+p[1], body);
  return undefined;
}
