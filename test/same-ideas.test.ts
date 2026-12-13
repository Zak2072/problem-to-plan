// Issue 22: groups of the same idea, and stacking them on the map without splitting a group.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameIdeaGroups, stackBlocks } from '../public/js/network.js';

const idea = (id: number, overlaps: number[], leverage: number | null, extra: any = {}) => ({ id, overlaps, leverage, overlapWhy: '', aside: false, ...extra });

test('same-idea groups: linked ideas join, set-aside ones drop out, strongest first', () => {
  const gs = sameIdeaGroups([
    idea(1, [2], 20, { overlapWhy: 'Both certify graduates.' }), idea(2, [1, 3], 50), idea(3, [2], 30),
    idea(4, [5], 10), idea(5, [4], 60),
    idea(6, [7], 90), idea(7, [6], 5, { aside: true }),
    idea(8, [], 99),
  ]);
  assert.deepEqual(gs.map((g) => g.ids), [[5, 4], [2, 3, 1]], 'groups by their strongest idea; 6 is alone once 7 is set aside');
  assert.equal(gs[1].why, 'Both certify graduates.');
});

test('same-idea groups: a link written only one way still joins', () => {
  assert.deepEqual(sameIdeaGroups([idea(1, [2], 1), idea(2, [], 2)]).map((g) => g.ids), [[2, 1]]);
});

test('stacking: a block that would not fit moves whole to the next column', () => {
  const at = stackBlocks([{ n: 3, pad: 10 }, { n: 3, pad: 10 }, { n: 1 }], { cardH: 50, gap: 10, colH: 400 });
  // Block 1 needs 200 px; block 2 would end at 400 (fits); the single card would not.
  assert.deepEqual(at, [{ col: 0, y: 10 }, { col: 0, y: 210 }, { col: 1, y: 0 }]);
  assert.deepEqual(stackBlocks([{ n: 9, pad: 10 }], { cardH: 50, gap: 10, colH: 100 }), [{ col: 0, y: 10 }], 'too tall for any column: it still starts at the top');
});
