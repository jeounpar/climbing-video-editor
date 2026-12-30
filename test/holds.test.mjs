import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeHolds, rasterizeHolds, colourHolds, hueGroups, pickRoute, onRoute, routeMask } from '../src/shared/holds.mjs';
import { prepareKeep } from '../src/shared/colorkeep.mjs';

const WIDTH = 200;
const HEIGHT = 300;
const WALL = [200, 170, 120, 255]; // plywood: the same hue as a yellow hold
const RED = [205, 40, 50, 255];
const PINK = [235, 80, 125, 255];
const YELLOW = [240, 190, 20, 255];
const WHITE = [235, 235, 232, 255];

// A wall with square holds; returns the plate and the holds as the model would give them (masks exact).
function wall(squares) {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let at = 0; at < WIDTH * HEIGHT; at++) data.set(WALL, at * 4);
  const holds = squares.map(({ x, y, size, colour }) => {
    for (let row = y; row < y + size; row++) for (let column = x; column < x + size; column++) data.set(colour, (row * WIDTH + column) * 4);
    return { left: x, top: y, right: x + size, bottom: y + size, score: 0.9, mask: new Uint8Array(size * size).fill(255), area: size * size };
  });
  return { plate: { data, width: WIDTH, height: HEIGHT }, holds };
}

// A climber going straight up the middle, hands and feet reaching the holds at x = 80..120.
const climber = () => Array.from({ length: 60 }, (_, index) => ({ t: index / 6, x: 0.5, y: 0.8 - index * 0.008, w: 0.3, h: 0.3 }));

const route = (colour) => [0, 1, 2, 3, 4, 5].map((step) => ({ x: 80 + (step % 2) * 25, y: 250 - step * 40, size: 14, colour }));
const elsewhere = (colour) => [0, 1, 2, 3].map((step) => ({ x: 8 + (step % 2) * 170, y: 30 + step * 60, size: 14, colour }));

test('model output becomes holds: weak and repeated candidates are dropped, masks land in picture pixels', () => {
  const candidates = 4;
  const weights = 2;
  const rows = new Float32Array((5 + weights) * candidates);
  const put = (k, x, y, w, h, score, first) => {
    [x, y, w, h, score, first, 0].forEach((value, row) => (rows[row * candidates + k] = value));
  };
  put(0, 100, 100, 40, 40, 0.9, 1);
  put(1, 102, 101, 40, 40, 0.6, 1); // the same hold again
  put(2, 300, 200, 40, 40, 0.02, 1); // too weak
  put(3, 300, 300, 60, 20, 0.5, 1);
  const found = decodeHolds(rows, candidates, weights);
  assert.equal(found.length, 2);
  assert.equal(found[0].score, Math.fround(0.9));
  // prototype 0 is positive on the left half of the input, negative on the right
  const protos = { width: 100, height: 100, data: new Float32Array(2 * 100 * 100) };
  for (let y = 0; y < 100; y++) for (let x = 0; x < 100; x++) protos.data[y * 100 + x] = x < 30 ? 5 : -5;
  // the picture is half the input's size: input x 120 (the edge) is picture x 60
  const holds = rasterizeHolds(found, protos, 2, 200, 200, 400);
  assert.equal(holds.length, 1, 'the hold on the negative side has no mask');
  const [hold] = holds;
  assert.deepEqual([hold.left, hold.top, hold.right, hold.bottom], [40, 40, 60, 60]);
  assert.ok(hold.mask.every((value) => value === 255));
});

test('each hold gets its colour, and a volume is read apart from the hold sitting on it', () => {
  const { plate, holds } = wall([
    { x: 20, y: 20, size: 60, colour: YELLOW },
    { x: 40, y: 40, size: 16, colour: RED },
    { x: 120, y: 20, size: 20, colour: WHITE },
  ]);
  const owner = colourHolds(plate, holds);
  assert.equal(holds[0].kind, 'colour');
  assert.ok(Math.abs(holds[0].hue - 46) < 6, `yellow, got ${holds[0].hue}`);
  assert.ok(holds[1].hue > 350 || holds[1].hue < 8, `red, got ${holds[1].hue}`);
  assert.equal(holds[2].kind, 'white');
  assert.equal(owner[45 * WIDTH + 45], 2, 'the hold on the volume owns its pixels');
  assert.equal(owner[25 * WIDTH + 25], 1);
  assert.equal(owner[5 * WIDTH + 5], 0);
});

test('pink and red are two colours, shades of one red are one', () => {
  const reds = [354, 355, 355, 356, 357, 358, 1].map((hue) => ({ kind: 'colour', hue }));
  const pinks = [344, 345, 346, 346, 347].map((hue) => ({ kind: 'colour', hue }));
  const blues = [214, 215, 216, 218, 221].map((hue) => ({ kind: 'colour', hue }));
  const groups = hueGroups([...reds, ...pinks, ...blues]);
  assert.equal(groups.length, 3);
  const groupOf = (hold) => groups.findIndex((range) => onRoute(hold, { kind: 'colour', ...range }));
  assert.ok(reds.every((hold) => groupOf(hold) === groupOf(reds[0])));
  assert.ok(pinks.every((hold) => groupOf(hold) === groupOf(pinks[0])));
  assert.ok(blues.every((hold) => groupOf(hold) === groupOf(blues[0])));
  assert.notEqual(groupOf(reds[0]), groupOf(pinks[0]));
});

test('the route is the colour the climber uses, and only its holds keep colour: not the wall, not other routes', () => {
  const { plate, holds } = wall([...route(RED), ...elsewhere(PINK), ...elsewhere(YELLOW).map((s) => ({ ...s, y: s.y + 25 }))]);
  const kept = prepareKeep(plate, climber(), holds);
  assert.ok(kept.byModel);
  assert.equal(kept.route.kind, 'colour');
  assert.ok(onRoute(holds[0], kept.route) && !onRoute(holds[6], kept.route) && !onRoute(holds[10], kept.route));
  const at = (x, y) => kept.mask[y * WIDTH + x];
  assert.equal(at(87, 257), 255, 'a red hold');
  assert.equal(at(8 + 7, 30 + 7), 0, 'a pink hold');
  assert.equal(at(8 + 7, 55 + 7), 0, 'a yellow hold');
  assert.equal(at(150, 150), 0, 'the wall');
  let coloured = 0;
  for (const value of kept.mask) if (value) coloured++;
  assert.equal(coloured, 6 * 14 * 14, 'exactly the six red holds');
});

test('a yellow route on a plywood wall keeps the holds and not the wall', () => {
  const { plate, holds } = wall([...route(YELLOW), ...elsewhere(RED)]);
  const kept = prepareKeep(plate, climber(), holds);
  assert.equal(kept.route.kind, 'colour');
  let coloured = 0;
  for (const value of kept.mask) if (value) coloured++;
  assert.ok(coloured >= 6 * 14 * 14 && coloured < 6 * 22 * 22, `only the holds and at most a thin rim, got ${coloured}`);
  assert.equal(kept.mask[150 * WIDTH + 150], 0);
});

test('chalk on a hold stays in colour, because the outline decides inside the hold', () => {
  const { plate, holds } = wall([...route(RED), ...elsewhere(YELLOW)]);
  for (let y = 254; y < 260; y++) for (let x = 84; x < 90; x++) plate.data.set(WHITE, (y * WIDTH + x) * 4);
  const kept = prepareKeep(plate, climber(), holds);
  assert.equal(kept.mask[256 * WIDTH + 86], 255);
});

test('a white route has no colour to keep', () => {
  const { plate, holds } = wall([...route(WHITE), ...elsewhere(RED)]);
  const kept = prepareKeep(plate, climber(), holds);
  assert.deepEqual(kept.route, { kind: 'white' });
  assert.equal(kept.routeHue, null);
  assert.ok(kept.mask.every((value) => value === 0));
});

test('no holds near the climber means no route', () => {
  const { plate, holds } = wall(elsewhere(RED));
  colourHolds(plate, holds);
  assert.equal(pickRoute(holds, climber().map((s) => ({ ...s, y: 0.9, h: 0.1, w: 0.1 }))), null);
  assert.ok(routeMask(plate, holds, new Int32Array(WIDTH * HEIGHT), null).every((value) => value === 0));
});

test('holds are chosen one by one, starting from the ones worked out', () => {
  const { plate, holds } = wall([...route(RED), ...elsewhere(PINK), ...elsewhere(WHITE).map((s) => ({ ...s, y: s.y + 25 }))]);
  const auto = prepareKeep(plate, climber(), holds);
  assert.deepEqual([...auto.auto], holds.slice(0, 6), 'the red route');
  const pink = holds[6];
  const white = holds[10];
  assert.equal(auto.owner[(30 + 7) * WIDTH + 8 + 7], 7, 'a click there lands on the pink hold');
  const chosen = new Set(auto.auto);
  chosen.delete(holds[0]);
  chosen.add(pink);
  chosen.add(white);
  const kept = prepareKeep(plate, climber(), holds, chosen);
  const middle = (hold) => kept.mask[Math.floor((hold.top + hold.bottom) / 2) * WIDTH + Math.floor((hold.left + hold.right) / 2)];
  assert.equal(middle(pink), 255, 'the pink hold added');
  assert.equal(middle(white), 255, 'a white hold can be kept too');
  assert.equal(middle(holds[0]), 0, 'the red hold taken out');
  assert.equal(middle(holds[1]), 255, 'the other red holds stay');
  assert.equal(middle(holds[7]), 0, 'the other pink holds are not pulled in');
  assert.deepEqual([...kept.auto], holds.slice(0, 6), 'what the app would pick is still reported');
});

test('a hold the model only guessed at can be chosen but is never picked by the app', () => {
  const { plate, holds } = wall([...route(RED), ...elsewhere(PINK)]);
  // the same place found twice: a guess laid over a sure hold must not take its pixels
  const twin = { ...holds[1], mask: holds[1].mask.slice(), score: 0.1 };
  const guess = { ...holds[2], mask: holds[2].mask.slice(), score: 0.1 };
  holds[2].score = 0.1; // this red hold is now only a guess
  holds.forEach((hold) => { if (hold.score === undefined) hold.score = 0.9; });
  holds[2].score = 0.1;
  holds.push(twin);
  const kept = prepareKeep(plate, climber(), holds);
  assert.ok(kept.auto.has(holds[1]) && !kept.auto.has(holds[2]) && !kept.auto.has(twin));
  const middle = (hold, mask) => mask[Math.floor((hold.top + hold.bottom) / 2) * WIDTH + Math.floor((hold.left + hold.right) / 2)];
  assert.equal(middle(holds[1], kept.mask), 255, 'the sure hold keeps its pixels under the guess');
  assert.equal(middle(holds[2], kept.mask), 0);
  const chosen = new Set([...kept.auto, holds[2]]);
  assert.equal(middle(holds[2], prepareKeep(plate, climber(), holds, chosen).mask), 255, 'chosen by hand');
  assert.ok(guess);
});
