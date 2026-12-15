'use strict';
// The menu bar's envelope on macOS: black strokes on clear, which macOS shows
// light or dark to suit the menu bar (a "template" image). Drawn here at any
// size, as the tray's other pictures are, rather than kept as files.
const { encodePng } = require('./png');

// Distance from (px, py) to the segment a–b.
function toSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// Distance from (px, py) to the outline of a rounded rectangle.
function toRoundRect(px, py, x0, y0, x1, y1, r) {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const qx = Math.abs(px - cx) - ((x1 - x0) / 2 - r);
  const qy = Math.abs(py - cy) - ((y1 - y0) / 2 - r);
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  return Math.abs(outside);
}

// A PNG of `size` pixels square. The drawing is laid out on an 18-unit grid,
// the height of a macOS menu bar icon, and scaled to the size asked for.
function envelopeGlyph(size) {
  const unit = size / 18;
  const half = 0.75; // half the stroke, in grid units (1.5 wide)
  const inside = (gx, gy) =>
    toRoundRect(gx, gy, 2, 4, 16, 14, 2) <= half || toSegment(gx, gy, 2.75, 5, 9, 9.75) <= half || toSegment(gx, gy, 9, 9.75, 15.25, 5) <= half;
  const px = Buffer.alloc(size * size * 4);
  const N = 4; // samples per pixel each way, for smooth edges
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hits = 0;
      for (let sy = 0; sy < N; sy++) for (let sx = 0; sx < N; sx++) if (inside((x + (sx + 0.5) / N) / unit, (y + (sy + 0.5) / N) / unit)) hits++;
      px[(y * size + x) * 4 + 3] = Math.round((hits / (N * N)) * 255); // black, so only the alpha is set
    }
  }
  return encodePng(size, px);
}

module.exports = { envelopeGlyph };
