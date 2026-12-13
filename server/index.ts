import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.ts';
import { DEFAULT_APP_SETTINGS, keyFor, makeChat, type AppSettings } from './providers.ts';
import { createEngine } from './engine.ts';
import { createAutopilot } from './autopilot.ts';
import { createHandler, type Runtime } from './app.ts';
import { BACKGROUND, createNetworks, openNetworkDb } from './network.ts';
import { scoreSum } from '../public/js/score.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT ?? 8300);
// Local first: loopback only. There is no login, and API keys pass through here.
const HOST = process.env.HOST ?? '127.0.0.1';

mkdirSync(join(root, 'data'), { recursive: true });
const repo = openDb(process.env.DB_FILE ?? join(root, 'data', 'ideas.db'));

// App settings belong to the browser (localStorage). It pushes them here on
// load and on every change; they are kept in memory only, never on disk.
let settings: AppSettings = structuredClone(DEFAULT_APP_SETTINGS);
let received = false;
const runtime: Runtime = {
  get: () => settings,
  set: (s) => {
    settings = s;
    received = true;
  },
  received: () => received,
};

const engine = createEngine({ repo, chat: makeChat(runtime.get), settings: runtime.get });
const autopilot = createAutopilot({ repo, engine, settings: runtime.get }).start();

// Problem networks live in their own database file, beside the idea boards.
const networks = createNetworks({
  repo: openNetworkDb(process.env.NETWORK_DB_FILE ?? join(root, 'data', 'networks.db')),
  chat: makeChat(runtime.get),
  models: () => ({ map: settings.models.summary, ideate: settings.models.expand, judge: settings.models.judge }),
  // "Research now" (issue 20): Gemini with Google Search, on the key set in Settings.
  research: { key: () => keyFor(settings, 'gemini') },
  boardIdeas: (boardId) =>
    repo.listIdeas(boardId)
      .filter((i) => scoreSum(i) != null)
      .sort((a, b) => (scoreSum(b) ?? 0) - (scoreSum(a) ?? 0))
      .slice(0, 10)
      .map((i) => ({ title: i.title, pitch: i.pitch, sum: scoreSum(i), reason: i.reason })),
  // Solutions become seeds on the network's own idea board, where they branch, cross and evolve as usual.
  sendToBoard: ({ network, solutions, facts }) => {
    const constraints = facts.length ? `Constraints from the people running this:\n${facts.map((f) => `- ${f}`).join('\n')}` : '';
    const goal = `${network.title}: ${network.context}`.slice(0, 600);
    const config = {
      lang: 'en' as const,
      judgeGuidance: constraints ? `${constraints}\nAn idea that breaks one of these constraints scores 1 on feasibility; say which in the reason.` : '',
    };
    let board = network.boardId ? repo.getBoard(network.boardId) : null;
    if (board) engine.updateBoard(board.id, { config });
    else board = repo.createBoard({ title: network.title.slice(0, 120), goal, config });
    const existing = repo.listIdeas(board.id);
    const have = new Set(existing.map((i) => i.title.toLowerCase()));
    const fresh = solutions.filter((s) => !have.has(s.title.toLowerCase()));
    const cx = existing.length ? Math.max(...existing.map((i) => i.x)) + 320 : 0;
    const created = fresh.map((s, k) => {
      const a = (k / Math.max(1, fresh.length)) * Math.PI * 2;
      const r = fresh.length > 1 ? 220 : 0;
      return repo.insertIdea({ boardId: board!.id, title: s.title.slice(0, 120), pitch: s.pitch.slice(0, 600), kind: 'seed', x: cx + Math.cos(a) * r, y: Math.sin(a) * r, generation: 0 });
    });
    if (created.length) engine.bus.emit(board.id, { type: 'ideas', ideas: created });
    engine.queueJudge(created.map((i) => i.id));
    return { boardId: board.id, added: created.length };
  },
});
// Issue 24: judge out-of-date ideas while the local model is free. Until the page has sent its
// settings after a restart, the jury is the default cloud model, so nothing runs.
setInterval(() => { networks.backgroundTick().catch(() => {}); }, BACKGROUND.everyMs).unref();

createServer(createHandler({ repo, engine, autopilot, runtime, networks, publicDir: join(root, 'public') })).listen(PORT, HOST, () => {
  console.log(`Problem to Plan: http://localhost:${PORT}`);
  const auto = repo.listBoards().filter((b) => b.config.mode === 'auto');
  if (auto.length) console.log(`Autopilot on for ${auto.length} board(s); they need keys from the browser or the environment.`);
});
