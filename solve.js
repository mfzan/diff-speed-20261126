// solve.js — a fast, byte-exact drop-in for makefun-diff 1.0.0.
//
// run(input) returns, for { old, new }, exactly the patch makefun-diff 1.0.0
// returns: the same edit script (Myers greedy, deletion winning ties) and the
// same patch text. The middle of each case (after the common prefix/suffix
// are trimmed) is diffed by a small WebAssembly core compiled from diff.wat
// in this repository (wat2wasm; the base64 below is that module). The core
// keeps the reference's greedy search exactly: flat V arrays, the reference's
// end-of-text guards, and a backtrack that re-derives every step from the V
// trace, so its runs are the reference's runs. A plain-JavaScript Myers with
// the same rule is kept as a fallback for inputs the core cannot take
// (texts over 65534 lines, or a failed WASM run).
//
// Lines are interned to integer ids first (one Map shared by a run's cases),
// so the search compares ints, never strings; line strings are materialised
// only for the lines a hunk actually writes.

const KEEP = 0;
const DEL = 1;
const INS = 2;

// The WASM core, base64 of diff.wasm (compiled from diff.wat). One line.
const WASM_B64 = "AGFzbQEAAAABCwFgBn9/f39/fwF/AwIBAAUGAQEBgIABBxQCBm1lbW9yeQIAB3J1bkRpZmYAAAr0CAHxCAEifyABIQYgAyEHIAEgA2pBAmohCCAEIQkgBCAIQQRsaiEKIAogCEEEbGohCyALIAEgA2pBBGxBCGpBBGxqIQxBgICAASENQQAhDkF/IRxBACEaQQAhGwJAA0AgACAaQQRsaigCACACIBtBBGxqKAIARw0BIBpBAWohGiAbQQFqIRsMAAsLIAogGkEBajYCACAMIBpBAWo7AQAgGiAGRiAbIAdGcQRAQQAhHAtBACEXAkAgHEEATg0AA0AgDkEBaiEOIAkhGSAKIQkgGSEKIBcgDmohGCAYIA5qQQFqISUgJSANSwRAICVBgICAgAFLBEBBfw8LICUgJWohDT8AQYCABGwhJiAMIA1BAmxqISUgJSAmSwRAICUgJmtB//8DakGAgARuIScgJ0AAQQBIBEBBfw8LCwtBACERQQAhDwJAA0AgD0ECbCAOayEQQQAhEiAPIA5JBEAgCSAPQQRsaigCACESCyARQQBHIBEgBk1xIRUgEkEARyASIBBrIAdBAWpNcSEWIBFBfyAVGyEZIBJBAWtBfyAWGyETIBkgEyAZIBNOGyETIBNBAE4EQCATIBBrIRQCQANAIAAgE0EEbGooAgAgAiAUQQRsaigCAEcNASATQQFqIRMgFEEBaiEUDAALCyAKIA9BBGxqIBNBAWo2AgAgDCAYIA9qQQJsaiATQQFqOwEAIBMgBkYgFCAHRnEEQCAOIRwMAwsFIAogD0EEbGpBADYCACAMIBggD2pBAmxqQQA7AQALIBIhESAPQQFqIQ8gDyAOTQ0ACwsgHEEATg0BIBghFwwACwsgBiEaIAchG0EAISICQANAIA5BAUgNASAaIBtrIRAgECAOakEBdSEPIA5BAWsgDmxBAm4hF0EAIREgD0EASwRAIAwgFyAPQQFrakECbGovAQAhEQtBACESIA8gDkkEQCAMIBcgD2pBAmxqLwEAIRILIBFBAEcgESAGTXEhFSASQQBHIBIgEGsgB0EBak1xIRYgFSAWRSARIBJBAWtOcnEEQCARQQFrIR0gESAQayEeIBEhH0EBISAFIBJBAWshHSASIBBrQQJrIR4gEkEBayEfQQIhIAsgGiAfayEhICFBAEoEQCALICJBCGxqQQA2AgAgCyAiQQhsakEEaiAhNgIAICJBAWohIgsgCyAiQQhsaiAgNgIAIAsgIkEIbGpBBGpBATYCACAiQQFqISIgHSEaIB4hGyAOQQFrIQ4MAAsLIBpBAEoEQCALICJBCGxqQQA2AgAgCyAiQQhsakEEaiAaNgIAICJBAWohIgtBACEkICJBAWshIwJAA0AgI0EASA0BIAsgI0EIbGooAgAhICALICNBCGxqQQRqKAIAISEgJEEASiAFICRBAWtBCGxqKAIAICBGcQRAIAUgJEEBa0EIbGpBBGooAgAgIWohGSAFICRBAWtBCGxqQQRqIBk2AgAFIAUgJEEIbGogIDYCACAFICRBCGxqQQRqICE2AgAgJEEBaiEkCyAjQQFrISMMAAsLICQPCw==";

let wasm = null;
function wasmCore() {
  if (wasm) return wasm;
  const bytes = Buffer.from(WASM_B64, "base64");
  const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  wasm = { mem: inst.exports.memory, runDiff: inst.exports.runDiff };
  return wasm;
}

// ------------------------------------------------------------------ interning

// One Map for the whole run: part string -> idNL * 1048576 + idBare, where
// idNL is the id of part + "\n" and idBare the id of part on its own. Two
// lines are equal exactly when their (part, has-newline) pairs match.
const internMap = new Map();
let nextId = 1;

function internLine(part, hasNL) {
  const v = internMap.get(part);
  if (v === undefined) {
    const idNL = nextId++;
    const idBare = nextId++;
    internMap.set(part, idNL * 1048576 + idBare);
    return hasNL ? idNL : idBare;
  }
  return hasNL ? ((v / 1048576) | 0) : (v % 1048576);
}

// A text's lines: ids in an Int32Array, the split parts kept for output.
// A line is parts[i] + "\n" for i < parts.length - 1, and parts[last] bare
// when it is non-empty (a text ending in "\n" has no bare last line).
function tokenize(text) {
  const parts = text.split("\n");
  const last = parts.length - 1;
  const n = last + (parts[last] !== "" ? 1 : 0);
  const ids = new Int32Array(n);
  for (let i = 0; i < last; i++) ids[i] = internLine(parts[i], true);
  if (parts[last] !== "") ids[last] = internLine(parts[last], false);
  return { ids, parts, n };
}

// The line string of tokenized text t at index i.
function lineStr(t, i) {
  return i < t.parts.length - 1 ? t.parts[i] + "\n" : t.parts[i];
}

// ------------------------------------------------------------------ JS Myers

// The reference's greedy forward pass over id arrays, with a packed V trace:
// level d holds d + 1 values W[k] = x + 1 (0 = no path) for k = -d..d step 2
// at trace[base[d] + j], j = (k + d) / 2. Used only as a fallback.
function myersTraceJS(A, B, N, M) {
  const wcap = 2 * (N + M) + 10;
  let prev = new Int32Array(wcap);
  let cur = new Int32Array(wcap);
  let tcap = 1 << 23;
  let T = new Int32Array(tcap);
  let x = 0;
  let y = 0;
  while (x < N && y < M && A[x] === B[y]) { x++; y++; }
  cur[0] = x + 1;
  T[0] = x + 1;
  if (x === N && y === M) return { D: 0, T: T.subarray(0, 1), base: new Int32Array(1) };
  let bPrev = 0;
  for (let d = 1; ; d++) {
    const tmp = prev; prev = cur; cur = tmp;
    const bCur = bPrev + d;
    let done = -1;
    let down = 0;
    for (let j = 0; j <= d; j++) {
      const k = (j << 1) - d;
      const up = j < d ? prev[j] : 0;
      const canDel = down !== 0 && down <= N;
      const canIns = up !== 0 && up - k <= M + 1;
      let nx;
      if (canDel && (!canIns || down >= up - 1)) nx = down;
      else if (canIns) nx = up - 1;
      else nx = -1;
      if (nx >= 0) {
        let ny = nx - k;
        while (nx < N && ny < M && A[nx] === B[ny]) { nx++; ny++; }
        cur[j] = nx + 1;
        if (nx === N && ny === M) { done = j; break; }
      } else {
        cur[j] = 0;
      }
      down = up;
    }
    if (done >= 0) {
      const D = d;
      const base = new Int32Array(D + 1);
      for (let i = 1; i <= D; i++) base[i] = base[i - 1] + i;
      return { D, T, base };
    }
    if (bCur + d + 1 > tcap) {
      let nc = tcap;
      while (nc < bCur + d + 1) nc *= 2;
      const NT = new Int32Array(nc);
      NT.set(T.subarray(0, tcap));
      T = NT; tcap = nc;
    }
    T.set(cur.subarray(0, d + 1), bCur);
    bPrev = bCur;
  }
}

// Backtrack from (N, M) through the trace; re-derives each step's kind from
// the trace values, so no line is re-compared. Returns [[kind, count], ...].
function backtrackJS(A, B, N, M, tr) {
  const { D, T, base } = tr;
  const rev = [];
  let x = N;
  let y = M;
  for (let d = D; d >= 1; d--) {
    const k = x - y;
    const j = (k + d) >> 1;
    const bPrev = base[d - 1];
    const down = j > 0 ? T[bPrev + j - 1] : 0;
    const up = j < d ? T[bPrev + j] : 0;
    const canDel = down !== 0 && down <= N;
    const canIns = up !== 0 && up - k <= M + 1;
    let px;
    let py;
    let kind;
    let postX;
    if (canDel && (!canIns || down >= up - 1)) {
      px = down - 1; py = down - k; postX = down; kind = DEL;
    } else {
      px = up - 1; py = up - k - 2; postX = up - 1; kind = INS;
    }
    const keeps = x - postX;
    if (keeps > 0) rev.push([KEEP, keeps]);
    rev.push([kind, 1]);
    x = px; y = py;
  }
  if (x > 0) rev.push([KEEP, x]);
  rev.reverse();
  const runs = [];
  for (const [kind, count] of rev) {
    const last = runs[runs.length - 1];
    if (last && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

// ------------------------------------------------------------------ WASM core

function ensureMem(mem, bytes) {
  const pages = Math.ceil(bytes / 65536);
  const have = mem.buffer.byteLength / 65536;
  if (pages > have) mem.grow(pages - have);
}

// Diff the middle slices in WASM. Returns the runs, or null when the core
// cannot take the input (too many lines for its 16-bit trace, or any failure
// while setting it up or running it), in which case the caller uses the
// JavaScript Myers.
function wasmRuns(aMid, bMid, nMid, mMid) {
  if (nMid > 65534 || mMid > 65534) return null;
  const N = nMid;
  const M = mMid;
  const W = N + M + 2;
  const aPtr = 0;
  const bPtr = 4 * (N + 1);
  const outPtr = bPtr + 4 * (M + 1);
  const heap = outPtr + 16 * (N + M) + 64;
  const heapLayout = 8 * W + (16 * (N + M) + 32);
  try {
    const core = wasmCore();
    ensureMem(core.mem, heap + heapLayout + 4 * 1048576);
    const buf = core.mem.buffer;
    const aView = new Int32Array(buf, aPtr, N + 1);
    aView.set(aMid);
    aView[N] = 0; // sentinel: stops the snake at the old text's end
    const bView = new Int32Array(buf, bPtr, M + 1);
    bView.set(bMid);
    bView[M] = -1; // sentinel: stops the snake at the new text's end
    const count = core.runDiff(aPtr, N, bPtr, M, heap, outPtr);
    if (count < 0) return null;
    const outView = new Int32Array(core.mem.buffer, outPtr, count * 2);
    const runs = [];
    for (let i = 0; i < count; i++) runs.push([outView[i * 2], outView[i * 2 + 1]]);
    return runs;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ the patch

// The patch, exactly as makefun-diff writes it: a header line, then hunks
// with up to 3 kept lines of context around each change run; runs at most 6
// kept lines apart share a hunk; a line with no trailing newline is written
// with one and followed by a "%" line.
function formatPatch(ta, tb, N, M, runs) {
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) { o += count; p += count; continue; }
    let c = changes[changes.length - 1];
    if (!c || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) { c.dels += count; o += count; deleted += count; }
    else { c.ins += count; p += count; inserted += count; }
  }
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h && h[h.length - 1];
    if (prev && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${N} new=${M} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  // One piece per op and per line part: no intermediate string is built for
  // a kept line, the join does the only copy.
  const written = (op, t, i) => {
    out.push(op, t.parts[i]);
    if (i < t.parts.length - 1) out.push("\n");
    else out.push("\n%\n");
  };
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, N - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) written("=", ta, at);
      for (let i = 0; i < c.dels; i++) written("-", ta, c.o + i);
      for (let i = 0; i < c.ins; i++) written("+", tb, c.p + i);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) written("=", ta, at);
  }
  return out.join("");
}

// ------------------------------------------------------------------ entrypoint

/** makefun-diff 1.0.0's answer for one case's input, faster. */
export function run(input) {
  const ta = tokenize(input.old);
  const tb = tokenize(input.new);
  const A = ta.ids;
  const B = tb.ids;
  const N = ta.n;
  const M = tb.n;
  let prefix = 0;
  while (prefix < N && prefix < M && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < N - prefix && suffix < M - prefix && A[N - 1 - suffix] === B[M - 1 - suffix]) suffix++;
  const midRuns = [];
  if (prefix > 0) midRuns.push([KEEP, prefix]);
  const aMid = A.subarray(prefix, N - suffix);
  const bMid = B.subarray(prefix, M - suffix);
  const nMid = N - prefix - suffix;
  const mMid = M - prefix - suffix;
  if (nMid > 0 || mMid > 0) {
    let runs = wasmRuns(aMid, bMid, nMid, mMid);
    if (runs === null) {
      const tr = myersTraceJS(aMid, bMid, nMid, mMid);
      runs = backtrackJS(aMid, bMid, nMid, mMid, tr);
    }
    for (const r of runs) midRuns.push(r);
  }
  if (suffix > 0) midRuns.push([KEEP, suffix]);
  const runs = [];
  for (const [kind, count] of midRuns) {
    const last = runs[runs.length - 1];
    if (last && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return formatPatch(ta, tb, N, M, runs);
}
