// Fast drop-in for makefun-diff 1.0.0.
//
// Own implementation, written from the rule as stated in the competition
// (competition.yaml / RULES.txt): lines split after every "\n" only; the
// longest common prefix kept, then the longest common suffix of what is
// left; between them Myers's greedy search, which on each diagonal keeps
// the path reaching furthest into the old text and, on a tie, the
// deletion's path (not the insertion's), never moves past either text's
// end, prunes no edge diagonal, and follows every run of equal lines as
// far as it goes; the first path to reach both ends is the script. The
// patch is "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I",
// hunks with "@ os ol ns nl" and up to 3 kept lines of context around
// each change run, runs at most 6 kept lines apart sharing a hunk, each
// run's deletions before its insertions, and a "%" line after a line
// that ends its text without a newline.
//
// Speed comes from three choices, none of which changes the rule:
//  1. Lines are interned to small integer ids (one shared Map for both
//     texts, so equal lines share an id), so the whole search compares
//     integers instead of strings.
//  2. The Myers frontier lives in one Int32Array V (diagonal -> furthest
//     old-lines consumed), with -1 for unreachable diagonals.
//  3. Backtracking needs only frontier checkpoints every 64 depths
//     (about D*D/64 values), not a snapshot per depth: the depths in
//     between are re-derived on the way back inside the cone of
//     diagonals the winning path can still reach, replaying the
//     forward rule exactly, so no per-path objects are ever allocated
//     and the search's memory stays near a megabyte.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

const KEEP_CH = '=';
const DELETE_CH = '-';
const INSERT_CH = '+';

/**
 * Split a text into lines (each keeping its "\n", except a last line
 * with none) and intern every line to an integer id in `map`, shared
 * by both texts so equal lines get equal ids. Returns the ids and the
 * line strings (needed later to print the patch).
 */
function tokenize(text, map) {
  const lines = [];
  const ids = [];
  const len = text.length;
  let start = 0;
  while (start < len) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? len : nl + 1;
    const line = text.slice(start, end);
    lines.push(line);
    let id = map.get(line);
    if (id === undefined) {
      id = map.size;
      map.set(line, id);
    }
    ids.push(id);
    start = end;
  }
  return { ids: Int32Array.from(ids), lines };
}

const CHECKPOINT = 64;

/**
 * The edit script of A[a0..a1) into B[b0..b1), as runs [kind, count]
 * in order, following the rule above exactly. The common prefix and
 * suffix are the caller's job; this covers only the middle.
 */
function myers(A, a0, a1, B, b0, b1) {
  const N = a1 - a0;
  const M = b1 - b0;
  if (N === 0 && M === 0) return [];
  if (N === 0) return [[INSERT, M]];
  if (M === 0) return [[DELETE, N]];

  const off = N + M + 1;
  const V = new Int32Array(2 * (N + M) + 3);
  V.fill(-1);
  // A2/B2 are views of the middle slices, so the search indexes them directly.
  const A2 = A.subarray(a0, a1);
  const B2 = B.subarray(b0, b1);

  // Checkpoints of the frontier, taken every CHECKPOINT depths: at
  // depth d0 the slice V[-d0..d0] is appended to `cp` flat, with its
  // start in cpOff[d0 / CHECKPOINT]. Keeping only these (about
  // D*D/CHECKPOINT values) instead of every depth keeps the search's
  // memory near a megabyte; the depths between two checkpoints are
  // re-derived on the way back, inside the cone of diagonals the
  // winning path can still reach, which replays the forward rule
  // exactly (a diagonal outside its depth's range is no candidate).
  let cp = new Int32Array(1 << 20);
  let cpLen = 0;
  const cpOff = [];
  const storeCheckpoint = (d) => {
    const w = 2 * d + 1;
    if (cpLen + w > cp.length) {
      const next = new Int32Array((cpLen + w) * 2);
      next.set(cp.subarray(0, cpLen));
      cp = next;
    }
    cpOff.push(cpLen);
    cp.set(V.subarray(off - d, off + d + 1), cpLen);
    cpLen += w;
  };

  // d = 0: the opening run of equal lines from (0, 0).
  let x = 0;
  const lim0 = N < M ? N : M;
  while (x < lim0 && A2[x] === B2[x]) x++;
  V[off] = x;
  storeCheckpoint(0);
  if (x >= N && x >= M) return [[KEEP, N]];

  let D = -1;
  let kFinal = 0;
  outer: for (let d = 1; d <= N + M; d++) {
    let p = off - d;
    for (let k = -d; k <= d; k += 2, p += 2) {
      const vDel = V[p - 1];
      const vIns = V[p + 1];
      // A deletion from diagonal k-1 is a candidate while it stays
      // inside the old text; an insertion from k+1 while it stays
      // inside the new text. byDel/byIns are the old-text positions
      // the two candidates reach before the snake; the deletion wins
      // ties (vDel >= vIns - 1), exactly as the rule states.
      const canDel = vDel >= 0 && vDel < N;
      const canIns = vIns >= 0 && vIns - 1 - k < M;
      let nx;
      if (canDel && (!canIns || vDel >= vIns - 1)) {
        nx = vDel + 1;
      } else if (canIns) {
        nx = vIns;
      } else {
        V[p] = -1;
        continue;
      }
      // The snake: every run of equal lines, as far as it goes.
      // On diagonal k the new position is nx - k, so one limit covers both ends.
      const lim = N < M + k ? N : M + k;
      while (nx < lim && A2[nx] === B2[nx - k]) nx++;
      V[p] = nx;
      if (nx >= N && nx - k >= M) {
        D = d;
        kFinal = k;
        break outer;
      }
    }
    if (d % CHECKPOINT === 0) storeCheckpoint(d);
  }
  if (D < 0) throw new Error('diff: the search ended without reaching both ends');

  // Walk the winning path back, one checkpoint segment at a time.
  // For the segment (d0, d] the cone of diagonals the path can be on
  // is replayed from the checkpoint at d0 into scratch rows (one row
  // per depth, columns centred on the segment's top diagonal), then
  // the segment is walked back from those rows. At each d the choice
  // is re-derived with the same rule as the forward pass, and the
  // snake length is the gap between the frontier point and the point
  // just after the edit, so no snake is ever re-walked.
  const C = CHECKPOINT;
  const W = 2 * C + 1;
  const rows = new Int32Array((C + 1) * W);
  const steps = []; // flat [op, snake] pairs, d = D down to 1
  let cx = N;
  let ck = kFinal;
  let d = D;
  while (d > 0) {
    const d0 = Math.floor((d - 1) / C) * C;
    const kTop = ck;
    const cpStart = cpOff[d0 / C];
    rows.fill(-1);
    // Row 0: the checkpoint at d0.
    for (let k = -d0; k <= d0; k++) {
      const col = k - kTop + C;
      if (col < 0 || col >= W) continue;
      rows[col] = cp[cpStart + k + d0];
    }
    // Rows 1..(d - d0): the cone replayed from the checkpoint.
    for (let dd = d0 + 1; dd <= d; dd++) {
      const row = (dd - d0) * W;
      const prev = (dd - d0 - 1) * W;
      const half = d - dd;
      const kLo = Math.max(kTop - half, -dd);
      const kHi = Math.min(kTop + half, dd);
      for (let k = kLo; k <= kHi; k += 2) {
        const col = k - kTop + C;
        const vDel = k - 1 >= -(dd - 1) ? rows[prev + col - 1] : -1;
        const vIns = k + 1 <= dd - 1 ? rows[prev + col + 1] : -1;
        const canDel = vDel >= 0 && vDel < N;
        const canIns = vIns >= 0 && vIns - 1 - k < M;
        let nx;
        if (canDel && (!canIns || vDel >= vIns - 1)) {
          nx = vDel + 1;
        } else if (canIns) {
          nx = vIns;
        } else {
          rows[row + col] = -1;
          continue;
        }
        const lim = N < M + k ? N : M + k;
        while (nx < lim && A2[nx] === B2[nx - k]) nx++;
        rows[row + col] = nx;
      }
    }
    // Walk this segment back.
    for (let dd = d; dd > d0; dd--) {
      const prev = (dd - d0 - 1) * W;
      const col = ck - kTop + C;
      const vDel = ck - 1 >= -(dd - 1) ? rows[prev + col - 1] : -1;
      const vIns = ck + 1 <= dd - 1 ? rows[prev + col + 1] : -1;
      const canDel = vDel >= 0 && vDel < N;
      const canIns = vIns >= 0 && vIns - 1 - ck < M;
      let op;
      let px;
      if (canDel && (!canIns || vDel >= vIns - 1)) {
        op = DELETE;
        px = vDel;
      } else if (canIns) {
        op = INSERT;
        px = vIns;
      } else {
        throw new Error('diff: backtrack lost the winning path');
      }
      const afterEdit = op === DELETE ? px + 1 : px;
      steps.push(op, cx - afterEdit);
      cx = px;
      ck = op === DELETE ? ck - 1 : ck + 1;
    }
    d = d0;
  }

  // Forward again: the d = 0 snake, then per d one edit + its snake,
  // merging neighbours of the same kind.
  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  };
  pushRun(KEEP, cx);
  for (let i = steps.length - 2; i >= 0; i -= 2) {
    pushRun(steps[i], 1);
    pushRun(KEEP, steps[i + 1]);
  }
  return runs;
}

/** A line as the patch writes it: op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.charCodeAt(line.length - 1) === 10 ? op + line : op + line + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input { old, new }. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const oldT = tokenize(input.old, map);
  const newT = tokenize(input.new, map);
  const a = oldT.ids;
  const b = newT.ids;
  const aLines = oldT.lines;
  const bLines = newT.lines;
  const n = a.length;
  const m = b.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const mid = myers(a, prefix, n - suffix, b, prefix, m - suffix);

  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  };
  pushRun(KEEP, prefix);
  for (const r of mid) pushRun(r[0], r[1]);
  pushRun(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions
  // between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    const kind = r[0];
    const count = r[1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP_CH, aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE_CH, aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT_CH, bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP_CH, aLines[at]));
  }
  return out.join('');
}
