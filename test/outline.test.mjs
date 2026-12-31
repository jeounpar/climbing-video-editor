import test from 'node:test';
import assert from 'node:assert/strict';
import { SIDE, RATE, packBits, unpackBits, cleanOutline, outlineAt, climberBoxAt } from '../src/shared/outline.mjs';

const blank = () => new Uint8Array(SIDE * SIDE);
const paint = (mask, left, top, wide, tall, value = 255) => {
  for (let y = top; y < top + tall; y++) mask.fill(value, y * SIDE + left, y * SIDE + left + wide);
  return mask;
};
const picture = (colour) => {
  const data = new Uint8Array(SIDE * SIDE * 4);
  for (let at = 0; at < SIDE * SIDE; at++) data.set(colour, at * 4);
  return data;
};
const paintPicture = (data, left, top, wide, tall, colour) => {
  for (let y = top; y < top + tall; y++) for (let x = left; x < left + wide; x++) data.set(colour, (y * SIDE + x) * 4);
  return data;
};
const at = (x, y) => y * SIDE + x;

test('an outline survives packing into bits', () => {
  const mask = paint(blank(), 100, 120, 60, 200);
  assert.deepEqual(unpackBits(packBits(mask)), mask);
});

test('a hold of another colour the model took along is dropped, shaded or not, and the climber stays', () => {
  const wall = [150, 150, 150, 255];
  const plate = paintPicture(paintPicture(picture(wall), 300, 200, 60, 60, [230, 200, 30, 255]), 300, 320, 60, 60, [200, 30, 30, 255]);
  const frame = Uint8Array.from(plate);
  paintPicture(frame, 100, 100, 200, 300, [40, 40, 45, 255]); // the climber, in black
  paintPicture(frame, 300, 320, 60, 60, [120, 18, 18, 255]); // the red hold in the climber's shadow
  const mask = paint(blank(), 100, 100, 260, 300); // the model's outline runs over both holds
  cleanOutline(mask, frame, plate);
  assert.equal(mask[at(200, 250)], 255, 'climber');
  assert.equal(mask[at(330, 230)], 0, 'yellow hold');
  assert.equal(mask[at(330, 350)], 0, 'shaded red hold');
});

test('a limb in front of a coloured hold keeps its colour', () => {
  const plate = paintPicture(picture([150, 150, 150, 255]), 200, 200, 80, 80, [200, 30, 30, 255]);
  const frame = paintPicture(Uint8Array.from(plate), 150, 150, 200, 200, [210, 160, 130, 255]);
  const mask = cleanOutline(paint(blank(), 150, 150, 200, 200), frame, plate);
  assert.equal(mask[at(240, 240)], 255);
});

test('loose specks go and pinholes are filled', () => {
  const grey = picture([150, 150, 150, 255]);
  const mask = paint(paint(paint(blank(), 100, 100, 200, 300), 400, 50, 6, 6), 200, 200, 3, 3, 0);
  cleanOutline(mask, grey, grey);
  assert.equal(mask[at(402, 52)], 0, 'speck');
  assert.equal(mask[at(201, 201)], 255, 'pinhole');
  assert.equal(mask[at(150, 150)], 255);
});

test('between two steps a moving shape lands halfway, not in both places', () => {
  const outlines = new Map([
    [30, { x: 0, y: 0, bits: packBits(paint(blank(), 100, 200, 40, 40)) }],
    [31, { x: 0, y: 0, bits: packBits(paint(blank(), 120, 200, 40, 40)) }],
  ]);
  const half = outlineAt(outlines, 30.5 / RATE);
  assert.equal(half.mask[at(130, 220)], 255, 'middle');
  assert.equal(half.mask[at(104, 220)], 0, 'where it was');
  assert.equal(half.mask[at(156, 220)], 0, 'where it will be');
  assert.deepEqual(outlineAt(outlines, 30 / RATE).mask, unpackBits(outlines.get(30).bits));
  assert.equal(outlineAt(outlines, 50 / RATE), null);
});

test('squares at different places are lined up before blending', () => {
  const outlines = new Map([
    [0, { x: 10, y: 0, bits: packBits(paint(blank(), 100, 200, 40, 40)) }],
    [1, { x: 30, y: 0, bits: packBits(paint(blank(), 80, 200, 40, 40)) }],
  ]);
  const half = outlineAt(outlines, 0.5 / RATE);
  assert.equal(half.x, 20);
  assert.equal(half.mask[at(110, 220)], 255, 'the shape did not move in the picture');
  assert.equal(half.mask[at(80, 220)], 0);
});

test('the box between two samples of the track', () => {
  const samples = [{ t: 0, x: 0.2, y: 0.8, w: 0.1, h: 0.3 }, { t: 1, x: 0.4, y: 0.6, w: 0.2, h: 0.3 }];
  const box = climberBoxAt(samples, 0.5);
  assert.ok(Math.abs(box.x - 0.3) < 1e-9 && Math.abs(box.y - 0.7) < 1e-9 && Math.abs(box.w - 0.15) < 1e-9);
  assert.equal(climberBoxAt(samples, 9).x, 0.4);
  assert.equal(climberBoxAt([], 1), null);
});
