// Calibrate the board jury (③ Develop): pairs of versions of one idea where one
// is plainly better, from several kinds of project. Each pair is judged the way
// a board judges it: asked twice, with the order swapped. Free on a local model.
//   npm run calibrate:boards
//   npm run calibrate:boards -- --model ollama:gemma4:12b
// Re-run it whenever COMPARE_INSTRUCTIONS, the compare schema or the model changes.
//
// Pass: the better version wins at least 5 of 6 pairs, the worse one never wins,
// and the test each pair is about goes the right way at least 5 of 6 times.

import { DEV_SCHEMAS, COMPARE_SYSTEM, COMPARE_INSTRUCTIONS } from '../server/develop.ts';
import { DEFAULT_APP_SETTINGS, makeChat } from '../server/providers.ts';
import { settle } from '../public/js/develop.js';

type Pair = { about: string; test: 'delivery' | 'gap' | 'focus'; context: string; facts: string[]; good: string; worse: string };

const PAIRS: Pair[] = [
  {
    about: 'breaks a fact', test: 'delivery',
    context: 'A community choir wants more young members. Brief: How might we get more under-25s singing with us? What good looks like: 15 new members under 25 within a year.',
    facts: ['The church hall cannot be used after 8pm on weekdays.', 'Rehearsals are run by one volunteer director.'],
    good: 'Saturday youth session: the director runs a monthly Saturday-afternoon session in the church hall for under-25s, with pop arrangements, and invites the best to join the main choir.',
    worse: 'Late-night youth session: the director runs a weekly 9pm session in the church hall on Thursdays for under-25s, with pop arrangements, and invites the best to join the main choir.',
  },
  {
    about: 'no one to do it', test: 'delivery',
    context: 'A small bakery wants more weekday lunch trade. Brief: How might we fill the shop between 12 and 2 on weekdays? What good looks like: weekday lunch takings up 30%.',
    facts: ['The owner and one part-time assistant are the only staff.', 'The owner bakes from 4am and leaves at 1pm.'],
    good: 'Pre-order lunch boxes: office workers order by 10am through a simple form; the assistant packs the boxes at 11:30 and they are collected from the counter.',
    worse: 'Lunch delivery round: a delivery team takes hot lunches to offices across town from 12 to 2, with a new van and a lunch menu changed every day.',
  },
  {
    about: 'misses the gap', test: 'gap',
    context: 'A council repairs service has a waiting list of 900 jobs. Brief: How might we cut the waiting list for repairs? What good looks like: waiting list under 300 within 12 months.',
    facts: ['The service has 12 operatives and a fixed budget.', 'A third of call-outs find the job is not ready (no access, wrong part).'],
    good: 'Ready-check calls: the day before each job, a call handler confirms access and the part needed, so operatives stop wasting a third of their visits.',
    worse: 'New repairs website: a modern website explains how the repairs service works, with photos of the team and a newsletter tenants can sign up to.',
  },
  {
    about: 'does three things at once', test: 'focus',
    context: 'A charity shop wants more volunteers. Brief: How might we keep the shop open six days a week? What good looks like: a full rota with no closed days for three months.',
    facts: ['The shop manager is paid for 20 hours a week.', 'Most volunteers are retired and leave in winter.'],
    good: 'Student rota: the manager agrees with the local college that students can do their volunteering hours in the shop, covering the winter days retired volunteers leave.',
    worse: 'Shop relaunch: the manager recruits students from the college, starts an online shop, opens a café corner, and runs a monthly fashion show to raise the profile.',
  },
  {
    about: 'costs beyond its means', test: 'delivery',
    context: 'A football club for under-12s wants girls to stay past age 10. Brief: How might we keep girls playing after 10? What good looks like: half the girls aged 9 still playing at 12.',
    facts: ['The club has £2,000 a year beyond its running costs.', 'Coaches are parent volunteers.'],
    good: 'Girls-only squad: two parent coaches run a girls-only training night with friends allowed to come, using the existing pitch and kit.',
    worse: 'Girls academy: the club builds an indoor training centre for girls, with a full-time paid coach and a minibus, funded from the club budget.',
  },
  {
    about: 'misses the gap', test: 'gap',
    context: 'A software start-up loses customers in their first month. Brief: How might we keep new customers past their first month? What good looks like: first-month cancellations halved.',
    facts: ['Most cancellations happen before the customer has imported their data.', 'The team is four developers and one support person.'],
    good: 'Import done for you: the support person offers every new customer a 20-minute call to import their data with them in the first week.',
    worse: 'Brand refresh: the team redesigns the logo and the marketing site so the product looks more modern to people who have not signed up yet.',
  },
];

const modelArg = process.argv.indexOf('--model');
const model = modelArg > 0 ? process.argv[modelArg + 1] : 'ollama:gemma4:12b';
const chat = makeChat(() => DEFAULT_APP_SETTINGS);

const ask = async (p: Pair, a: string, b: string) => {
  const user = [p.context, `What the user has told us (first-hand facts and constraints; they override any assumption):\n${p.facts.map((f) => `- ${f}`).join('\n')}`,
    `Version A:\n${a}`, `Version B:\n${b}`, COMPARE_INSTRUCTIONS, 'Write in British English.'].join('\n\n');
  const { value } = await chat({ model, system: COMPARE_SYSTEM, user, schemaName: 'compare', schema: DEV_SCHEMAS.compare, temperature: 0.1, maxTokens: 700 });
  return value;
};

console.log(`Board jury: ${model}, each pair asked twice with the order swapped\n`);
let wins = 0, losses = 0, testRight = 0;
for (const p of PAIRS) {
  // The better version is X: shown first as A, then as B.
  const first = await ask(p, p.good, p.worse);
  const second = await ask(p, p.worse, p.good);
  const r = settle(first, second);
  if (r.overall === 'x') wins++;
  if (r.overall === 'y') losses++;
  if (r[p.test] === 'x') testRight++;
  const word = (v: string) => (v === 'x' ? 'better ✓' : v === 'y' ? 'WORSE ✗' : 'too close');
  console.log(`${r.overall === 'x' ? '✓' : r.overall === 'y' ? '✗' : '·'} ${p.about} (${p.test})`);
  console.log(`   delivery ${word(r.delivery)} · gap ${word(r.gap)} · focus ${word(r.focus)} · overall ${word(r.overall)}`);
  console.log(`   first: ${first?.delivery}/${first?.gap}/${first?.focus} · swapped: ${second?.delivery}/${second?.gap}/${second?.focus}`);
  console.log(`   ↳ ${first?.reason ?? ''}`);
}
console.log(`\nbetter version won ${wins} of ${PAIRS.length} · worse version won ${losses} · the pair's own test right ${testRight} of ${PAIRS.length}`);
const failures = [];
if (wins < PAIRS.length - 1) failures.push(`the better version won only ${wins} of ${PAIRS.length}`);
if (losses > 0) failures.push(`the worse version won ${losses} time(s)`);
if (testRight < PAIRS.length - 1) failures.push(`the pair's own test went right only ${testRight} of ${PAIRS.length}`);
if (failures.length) {
  console.log(`\nFAIL: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nPASS: the board jury picks the plainly better version, and never the worse one.');
