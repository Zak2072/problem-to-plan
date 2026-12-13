// Voice: the browser's own speech, no keys and no installs.
// - speak(): speechSynthesis, sentence by sentence (Chrome stops long utterances
//   after about 15 seconds), with the most natural British voice it can find.
// - listen(): the Web Speech API (Chrome and Edge; audio goes to the browser
//   maker's speech service). Resolves with what was said once you pause.

const KEY = 'ideagen.voice';
const prefs = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; } };
export function savePrefs(p) { try { localStorage.setItem(KEY, JSON.stringify({ ...prefs(), ...p })); } catch { /* private window */ } }
export const getPrefs = () => ({ voice: '', rate: 1.05, pause: 2.2, ...prefs() });

export const canSpeak = 'speechSynthesis' in window;
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
export const canListen = !!Recognition;

let voicesReady;
/** All voices, once the browser has loaded them (they arrive asynchronously). */
export function voices() {
  if (!canSpeak) return Promise.resolve([]);
  voicesReady ??= new Promise((resolve) => {
    const now = speechSynthesis.getVoices();
    if (now.length) return resolve(now);
    speechSynthesis.addEventListener('voiceschanged', () => resolve(speechSynthesis.getVoices()), { once: true });
    setTimeout(() => resolve(speechSynthesis.getVoices()), 1500);
  });
  return voicesReady;
}

/** Best available English voice: natural/online British first, then any British, then any English. */
export function rankVoices(list) {
  const score = (v) => {
    let s = 0;
    if (/^en-GB/i.test(v.lang)) s += 40; else if (/^en/i.test(v.lang)) s += 20; else return -1;
    if (/natural|neural|online/i.test(v.name)) s += 30;
    if (/sonia|libby|ryan|maisie|thomas|google uk english/i.test(v.name)) s += 10;
    if (v.localService === false) s += 2;
    return s;
  };
  return list.filter((v) => score(v) >= 0).sort((a, b) => score(b) - score(a));
}

async function pickVoice() {
  const list = rankVoices(await voices());
  const want = getPrefs().voice;
  return list.find((v) => v.name === want) ?? list[0] ?? null;
}

const sentences = (text) =>
  String(text).replace(/\s+/g, ' ').match(/[^.!?…]+[.!?…]+["”’)]*|[^.!?…]+$/g)?.map((s) => s.trim()).filter(Boolean) ?? [];

let speaking = 0; // generation counter: stop() makes older speak() calls finish early
/** Speak text; resolves when finished or stopped. */
export async function speak(text) {
  if (!canSpeak || !text) return;
  stopSpeaking();
  const gen = ++speaking;
  const voice = await pickVoice();
  const { rate } = getPrefs();
  for (const s of sentences(text)) {
    if (gen !== speaking) return;
    await new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(s);
      if (voice) { u.voice = voice; u.lang = voice.lang; } else u.lang = 'en-GB';
      u.rate = rate;
      u.onend = u.onerror = () => resolve();
      speechSynthesis.speak(u);
    });
  }
}
export function stopSpeaking() {
  speaking++;
  if (canSpeak) speechSynthesis.cancel();
}

let current = null;
/**
 * Listen until you pause. onPartial(text) shows what is heard so far.
 * Resolves with the final text ('' if nothing was said); rejects on errors such
 * as a blocked microphone (e.error === 'not-allowed').
 */
export function listen({ onPartial, pause = getPrefs().pause } = {}) {
  if (!canListen) return Promise.reject(Object.assign(new Error('This browser cannot listen. Use Chrome or Edge.'), { error: 'unsupported' }));
  stopListening();
  return new Promise((resolve, reject) => {
    const rec = new Recognition();
    current = rec;
    rec.lang = 'en-GB';
    rec.continuous = true;
    rec.interimResults = true;
    let finalText = '';
    let timer = null;
    let settled = false;
    const done = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(finalText.trim()); } };
    const armPause = () => { clearTimeout(timer); timer = setTimeout(() => rec.stop(), pause * 1000); };
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += `${r[0].transcript.trim()} `;
        else interim += r[0].transcript;
      }
      onPartial?.(`${finalText}${interim}`.trim());
      armPause();
    };
    rec.onerror = (e) => {
      if (e.error === 'no-speech' || e.error === 'aborted') return; // onend follows
      settled = true;
      clearTimeout(timer);
      reject(Object.assign(new Error(e.error === 'not-allowed' ? 'The microphone is blocked for this page. Allow it in the address bar, then try again.' : `Listening failed: ${e.error}`), { error: e.error }));
    };
    rec.onend = () => { if (current === rec) current = null; done(); };
    // If nothing is said at all, give up after a generous wait.
    timer = setTimeout(() => rec.stop(), Math.max(8, pause * 4) * 1000);
    rec.start();
  });
}
/**
 * Dictation into a box: listens until stop() is called, not until a pause.
 * Chrome ends a recognition session on its own (after a silence, about a
 * minute of talk, or a network blip), so each time it ends a new one starts
 * and the text carries on. onText(text) gets everything heard so far.
 * Gives up only after `idle` seconds with nothing heard, so a forgotten
 * microphone does not stay on. done resolves with the final text.
 */
export function dictation({ onText, idle = 90 } = {}) {
  if (!canListen) return { stop() {}, done: Promise.reject(Object.assign(new Error('This browser cannot listen. Use Chrome or Edge.'), { error: 'unsupported' })) };
  stopListening();
  const join = (a, b) => [a.trim(), b.trim()].filter(Boolean).join(' ');
  let stopped = false, settled = false;
  let kept = '';                // text from sessions that have ended
  let finals = '', interim = ''; // the current session
  let rec = null, lastHeard = Date.now(), timer = null;
  let finish, fail;
  const done = new Promise((res, rej) => { finish = res; fail = rej; });
  const heard = () => join(kept, finals || interim);
  const settle = (err) => {
    if (settled) return;
    settled = true;
    stopped = true;
    clearInterval(timer);
    if (current === rec) current = null;
    if (err) fail(err); else finish(heard().trim());
  };
  const session = () => {
    if (stopped) return;
    finals = ''; interim = '';
    const r = new Recognition();
    rec = r;
    current = r;
    r.lang = 'en-GB';
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e) => {
      let f = '', i = '';
      for (let k = 0; k < e.results.length; k++) {
        const x = e.results[k];
        if (x.isFinal) f = join(f, x[0].transcript); else i = join(i, x[0].transcript);
      }
      finals = f; interim = i;
      lastHeard = Date.now();
      onText?.(join(join(kept, finals), interim));
    };
    r.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'audio-capture') {
        settle(Object.assign(new Error(e.error === 'audio-capture' ? 'No microphone was found.' : 'The microphone is blocked for this page. Allow it in the address bar, then try again.'), { error: e.error }));
      } // no-speech, network, aborted: onend follows, and a new session starts
    };
    r.onend = () => {
      if (rec !== r) return;
      if (stopped) return settle();
      kept = heard(); // keep what this session heard, then listen again
      finals = ''; interim = '';
      setTimeout(session, 150);
    };
    try { r.start(); } catch { setTimeout(session, 500); }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try { rec?.stop(); } catch { /* already ended */ }
    setTimeout(() => settle(), 1500); // in case the browser never says it ended
  };
  timer = setInterval(() => { if (Date.now() - lastHeard > idle * 1000) stop(); }, 1000);
  session();
  return { stop, done };
}

export function stopListening() {
  if (current) { const r = current; current = null; try { r.abort(); } catch { /* already stopped */ } }
}
