/**
 * stats.test.ts — verification suite for scripts/harness/stats.ts + summarize.ts.
 *
 * Reference values were generated with a DISPOSABLE Python venv outside the
 * project (`/tmp/statsref`, scipy 1.18.1), NOT a project dependency. Reproduce:
 *
 *   python3 -m venv /tmp/statsref && /tmp/statsref/bin/pip install scipy
 *   /tmp/statsref/bin/python - <<'PY'
 *   import numpy as np
 *   from scipy import stats
 *   # t critical, normal CDF, chi-square upper tail
 *   print(stats.t.ppf(0.975, 4))                         # 2.7764451051977934
 *   print(stats.norm.cdf(1.96))                          # 0.9750021048517795
 *   print(stats.chi2.sf(3.841458820694124, 1))           # 0.04999999999999989
 *   print(stats.mannwhitneyu(x, y, method="asymptotic",  # U, p two-sided
 *                            use_continuity=True))
 *   print(stats.wilcoxon(x, y, zero_method="wilcox",
 *                        correction=True, method="approx"))
 *   print(stats.kruskal(*groups))
 *   PY
 *
 * The t critical values are also the classic textbook table values
 * (df=1 → 12.7062, df=4 → 2.7764, df=9 → 2.2622, df=29 → 2.0452, df=∞ → 1.9600),
 * and chi-square upper-tail 5% points are the standard table values
 * (1 df → 3.8415, 2 df → 5.9915, 5 df → 11.0705, 10 df → 18.3070).
 * Rank-biserial expected values follow Kerby (2014) r = 2U₁/(n₁n₂) − 1.
 *
 * Tolerances: p-values/z to 1e-10 (prompt asks ~1e-6), descriptive values to
 * 1e-9, distribution functions to 1e-12. Every function is additionally checked
 * to never return NaN/Infinity for valid inputs.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  chiSquareSurvival,
  confidenceInterval95,
  describe as describeStats,
  kruskalWallis,
  mannWhitneyU,
  mean,
  median,
  normalCdf,
  normalSurvival,
  percentile,
  quantile,
  rankBiserialCorrelation,
  rankBiserialFromWilcoxon,
  stddev,
  tCdf,
  tCritical95,
  wilcoxonSignedRank,
} from "./stats.ts";
import {
  normalizeRecord,
  parseRecordLine,
  summarizeRecords,
} from "./summarize.ts";

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

const PROJECT_ROOT = resolve(import.meta.dir, "../..");
const FIXTURE_DIR = join(PROJECT_ROOT, ".run/1c-summarize-fixture");
const FIXTURE_RAW = join(FIXTURE_DIR, "raw.jsonl");
const FIXTURE_OUT = join(FIXTURE_DIR, "summary");

function expectClose(actual: number | null, expected: number, tol = 1e-9): void {
  expect(actual).not.toBeNull();
  expect(Number.isFinite(actual as number)).toBe(true);
  expect(Math.abs((actual as number) - expected)).toBeLessThanOrEqual(tol);
}

function visitNumbers(
  value: unknown,
  fn: (n: number, path: string) => void,
  path = "root",
): void {
  if (typeof value === "number") {
    fn(value, path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => visitNumbers(v, fn, `${path}[${i}]`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      visitNumbers(v, fn, `${path}.${k}`);
    }
  }
}

function expectAllFinite(value: unknown): void {
  visitNumbers(value, (n, path) => {
    expect(Number.isFinite(n)).toBe(true);
    expect(Number.isNaN(n)).toBe(false);
  });
}

/* ------------------------------------------------------------------ */
/* Descriptive statistics                                             */
/* ------------------------------------------------------------------ */

// scipy/numpy-generated expectations for the fixed samples below.
const SAMPLE1 = [1.8, 2.1, 1.9, 2.4, 2.0, 1.7, 2.2, 2.3, 1.6, 2.5, 1.75, 2.05];
const SAMPLE2 = [3.2, 2.8, 3.5, 3.1, 2.9, 3.6];
const SMALL = [1, 2, 3, 4, 5];

describe("descriptive statistics", () => {
  test("median = p50 and p95 use R type-7 linear interpolation", () => {
    // np.median / np.percentile(..., 95, method="linear")
    expectClose(median(SAMPLE1), 2.025);
    expectClose(percentile(SAMPLE1, 95), 2.445);
    expectClose(median(SAMPLE2), 3.1500000000000004);
    expectClose(percentile(SAMPLE2, 95), 3.575);
    expectClose(median(SMALL), 3.0);
    expectClose(percentile(SMALL, 95), 4.8);
    // quantile endpoints and type-7 interpolation at p=0.25 on [1..5] → 2.0
    expectClose(quantile(SMALL, 0), 1.0);
    expectClose(quantile(SMALL, 1), 5.0);
    expectClose(quantile(SMALL, 0.25), 2.0);
    expect(quantile(SMALL, 1.5)).toBeNull();
    expect(quantile([], 0.5)).toBeNull();
  });

  test("mean and sample stddev (ddof=1)", () => {
    // np.mean / np.std(ddof=1)
    expectClose(mean(SAMPLE1), 2.025, 1e-12);
    expectClose(stddev(SAMPLE1), 0.2872281323269014, 1e-12);
    expectClose(mean(SAMPLE2), 3.1833333333333336, 1e-12);
    expectClose(stddev(SAMPLE2), 0.3188521078284833, 1e-12);
    expectClose(mean(SMALL), 3.0, 1e-12);
    expectClose(stddev(SMALL), 1.5811388300841898, 1e-12);
  });

  test("95% CI via Student t (scipy t.interval)", () => {
    // scipy.stats.t.interval(0.95, n-1, loc=mean, scale=sem)
    const ci1 = confidenceInterval95(SAMPLE1);
    expect(ci1).not.toBeNull();
    expectClose(ci1![0], 1.842503951370893, 1e-9);
    expectClose(ci1![1], 2.207496048629107, 1e-9);
    const ci2 = confidenceInterval95(SAMPLE2);
    expectClose(ci2![0], 2.848718567522166, 1e-9);
    expectClose(ci2![1], 3.517948099144501, 1e-9);
    const ci3 = confidenceInterval95(SMALL);
    expectClose(ci3![0], 1.0367568385224428, 1e-9);
    expectClose(ci3![1], 4.963243161477557, 1e-9);
    expectAllFinite(describeStats(SAMPLE1));
  });

  test("empty / single / two-element edge cases", () => {
    for (const f of [median, mean, stddev, (v: number[]) => quantile(v, 0.5)]) {
      expect(f([])).toBeNull();
    }
    expect(confidenceInterval95([])).toBeNull();
    const d1 = describeStats([2.5]);
    expect(d1.n).toBe(1);
    expectClose(d1.p50, 2.5);
    expectClose(d1.p95, 2.5);
    expectClose(d1.mean, 2.5);
    expect(d1.stddev).toBeNull(); // sample sd undefined for n=1
    expect(d1.ci95).toEqual([2.5, 2.5]); // documented degenerate interval
    const d2 = describeStats([1, 3]);
    expect(d2.n).toBe(2);
    expectClose(d2.p50, 2);
    expectClose(d2.stddev, Math.SQRT2);
    expectAllFinite(d2);
    // non-finite samples are dropped defensively (cannot poison a cell)
    const dirty = describeStats([Number.NaN, Infinity, -Infinity, 1, 2]);
    expect(dirty.n).toBe(2);
    expectClose(dirty.mean, 1.5);
    expectAllFinite(dirty);
  });
});

/* ------------------------------------------------------------------ */
/* Distribution helpers                                               */
/* ------------------------------------------------------------------ */

describe("distribution helpers", () => {
  test("normal CDF vs scipy.stats.norm.cdf", () => {
    // scipy.stats.norm.cdf(z)
    const refs: Array<[number, number]> = [
      [-3.0, 0.0013498980316300933],
      [-1.959963984540054, 0.025],
      [-1.96, 0.024997895148220435],
      [-1.0, 0.15865525393145707],
      [0.0, 0.5],
      [0.5, 0.6914624612740131],
      [1.0, 0.8413447460685429],
      [1.6448536269514722, 0.95],
      [1.96, 0.9750021048517795],
      [2.0, 0.9772498680518208],
      [2.5758293035489004, 0.995],
      [3.0, 0.9986501019683699],
    ];
    for (const [z, expected] of refs) expectClose(normalCdf(z), expected, 1e-12);
    expectClose(normalSurvival(1.96), 1 - normalCdf(1.96), 1e-15);
    expect(normalCdf(0)).toBe(0.5);
  });

  test("t CDF and 95% critical values vs scipy.stats.t.ppf(0.975, df)", () => {
    // scipy.stats.t.ppf(0.975, df); df=1/4/9/29 match the classic table.
    const refs: Array<[number, number]> = [
      [1, 12.706204736174694],
      [2, 4.302652729749462],
      [3, 3.1824463052837078],
      [4, 2.7764451051977934],
      [5, 2.5705818356363146],
      [9, 2.262157162798205],
      [10, 2.228138851986274],
      [15, 2.131449545559776],
      [19, 2.0930240544083087],
      [20, 2.085963447265864],
      [29, 2.045229642132703],
      [30, 2.0422724563012378],
      [40, 2.021075390306273],
      [60, 2.0002978220142604],
      [100, 1.9839715185235518],
      [120, 1.9799304050824402],
      [1000, 1.9623390808264083],
    ];
    for (const [df, expected] of refs) expectClose(tCritical95(df), expected, 1e-9);
    expectClose(tCdf(0, 5), 0.5, 1e-15);
    expectClose(tCdf(2.228138851986274, 10), 0.975, 1e-9);
    expectClose(tCdf(-2.228138851986274, 10), 0.025, 1e-9);
    expect(tCdf(1, 0)).toBeNull();
    expect(tCritical95(0)).toBeNull();
  });

  test("chi-square survival vs scipy.stats.chi2.sf (table 5% points)", () => {
    // scipy.stats.chi2.sf(x, df); the x values are the standard 5% table points.
    const refs: Array<[number, number, number]> = [
      [1, 3.841458820694124, 0.05],
      [2, 5.991464547107979, 0.05],
      [3, 7.814727903251179, 0.05],
      [5, 11.070497693516351, 0.05],
      [10, 18.307038053275146, 0.05],
      [4, 1.0, 0.9097959895689501],
      [2, 0.0, 1.0],
    ];
    for (const [df, x, expected] of refs) {
      expectClose(chiSquareSurvival(df, x), expected, 1e-12);
    }
    expect(chiSquareSurvival(0, 1)).toBeNull();
    expect(chiSquareSurvival(2, -1)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Mann-Whitney U                                                     */
/* ------------------------------------------------------------------ */

describe("Mann-Whitney U", () => {
  test("no ties vs scipy asymptotic + continuity correction", () => {
    // scipy.stats.mannwhitneyu(x, y, method="asymptotic", use_continuity=True):
    // U=41.0, p=0.005340992525067206 (two-sided)
    const x = [12.5, 15.2, 11.8, 14.1, 13.9, 16.0];
    const y = [10.1, 9.8, 11.2, 10.9, 8.7, 12.0, 10.4];
    const r = mannWhitneyU(x, y);
    expect(r).not.toBeNull();
    expect(r!.u).toBe(41);
    expect(r!.uMin).toBe(1);
    expect(r!.n1).toBe(6);
    expect(r!.n2).toBe(7);
    expect(r!.tieCorrection).toBe(0);
    expectClose(r!.z, 2.7857142857142856, 1e-12);
    expectClose(r!.p, 0.005340992525067206, 1e-10);
    expect(r!.p).toBeGreaterThanOrEqual(0);
    expect(r!.p).toBeLessThanOrEqual(1);
    expect(r!.method).toBe("asymptotic");
  });

  test("ties use average ranks + tie-corrected variance vs scipy", () => {
    // scipy: U=17.0, p=0.04359038284352655; Σ(t³−t)=108, sigma=11.14960651728...
    const x = [1.8, 2.1, 1.9, 2.4, 2.0, 2.2, 2.0, 1.9, 2.3, 2.0];
    const y = [2.0, 2.3, 2.1, 2.6, 2.2, 2.4, 2.1, 2.5];
    const r = mannWhitneyU(x, y);
    expect(r!.u).toBe(17);
    expect(r!.tieCorrection).toBe(108);
    expectClose(r!.z, -2.0180084351072565, 1e-12);
    expectClose(r!.p, 0.04359038284352655, 1e-10);
    // U1 + U2 = n1*n2 and rank sums are consistent
    expect(r!.u1 + r!.u2).toBe(r!.n1 * r!.n2);
    expectClose(r!.rankSumX + r!.rankSumY, ((r!.n1 + r!.n2) * (r!.n1 + r!.n2 + 1)) / 2, 1e-12);
  });

  test("completely separated samples and rank-biserial effect size", () => {
    // scipy: U=25.0, p=0.0119252335930176 (ties in y); Kerby r = 2U1/(n1n2)-1 = 1
    const x = [5, 6, 7, 8, 9];
    const y = [1, 2, 3, 4, 4];
    const r = mannWhitneyU(x, y);
    expect(r!.u).toBe(25);
    expectClose(r!.p, 0.0119252335930176, 1e-10);
    expectClose(rankBiserialCorrelation(x, y), 1.0, 1e-12);
    // anti-symmetric direction: swapping samples flips the sign
    expectClose(rankBiserialCorrelation(y, x), -1.0, 1e-12);
    // scipy refs: r = 2*41/(6*7)-1 = 0.9523809523809523 and r = -0.575
    expectClose(
      rankBiserialCorrelation([12.5, 15.2, 11.8, 14.1, 13.9, 16.0],
        [10.1, 9.8, 11.2, 10.9, 8.7, 12.0, 10.4]),
      0.9523809523809523,
      1e-12,
    );
    expectClose(
      rankBiserialCorrelation([1.8, 2.1, 1.9, 2.4, 2.0, 2.2, 2.0, 1.9, 2.3, 2.0],
        [2.0, 2.3, 2.1, 2.6, 2.2, 2.4, 2.1, 2.5]),
      -0.575,
      1e-12,
    );
  });

  test("edge cases: empty, single, all-identical", () => {
    expect(mannWhitneyU([], [1, 2])).toBeNull();
    expect(mannWhitneyU([1, 2], [])).toBeNull();
    const single = mannWhitneyU([1], [2]);
    expect(Number.isFinite(single!.p)).toBe(true);
    expect(single!.p).toBe(1);
    const identical = mannWhitneyU([2, 2, 2], [2, 2, 2]);
    expect(identical!.p).toBe(1); // variance collapses → no evidence
    expect(identical!.z).toBe(0);
    expectAllFinite(identical);
    expectAllFinite(mannWhitneyU([1e308, -1e308, 3], [2, 4, 6]));
  });
});

/* ------------------------------------------------------------------ */
/* Wilcoxon signed-rank                                               */
/* ------------------------------------------------------------------ */

describe("Wilcoxon signed-rank", () => {
  test("paired sample with a zero difference and ties vs scipy", () => {
    // scipy.stats.wilcoxon(x, y, zero_method="wilcox", correction=True, method="approx"):
    // statistic=min(W+,W-)=0.0, p=0.021303176178702515; W+=28, n_eff=7, zeros=1
    const x = [1.2, 1.5, 1.3, 1.6, 1.1, 1.4, 1.7, 1.2];
    const y = [1.0, 1.4, 1.3, 1.1, 1.0, 1.2, 1.5, 1.1];
    const r = wilcoxonSignedRank(x, y);
    expect(r).not.toBeNull();
    expectClose(r!.wPlus, 28, 1e-12);
    expectClose(r!.wMinus, 0, 1e-12);
    expectClose(r!.wMin, 0, 1e-12);
    expect(r!.n).toBe(7);
    expect(r!.zeros).toBe(1);
    expectClose(r!.z, 2.3025677366405923, 1e-12);
    expectClose(r!.p, 0.021303176178702515, 1e-10);
    expect(r!.method).toBe("asymptotic");
  });

  test("plain paired sample vs scipy", () => {
    // scipy: statistic=1.0, p=0.0577795711235973; W+=20, W-=1, n=6
    const x = [10.2, 11.5, 9.8, 12.1, 10.9, 11.2];
    const y = [9.1, 10.4, 9.9, 10.2, 9.0, 9.7];
    const r = wilcoxonSignedRank(x, y);
    expectClose(r!.wPlus, 20, 1e-12);
    expectClose(r!.wMinus, 1, 1e-12);
    expectClose(r!.p, 0.0577795711235973, 1e-10);
    // Cureton paired rank-biserial: (W+ - W-)/(W+ + W-) = 19/21
    expectClose(rankBiserialFromWilcoxon(x, y), 0.9047619047619048, 1e-12);
    expectClose(
      rankBiserialFromWilcoxon(
        [1.2, 1.5, 1.3, 1.6, 1.1, 1.4, 1.7, 1.2],
        [1.0, 1.4, 1.3, 1.1, 1.0, 1.2, 1.5, 1.1],
      ),
      1.0,
      1e-12,
    );
  });

  test("edge cases: all-zero differences, length mismatch, single pair", () => {
    expect(wilcoxonSignedRank([1, 2, 3], [1, 2, 3])).toBeNull(); // all zero
    expect(wilcoxonSignedRank([1, 2], [1])).toBeNull(); // unpaired
    const single = wilcoxonSignedRank([2], [1]);
    expect(Number.isFinite(single!.p)).toBe(true);
    expect(single!.p).toBe(1);
    expect(rankBiserialFromWilcoxon([1], [1])).toBeNull();
    expectAllFinite(wilcoxonSignedRank([1e308, -1e308], [0, 0]));
  });
});

/* ------------------------------------------------------------------ */
/* Kruskal-Wallis H                                                   */
/* ------------------------------------------------------------------ */

describe("Kruskal-Wallis H", () => {
  test("three groups, no ties vs scipy", () => {
    // scipy.stats.kruskal: H=11.621505376344084, p=0.0029951747910321206
    const groups = [
      [1.8, 2.1, 1.9, 2.4, 2.0],
      [1.2, 1.5, 1.4, 1.6, 1.3],
      [0.9, 1.1, 1.0, 1.3, 1.2],
    ];
    const r = kruskalWallis(groups);
    expect(r).not.toBeNull();
    expectClose(r!.h, 11.621505376344084, 1e-9);
    expectClose(r!.p, 0.0029951747910321206, 1e-10);
    expect(r!.df).toBe(2);
    expect(r!.k).toBe(3);
    expect(r!.n).toBe(15);
    expect(r!.method).toBe("asymptotic");
  });

  test("tie correction vs scipy", () => {
    // scipy: H=10.030769230769232, p=0.006635079592698967
    const groups = [
      [1.8, 2.1, 1.9, 2.0, 2.0],
      [2.0, 1.9, 2.2, 2.1, 2.0],
      [1.5, 1.6, 1.5, 1.7, 1.6],
    ];
    const r = kruskalWallis(groups);
    expectClose(r!.h, 10.030769230769232, 1e-9);
    expectClose(r!.p, 0.006635079592698967, 1e-10);
    // two groups → df=1; scipy H=5.333333333333329, p=0.020921335337794052
    const two = kruskalWallis([[1.8, 2.1, 1.9, 2.4], [1.2, 1.5, 1.4, 1.6]]);
    expectClose(two!.h, 5.333333333333329, 1e-9);
    expectClose(two!.p, 0.020921335337794052, 1e-10);
    expect(two!.df).toBe(1);
  });

  test("edge cases: <2 groups, empty groups, all-identical values", () => {
    expect(kruskalWallis([])).toBeNull();
    expect(kruskalWallis([[1, 2, 3]])).toBeNull();
    expect(kruskalWallis([[], []])).toBeNull();
    expect(kruskalWallis([[1, 2, 3], []])).toBeNull(); // one non-empty group
    const identical = kruskalWallis([[2, 2, 2], [2, 2, 2], [2, 2, 2]]);
    expect(identical!.h).toBe(0);
    expect(identical!.p).toBe(1);
    expectAllFinite(identical);
  });
});

/* ------------------------------------------------------------------ */
/* summarize.ts integration (synthetic .run/ fixture)                 */
/* ------------------------------------------------------------------ */

const RUN_ID = "run-20261201-010203-smoke-localhost-warm";
const SHA = "sha256:2e253243d196aff0d6f08cf8aadf1154d83f68c1cf0f5cfb6014f6e06e367671";

interface FixtureSpec {
  lats: number[];
  rows: number;
  bytes: number;
}

const READ_PLAN: Record<string, Record<string, FixtureSpec>> = {
  q1: {
    proposed: { lats: [1.8, 1.9, 1.7, 2.0, 1.85], rows: 100, bytes: 15272 },
    no_pushdown: { lats: [3.2, 3.0, 3.4, 3.1, 3.3], rows: 1000, bytes: 200000 },
    nested_loop: { lats: [4.5, 4.2, 4.8, 4.4, 4.6], rows: 5000, bytes: 800000 },
  },
  q2: {
    proposed: { lats: [1.2, 1.3, 1.1, 1.4, 1.25], rows: 120, bytes: 17000 },
    no_pushdown: { lats: [2.5, 2.6, 2.4, 2.7, 2.55], rows: 900, bytes: 190000 },
    nested_loop: { lats: [3.8, 3.6, 3.9, 3.7, 3.85], rows: 4000, bytes: 700000 },
  },
};

function cellOf(scenario: string, strategy: string): Record<string, unknown> {
  return {
    id: `${scenario}__${strategy}`,
    scenario,
    strategy,
    sf: "0.01",
    network: "localhost",
    cacheMode: "warm",
  };
}

function readRecord(
  scenario: string,
  strategy: string,
  latencyMs: number,
  rowsScanned: number,
  bytesTransferred: number,
  opts: { warmup?: boolean; correctnessOk?: boolean } = {},
): Record<string, unknown> {
  return {
    runId: RUN_ID,
    cell: cellOf(scenario, strategy),
    kind: "read",
    iteration: 0,
    warmup: opts.warmup ?? false,
    latencyMs,
    httpStatus: 200,
    correctnessOk: opts.correctnessOk ?? true,
    rowCount: 100,
    expectedRowCount: 100,
    checksum: SHA,
    expectedChecksum: SHA,
    metrics: { rowsScanned, bytesTransferred, rssMb: 52.1 },
    sampler: {
      sourceRows: { postgres: rowsScanned },
      sourceBytes: { postgres: bytesTransferred },
      joinMs: 0,
      assembleMs: 0,
      queryTotalMs: latencyMs,
      redisLookups: {},
      peakRssMb: 52.1,
      dockerMem: { "dv-postgres": "174.1MiB / 2GiB" },
    },
    extras: {
      mutationStatus: null,
      probeOk: null,
      stalenessMs: null,
      compensationOk: null,
      retryOk: null,
    },
    error: null,
    timestamp: "2026-12-01T00:00:00.000Z",
  };
}

function writeRecord(
  scenario: "w1" | "w2",
  latencyMs: number,
  httpStatus: number,
  extras: Record<string, unknown>,
  opts: { warmup?: boolean } = {},
): Record<string, unknown> {
  return {
    runId: RUN_ID,
    cell: cellOf(scenario, "-"),
    kind: "write",
    iteration: 0,
    warmup: opts.warmup ?? false,
    latencyMs,
    httpStatus,
    correctnessOk: true,
    rowCount: null,
    expectedRowCount: null,
    checksum: null,
    expectedChecksum: null,
    metrics: { rowsScanned: 1, bytesTransferred: 256, rssMb: 55.0 },
    sampler: {
      sourceRows: {},
      sourceBytes: {},
      joinMs: 0,
      assembleMs: 0,
      queryTotalMs: latencyMs,
      redisLookups: {},
      peakRssMb: 55.0,
      dockerMem: {},
    },
    extras: {
      mutationStatus: null,
      probeOk: null,
      stalenessMs: null,
      compensationOk: null,
      retryOk: null,
      ...extras,
    },
    error: null,
    timestamp: "2026-12-01T00:00:01.000Z",
  };
}

function buildFixture(): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const [scenario, strategies] of Object.entries(READ_PLAN)) {
    for (const [strategy, spec] of Object.entries(strategies)) {
      for (let w = 0; w < 2; w++) {
        records.push(
          readRecord(scenario, strategy, 10 + w, spec.rows, spec.bytes, { warmup: true }),
        );
      }
      spec.lats.forEach((lat) =>
        records.push(readRecord(scenario, strategy, lat, spec.rows, spec.bytes)),
      );
    }
  }
  // W1: committed cross-source mutation + staleness + idempotency replay.
  [5.2, 5.0, 5.5, 5.3, 5.1].forEach((lat, i) =>
    records.push(
      writeRecord("w1", lat, 201, {
        mutationStatus: "committed",
        probeOk: true,
        stalenessMs: [1.2, 1.0, 1.5, 1.1, 1.3][i],
        idempotencyOk: true,
      }),
    ),
  );
  // W2: fault-injected mutation → compensated, retried, duplicate-free.
  [8.2, 8.0, 8.5, 8.3, 8.1].forEach((lat, i) =>
    records.push(
      writeRecord("w2", lat, 503, {
        mutationStatus: "compensated",
        compensationOk: true,
        recoveryMs: [2.4, 2.2, 2.6, 2.3, 2.5][i],
        retryOk: true,
        duplicateFree: true,
      }),
    ),
  );
  for (const scenario of ["w1", "w2"] as const) {
    for (let w = 0; w < 2; w++) {
      records.push(
        writeRecord(scenario, 9 + w, scenario === "w1" ? 201 : 503, {}, { warmup: true }),
      );
    }
  }
  // One deliberately correctness-failing measured read row (must be excluded).
  records.push(readRecord("q1", "proposed", 9.9, 100, 15272, { correctnessOk: false }));
  // Preserve iteration indices as the runner would.
  records.forEach((rec, i) => {
    rec.iteration = i;
  });
  return records;
}

let cliExitCode: number | null = null;
let cliStdout = "";
let cliStderr = "";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let summaryJson: any = null;
let summaryCsv = "";
let summaryMd = "";

beforeAll(() => {
  rmSync(FIXTURE_DIR, { recursive: true, force: true });
  mkdirSync(FIXTURE_DIR, { recursive: true });
  const records = buildFixture();
  const lines = records.map((r) => JSON.stringify(r));
  lines.push("this line is not valid json"); // robustness: counted as parse error
  writeFileSync(FIXTURE_RAW, `${lines.join("\n")}\n`, "utf8");
  const proc = spawnSync(
    process.execPath,
    ["run", join(PROJECT_ROOT, "scripts/harness/summarize.ts"), "--input", FIXTURE_RAW, "--out", FIXTURE_OUT],
    { cwd: PROJECT_ROOT, encoding: "utf8", timeout: 120_000 },
  );
  cliExitCode = proc.status;
  cliStdout = proc.stdout ?? "";
  cliStderr = proc.stderr ?? "";
  if (existsSync(join(FIXTURE_OUT, "summary.json"))) {
    summaryJson = JSON.parse(readFileSync(join(FIXTURE_OUT, "summary.json"), "utf8"));
    summaryCsv = readFileSync(join(FIXTURE_OUT, "summary.csv"), "utf8");
    summaryMd = readFileSync(join(FIXTURE_OUT, "summary.md"), "utf8");
  }
});

afterAll(() => {
  rmSync(FIXTURE_DIR, { recursive: true, force: true });
});

describe("summarize.ts CLI integration", () => {
  test("runs on synthetic raw.jsonl with exit code 0 and writes all outputs", () => {
    expect(cliStderr).not.toContain("Sanitasi gagal");
    expect(cliExitCode).toBe(0);
    expect(existsSync(join(FIXTURE_OUT, "summary.json"))).toBe(true);
    expect(existsSync(join(FIXTURE_OUT, "summary.csv"))).toBe(true);
    expect(existsSync(join(FIXTURE_OUT, "summary.md"))).toBe(true);
    expect(summaryJson).not.toBeNull();
    // raw fixture = 57 valid records + 1 malformed line → 57 parsed, 1 parse error
    expect(summaryJson.runId).toBe(RUN_ID);
    expect(summaryJson.meta.recordsTotal).toBe(57);
    expect(summaryJson.meta.recordsUsed).toBe(40);
    expect(summaryJson.meta.warmupExcluded).toBe(16);
    expect(summaryJson.meta.correctnessFailRows).toBe(1);
    expect(summaryJson.meta.parseErrors).toBe(1);
    expect(summaryJson.meta.cellsTotal).toBe(8);
    expect(summaryJson.meta.readCells).toBe(6);
    expect(summaryJson.meta.writeCells).toBe(2);
    expect(summaryJson.meta.baseline).toBe("no_pushdown");
    // console output is a human-readable table
    expect(cliStdout).toContain("summarize");
    expect(cliStdout).toContain("q1");
    expect(cliStdout).toContain("correctness_fail=1");
  });

  test("contract §3.4 cell keys are present and finite; warm-up/fail rows excluded", () => {
    const cells: Array<Record<string, unknown>> = summaryJson.cells;
    expect(cells.length).toBe(8);
    const required = [
      "cellId",
      "scenario",
      "strategy",
      "kind",
      "n",
      "correctnessOk",
      "p50",
      "p95",
      "mean",
      "stddev",
      "ci95",
      "rowsScanned",
      "bytesTransferred",
      "pushdownReductionVsNoPushdown",
      "speedupVsNoPushdown",
      "speedupVsNestedLoop",
      "peakRssMb",
    ];
    for (const cell of cells) {
      for (const key of required) expect(key in cell).toBe(true);
      expect(Array.isArray(cell.ci95)).toBe(true);
      expect((cell.ci95 as number[]).length).toBe(2);
    }
    expectAllFinite(summaryJson);

    const q1Proposed = cells.find((c) => c.cellId === "q1__proposed")!;
    // fixture: 2 warm-up + 5 correct + 1 correctness_fail measured row
    expect(q1Proposed.n).toBe(5);
    expect(q1Proposed.rowsTotal).toBe(6);
    expect(q1Proposed.warmupExcluded).toBe(2);
    expect(q1Proposed.correctnessFail).toBe(1);
    expect(q1Proposed.correctnessOk).toBe(false);
    expectClose(q1Proposed.p50 as number, 1.85, 1e-9);
    expectClose(q1Proposed.p95 as number, 1.98, 1e-9);
    expectClose(q1Proposed.mean as number, 1.85, 1e-9);
    expectClose(q1Proposed.rowsScanned as number, 500, 1e-9);
    expectClose(q1Proposed.bytesTransferred as number, 76360, 1e-9);
    expectClose(q1Proposed.pushdownReductionVsNoPushdown as number, 0.9, 1e-12);
    expectClose(q1Proposed.speedupVsNoPushdown as number, 3.2 / 1.85, 1e-9);
    expectClose(q1Proposed.speedupVsNestedLoop as number, 4.5 / 1.85, 1e-9);
    expectClose(q1Proposed.peakRssMb as number, 52.1, 1e-12);

    const q1Baseline = cells.find((c) => c.cellId === "q1__no_pushdown")!;
    expectClose(q1Baseline.pushdownReductionVsNoPushdown as number, 0, 1e-12);
    expectClose(q1Baseline.speedupVsNoPushdown as number, 1, 1e-12);

    const w1 = cells.find((c) => c.cellId === "w1__-")!;
    expect(w1.kind).toBe("write");
    expect(w1.n).toBe(5);
    expectClose((w1.stalenessMs as { p50: number }).p50, 1.2, 1e-9);
    expectClose(w1.probeOkRate as number, 1, 1e-12);
    expect((w1.mutationStatusCounts as Record<string, number>).committed).toBe(5);
    expect(w1.idempotencyOkRate as number).toBe(1);

    const w2 = cells.find((c) => c.cellId === "w2__-")!;
    expect(w2.kind).toBe("write");
    expectClose((w2.recoveryMs as { p50: number }).p50, 2.4, 1e-9);
    expectClose(w2.compensationRate as number, 1, 1e-12);
    expectClose(w2.retryOkRate as number, 1, 1e-12);
    expectClose(w2.duplicateFreeRate as number, 1, 1e-12);
    expect((w2.mutationStatusCounts as Record<string, number>).compensated).toBe(5);
  });

  test("hypothesis tests contain MWU pairs + KW with finite p and effect size", () => {
    const tests: Array<Record<string, unknown>> = summaryJson.tests;
    // q1, q2 × (proposed vs baseline, proposed vs nested_loop) + 2 KW = 6
    expect(tests.length).toBe(6);
    const pairs = new Set(tests.map((t) => `${t.scenario}:${t.pair}`));
    for (const scenario of ["q1", "q2"]) {
      expect(pairs.has(`${scenario}:proposed_vs_no_pushdown`)).toBe(true);
      expect(pairs.has(`${scenario}:proposed_vs_nested_loop`)).toBe(true);
      expect(pairs.has(`${scenario}:all_strategies`)).toBe(true);
    }
    const mwu = tests.find(
      (t) => t.scenario === "q1" && t.pair === "proposed_vs_no_pushdown",
    )!;
    expect(mwu.test).toBe("mann_whitney_u");
    expectClose(mwu.p as number, 0.012185780355344811, 1e-10);
    expectClose(mwu.effectSizeRankBiserial as number, -1, 1e-12);
    expect(mwu.significant).toBe(true);
    expect(mwu.direction).toBe("proposed_lebih_cepat");
    const kw = tests.find((t) => t.test === "kruskal_wallis_h")!;
    expectClose(kw.p as number, 0.0019304541362277113, 1e-10);
    expect(kw.df).toBe(2);
    for (const t of tests) {
      expect(t.p as number).toBeGreaterThanOrEqual(0);
      expect(t.p as number).toBeLessThanOrEqual(1);
    }
    expectAllFinite(tests);
  });

  test("summary.csv is flat, header-stable, one row per cell, no NaN/Infinity", () => {
    const lines = summaryCsv.trimEnd().split("\n");
    expect(lines.length).toBe(9); // header + 8 cells
    const header = lines[0]!.split(",");
    for (const col of [
      "p50",
      "p95",
      "ci95Lo",
      "ci95Hi",
      "pushdownReductionVsNoPushdown",
      "speedupVsNoPushdown",
      "peakRssMb",
    ]) {
      expect(header).toContain(col);
    }
    for (const line of lines.slice(1)) {
      expect(line.split(",").length).toBe(header.length);
    }
    expect(summaryCsv).not.toMatch(/\bNaN\b|\bInfinity\b/);
  });

  test("summary.md has the Bab-IV tables and correctness note, no NaN/Infinity", () => {
    expect(summaryMd).toContain("# Ringkasan Hasil Benchmark");
    expect(summaryMd).toContain("## 1. Perbandingan strategi per skenario (read)");
    expect(summaryMd).toContain("## 2. Pushdown, transfer data, dan memori");
    expect(summaryMd).toContain("## 3. Uji hipotesis non-parametrik");
    expect(summaryMd).toContain("## 4. Skenario tulis W1/W2");
    expect(summaryMd).toContain("## 5. Catatan correctness");
    expect(summaryMd).toContain("mann_whitney_u");
    expect(summaryMd).toContain("kruskal_wallis_h");
    expect(summaryMd).toContain("proposed_vs_no_pushdown");
    expect(summaryMd).toContain("W1/W2");
    expect(summaryMd).not.toMatch(/\bNaN\b|\bInfinity\b/);
    expect(summaryMd).toContain("90.0%"); // q1 pushdown reduction
  });
});

describe("summarize.ts parser robustness", () => {
  test("parses plain JSONL, logrus-wrapped DV_ITER, and embedded JSON lines", () => {
    const rec = {
      kind: "read",
      scenario: "q3",
      strategy: "proposed",
      latencyMs: 1.5,
      correctnessOk: true,
      warmup: false,
    };
    const plain = parseRecordLine(JSON.stringify(rec));
    expect(plain).not.toBeNull();
    expect(plain!.scenario).toBe("q3");

    const goEscaped = JSON.stringify(rec).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const logrus = `time="2026-12-01T00:00:00Z" level=info msg="DV_ITER ${goEscaped}" source=console`;
    const wrapped = parseRecordLine(logrus);
    expect(wrapped).not.toBeNull();
    expect(wrapped!.scenario).toBe("q3");
    expect(wrapped!.latencyMs).toBe(1.5);

    const embedded = parseRecordLine(`some prefix ${JSON.stringify(rec)} trailing`);
    expect(embedded).not.toBeNull();
    expect(embedded!.strategy).toBe("proposed");
    expect(parseRecordLine("not json at all")).toBeNull();
    expect(parseRecordLine("   ")).toBeNull();
  });

  test("normalizes flat §3.2-style records (no cell wrapper) and derives cellId", () => {
    const flat = normalizeRecord({
      kind: "read",
      scenario: "q2",
      strategy: "native",
      latencyMs: 2.0,
      correctnessOk: true,
      warmup: false,
    });
    expect(flat.scenario).toBe("q2");
    expect(flat.strategy).toBe("native");
    expect(flat.cellId).toBe("q2__native");
    expect(flat.kind).toBe("read");
    // derive from cell.id when scenario/strategy absent
    const idOnly = normalizeRecord({ cell: { id: "q4__etl" }, latencyMs: 3.1 });
    expect(idOnly.scenario).toBe("q4");
    expect(idOnly.strategy).toBe("etl");
    // write inference from scenario prefix
    const write = normalizeRecord({ cell: { id: "w2__-" }, latencyMs: 8.0 });
    expect(write.kind).toBe("write");
  });

  test("summarizeRecords excludes warm-up + correctness failures and is null-safe", () => {
    const recs = [
      normalizeRecord(readRecord("q1", "proposed", 1.0, 100, 1000, { warmup: true })),
      normalizeRecord(readRecord("q1", "proposed", 1.5, 100, 1000)),
      normalizeRecord(readRecord("q1", "proposed", 1.6, 100, 1000)),
      normalizeRecord(readRecord("q1", "no_pushdown", 3.0, 1000, 9000)),
      normalizeRecord(readRecord("q1", "no_pushdown", 3.2, 1000, 9000, { correctnessOk: false })),
      // missing latency + missing metrics row must not crash nor poison stats
      normalizeRecord({ cell: { id: "q1__proposed" }, kind: "read", correctnessOk: true }),
    ];
    const built = summarizeRecords(recs, { baseline: "no_pushdown" });
    expect(built.meta.warmupExcluded).toBe(1);
    expect(built.meta.correctnessFailRows).toBe(1);
    expect(built.meta.missingLatencyRows).toBe(1);
    // recordsUsed = non-warmup rows passing the correctness filter (4 here, one of
    // which has no latencyMs and therefore contributes to rowsCorrect but not to n).
    expect(built.meta.recordsUsed).toBe(4);
    const proposed = built.cells.find((c) => c.cellId === "q1__proposed")!;
    expect(proposed.n).toBe(2);
    expect(proposed.rowsTotal).toBe(3);
    expect(proposed.rowsCorrect).toBe(3);
    expect(proposed.rowsScanned).toBe(200);
    const base = built.cells.find((c) => c.cellId === "q1__no_pushdown")!;
    expect(base.n).toBe(1);
    expect(base.stddev).toBeNull();
    // empty input is safe
    const empty = summarizeRecords([]);
    expect(empty.cells.length).toBe(0);
    expect(empty.tests.length).toBe(0);
    expect(empty.runId).toBe("unknown-run");
  });
});
