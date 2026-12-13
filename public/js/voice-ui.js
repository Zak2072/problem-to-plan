// Voice everywhere, on any page that calls initVoiceUI():
// - a microphone on every text box: click it (or Ctrl+M in the box) and speak;
//   the words go in where the cursor is. It keeps listening until you click again
//   (or press Escape), and stops by itself only after 90 seconds of silence.
// - a 🔊 button on every AI answer: `.msg.ai` threads, and anything marked
//   data-speak (its value, or its own text). Click again to stop.
// The boxes and answers are drawn and redrawn by the pages, so both are found
// as they appear rather than wired one by one.
import { canListen, canSpeak, dictation, speak, stopSpeaking } from './voice.js';
import { toast } from './dom.js';
import { api } from './api.js';
import { dropFillers } from './fillers.js';

const CSS = `
.vmic { position: fixed; z-index: 9000; width: 28px; height: 28px; padding: 0; border-radius: 50%;
  border: 1px solid var(--line, #2a2f3a); background: var(--surface-2, #1e222b); color: var(--text, #eef0f4);
  font-size: 14px; line-height: 1; cursor: pointer; opacity: .8; display: none; }
.vmic:hover { opacity: 1; border-color: var(--accent, #3987e5); }
.vmic.show { display: block; }
.vmic.on { background: var(--danger, #e66767); border-color: var(--danger, #e66767); opacity: 1; animation: vmic-pulse 1.2s ease-in-out infinite; }
@keyframes vmic-pulse { 50% { box-shadow: 0 0 0 6px rgba(230, 103, 103, .25); } }
.vmic-field { padding-right: 34px !important; }
textarea.vmic-field { padding-bottom: 36px !important; } /* issue 35: room for the microphone and Tidy under the text */
/* issue 35: tidy a rambling box into a short, clear version (or undo it) */
.vtidy { position: fixed; z-index: 9000; height: 28px; padding: 0 10px; border-radius: 14px; display: none;
  border: 1px solid var(--line, #2a2f3a); background: var(--surface-2, #1e222b); color: var(--text, #eef0f4); font-size: 12px; cursor: pointer; opacity: .85; }
.vtidy:hover { opacity: 1; border-color: var(--accent, #3987e5); }
.vtidy.show { display: block; }
.vtidy:disabled { opacity: .5; cursor: default; }
.speak { background: none; border: 0; cursor: pointer; opacity: .6; font-size: 13px; padding: 0 2px; color: inherit; }
.speak:hover, .speak.on { opacity: 1; }
.msg .speak { float: right; margin: -2px -4px 0 6px; }
[data-speak] > .speak { float: right; margin: -2px -4px 0 6px; } /* issue 32: top right, as on messages */
`;

const TEXT_TYPES = new Set(['', 'text', 'search', 'url', 'email']);
function canDictate(el) {
  if (!el || el.readOnly || el.disabled || el.closest('[data-no-mic]')) return false;
  if (el.tagName === 'TEXTAREA') return true;
  return el.tagName === 'INPUT' && TEXT_TYPES.has((el.getAttribute('type') || '').toLowerCase());
}

// ---------------------------------------------------------------- the microphone

let mic, tidy, field = null, dictating = null, session = null, tidying = null;
const undos = new WeakMap(); // box -> { before, after }: Undo stays offered until the box changes

function place() {
  const f = dictating ?? field;
  if (!f || !f.isConnected) { mic.classList.remove('show'); tidy.classList.remove('show'); return; }
  const r = f.getBoundingClientRect();
  if (!r.width || r.bottom < 0 || r.top > innerHeight) { mic.classList.remove('show'); tidy.classList.remove('show'); return; }
  const tall = f.tagName === 'TEXTAREA' && r.height > 44;
  mic.style.left = `${r.right - 32}px`;
  mic.style.top = `${tall ? r.bottom - 32 : r.top + (r.height - 28) / 2}px`;
  mic.classList.add('show');
  placeTidy(f, parseFloat(mic.style.left), parseFloat(mic.style.top));
}

// ---------------------------------------------------------------- tidy (issue 35)

const wordCount = (t) => (t.match(/\S+/g) ?? []).length;
function placeTidy(f, micLeft, micTop) {
  const u = undos.get(f);
  const canUndo = u && f.value === u.after;
  const show = f.tagName === 'TEXTAREA' && !dictating && (tidying === f || canUndo || wordCount(f.value) >= 12);
  if (!show) { tidy.classList.remove('show'); return; }
  tidy.textContent = tidying === f ? '✨ Tidying…' : canUndo ? '↶ Undo tidy' : '✨ Tidy';
  tidy.title = canUndo ? 'Put back exactly what you said' : 'Rewrite it shorter and clearer, keeping every point (on this computer)';
  tidy.disabled = tidying === f;
  tidy.classList.add('show');
  tidy.style.left = `${micLeft - tidy.offsetWidth - 6}px`;
  tidy.style.top = `${micTop}px`;
}
function setBox(f, text) {
  f.value = text;
  f.dispatchEvent(new Event('input', { bubbles: true }));
  f.dispatchEvent(new Event('change', { bubbles: true }));
}
async function tidyBox(f) {
  const u = undos.get(f);
  if (u && f.value === u.after) { undos.delete(f); setBox(f, u.before); place(); return; }
  const before = f.value;
  tidying = f;
  place();
  try {
    const { text } = await api('POST', '/api/tidy', { text: before });
    if (f.isConnected && f.value === before && text) { setBox(f, text); undos.set(f, { before, after: f.value }); }
  } catch (e) {
    toast(e.message || String(e), 'error', 9000);
  } finally {
    tidying = null;
    place();
  }
}

async function dictate(f) {
  if (dictating) { session?.stop(); return; }
  const start = f.selectionStart ?? f.value.length;
  const end = f.selectionEnd ?? start;
  const before = f.value.slice(0, start);
  const after = f.value.slice(end);
  const sep = before && !/\s$/.test(before) ? ' ' : '';
  const sentenceStart = !before.trim() || /[.!?]\s*$/.test(before);
  const put = (t) => {
    let s = dropFillers(t).trim(); // issue 35: no ums and ers
    if (s && sentenceStart) s = s[0].toUpperCase() + s.slice(1);
    f.value = before + (s ? sep + s : '') + after;
    const caret = (before + (s ? sep + s : '')).length;
    try { f.setSelectionRange(caret, caret); } catch { /* not every input type has a caret */ }
    f.dispatchEvent(new Event('input', { bubbles: true })); // pages keep drafts on input
  };
  dictating = f;
  mic.classList.add('on');
  mic.title = 'Listening… click again to stop';
  place();
  try {
    session = dictation({ onText: (t) => { if (f.isConnected) put(t); else session?.stop(); } });
    const heard = await session.done;
    if (f.isConnected) {
      put(heard);
      // Typing fires "change" when you leave the box; text set by code never does,
      // so boxes that save on change (the situation) would silently drop it.
      if (heard) f.dispatchEvent(new Event('change', { bubbles: true }));
    }
  } catch (e) {
    toast(e.message || String(e), 'error', 9000);
  } finally {
    dictating = null;
    session = null;
    mic.classList.remove('on');
    mic.title = 'Speak instead of typing (Ctrl+M)';
    if (document.activeElement === f) field = f;
    place();
  }
}

function initMic() {
  mic = document.createElement('button');
  mic.type = 'button';
  mic.className = 'vmic';
  mic.textContent = '🎙';
  mic.title = 'Speak instead of typing (Ctrl+M)';
  mic.setAttribute('aria-label', 'Speak instead of typing');
  mic.addEventListener('mousedown', (e) => e.preventDefault()); // keep the box focused
  mic.addEventListener('click', () => { const f = dictating ?? field; if (f) { f.focus(); dictate(f); } });
  document.body.append(mic);
  tidy = document.createElement('button');
  tidy.type = 'button';
  tidy.className = 'vtidy';
  tidy.addEventListener('mousedown', (e) => e.preventDefault()); // keep the box focused
  tidy.addEventListener('click', () => { if (field && !tidying) tidyBox(field); });
  document.body.append(tidy);
  // Issue 35: a text box grows with its text (typed or dictated), up to 60% of the window.
  const grow = (t) => {
    if (t?.tagName !== 'TEXTAREA' || !t.isConnected) return;
    t.style.height = 'auto';
    const max = Math.round(innerHeight * 0.6);
    t.style.height = `${Math.min(t.scrollHeight + 2, max)}px`;
    t.style.overflowY = t.scrollHeight + 2 > max ? 'auto' : 'hidden';
  };
  document.addEventListener('input', (e) => { grow(e.target); if (e.target === field) place(); }, true);
  document.addEventListener('focusin', (e) => setTimeout(() => grow(e.target))); // after the padding for the buttons is on

  document.addEventListener('focusin', (e) => {
    if (!canDictate(e.target)) return;
    field = e.target;
    field.classList.add('vmic-field');
    place();
  });
  document.addEventListener('focusout', (e) => {
    if (e.target !== field) return;
    setTimeout(() => { if (document.activeElement !== field) { field = null; place(); } }, 150);
  });
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'm' && canDictate(e.target)) { e.preventDefault(); dictate(e.target); }
    else if (e.key === 'Escape' && dictating) session?.stop();
  });
  addEventListener('scroll', () => place(), true);
  addEventListener('resize', () => place());
  new ResizeObserver(() => place()).observe(document.body);
  setInterval(() => { if (field || dictating) place(); }, 500); // boxes move when pages redraw
}

// ---------------------------------------------------------------- read aloud

let speakingBtn = null;
function textOf(el) {
  if (el.dataset.speak) return el.dataset.speak;
  const copy = el.cloneNode(true);
  copy.querySelectorAll('button, .speak, select, input, textarea').forEach((x) => x.remove());
  return copy.innerText ?? copy.textContent;
}
function speakButton(el) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'speak';
  b.textContent = '🔊';
  b.title = 'Read aloud (click again to stop)';
  b.setAttribute('aria-label', 'Read this aloud');
  b.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (speakingBtn === b) { stopSpeaking(); return; }
    speakingBtn?.classList.remove('on');
    speakingBtn = b;
    b.classList.add('on');
    try { await speak(textOf(el)); } finally { if (speakingBtn === b) { speakingBtn = null; b.classList.remove('on'); } }
  });
  return b;
}
const SPEAKABLE = '.msg.ai:not(.thinking), [data-speak]';
function addSpeakButtons(root) {
  const els = root.matches?.(SPEAKABLE) ? [root] : [];
  els.push(...(root.querySelectorAll?.(SPEAKABLE) ?? []));
  for (const el of els) {
    if ([...el.children].some((c) => c.classList.contains('speak'))) continue;
    el.prepend(speakButton(el)); // floats right, at the top (issue 32: everywhere, as on messages)
  }
}

let started = false;
export function initVoiceUI() {
  if (started) return;
  started = true;
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.append(style);
  if (canListen) initMic();
  if (canSpeak) {
    addSpeakButtons(document.body);
    new MutationObserver((list) => {
      for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1 && !n.classList.contains('speak')) addSpeakButtons(n);
    }).observe(document.body, { childList: true, subtree: true });
  }
}
