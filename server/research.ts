// Issue 20: "Research now". A research question goes to Gemini on Google's servers
// with Google Search grounding, so it never holds up the local model. The reply is
// the same RESULTS block a pasted reply carries, so it goes through parseResults()
// and the same review. The sources come from the grounding metadata, which the
// search itself returned; a FACT whose source isn't among them is flagged
// (the X scout's rule: never trust a URL the model wrote).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** "gemini-flash-latest" follows Google's current Flash model, so a retired version never breaks this. */
export const RESEARCH_MODEL = process.env.GEMINI_RESEARCH_MODEL || 'gemini-flash-latest';
export const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
/** Grounded answers take 20–90 s; past three minutes something is wrong. */
const TIMEOUT_MS = 180_000;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
/** The problem-research skill, without its front matter, as Gemini's standing instruction. */
export function researchSkill() {
  try {
    return readFileSync(join(root, 'skills', 'problem-research', 'SKILL.md'), 'utf8').replace(/^---[\s\S]*?---\s*/, '').trim();
  } catch {
    return '';
  }
}

export type Grounded = {
  text: string;
  /** Sites Google Search returned, as domains (the chunk URIs are Google redirects). */
  sites: { domain: string; uri: string }[];
  /** Which sites back which stretch of the reply. */
  supports: { text: string; domains: string[] }[];
  queries: string[];
};

export class ResearchError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const domainOf = (s: string) => {
  try { return new URL(s).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
};
const looksLikeDomain = (s: string) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(s.trim());

/** Ask Gemini with Google Search switched on. Errors come back in plain words. */
export async function geminiSearch(o: { key: string; system: string; prompt: string; model?: string; base?: string; fetchFn?: typeof fetch; timeoutMs?: number }): Promise<Grounded> {
  const model = o.model || RESEARCH_MODEL;
  const url = `${(o.base || GEMINI_BASE).replace(/\/+$/, '')}/models/${encodeURIComponent(model)}:generateContent`;
  const body = {
    ...(o.system ? { system_instruction: { parts: [{ text: o.system }] } } : {}),
    contents: [{ role: 'user', parts: [{ text: o.prompt }] }],
    tools: [{ google_search: {} }],
    generationConfig: { temperature: 0.3 },
  };
  let res: Response;
  try {
    res = await (o.fetchFn ?? fetch)(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': o.key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(o.timeoutMs ?? TIMEOUT_MS),
    });
  } catch (e: any) {
    if (e?.name === 'TimeoutError') throw new ResearchError('timeout', 'Gemini took more than three minutes and was stopped. Try again, or use “Copy research prompt” for this one.');
    throw new ResearchError('network', 'Could not reach Gemini. Check the internet connection and try again.');
  }
  const raw = await res.text();
  let data: any = {};
  try { data = JSON.parse(raw); } catch { /* not JSON */ }
  if (!res.ok) {
    const msg = String(data?.error?.message ?? raw).slice(0, 300);
    const reason = JSON.stringify(data?.error?.details ?? '');
    if (res.status === 400 && /API_KEY_INVALID|API key not valid/i.test(msg + reason)) throw new ResearchError('bad_key', 'Google did not accept the Gemini API key. Check it in Settings (Google Gemini).');
    if (res.status === 401 || res.status === 403) throw new ResearchError('bad_key', 'Google refused the Gemini API key. Check it in Settings (Google Gemini).');
    if (res.status === 429) throw new ResearchError('quota', 'Google’s free Gemini allowance is used up for now. Wait a minute (or until tomorrow if the daily allowance is spent), or use “Copy research prompt”.');
    if (res.status === 404) throw new ResearchError('model', `Google no longer offers the model “${model}”.`);
    if (res.status >= 500) throw new ResearchError('busy', 'Gemini is busy or having problems right now. Try again in a few minutes.');
    throw new ResearchError('gemini', `Gemini said: ${msg}`);
  }
  const cand = data?.candidates?.[0];
  const text = (cand?.content?.parts ?? []).map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('').trim();
  if (!text) {
    const why = cand?.finishReason || data?.promptFeedback?.blockReason || 'no answer';
    throw new ResearchError('empty', `Gemini returned nothing (${String(why).toLowerCase()}). Try again, or use “Copy research prompt”.`);
  }
  const g = cand?.groundingMetadata ?? {};
  const chunks: { domain: string; uri: string }[] = (g.groundingChunks ?? []).map((c: any) => {
    const t = String(c?.web?.title ?? '').trim();
    const domain = (looksLikeDomain(t) ? t.toLowerCase().replace(/^www\./, '') : '') || String(c?.web?.domain ?? '').toLowerCase() || domainOf(c?.web?.uri ?? '');
    return { domain, uri: String(c?.web?.uri ?? '') };
  });
  const supports = (g.groundingSupports ?? []).map((s: any) => ({
    text: String(s?.segment?.text ?? ''),
    domains: [...new Set((s?.groundingChunkIndices ?? []).map((i: number) => chunks[i]?.domain).filter(Boolean))] as string[],
  })).filter((s: any) => s.text && s.domains.length);
  const sites = [...new Map(chunks.filter((c) => c.domain).map((c) => [c.domain, c])).values()];
  return { text, sites, supports, queries: (g.webSearchQueries ?? []).map(String) };
}

const sameSite = (a: string, b: string) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}%£$.]+/gu, ' ').trim();

/**
 * Check each fact's source against what the search returned.
 * - A source with web addresses is confirmed if one of them is on a site the search returned.
 * - A source without one is confirmed if the search backs this fact's own words (grounding supports).
 * Otherwise it is flagged; the review leaves flagged facts unticked.
 */
export function checkSources<T extends { text: string; source: string }>(facts: T[], g: Grounded): (T & { sites: string[]; unconfirmed: string })[] {
  const known = g.sites.map((s) => s.domain);
  return facts.map((f) => {
    const claimed = [...new Set((f.source.match(/https?:\/\/[^\s|,;)\]]+/g) ?? []).map(domainOf).filter(Boolean))];
    const bare = (f.source.match(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:gov\.uk|org\.uk|ac\.uk|co\.uk|nhs\.uk|com|org|net|uk|eu|int|io)\b/gi) ?? []).map((d) => d.toLowerCase().replace(/^www\./, ''));
    const named = [...new Set([...claimed, ...bare])];
    const t = norm(f.text);
    const backing = [...new Set(g.supports.filter((s) => {
      const seg = norm(s.text);
      return seg.length >= 20 && (t.includes(seg) || seg.includes(t.slice(0, 60)));
    }).flatMap((s) => s.domains))];
    const confirmedNamed = named.filter((d) => known.some((k) => sameSite(d, k)));
    let unconfirmed = '';
    if (named.length && !confirmedNamed.length) unconfirmed = 'The search did not return this source. Check it before keeping the fact.';
    else if (!named.length && !backing.length) unconfirmed = 'No source from the search backs this fact. Check it before keeping it.';
    return { ...f, sites: confirmedNamed.length ? confirmedNamed : backing, unconfirmed };
  });
}

/** A small queue that runs a few jobs at a time and never blocks its caller. */
export function createQueue(concurrency: number, work: (id: number) => Promise<void>) {
  const waiting: number[] = [];
  const running = new Set<number>();
  const pump = () => {
    while (running.size < concurrency && waiting.length) {
      const id = waiting.shift()!;
      running.add(id);
      work(id).catch(() => { /* the worker records its own failure */ }).finally(() => { running.delete(id); pump(); });
    }
  };
  return {
    add(id: number) {
      if (running.has(id) || waiting.includes(id)) return false;
      waiting.push(id);
      queueMicrotask(pump);
      return true;
    },
    busy: () => running.size + waiting.length,
    /** For tests: resolves when nothing is waiting or running. */
    async idle() { while (running.size || waiting.length) await new Promise((r) => setTimeout(r, 5)); },
  };
}
