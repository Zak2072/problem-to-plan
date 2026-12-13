// The four problem-definition moves from a longer set of strategy principles, cut down for
// Gemma. The wording lives in skills/strategy-principles-lite/SKILL.md, one `## name`
// section per move; each is added to the one prompt it belongs to (issue 19).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PRINCIPLES_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'strategy-principles-lite', 'SKILL.md');
const NAMES = ['cause-guess', 'structure', 'outside-view', 'bottleneck'] as const;
export type Move = (typeof NAMES)[number];

/** The sections of the skill, by name. Throws if one is missing, so a bad edit shows at start-up. */
export function parseMoves(text: string): Record<Move, string> {
  const out: Record<string, string> = {};
  for (const part of text.replace(/\r\n/g, '\n').split(/^## /m).slice(1)) {
    const nl = part.indexOf('\n');
    const name = part.slice(0, nl).trim();
    if ((NAMES as readonly string[]).includes(name)) out[name] = part.slice(nl + 1).trim();
  }
  const missing = NAMES.filter((n) => !out[n]);
  if (missing.length) throw new Error(`${PRINCIPLES_FILE} is missing the section(s): ${missing.join(', ')}`);
  return out as Record<Move, string>;
}

export const MOVES = parseMoves(readFileSync(PRINCIPLES_FILE, 'utf8'));
