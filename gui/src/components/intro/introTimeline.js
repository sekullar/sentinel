export const E = 112;
export const HEADER_SIZE = 30;
export const LOCK_AT_MS = 1100;
export const HANDOFF_AT_MS = 1650;

export const NORMAL = { flight: 700, iris: 650, irisDelay: 50, settle: 220 };
export const FAST = { flight: 250, iris: 250, irisDelay: 0, settle: 160 };

export const NEEDLE_KEYS = [
  { at: 0, deg: -38 },
  { at: 200, deg: -38 },
  { at: 500, deg: 10.5 },
  { at: 800, deg: -2.8 },
  { at: 1100, deg: 0 },
];

export function dialStartSize(vw, vh) {
  return Math.min(1800, Math.max(480, Math.min(vw, vh) * 1.25));
}

export function tickDelay(k, step = 7) {
  return Math.min(k, 60 - k) * step;
}

export const CARDINAL_TICKS = [0, 15, 30, 45];

export const MINOR_TICKS = Array.from({ length: 60 }, (_, k) => k).filter(
  (k) => k % 15 !== 0,
);

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function buildDialTick(k, rInner, rOuter) {
  const rad = (k * 6 * Math.PI) / 180;
  const sin = Math.sin(rad);
  const cos = Math.cos(rad);
  return {
    k,
    x1: round3(32 + rInner * sin),
    y1: round3(32 - rInner * cos),
    x2: round3(32 + rOuter * sin),
    y2: round3(32 - rOuter * cos),
    delay: tickDelay(k),
  };
}

export const MINOR_TICK_GEOM = MINOR_TICKS.map((k) =>
  buildDialTick(k, 24.9, 27.1),
);
export const CARDINAL_TICK_GEOM = CARDINAL_TICKS.map((k) =>
  buildDialTick(k, 23.8, 28.4),
);

export function isRectUsable(r, vw, vh) {
  return (
    !!r &&
    [r.left, r.top, r.width, r.height].every(Number.isFinite) &&
    r.width >= 8 &&
    r.height >= 8 &&
    r.right > 0 &&
    r.bottom > 0 &&
    r.left < vw &&
    r.top < vh
  );
}

export function computeFlip(src, dst) {
  if (!src || !dst) return null;
  const s = dst.width / src.width;
  if (!(s > 0.05 && s < 1.5)) return null;
  return {
    dx: dst.left + dst.width / 2 - (src.left + src.width / 2),
    dy: dst.top + dst.height / 2 - (src.top + src.height / 2),
    s,
  };
}

export function irisEndRadius(cx, cy, vw, vh) {
  return Math.ceil(Math.hypot(Math.max(cx, vw - cx), Math.max(cy, vh - cy))) + 2;
}

export function skipRate(remainingMs, targetMs = 180) {
  return Math.max(1, remainingMs / targetMs);
}
