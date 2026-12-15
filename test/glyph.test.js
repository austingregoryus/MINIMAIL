'use strict';
// The macOS menu bar envelope: a template image, so black with only alpha drawn.
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('node:zlib');
const { envelopeGlyph } = require('../src/glyph');

// Pixels of one of our own PNGs (one IDAT, filter 0 on every row).
function pixels(png) {
  const size = png.readUInt32BE(16);
  const idat = png.indexOf('IDAT');
  const raw = zlib.inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
  const at = (x, y) => raw.subarray(y * (size * 4 + 1) + 1 + x * 4, y * (size * 4 + 1) + 1 + x * 4 + 4);
  return { size, at };
}

test('envelopeGlyph: a PNG of the size asked for, at 1x and 2x of the menu bar', () => {
  for (const size of [18, 36]) assert.strictEqual(pixels(envelopeGlyph(size)).size, size);
});

test('envelopeGlyph: black strokes on clear, with the inside of the envelope left clear', () => {
  const { size, at } = pixels(envelopeGlyph(36));
  let drawn = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = at(x, y);
      assert.deepStrictEqual([r, g, b], [0, 0, 0]);
      if (a) drawn++;
    }
  }
  assert.ok(drawn > 100 && drawn < size * size / 2, `${drawn} pixels drawn`);
  assert.strictEqual(at(0, 0)[3], 0, 'the corner is clear');
  assert.strictEqual(at(18, 24)[3], 0, 'below the flap, inside the envelope, is clear');
  assert.strictEqual(at(18, 8)[3], 255, 'the top edge is drawn');
});
