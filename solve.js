// diff-speed entry: a faster drop-in for makefun-diff 1.0.0.
//
// What it does, in its own words: for an input { old, new } it returns exactly
// makefun-diff 1.0.0's patch string. Lines are cut after every "\n" (a "\r" is
// part of its line); a last line with no "\n" is a line too, and two lines are
// equal only when they are the same code units, newline or its absence
// included. The edit script is the common prefix, then the common suffix of
// what is left, then Myers's greedy search between them: for d = 0, 1, 2, ...
// edits and each diagonal k = x - y from -d to d in steps of 2, the furthest
// point a path of d edits reaches on k is one old line past the furthest
// (d-1)-point on k - 1 (a deletion) or one new line past the furthest (d-1)-
// point on k + 1 (an insertion), whichever lies further into the old text,
// and the deletion when both reach the same point; a move past the end of
// either text is no candidate, no edge diagonal is pruned, and every run of
// lines equal in both is followed as far as it goes; the first path to reach
// both ends is the script. The patch is the header line
// "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", then per hunk a
// "@ os ol ns nl" line and one line per line it covers ("=" kept, "-" deleted,
// "+" inserted); each run of changes lists its deletions before its
// insertions and shows up to 3 kept lines before and after it, and two runs at
// most 6 kept lines apart share a hunk. A line that ends its text with no
// newline is written with one and followed by a "%" line. Identical texts are
// the header line alone.
//
// How it is faster than the reference: the reference builds a fresh linked
// list of path objects for every diagonal of every depth (millions of small
// allocations) and compares line strings in its inner loop. This module
// interns each distinct line to a small integer once per case, runs the same
// greedy search over integer arrays with no allocation in the hot loop, keeps
// one Int32Array of furthest-x per depth (the whole history, so the script is
// rebuilt by walking the same choices backwards), and only then renders the
// patch. The search, its tie-break and its stopping order are the reference's,
// so the script it finds is the reference's script.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(parts[i] + '\n');
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/**
 * The edit script's runs for the middle slices, as [{ kind, count }] in
 * order. A and B are Int32Arrays of interned line ids. This is the reference's
 * greedy search, with its V arrays kept so the path is rebuilt backwards:
 * V[d] holds, per diagonal k (index k + d), the old lines consumed after the
 * snake of depth d, or DEAD for a diagonal no path reached. Only the diagonal
 * k = N - M can ever reach both ends, so the search checks for the end only
 * there, after a depth's diagonals are all done.
 */
const DEAD = 1000000000;

function myersRuns(A, B) {
  const N = A.length;
  const M = B.length;
  if (N === 0 && M === 0) return [];

  // The furthest-x arrays, one per depth; Vs[d][k + d] is depth d, diagonal k.
  const Vs = new Array(N + M + 1);
  const V0 = new Int32Array(1);
  let x = 0;
  while (x < N && x < M && A[x] === B[x]) x++;
  V0[0] = x;
  Vs[0] = V0;
  if (x >= N && x >= M) return x > 0 ? [{ kind: KEEP, count: x }] : [];

  const kEnd = N - M;
  for (let d = 1; d <= N + M; d++) {
    const prev = Vs[d - 1];
    const cur = new Int32Array(2 * d + 1);
    // Diagonal k = -d: only the insertion's candidate, from depth d-1, diagonal -d+1 (index 0).
    {
      const vIns = prev[0];
      let xx = vIns - -d <= M ? vIns : -1;
      if (xx < 0) cur[0] = DEAD;
      else {
        let y = xx + d;
        while (xx < N && y < M && A[xx] === B[y]) {
          xx++;
          y++;
        }
        cur[0] = xx;
      }
    }
    // The interior diagonals: both predecessors are in range, so no bounds
    // checks; DEAD (a value past either text's end) fails both candidates'
    // own validity tests on its own.
    for (let i = 2; i <= 2 * d - 2; i += 2) {
      const k = i - d;
      const vDel = prev[i - 2];
      const vIns = prev[i];
      const xDel = vDel < N ? vDel + 1 : -1;
      const xIns = vIns - k <= M ? vIns : -1;
      // The reference's tie-break: the candidate further into the old text,
      // and the deletion when both reach the same point.
      let xx = xDel >= xIns ? xDel : xIns;
      if (xx < 0) {
        cur[i] = DEAD;
        continue;
      }
      let y = xx - k;
      while (xx < N && y < M && A[xx] === B[y]) {
        xx++;
        y++;
      }
      cur[i] = xx;
    }
    // Diagonal k = d: only the deletion's candidate, from depth d-1, diagonal d-1 (index 2d-2).
    {
      const vDel = prev[2 * d - 2];
      let xx = vDel < N ? vDel + 1 : -1;
      if (xx < 0) cur[2 * d] = DEAD;
      else {
        let y = xx - d;
        while (xx < N && y < M && A[xx] === B[y]) {
          xx++;
          y++;
        }
        cur[2 * d] = xx;
      }
    }
    Vs[d] = cur;
    if (kEnd >= -d && kEnd <= d && (kEnd + d) % 2 === 0 && cur[kEnd + d] >= N) {
      return backtrack(Vs, d, kEnd, N, M);
    }
  }
  throw new Error('diff-speed: the search ended without reaching both ends');
}

/**
 * Rebuild the script from the stored V arrays: from the terminal (d, k),
 * re-apply the forward choice at every depth, then the snake that followed
 * it, and merge runs of one kind, as the reference's path objects do.
 */
function backtrack(Vs, D, kT, N, M) {
  const rev = [];
  let k = kT;
  for (let d = D; d >= 1; d--) {
    const cur = Vs[d];
    const prev = Vs[d - 1];
    const prevLen = prev.length;
    const x = cur[k + d];
    const iDel = k + d - 2;
    const vDel = iDel >= 0 && iDel < prevLen ? prev[iDel] : DEAD;
    const xDel = vDel < N ? vDel + 1 : -1;
    const iIns = k + d;
    const vIns = iIns >= 0 && iIns < prevLen ? prev[iIns] : DEAD;
    const xIns = vIns - k <= M ? vIns : -1;
    const isDel = xDel >= xIns;
    const kPrev = isDel ? k - 1 : k + 1;
    const xPrev = prev[kPrev + d - 1];
    const moveX = isDel ? xPrev + 1 : xPrev;
    const snake = x - moveX;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: isDel ? DELETE : INSERT, count: 1 });
    k = kPrev;
  }
  const x0 = Vs[0][0];
  if (x0 > 0) rev.push({ kind: KEEP, count: x0 });
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const s = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === s.kind) last.count += s.count;
    else runs.push({ kind: s.kind, count: s.count });
  }
  return runs;
}

/**
 * A contiguous run of lines, each with one op, as the patch writes them: one
 * joined string when every line ends with a newline, else the same for all
 * but the last line and that last line written with a newline and a "%" line.
 * A line lacks its newline only when it is its text's last line.
 */
function renderSlice(out, op, lines, from, to) {
  if (from >= to) return;
  if (lines[to - 1].endsWith('\n')) {
    out.push(op + lines.slice(from, to).join(op));
    return;
  }
  if (to - from > 1) out.push(op + lines.slice(from, to - 1).join(op));
  out.push(op + lines[to - 1] + '\n%\n');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;

  // Intern every distinct line to a small integer, once per case, so the
  // search compares integers instead of strings.
  const ids = new Map();
  const A = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    let id = ids.get(a[i]);
    if (id === undefined) {
      id = ids.size;
      ids.set(a[i], id);
    }
    A[i] = id;
  }
  const B = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    let id = ids.get(b[i]);
    if (id === undefined) {
      id = ids.size;
      ids.set(b[i], id);
    }
    B[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...myersRuns(A.subarray(prefix, n - suffix), B.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * 3 kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      renderSlice(out, '=', a, at, c.o);
      renderSlice(out, '-', a, c.o, c.o + c.dels);
      renderSlice(out, '+', b, c.p, c.p + c.ins);
      at = c.o + c.dels;
    }
    renderSlice(out, '=', a, at, oldEnd);
  }
  return out.join('');
}
