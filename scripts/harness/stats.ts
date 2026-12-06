/**
 * stats.ts — Pure TypeScript statistical toolkit for the Tahap C benchmark harness.
 *
 * No external dependencies, no I/O, fully deterministic. Implementations follow
 * the non-parametric methodology fixed in Bab 3 §3.8:
 *   - descriptive: median (p50), p95, mean, sample stddev (ddof=1), 95% CI (Student t)
 *   - inferential: Mann-Whitney U, Wilcoxon signed-rank, Kruskal-Wallis H
 *   - effect size: rank-biserial correlation (independent + paired variants)
 *   - helpers: normal CDF/upper tail, chi-square survival, t CDF/critical value
 *
 * Reference sources / conventions
 * -------------------------------
 * - quantile: R type-7 / numpy default "linear" interpolation (Hyndman & Fan 1996,
 *   "Sample Quantiles in Statistical Packages", type 7; R's quantile() default).
 * - 95% CI: Student t interval, x̄ ± t_{0.975,df} · s/√n, s = sample sd with ddof=1
 *   (t critical values cross-checked vs scipy.stats.t.ppf(0.975, df) and the
 *   classic table: df=1 → 12.7062, df=4 → 2.7764, df=9 → 2.2622, df=29 → 2.0452).
 * - Mann-Whitney U: Mann & Whitney (1947); normal approximation with tie correction
 *   and continuity correction, two-sided. Matches
 *   scipy.stats.mannwhitneyu(x, y, alternative="two-sided", method="asymptotic",
 *   use_continuity=True) — see stats.test.ts for hard-coded scipy 1.18.1 values.
 * - Wilcoxon signed-rank: Wilcoxon (1945); paired diffs, zero pairs discarded
 *   ("wilcox" zero method), average ranks for ties, normal approximation with tie
 *   and continuity correction. Matches scipy.stats.wilcoxon(x, y,
 *   zero_method="wilcox", correction=True, method="approx") for p.
 * - Kruskal-Wallis H: Kruskal & Wallis (1952); tie correction
 *   H / (1 − Σ(t³−t)/(N³−N)), p from chi-square survival with df = k−1.
 *   Matches scipy.stats.kruskal.
 * - rank-biserial correlation: Kerby (2014) convention r = 2·U₁/(n₁·n₂) − 1
 *   (positive ⇒ x tends to be larger than y); equivalently |r| = 1 − 2·Umin/(n₁n₂).
 *   Paired rank-biserial (Cureton 1956): r = (W⁺ − W⁻)/(W⁺ + W⁻).
 * - normal CDF / chi-square survival / incomplete beta: regularized incomplete
 *   gamma and beta function algorithms (Press et al., Numerical Recipes 3rd ed.,
 *   §6.2 gser/gcf and §6.4 betacf), machine-precision (≈1e-14), no tables.
 *
 * Robustness contract
 * -------------------
 * - Never returns NaN/Infinity. Undefined cases return `null` (documented sentinel).
 * - Empty input → null; single element → p50 = mean = element, stddev/CI as documented.
 * - Non-finite input values are silently dropped before computation (defensive;
 *   summarize.ts already filters them) so a single bad sample cannot poison a cell.
 */

/* ------------------------------------------------------------------ */
/* Small numeric helpers                                              */
/* ------------------------------------------------------------------ */

/** True iff `v` is a finite number (not NaN, ±Infinity, null, string ...). */
export function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Coerce an unknown value to a finite number, else null. */
export function finiteOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function clamp01(x: number): number {
  if (!Number.isFinite(x)) return 0;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

/** Drop non-finite entries and return a sorted-ascending copy. */
function cleanSorted(values: readonly number[]): number[] {
  const out = values.filter((v) => Number.isFinite(v));
  out.sort((a, b) => a - b);
  return out;
}

/** Drop non-finite entries (order preserved). */
function cleanValues(values: readonly number[]): number[] {
  return values.filter((v) => Number.isFinite(v));
}

/* ------------------------------------------------------------------ */
/* Descriptive statistics                                             */
/* ------------------------------------------------------------------ */

/**
 * Linear-interpolated quantile (R type 7 / numpy "linear").
 * @param values sample (non-finite entries ignored)
 * @param p probability in [0, 1]
 * @returns quantile, or null for empty input / invalid p
 */
export function quantile(values: readonly number[], p: number): number | null {
  if (!Number.isFinite(p) || p < 0 || p > 1) return null;
  const xs = cleanSorted(values);
  const n = xs.length;
  if (n === 0) return null;
  if (n === 1) return xs[0]!;
  const h = (n - 1) * p;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  const frac = h - lo;
  if (lo === hi) return xs[lo]!;
  const a = xs[lo]!;
  const b = xs[hi]!;
  const q = a + (b - a) * frac;
  return Number.isFinite(q) ? q : a;
}

/** Percentile (0–100), linear interpolation; equivalent to quantile(p/100). */
export function percentile(values: readonly number[], p: number): number | null {
  if (!Number.isFinite(p)) return null;
  return quantile(values, p / 100);
}

/** Median (= p50). */
export function median(values: readonly number[]): number | null {
  return quantile(values, 0.5);
}

/** Arithmetic mean; null for empty input. */
export function mean(values: readonly number[]): number | null {
  const xs = cleanValues(values);
  if (xs.length === 0) return null;
  let sum = 0;
  for (const v of xs) sum += v;
  const m = sum / xs.length;
  return Number.isFinite(m) ? m : null;
}

/** Sum; null for empty input (kept finite-safe). */
export function sum(values: readonly number[]): number | null {
  const xs = cleanValues(values);
  if (xs.length === 0) return null;
  let s = 0;
  for (const v of xs) s += v;
  return Number.isFinite(s) ? s : null;
}

/**
 * Sample standard deviation (Bessel correction, ddof = 1).
 * Returns null for n < 2 (undefined for a single observation).
 */
export function stddev(values: readonly number[]): number | null {
  const xs = cleanValues(values);
  const n = xs.length;
  if (n < 2) return null;
  const m = mean(xs);
  if (m === null) return null;
  let ss = 0;
  for (const v of xs) {
    const d = v - m;
    ss += d * d;
  }
  const variance = ss / (n - 1);
  if (!Number.isFinite(variance)) return null; // overflow (|x| ~ 1e154+) → undefined
  if (variance <= 0) return 0;
  return Math.sqrt(variance);
}

/* ------------------------------------------------------------------ */
/* Normal distribution (needed by MWU / Wilcoxon asymptotic p-values)  */
/* ------------------------------------------------------------------ */

const LANCZOS_G = 7;
const LANCZOS_C: readonly number[] = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012,
  9.9843695780195716e-6, 1.5056327351493116e-7,
];

/** Natural log of the gamma function (Lanczos g=7, n=9; rel. error ~1e-15). */
export function lnGamma(z: number): number {
  if (!Number.isFinite(z)) return NaN;
  if (z <= 0 && Number.isInteger(z)) return NaN; // poles
  if (z < 0.5) {
    // reflection: Γ(z)Γ(1−z) = π / sin(πz)
    const s = Math.sin(Math.PI * z);
    if (s === 0) return NaN;
    return Math.log(Math.PI / Math.abs(s)) - lnGamma(1 - z);
  }
  const zz = z - 1;
  let x = LANCZOS_C[0]!;
  for (let i = 1; i < LANCZOS_G + 2; i++) x += LANCZOS_C[i]! / (zz + i);
  const t = zz + LANCZOS_G + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zz + 0.5) * Math.log(t) - t + Math.log(x);
}

const FPMIN = 1e-300;
const GAMMA_EPS = 1e-15;
const GAMMA_MAXIT = 300;

/** Regularized lower incomplete gamma P(a, x) (series, used when x < a + 1). */
function gammaSeriesP(a: number, x: number): number {
  let ap = a;
  let sum = 1 / a;
  let del = sum;
  for (let n = 0; n < GAMMA_MAXIT; n++) {
    ap += 1;
    del *= x / ap;
    sum += del;
    if (Math.abs(del) < Math.abs(sum) * GAMMA_EPS) break;
  }
  const p = sum * Math.exp(-x + a * Math.log(x) - lnGamma(a));
  return clamp01(p);
}

/** Regularized upper incomplete gamma Q(a, x) (continued fraction, x ≥ a + 1). */
function gammaContinuedFractionQ(a: number, x: number): number {
  let b = x + 1 - a;
  let c = 1 / FPMIN;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= GAMMA_MAXIT; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = b + an / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < GAMMA_EPS) break;
  }
  const q = Math.exp(-x + a * Math.log(x) - lnGamma(a)) * h;
  return clamp01(q);
}

/** Regularized upper incomplete gamma Q(a, x) = 1 − P(a, x). */
export function gammaQ(a: number, x: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(x) || a <= 0) return NaN;
  if (x < 0) return NaN;
  if (x === 0) return 1;
  if (x < a + 1) return clamp01(1 - gammaSeriesP(a, x));
  return gammaContinuedFractionQ(a, x);
}

/** Complementary error function erfc(x) = Q(1/2, x²), accurate to ≈1e-15. */
export function erfc(x: number): number {
  if (!Number.isFinite(x)) return NaN;
  if (x === 0) return 1;
  const t = x * x;
  if (x > 0) return clamp01(gammaQ(0.5, t));
  // erfc(−x) = 2 − erfc(x); for large |x| the 2−tiny cancellation is harmless
  // because erfc(x) underflows to 0 far below double precision anyway.
  return clamp01(2 - gammaQ(0.5, t));
}

/** Standard normal CDF Φ(z). Never returns NaN for finite z. */
export function normalCdf(z: number): number {
  if (Number.isNaN(z)) return NaN;
  if (z === Infinity) return 1;
  if (z === -Infinity) return 0;
  if (z === 0) return 0.5;
  const a = Math.abs(z) / Math.SQRT2;
  // Φ(z) = 1 − ½·erfc(z/√2) for z > 0; Φ(z) = ½·erfc(−z/√2) for z < 0.
  // Direct erfc keeps relative accuracy in the far tail (no 1−tiny cancellation).
  if (z > 0) return clamp01(1 - 0.5 * erfc(a));
  return clamp01(0.5 * erfc(a));
}

/** Standard normal upper tail 1 − Φ(z). */
export function normalSurvival(z: number): number {
  return normalCdf(-z);
}

/* ------------------------------------------------------------------ */
/* Chi-square survival (Kruskal-Wallis p-values)                      */
/* ------------------------------------------------------------------ */

/**
 * Upper-tail survival function P(X > x) of the chi-square distribution with `df`
 * degrees of freedom, via the regularized upper incomplete gamma Q(df/2, x/2).
 * @returns null if df ≤ 0 or x < 0 (invalid); 1 at x = 0; numerically in [0,1].
 */
export function chiSquareSurvival(df: number, x: number): number | null {
  if (!Number.isFinite(df) || df <= 0) return null;
  if (!Number.isFinite(x) || x < 0) return null;
  if (x === 0) return 1;
  const q = gammaQ(df / 2, x / 2);
  if (!Number.isFinite(q)) return null;
  return clamp01(q);
}

/* ------------------------------------------------------------------ */
/* Student t distribution (95% confidence intervals)                  */
/* ------------------------------------------------------------------ */

/** Incomplete beta continued fraction (Numerical Recipes §6.4 betacf). */
function betaContinuedFraction(a: number, b: number, x: number): number {
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= GAMMA_MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < GAMMA_EPS) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b), a,b > 0, x ∈ [0,1]. */
export function regularizedBeta(a: number, b: number, x: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return NaN;
  if (!Number.isFinite(x)) return NaN;
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lnBt =
    lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x);
  const bt = Math.exp(lnBt);
  if (x < (a + 1) / (a + b + 2)) {
    return clamp01((bt * betaContinuedFraction(a, b, x)) / a);
  }
  return clamp01(1 - (bt * betaContinuedFraction(b, a, 1 - x)) / b);
}

/**
 * CDF of Student t distribution with `df` degrees of freedom.
 * Uses I_x(df/2, 1/2) with x = df/(df + t²) for the two-sided tail.
 * @returns CDF value in [0,1] or null for invalid df.
 */
export function tCdf(t: number, df: number): number | null {
  if (!Number.isFinite(t) || !Number.isFinite(df) || df <= 0) return null;
  if (t === 0) return 0.5;
  const x = df / (df + t * t);
  const twoTail = regularizedBeta(df / 2, 0.5, x);
  if (!Number.isFinite(twoTail)) return null;
  return t > 0 ? clamp01(1 - twoTail / 2) : clamp01(twoTail / 2);
}

const tCriticalCache = new Map<number, number>();

/**
 * Two-sided 95% t critical value t_{0.975, df} (deterministic bisection on tCdf).
 * Cross-checked against scipy.stats.t.ppf(0.975, df) to ≈1e-12 in tests.
 * @returns null for invalid df.
 */
export function tCritical95(df: number): number | null {
  if (!Number.isFinite(df) || df <= 0) return null;
  const cached = tCriticalCache.get(df);
  if (cached !== undefined) return cached;
  const target = 0.975;
  let lo = 0;
  let hi = 1;
  const upper = (v: number): number => tCdf(v, df) ?? 0;
  while (upper(hi) < target && hi < 1e9) hi *= 2;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (mid === lo || mid === hi) break;
    if (upper(mid) < target) lo = mid;
    else hi = mid;
  }
  const crit = (lo + hi) / 2;
  if (!Number.isFinite(crit) || crit <= 0) return null;
  tCriticalCache.set(df, crit);
  return crit;
}

/**
 * Two-sided 95% confidence interval for the mean using the Student t distribution:
 * x̄ ± t_{0.975, n−1} · s/√n (sample sd, ddof=1).
 * @returns [lo, hi] both finite, or null for empty input / invalid numeric range.
 *          For n = 1 returns [x, x] (documented degenerate interval).
 */
export function confidenceInterval95(
  values: readonly number[],
): [number, number] | null {
  const xs = cleanValues(values);
  const n = xs.length;
  if (n === 0) return null;
  if (n === 1) return [xs[0]!, xs[0]!];
  const m = mean(xs);
  const sd = stddev(xs);
  const tcrit = tCritical95(n - 1);
  if (m === null || sd === null || tcrit === null) return null;
  const margin = (tcrit * sd) / Math.sqrt(n);
  const lo = m - margin;
  const hi = m + margin;
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  // Guard against any floating-point inversion.
  return lo <= hi ? [lo, hi] : [hi, lo];
}

/** Bundle of descriptive statistics used by summarize.ts. */
export interface DescriptiveSummary {
  n: number;
  p50: number | null;
  p95: number | null;
  mean: number | null;
  stddev: number | null;
  ci95: [number, number] | null;
}

/** Compute the standard descriptive bundle in one call. */
export function describe(values: readonly number[]): DescriptiveSummary {
  const xs = cleanValues(values);
  return {
    n: xs.length,
    p50: median(xs),
    p95: percentile(xs, 95),
    mean: mean(xs),
    stddev: stddev(xs),
    ci95: confidenceInterval95(xs),
  };
}

/* ------------------------------------------------------------------ */
/* Ranks (average ties) — shared by all rank-based tests              */
/* ------------------------------------------------------------------ */

/** Average ranks (1-based) for `values`; ties get the mean of their rank span. */
function rankValues(values: readonly number[]): {
  ranks: number[];
  tieCorrection: number;
} {
  const n = values.length;
  const order = values.map((v, i) => ({ v, i }));
  order.sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(n).fill(0);
  let tieCorrection = 0;
  let i = 0;
  while (i < n) {
    let j = i + 1;
    while (j < n && order[j]!.v === order[i]!.v) j++;
    const count = j - i;
    const avgRank = (i + 1 + j) / 2; // ranks i+1 … j, average = (i+1+j)/2
    for (let k = i; k < j; k++) ranks[order[k]!.i] = avgRank;
    if (count > 1) tieCorrection += count ** 3 - count;
    i = j;
  }
  return { ranks, tieCorrection };
}

/* ------------------------------------------------------------------ */
/* Mann-Whitney U test (independent samples)                          */
/* ------------------------------------------------------------------ */

export interface MannWhitneyResult {
  /** U statistic for sample x (number of y observations ranked below each x, ties ½). */
  u: number;
  u1: number;
  u2: number;
  /** min(u1, u2) — conventional two-sided statistic. */
  uMin: number;
  /** Normal-approximation z with continuity correction (positive ⇒ x larger). */
  z: number;
  /** Two-sided p-value (normal approximation, tie + continuity corrected). */
  p: number;
  n1: number;
  n2: number;
  rankSumX: number;
  rankSumY: number;
  /** Σ(t³−t) over tied value groups. */
  tieCorrection: number;
  method: "asymptotic";
}

/**
 * Mann-Whitney U test, two-sided, normal approximation with tie correction and
 * continuity correction (Hollander & Wolfe 1999 §4.1; matches scipy default for
 * method="asymptotic", use_continuity=True). Valid for all n; for n₁,n₂ ≤ 8 and
 * no ties the exact permutation test is marginally more conservative — harness
 * cells have n ≈ 5–30 and the methodology fixes the asymptotic test.
 * @returns null if either sample is empty; p = 1 when the variance collapses.
 */
export function mannWhitneyU(
  x: readonly number[],
  y: readonly number[],
): MannWhitneyResult | null {
  const xs = cleanValues(x);
  const ys = cleanValues(y);
  const n1 = xs.length;
  const n2 = ys.length;
  if (n1 === 0 || n2 === 0) return null;
  const N = n1 + n2;
  const { ranks, tieCorrection } = rankValues([...xs, ...ys]);
  let rankSumX = 0;
  for (let i = 0; i < n1; i++) rankSumX += ranks[i]!;
  const rankSumY = (N * (N + 1)) / 2 - rankSumX;
  const u1 = rankSumX - (n1 * (n1 + 1)) / 2;
  const u2 = n1 * n2 - u1;
  const mu = (n1 * n2) / 2;
  const variance =
    (n1 * n2) / 12 * (N + 1 - tieCorrection / (N * (N - 1)));
  const sigma = variance > 0 ? Math.sqrt(variance) : 0;
  let z = 0;
  let p = 1;
  if (sigma > 0) {
    let numerator = u1 - mu;
    if (numerator !== 0) numerator -= 0.5 * Math.sign(numerator);
    z = numerator / sigma;
    p = clamp01(2 * normalSurvival(Math.abs(z)));
  }
  return {
    u: u1,
    u1,
    u2,
    uMin: Math.min(u1, u2),
    z,
    p,
    n1,
    n2,
    rankSumX,
    rankSumY,
    tieCorrection,
    method: "asymptotic",
  };
}

/**
 * Rank-biserial correlation effect size for an independent-samples comparison
 * (Kerby 2014): r = 2·U₁/(n₁·n₂) − 1, where U₁ is Mann-Whitney U for the first
 * sample. r > 0 ⇒ x tends to be larger than y; |r| = 1 − 2·Umin/(n₁n₂).
 * @returns null for empty samples.
 */
export function rankBiserialCorrelation(
  x: readonly number[],
  y: readonly number[],
): number | null {
  const m = mannWhitneyU(x, y);
  if (m === null) return null;
  const denom = m.n1 * m.n2;
  if (denom === 0) return null;
  const r = (2 * m.u) / denom - 1;
  return Number.isFinite(r) ? r : null;
}

/* ------------------------------------------------------------------ */
/* Wilcoxon signed-rank test (paired samples)                         */
/* ------------------------------------------------------------------ */

export interface WilcoxonResult {
  /** W⁺ = sum of ranks of positive differences (scipy reports min(W⁺, W⁻)). */
  w: number;
  wPlus: number;
  wMinus: number;
  wMin: number;
  /** Normal-approximation z with continuity correction (positive ⇒ x > y). */
  z: number;
  /** Two-sided p-value (normal approximation with tie + continuity correction). */
  p: number;
  /** Number of non-zero paired differences used. */
  n: number;
  /** Number of exact zero differences discarded. */
  zeros: number;
  /** Σ(t³−t) over tied |difference| groups. */
  tieCorrection: number;
  method: "asymptotic";
}

/**
 * Wilcoxon signed-rank test for paired samples (two-sided), normal approximation
 * with average ranks for tied |differences|, zero differences discarded
 * (zero_method "wilcox"), continuity correction. p matches
 * scipy.stats.wilcoxon(x, y, zero_method="wilcox", correction=True, method="approx").
 * @param x paired sample 1
 * @param y paired sample 2 (must be same length; pairs with a non-finite member are dropped)
 * @returns null if lengths differ, < 2 usable pairs ... actually requires ≥1 non-zero
 *          difference; returns null when all differences are zero or too few pairs.
 */
export function wilcoxonSignedRank(
  x: readonly number[],
  y: readonly number[],
): WilcoxonResult | null {
  const nPairs = Math.min(x.length, y.length);
  if (x.length !== y.length || nPairs === 0) return null;
  const diffs: number[] = [];
  let zeros = 0;
  for (let i = 0; i < nPairs; i++) {
    const a = x[i];
    const b = y[i];
    if (!isFiniteNumber(a) || !isFiniteNumber(b)) continue;
    const d = a - b;
    if (!Number.isFinite(d)) continue;
    if (d === 0) zeros++;
    else diffs.push(d);
  }
  const n = diffs.length;
  if (n === 0) return null;
  const { ranks, tieCorrection } = rankValues(diffs.map((d) => Math.abs(d)));
  let wPlus = 0;
  let wMinus = 0;
  for (let i = 0; i < n; i++) {
    const r = ranks[i]!;
    if (diffs[i]! > 0) wPlus += r;
    else wMinus += r;
  }
  const mu = (n * (n + 1)) / 4;
  const variance = (n * (n + 1) * (2 * n + 1)) / 24 - tieCorrection / 48;
  const sigma = variance > 0 ? Math.sqrt(variance) : 0;
  let z = 0;
  let p = 1;
  if (sigma > 0) {
    let numerator = wPlus - mu;
    if (numerator !== 0) numerator -= 0.5 * Math.sign(numerator);
    z = numerator / sigma;
    p = clamp01(2 * normalSurvival(Math.abs(z)));
  }
  return {
    w: wPlus,
    wPlus,
    wMinus,
    wMin: Math.min(wPlus, wMinus),
    z,
    p,
    n,
    zeros,
    tieCorrection,
    method: "asymptotic",
  };
}

/**
 * Paired rank-biserial correlation (Cureton 1956) from a Wilcoxon signed-rank
 * comparison: r = (W⁺ − W⁻)/(W⁺ + W⁻). Positive ⇒ x tends to exceed y.
 * @returns null when there is no usable pair.
 */
export function rankBiserialFromWilcoxon(
  x: readonly number[],
  y: readonly number[],
): number | null {
  const w = wilcoxonSignedRank(x, y);
  if (w === null) return null;
  const total = w.wPlus + w.wMinus;
  if (total === 0) return null;
  const r = (w.wPlus - w.wMinus) / total;
  return Number.isFinite(r) ? r : null;
}

/* ------------------------------------------------------------------ */
/* Kruskal-Wallis H test (k independent samples)                      */
/* ------------------------------------------------------------------ */

export interface KruskalWallisResult {
  /** Tie-corrected H statistic. */
  h: number;
  df: number;
  /** p-value from chi-square survival with df = k − 1. */
  p: number;
  /** Total number of observations used. */
  n: number;
  /** Number of non-empty groups. */
  k: number;
  /** Σ(t³−t) over tied value groups. */
  tieCorrection: number;
  method: "asymptotic";
}

/**
 * Kruskal-Wallis H test with tie correction, p from the chi-square distribution
 * with k−1 df (matches scipy.stats.kruskal). Empty groups are ignored.
 * @returns null if fewer than 2 non-empty groups (or fewer than 2 observations).
 */
export function kruskalWallis(
  groups: readonly (readonly number[])[],
): KruskalWallisResult | null {
  const gs = groups.map(cleanValues).filter((g) => g.length > 0);
  const k = gs.length;
  if (k < 2) return null;
  const pooled: number[] = [];
  for (const g of gs) pooled.push(...g);
  const N = pooled.length;
  if (N < 2) return null;
  const { ranks, tieCorrection } = rankValues(pooled);
  let sumRi2OverNi = 0;
  let offset = 0;
  for (const g of gs) {
    let rankSum = 0;
    for (let i = 0; i < g.length; i++) rankSum += ranks[offset + i]!;
    sumRi2OverNi += (rankSum * rankSum) / g.length;
    offset += g.length;
  }
  let h = (12 / (N * (N + 1))) * sumRi2OverNi - 3 * (N + 1);
  const tieDenominator = N ** 3 - N;
  const correction =
    tieDenominator > 0 ? 1 - tieCorrection / tieDenominator : 0;
  if (correction > 0) h = h / correction;
  else h = 0;
  if (!Number.isFinite(h) || h < 0) h = 0;
  const df = k - 1;
  const p = chiSquareSurvival(df, h) ?? 1;
  return { h, df, p, n: N, k, tieCorrection, method: "asymptotic" };
}
