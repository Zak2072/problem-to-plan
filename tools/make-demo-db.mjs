// The documentation's demo databases: copies with one network and made-up names. The originals are only read.
//   node tools/make-demo-db.mjs <networks.db> <ideas.db> <output folder>
// The names come from data/demo-names.json, which git ignores because it lists the real ones.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, rmSync, mkdirSync } from 'node:fs';

const [, , networks, ideas, out] = process.argv;
if (!out) throw new Error('usage: make-demo-db.mjs <networks.db> <ideas.db> <output folder>');
const { network, names } = JSON.parse(readFileSync(new URL('../data/demo-names.json', import.meta.url), 'utf8'));
const pairs = Object.entries(names).sort((a, b) => b[0].length - a[0].length);
mkdirSync(out, { recursive: true });
for (const [src, name] of [[networks, 'networks.db'], [ideas, 'ideas.db']]) {
  for (const x of ['', '-wal', '-shm']) rmSync(`${out}/${name}${x}`, { force: true });
  const from = new DatabaseSync(src, { readOnly: true });
  from.prepare('VACUUM INTO ?').run(`${out}/${name}`);
  from.close();
}
const db = new DatabaseSync(`${out}/networks.db`);
db.exec('PRAGMA foreign_keys=OFF');
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((t) => t.name);
const columns = (t) => db.prepare(`PRAGMA table_info(${t})`).all();
for (const t of tables) if (columns(t).some((c) => c.name === 'network_id')) db.prepare(`DELETE FROM ${t} WHERE network_id<>?`).run(network);
db.prepare('DELETE FROM networks WHERE id<>?').run(network);
for (const t of tables) if (columns(t).some((c) => c.name === 'board_id') && t.startsWith('dev_')) db.exec(`DELETE FROM ${t} WHERE board_id NOT IN (SELECT id FROM dev_boards)`);
db.exec('DELETE FROM group_members WHERE group_id NOT IN (SELECT id FROM groups)');
for (const t of tables) for (const c of columns(t)) {
  if (!/TEXT/i.test(c.type)) continue;
  for (const [a, b] of pairs) db.prepare(`UPDATE ${t} SET ${c.name}=replace(${c.name},?,?) WHERE instr(${c.name},?)>0`).run(a, b, a);
}
db.exec('VACUUM');
console.log('demo copy in', out);
