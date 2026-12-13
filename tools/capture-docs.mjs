// Screenshots for docs/, taken from a TEST COPY of the app, never the live one.
//   node tools/capture-docs.mjs [shot names…]      (DOCS_URL, default http://localhost:8340; CHROME, path to Chrome)
// Each shot: the JavaScript that sets the page up, and optionally the element to crop to. Saved as docs/img/<name>.webp at 2x.
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const URL0 = process.env.DOCS_URL ?? 'http://localhost:8340';
if (/:8300\b/.test(URL0)) throw new Error('Use a test copy, not the live app on 8300');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const NET = process.env.DOCS_NETWORK ?? '2';
const board = (t) => `document.querySelector('#stage-develop').click(); await wait(500); [...document.querySelectorAll('.devb')].find(b=>b.textContent.includes('${t}'))?.click(); await wait(400);`;

const base = { w: 1440, h: 900 };
const stage = (s) => `document.querySelector('#stage-${s}').click(); await wait(500);`;
const press = (within, text) => `[...document.querySelectorAll('${within}')].filter(b=>b.getClientRects().length).find(b=>b.textContent.trim().includes('${text}'))?.click(); await wait(700);`;
const problem = (t) => stage('problems') + press('#nw-problems .ptitle', t);
const noWin = `document.querySelector('#win-min').click(); await wait(300); document.querySelector('#nw-right').style.visibility='hidden'; document.querySelector('#nw-fit').click(); await wait(300);`;
export const SHOTS = {
  'problem-map': { w: 1500, h: 1080, pad: 22, crop: '.nnode', js: stage('problems') + noWin },
  discuss: { w: 1440, h: 1120, pad: 0, crop: '#nw-right', js: problem('Lack of AI literacy') },
  research: { w: 1440, h: 1120, pad: 0, crop: '#nw-right', js: problem('Invisibility') + `document.querySelector('#tab-questions').click(); await wait(500);` },
  brief: { w: 1440, h: 1120, pad: 0, crop: '#nw-right', js: problem('Lack of AI literacy') + `document.querySelector('#tab-brief').click(); await wait(500);` },
  idea: { ...base, js: stage('ideas') + press('.sol-title', 'SME-University') },
  sort: { w: 1100, h: 800, crop: 'dialog[open]', js: stage('ideas') + press('#nw-ideas-col button', 'Open') },
  hone: { w: 1240, h: 1000, js: board('Methodology Fellowship') },
  'board-talk': { w: 1240, h: 900, js: board('Methodology Fellowship') + press('#dev-main [role=tab]', 'Discuss') },
  plan: { w: 1240, h: 1100, js: board('SME-University') + press('#dev-main [role=tab]', 'Plan') },
  'plan-check': { w: 1180, h: 1000, pad: 9, crop: '.plan-versions, .flag.warn, li.conflict', js: board('SME-University') + press('#dev-main [role=tab]', 'Plan') },
  handover: { w: 1000, h: 900, crop: 'dialog[open]', js: stage('ideas') + `document.querySelector('#nw-handover').click(); await wait(700);` },
  board: { ...base, path: '/?board=1', js: `await wait(1500); document.querySelector('#fit-btn').click(); await wait(1500);` },
  settings: { w: 1000, h: 900, crop: 'dialog[open]', path: '/?board=1', js: `document.querySelector('#app-settings-btn').click(); await wait(900); [...document.querySelectorAll('dialog[open] fieldset')][1].scrollIntoView(); await wait(300);` },
  drives: { w: 1500, h: 1080, pad: 22, crop: '.nnode', js: problem('Lack of AI literacy') + noWin },
  // These two ask the local model, so they take a minute or two each.
  links: { w: 1100, h: 900, crop: '#nw-review-dlg', js: stage('problems') + `document.querySelector('#nw-map').click(); for (let i = 0; i < 400 && !document.querySelector('#nw-review-dlg').open; i++) await wait(1000); await wait(500);` },
  // Add the names to hide in the test copy first. Steps 2 and 3 of the window are left out of the picture.
  names: { w: 1000, h: 1000, crop: '#dev-dlg', js: board('SME-University') + press('#dev-main [role=tab]', 'Plan') + press('#dev-main button', 'elsewhere') + `const d=document.querySelector('#dev-dlg');d.style.maxHeight='none';const li=d.querySelectorAll('ol>li')[1];if(li)li.hidden=true;const l3=d.querySelectorAll('ol>li')[2];if(l3)l3.hidden=true;await wait(500);` },
  uncovered: { ...base, pad: 6, crop: '.uncovered', js: stage('ideas') + `document.querySelector('.uncovered').open = true; await wait(400);` },
  compare: { w: 1100, h: 1000, pad: 6, crop: '.dev-ver', js: board('Simplify Funding') + `document.querySelector('.dev-ver').scrollIntoView(); await wait(300);` },
  // A new, empty copy: DOCS_URL pointing at a fresh install.
  first: { w: 1300, h: 760, path: '/network.html', js: '' },
};

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SHOTS);
const port = 9400 + (process.pid % 500);
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), 'docs-'))}`, '--hide-scrollbars', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  let page;
  for (let i = 0; i < 40 && !page; i++) { await wait(250); page = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((x) => x.type === 'page')).catch(() => null); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0; const open = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (open.has(d.id)) { open.get(d.id)(d); open.delete(d.id); } };
  const send = (method, params = {}) => new Promise((r, j) => { open.set(++id, (d) => (d.error ? j(new Error(d.error.message)) : r(d.result))); ws.send(JSON.stringify({ id, method, params })); });
  const run = async (js) => { const r = await send('Runtime.evaluate', { expression: `(async()=>{const wait=ms=>new Promise(r=>setTimeout(r,ms));${js}})()`, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'page error'); return r.result.value; };
  // A local model everywhere, light mode, English: what the guide describes.
  const gemma = JSON.stringify({ models: Object.fromEntries(['distill', 'expand', 'combine', 'judge', 'summary', 'research', 'x', 'brief'].map((r) => [r, 'ollama:gemma4:12b'])) });
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ideagen.settings.v1', ${JSON.stringify(gemma)}); localStorage.removeItem('ideagen.win'); localStorage.setItem('ideagen.theme', 'light'); localStorage.setItem('ideagen.lang', 'en');` });
  for (const n of names) {
    const s = SHOTS[n];
    await send('Emulation.setDeviceMetricsOverride', { width: s.w, height: s.h, deviceScaleFactor: 2, mobile: false });
    await send('Page.navigate', { url: URL0 + (s.path ?? `/network.html?id=${NET}`) });
    await wait(2000);
    await run(`const st=document.createElement('style');st.textContent='#toasts{display:none!important}';document.head.append(st);${s.js}await wait(500);`);
    const clip = !s.crop ? undefined : await run(`const r=[...document.querySelectorAll(${JSON.stringify(s.crop)})].filter(e=>e.getClientRects().length).map(e=>e.getBoundingClientRect());const p=${s.pad ?? 0};const x=Math.min(...r.map(q=>q.left))-p,y=Math.min(...r.map(q=>q.top))-p;return {x,y,width:Math.max(...r.map(q=>q.right))+p-x,height:Math.max(...r.map(q=>q.bottom))+p-y,scale:1}`);
    const { data } = await send('Page.captureScreenshot', { format: 'webp', quality: 82, ...(clip ? { clip } : {}) });
    writeFileSync(new URL(`../docs/img/${n}.webp`, import.meta.url), Buffer.from(data, 'base64'));
    console.log(n, Math.round(data.length * 0.75 / 1024), 'KB');
  }
} finally { chrome.kill(); }
