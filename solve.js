// Fast drop-in for makefun-diff 1.0.0 (make.fun's own line diff).
//
// run({ old, new }) returns exactly the patch string makefun-diff 1.0.0 returns
// for the same input: same line splitting (cut after every '\n', '\r' part of its
// line, a last line with no '\n' is a line too), same common prefix then common
// suffix trim, same Myers greedy search with the same tie-break (when a deletion
// and an insertion reach the same point, the deletion's), same first path to reach
// both ends, same patch format (header, hunks with 3 context lines, runs at most
// 6 kept lines apart sharing a hunk, deletions before insertions, '%' after a
// line that ends its text with no newline).
//
// Speed comes from removing the reference's per-step waste, not from a different
// algorithm: lines are hashed to small integers once (one Map lookup per line),
// the search runs on those integers in typed arrays, the furthest-reaching point
// of every (d, k) is kept in one flat Int32Array trace instead of a linked list of
// path objects (one allocation per step in the reference), and the edit script is
// rebuilt by walking that trace backwards. The recurrence, the scan order and the
// tie-break are the reference's own, so the script is the reference's script for
// every input.
//
// The module is dependency-free, deterministic (no clock, no randomness, no I/O)
// and single-threaded.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Run kinds: a kept, a deleted and an inserted line. */
const KEEP = 0;
const DEL = 1;
const INS = 2;

/**
 * The V trace: V(d, k) is the furthest old-lines-consumed point a path of d
 * edits reaches on diagonal k, or -1 when that diagonal holds no path. The
 * slice for d starts at d*d (slice d has 2d+1 entries, so the slices tile the
 * buffer with no gaps) and k sits at d*d + (k + d). One buffer is reused across
 * calls and grown slice by slice as the search's d grows, so it only ever holds
 * about (D+1)^2 entries for the edit distance D actually found, never the
 * (n+m)^2 the worst case would need.
 */
let trace = new Int32Array(1 << 16);

/** Grow the trace so it holds every slice up to d = dMax, keeping the slices already written. */
function ensureTrace(dMax) {
  const need = (dMax + 1) * (dMax + 1);
  if (trace.length < need) {
    let size = trace.length;
    while (size < need) size *= 2;
    const grown = new Int32Array(size);
    grown.set(trace);
    trace = grown;
  }
}

/** The line-id map, reused across calls (cleared per case) so its table is not regrown. */
const ids = new Map();
/** The line-id arrays, reused across calls and grown when a case needs more. */
let aIdsBuf = new Int32Array(1 << 15);
let bIdsBuf = new Int32Array(1 << 15);

/**
 * The edit-script runs of the middle a[a0 .. a0+n) into b[b0 .. b0+m), as
 * [kind, count] pairs in order, by the reference's own Myers recurrence.
 * a and b hold line ids (equal ids are equal lines); n and m are the middles'
 * lengths after the common prefix and suffix were trimmed, so the middles never
 * start or end on an equal line unless one of them is empty.
 */
function myersRuns(a, a0, n, b, b0, m) {
  if (n === 0) return m === 0 ? [] : [[INS, m]];
  if (m === 0) return [[DEL, n]];

  // d = 0: the opening snake from (0, 0).
  let x = 0;
  let y = 0;
  while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
    x++;
    y++;
  }
  trace[0] = x;
  if (x === n && y === m) return [[KEEP, x]];

  let D = -1;
  let K = 0;
  outer: for (let d = 1; d <= n + m; d++) {
    ensureTrace(d);
    // Re-read after ensureTrace: growing the trace replaces its buffer.
    const T = trace;
    const base = d * d;
    const prev = (d - 1) * (d - 1);
    // The two edge diagonals have one candidate each; the interior has both.
    // k = -d: only the insertion from V(d-1, -d+1), at prev + 0.
    {
      const v = T[prev];
      if (v !== -1 && v + d - 1 < m) {
        let x0 = v;
        let y0 = x0 + d;
        while (x0 < n && y0 < m && a[a0 + x0] === b[b0 + y0]) {
          x0++;
          y0++;
        }
        T[base] = x0;
        if (x0 === n && y0 === m) {
          D = d;
          K = -d;
          break outer;
        }
      } else {
        T[base] = -1;
      }
    }
    // Interior k from -d+2 to d-2: both candidates, running indices.
    let iDel = prev;
    let iIns = prev + 2;
    let iWrite = base + 2;
    for (let k = -d + 2; k <= d - 2; k += 2, iDel += 2, iIns += 2, iWrite += 2) {
      // The two candidates: one old line past V(d-1, k-1) (a deletion), or one
      // new line past V(d-1, k+1) (an insertion). A candidate is no candidate
      // when its diagonal is dead, or its step would move past the end of its
      // text. The deletion wins ties, as in the reference.
      let byDel = -2;
      let byIns = -2;
      let vDel = 0;
      let vIns = 0;
      const vD = T[iDel];
      if (vD !== -1 && vD < n) {
        vDel = vD + 1;
        byDel = vDel;
      }
      const vI = T[iIns];
      if (vI !== -1 && vI - (k + 1) < m) {
        vIns = vI;
        byIns = vIns;
      }
      if (byDel === -2 && byIns === -2) {
        T[iWrite] = -1;
        continue;
      }
      let x0 = byDel >= byIns ? vDel : vIns;
      // Follow every run of equal lines as far as it goes.
      let y0 = x0 - k;
      while (x0 < n && y0 < m && a[a0 + x0] === b[b0 + y0]) {
        x0++;
        y0++;
      }
      T[iWrite] = x0;
      if (x0 === n && y0 === m) {
        D = d;
        K = k;
        break outer;
      }
    }
    // k = d: only the deletion from V(d-1, d-1), at prev + 2d - 2.
    {
      const v = T[prev + 2 * d - 2];
      if (v !== -1 && v < n) {
        let x0 = v + 1;
        let y0 = x0 - d;
        while (x0 < n && y0 < m && a[a0 + x0] === b[b0 + y0]) {
          x0++;
          y0++;
        }
        T[base + 2 * d] = x0;
        if (x0 === n && y0 === m) {
          D = d;
          K = d;
          break outer;
        }
      } else {
        T[base + 2 * d] = -1;
      }
    }
  }
  if (D < 0) throw new Error('diff: the search ended without reaching both ends');

  // Walk the trace backwards from (D, K): at each d, re-derive which of the two
  // candidates the forward search picked (same comparison, same tie-break),
  // then the snake back to it, then the single edit before the snake.
  const rev = [];
  let k = K;
  x = n;
  y = m;
  for (let d = D; d >= 1; d--) {
    const prev = (d - 1) * (d - 1);
    let byDel = -2;
    let byIns = -2;
    let vDel = 0;
    let vIns = 0;
    if (k - 1 >= -(d - 1)) {
      const v = trace[prev + (k - 1) + (d - 1)];
      if (v !== -1 && v < n) {
        vDel = v + 1;
        byDel = vDel;
      }
    }
    if (k + 1 <= d - 1) {
      const v = trace[prev + (k + 1) + (d - 1)];
      if (v !== -1 && v - (k + 1) < m) {
        vIns = v;
        byIns = vIns;
      }
    }
    const del = byDel >= byIns;
    const xStart = del ? vDel : vIns;
    const yStart = xStart - k;
    if (x > xStart) rev.push([KEEP, x - xStart]);
    if (del) {
      rev.push([DEL, 1]);
      x = xStart - 1;
      y = yStart;
      k = k - 1;
    } else {
      rev.push([INS, 1]);
      x = xStart;
      y = yStart - 1;
      k = k + 1;
    }
  }
  // The opening snake of d = 0, from (0, 0) to where the walk ended.
  if (x > 0) rev.push([KEEP, x]);
  rev.reverse();
  // Adjacent runs of one kind (two deletions with no kept line between them, and
  // the like) are one run; the reference merges them as it extends its paths.
  const runs = [];
  for (const r of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === r[0]) last[1] += r[1];
    else runs.push([r[0], r[1]]);
  }
  return runs;
}

/** A text's lines, each with its '\n' (the last one without, when the text does not end in one). */
function tokenize(text) {
  // Slice the lines out of the text (no per-line concatenation): each line is
  // the text's own slice, '\n' included except for a last line without one.
  const lines = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      if (start < text.length) lines.push(text.slice(start));
      break;
    }
    lines.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  return lines;
}

/** A line as the patch writes it: its op, the line, a newline, and '%' on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;

  // Hash every distinct line to a small integer, one id per line text, shared by
  // both texts so equal lines share an id; the search then compares integers.
  // The map and the id arrays are reused across calls (the map is cleared per
  // case) so their tables are not regrown for every case.
  ids.clear();
  if (aIdsBuf.length < n) aIdsBuf = new Int32Array(n * 2);
  if (bIdsBuf.length < m) bIdsBuf = new Int32Array(m * 2);
  const aIds = aIdsBuf;
  const bIds = bIdsBuf;
  let nextId = 0;
  for (let i = 0; i < n; i++) {
    const line = a[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = nextId++;
      ids.set(line, id);
    }
    aIds[i] = id;
  }
  for (let j = 0; j < m; j++) {
    const line = b[j];
    let id = ids.get(line);
    if (id === undefined) {
      id = nextId++;
      ids.set(line, id);
    }
    bIds[j] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...myersRuns(aIds, prefix, n - prefix - suffix, bIds, prefix, m - prefix - suffix));
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept
  // lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r[0] === KEEP) {
      o += r[1];
      p += r[1];
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r[0] === DEL) {
      c.dels += r[1];
      o += r[1];
      deleted += r[1];
    } else {
      c.ins += r[1];
      p += r[1];
      inserted += r[1];
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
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
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}
