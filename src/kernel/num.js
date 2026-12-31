// 数值工具：与 rallycut (numpy) 语义对齐的小函数集合（纯 JS，无依赖）

export const FPS = 5;

export function clip(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Python 的 round(x, nd)：银行家舍入的近似（先按 10^nd 缩放，再 half-even）。 */
export function pyRound(x, nd = 0) {
  if (!Number.isFinite(x)) return x;
  const s = 10 ** nd;
  const v = x * s;
  const f = Math.floor(v);
  const diff = v - f;
  let r;
  if (diff > 0.5) r = f + 1;
  else if (diff < 0.5) r = f;
  else r = f % 2 === 0 ? f : f + 1;
  return r / s;
}

/** 整数 round（Python round 半偶；JS Math.round 为半上）。用于 round(x*FPS) 这类正值。 */
export function roundHalfEven(x) {
  const f = Math.floor(x);
  const diff = x - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** numpy.percentile 默认线性插值。values 可为数组或 TypedArray，不修改输入。 */
export function percentile(values, q) {
  const n = values.length;
  if (n === 0) return NaN;
  const a = Float64Array.from(values).sort();
  if (n === 1) return a[0];
  const pos = ((n - 1) * q) / 100;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return a[lo] * (1 - frac) + a[hi] * frac;
}

export function median(values) {
  return percentile(values, 50);
}

export function maxWithInitial(values, start, end, initial) {
  let m = initial;
  for (let i = start; i < end; i++) {
    const v = values[i];
    if (v > m) m = v;
  }
  return m;
}

export function minWithInitial(values, start, end, initial) {
  let m = initial;
  for (let i = start; i < end; i++) {
    const v = values[i];
    if (v < m) m = v;
  }
  return m;
}

export function meanRange(values, start = 0, end = values.length) {
  if (end <= start) return NaN;
  let s = 0;
  for (let i = start; i < end; i++) s += values[i];
  return s / (end - start);
}

export function sumRange(values, start = 0, end = values.length) {
  let s = 0;
  for (let i = start; i < end; i++) s += values[i];
  return s;
}

export function maxRange(values, start = 0, end = values.length) {
  let m = -Infinity;
  for (let i = start; i < end; i++) if (values[i] > m) m = values[i];
  return m;
}

export function minRange(values, start = 0, end = values.length) {
  let m = Infinity;
  for (let i = start; i < end; i++) if (values[i] < m) m = values[i];
  return m;
}

/** np.convolve(a, k, mode='full')，a/k 可为数组或 TypedArray。 */
export function convolveFull(a, k) {
  const n = a.length, m = k.length;
  const out = new Float64Array(n + m - 1);
  for (let i = 0; i < n; i++) {
    const ai = a[i];
    if (ai === 0) continue;
    for (let j = 0; j < m; j++) out[i + j] += ai * k[j];
  }
  return out;
}

/** np.convolve(a, k, mode='valid')（要求 n>=m）。 */
export function convolveValid(a, k) {
  const n = a.length, m = k.length;
  const out = new Float64Array(n - m + 1);
  for (let i = 0; i < out.length; i++) {
    let s = 0;
    for (let j = 0; j < m; j++) s += a[i + j] * k[j];
    out[i] = s;
  }
  return out;
}

export function ones(n) {
  const r = new Float64Array(n);
  r.fill(1);
  return r;
}

/** 将索引数组按相邻差 > gap 切成多段（np.split 语义）。indices 需升序。 */
export function groups(indices, gap) {
  const out = [];
  if (!indices.length) return out;
  let cur = [indices[0]];
  for (let i = 1; i < indices.length; i++) {
    if (indices[i] - indices[i - 1] > gap) {
      out.push(cur);
      cur = [];
    }
    cur.push(indices[i]);
  }
  out.push(cur);
  return out;
}

/** 收集满足条件的下标（带起止范围），等价 np.flatnonzero(pred(slice)) + offset。 */
export function flatnonzeroRange(values, pred, start = 0, end = values.length) {
  const out = [];
  for (let i = start; i < end; i++) if (pred(values[i], i)) out.push(i);
  return out;
}

export function linspaceInt(a, b, count) {
  // np.linspace(a, b, count, dtype=int)：先算浮点再截断
  const out = new Int32Array(count);
  if (count === 1) { out[0] = Math.trunc(a); return out; }
  const step = (b - a) / (count - 1);
  for (let i = 0; i < count; i++) out[i] = Math.trunc(a + i * step);
  return out;
}
