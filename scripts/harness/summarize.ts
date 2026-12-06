/**
 * summarize.ts — CLI statistical summarizer for the Tahap C benchmark harness.
 *
 * Usage:
 *   bun run scripts/harness/summarize.ts \
 *     --input results/<run_id>/raw.jsonl \
 *     --out   results/<run_id>/summary \
 *     [--baseline no_pushdown]
 *
 * Reads `IterationRecord` JSONL rows (contract §3.3; tolerant of the flatter
 * §3.2 `DV_ITER` shape and of missing fields), excludes warm-up rows and rows
 * whose `correctnessOk !== true` (reported as `correctness_fail`), then writes:
 *   - summary.json : contract §3.4 {runId, generatedAt, cells, tests, meta}
 *   - summary.csv  : flat rows for Excel
 *   - summary.md   : markdown tables ready for Bab IV
 *
 * Statistical methods come from ./stats.ts (Mann-Whitney U, Wilcoxon signed-rank,
 * Kruskal-Wallis H, rank-biserial effect size, descriptive stats + t-based CI95).
 * No NaN/Infinity can reach the output files (defensive sanitization + a final
 * textual guard). Exit code is 0 even when correctness_fail rows exist — they are
 * reported in summary.json/csv/md and on stdout; the Wave-2 verification gate in
 * orchestration/run_matrix.sh decides whether a run is acceptable.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  chiSquareSurvival,
  confidenceInterval95,
  describe,
  finiteOrNull,
  kruskalWallis,
  mannWhitneyU,
  mean,
  percentile,
  rankBiserialCorrelation,
  sum,
  type DescriptiveSummary,
} from "./stats.ts";

/* ------------------------------------------------------------------ */
/* Types                                                              */
/* ------------------------------------------------------------------ */

type Kind = "read" | "write" | "unknown";

interface NormalizedRecord {
  runId: string | null;
  scenario: string;
  strategy: string;
  cellId: string;
  kind: Kind;
  warmup: boolean;
  correctnessOk: boolean;
  latencyMs: number | null;
  rowsScanned: number | null;
  bytesTransferred: number | null;
  peakRssMb: number | null;
  mutationStatus: string | null;
  stalenessMs: number | null;
  recoveryMs: number | null;
  probeOk: boolean | null;
  compensationOk: boolean | null;
  retryOk: boolean | null;
  duplicateFree: boolean | null;
  idempotencyOk: boolean | null;
  error: string | null;
  sf: string | null;
  network: string | null;
  cacheMode: string | null;
}

/** Contract §3.4 cell entry (plus a few additive diagnostic fields). */
interface CellSummary {
  cellId: string;
  scenario: string;
  strategy: string;
  kind: Kind;
  n: number;
  correctnessOk: boolean;
  p50: number | null;
  p95: number | null;
  mean: number | null;
  stddev: number | null;
  ci95: [number, number] | null;
  rowsScanned: number | null;
  bytesTransferred: number | null;
  pushdownReductionVsNoPushdown: number | null;
  speedupVsNoPushdown: number | null;
  speedupVsNestedLoop: number | null;
  peakRssMb: number | null;
  // --- additive diagnostics (not required by §3.4, useful for the gate) ---
  rowsTotal: number;
  rowsCorrect: number;
  correctnessFail: number;
  warmupExcluded: number;
  rowsScannedMean: number | null;
  bytesTransferredMean: number | null;
  rowsScannedRatioVsNoPushdown: number | null;
  bytesReductionVsNoPushdown: number | null;
  stalenessMs: DescriptiveSummary | null;
  recoveryMs: DescriptiveSummary | null;
  mutationStatusCounts: Record<string, number> | null;
  probeOkRate: number | null;
  compensationRate: number | null;
  retryOkRate: number | null;
  duplicateFreeRate: number | null;
  idempotencyOkRate: number | null;
  errorCount: number;
}

interface TestSummary {
  scenario: string;
  pair: string;
  test: "mann_whitney_u" | "kruskal_wallis_h";
  p: number;
  u?: number;
  uMin?: number;
  z?: number;
  h?: number;
  df?: number;
  n1?: number;
  n2?: number;
  effectSizeRankBiserial?: number | null;
  strategies?: string[];
  alpha: number;
  significant: boolean;
  direction?: string | null;
  method: string;
}

interface SummaryMeta {
  schemaVersion: string;
  tool: string;
  input: string;
  outDir: string;
  baseline: string;
  alpha: number;
  recordsTotal: number;
  recordsUsed: number;
  warmupExcluded: number;
  correctnessFailRows: number;
  parseErrors: number;
  blankLines: number;
  unrecognizedRecords: number;
  missingLatencyRows: number;
  cellsTotal: number;
  readCells: number;
  writeCells: number;
  scenarios: string[];
  strategies: string[];
  filters: { sf: string[]; network: string[]; cacheMode: string[] };
  methods: {
    descriptive: string;
    ci95: string;
    mannWhitneyU: string;
    wilcoxon: string;
    kruskalWallis: string;
    effectSize: string;
    exclusion: string;
  };
  warnings: string[];
}

interface SummaryPayload {
  runId: string;
  generatedAt: string;
  cells: CellSummary[];
  tests: TestSummary[];
  meta: SummaryMeta;
}

interface CliOptions {
  input: string;
  out: string;
  baseline: string;
  help: boolean;
}

/* ------------------------------------------------------------------ */
/* Generic safe accessors (tolerate flat §3.2 records & missing fields) */
/* ------------------------------------------------------------------ */

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function getPath(obj: unknown, path: readonly string[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    const r = asRecord(cur);
    if (r === null) return undefined;
    cur = r[key];
  }
  return cur;
}

function strAt(obj: unknown, ...paths: readonly (readonly string[])[]): string | null {
  for (const path of paths) {
    const v = getPath(obj, path);
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
}

function numAt(obj: unknown, ...paths: readonly (readonly string[])[]): number | null {
  for (const path of paths) {
    const n = finiteOrNull(getPath(obj, path));
    if (n !== null) return n;
  }
  return null;
}

function boolAt(obj: unknown, ...paths: readonly (readonly string[])[]): boolean | null {
  for (const path of paths) {
    const v = getPath(obj, path);
    if (typeof v === "boolean") return v;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* JSONL parsing (robust: plain JSON per row + logrus-wrapped fallback) */
/* ------------------------------------------------------------------ */

/** Extract the first balanced `{...}` JSON object from arbitrary text. */
function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Parse one JSONL line into a raw record object.
 * Order: direct JSON → logrus `msg="DV_ITER …" source=console` wrapper → first
 * balanced JSON object inside the line. Returns null when nothing parses.
 */
export function parseRecordLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  try {
    const v: unknown = JSON.parse(trimmed);
    return asRecord(v);
  } catch {
    /* fall through to logrus / embedded-object fallbacks */
  }
  const wrapped = /msg="(DV_ITER .*)" source=console\s*$/.exec(trimmed);
  if (wrapped !== null) {
    try {
      const payload: unknown = JSON.parse(`"${wrapped[1]!.slice("DV_ITER ".length)}"`);
      if (typeof payload === "string") {
        const rec = asRecord(JSON.parse(payload));
        if (rec !== null) return rec;
      }
    } catch {
      /* fall through */
    }
  }
  const embedded = extractFirstJsonObject(trimmed);
  if (embedded !== null) {
    try {
      return asRecord(JSON.parse(embedded));
    } catch {
      return null;
    }
  }
  return null;
}

/** Normalize one raw JSON row to the fields used by the summarizer. */
export function normalizeRecord(raw: Record<string, unknown>): NormalizedRecord {
  const cell = asRecord(raw.cell);
  const cellId = strAt(cell, ["id"]) ?? "";
  let scenario = strAt(cell, ["scenario"]) ?? strAt(raw, ["scenario"]);
  let strategy = strAt(cell, ["strategy"]) ?? strAt(raw, ["strategy"]);
  if (scenario === null || strategy === null) {
    const sep = cellId.indexOf("__");
    if (sep > 0) {
      scenario ??= cellId.slice(0, sep);
      strategy ??= cellId.slice(sep + 2);
    }
  }
  scenario = scenario ?? "unknown";
  strategy = strategy ?? "-";
  const kindRaw = (strAt(raw, ["kind"]) ?? "").toLowerCase();
  const kind: Kind =
    kindRaw === "read"
      ? "read"
      : kindRaw === "write"
        ? "write"
        : /^w\d*$/i.test(scenario)
          ? "write"
          : /^q\d+$/i.test(scenario)
            ? "read"
            : "unknown";
  const extras = asRecord(raw.extras);
  return {
    runId: strAt(raw, ["runId"]),
    scenario,
    strategy,
    cellId: cellId !== "" ? cellId : `${scenario}__${strategy}`,
    kind,
    warmup: raw.warmup === true,
    correctnessOk: raw.correctnessOk === true,
    latencyMs: numAt(raw, ["latencyMs"]),
    rowsScanned: numAt(raw, ["metrics", "rowsScanned"], ["rowsScanned"]),
    bytesTransferred: numAt(raw, ["metrics", "bytesTransferred"], ["bytesTransferred"]),
    peakRssMb: numAt(
      raw,
      ["sampler", "peakRssMb"],
      ["metrics", "rssMb"],
      ["rssMb"],
    ),
    mutationStatus:
      strAt(extras, ["mutationStatus"]) ?? strAt(raw, ["mutationStatus"]),
    stalenessMs: numAt(extras, ["stalenessMs"], ["stalenessMs"]),
    recoveryMs: numAt(extras, ["recoveryMs"], ["recoveryMs"]),
    probeOk: boolAt(extras, ["probeOk"], ["probeOk"]),
    compensationOk: boolAt(extras, ["compensationOk"], ["compensationOk"]),
    retryOk: boolAt(extras, ["retryOk"], ["retryOk"]),
    duplicateFree: boolAt(extras, ["duplicateFree"], ["duplicateFree"]),
    idempotencyOk: boolAt(extras, ["idempotencyOk"], ["idempotencyOk"]),
    error: strAt(raw, ["error"]),
    sf: strAt(cell, ["sf"]),
    network: strAt(cell, ["network"]),
    cacheMode: strAt(cell, ["cacheMode"]),
  };
}

/** Read a raw.jsonl file; blanks → ignored, bad lines counted (never throws). */
export function readRawJsonl(inputPath: string): {
  records: NormalizedRecord[];
  parseErrors: number;
  blankLines: number;
} {
  const text = readFileSync(inputPath, "utf8");
  const records: NormalizedRecord[] = [];
  let parseErrors = 0;
  let blankLines = 0;
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    if (line.trim() === "") {
      blankLines++;
      continue;
    }
    const raw = parseRecordLine(line);
    if (raw === null) {
      parseErrors++;
      continue;
    }
    records.push(normalizeRecord(raw));
  }
  return { records, parseErrors, blankLines };
}

/* ------------------------------------------------------------------ */
/* Aggregation accumulators                                           */
/* ------------------------------------------------------------------ */

interface Acc {
  scenario: string;
  strategy: string;
  cellId: string;
  kind: Kind;
  latency: number[];
  rowsScanned: number[];
  bytesTransferred: number[];
  rss: number[];
  staleness: number[];
  recovery: number[];
  statuses: Map<string, number>;
  probeOkTrue: number;
  probeOkN: number;
  compensationTrue: number;
  compensationN: number;
  retryOkTrue: number;
  retryOkN: number;
  duplicateFreeTrue: number;
  duplicateFreeN: number;
  idempotencyOkTrue: number;
  idempotencyOkN: number;
  rowsTotal: number;
  rowsCorrect: number;
  correctnessFail: number;
  warmupExcluded: number;
  missingLatency: number;
  errorCount: number;
}

function newAcc(n: NormalizedRecord): Acc {
  return {
    scenario: n.scenario,
    strategy: n.strategy,
    cellId: n.cellId,
    kind: n.kind,
    latency: [],
    rowsScanned: [],
    bytesTransferred: [],
    rss: [],
    staleness: [],
    recovery: [],
    statuses: new Map<string, number>(),
    probeOkTrue: 0,
    probeOkN: 0,
    compensationTrue: 0,
    compensationN: 0,
    retryOkTrue: 0,
    retryOkN: 0,
    duplicateFreeTrue: 0,
    duplicateFreeN: 0,
    idempotencyOkTrue: 0,
    idempotencyOkN: 0,
    rowsTotal: 0,
    rowsCorrect: 0,
    correctnessFail: 0,
    warmupExcluded: 0,
    missingLatency: 0,
    errorCount: 0,
  };
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function rate(num: number, den: number): number | null {
  if (den <= 0) return null;
  const r = num / den;
  return Number.isFinite(r) ? r : null;
}

function ratio(num: number | null, den: number | null): number | null {
  if (num === null || den === null || den === 0) return null;
  const r = num / den;
  return Number.isFinite(r) ? r : null;
}

/* ------------------------------------------------------------------ */
/* Ordering helpers                                                   */
/* ------------------------------------------------------------------ */

const STRATEGY_ORDER = ["proposed", "no_pushdown", "nested_loop", "etl", "native"];

function scenarioRank(scenario: string): number {
  const m = /^([qw])(\d+)$/i.exec(scenario);
  if (m === null) return 500;
  const base = m[1]!.toLowerCase() === "q" ? 0 : 200;
  return base + Number(m[2]);
}

function strategyRank(strategy: string): number {
  const i = STRATEGY_ORDER.indexOf(strategy);
  return i >= 0 ? i : STRATEGY_ORDER.length;
}

/* ------------------------------------------------------------------ */
/* Core summarization                                                  */
/* ------------------------------------------------------------------ */

interface BuildResult {
  cells: CellSummary[];
  tests: TestSummary[];
  meta: {
    recordsTotal: number;
    recordsUsed: number;
    warmupExcluded: number;
    correctnessFailRows: number;
    unrecognizedRecords: number;
    missingLatencyRows: number;
    scenarios: string[];
    strategies: string[];
    filters: { sf: string[]; network: string[]; cacheMode: string[] };
    warnings: string[];
  };
  runId: string;
}

/**
 * Aggregate normalized records into cells + hypothesis tests.
 * Pure: no I/O. Warm-up rows and correctness-failing rows never enter statistics.
 */
export function summarizeRecords(
  records: readonly NormalizedRecord[],
  options: { baseline?: string; alpha?: number } = {},
): BuildResult {
  const baseline = options.baseline ?? "no_pushdown";
  const alpha = options.alpha ?? 0.05;
  const accMap = new Map<string, Acc>();
  const warnings: string[] = [];
  const runIdCounts = new Map<string, number>();
  const sfs = new Set<string>();
  const networks = new Set<string>();
  const caches = new Set<string>();
  let recordsUsed = 0;
  let warmupExcluded = 0;
  let correctnessFailRows = 0;
  let unrecognizedRecords = 0;
  let missingLatencyRows = 0;

  for (const rec of records) {
    if (rec.runId !== null) bump(runIdCounts, rec.runId);
    if (rec.sf !== null) sfs.add(rec.sf);
    if (rec.network !== null) networks.add(rec.network);
    if (rec.cacheMode !== null) caches.add(rec.cacheMode);
    if (rec.scenario === "unknown" || rec.kind === "unknown") {
      unrecognizedRecords++;
      continue;
    }
    const key = `${rec.scenario}__${rec.strategy}`;
    let acc = accMap.get(key);
    if (acc === undefined) {
      acc = newAcc(rec);
      accMap.set(key, acc);
    }
    if (rec.warmup) {
      warmupExcluded++;
      acc.warmupExcluded++;
      continue;
    }
    acc.rowsTotal++;
    if (!rec.correctnessOk) {
      correctnessFailRows++;
      acc.correctnessFail++;
      continue;
    }
    recordsUsed++;
    acc.rowsCorrect++;
    if (rec.latencyMs === null) {
      missingLatencyRows++;
      acc.missingLatency++;
    } else {
      acc.latency.push(rec.latencyMs);
    }
    if (rec.rowsScanned !== null) acc.rowsScanned.push(rec.rowsScanned);
    if (rec.bytesTransferred !== null) acc.bytesTransferred.push(rec.bytesTransferred);
    if (rec.peakRssMb !== null) acc.rss.push(rec.peakRssMb);
    if (rec.stalenessMs !== null) acc.staleness.push(rec.stalenessMs);
    if (rec.recoveryMs !== null) acc.recovery.push(rec.recoveryMs);
    if (rec.mutationStatus !== null) bump(acc.statuses, rec.mutationStatus);
    if (rec.error !== null) acc.errorCount++;
    if (rec.probeOk !== null) {
      acc.probeOkN++;
      if (rec.probeOk) acc.probeOkTrue++;
    }
    if (rec.compensationOk !== null) {
      acc.compensationN++;
      if (rec.compensationOk) acc.compensationTrue++;
    }
    if (rec.retryOk !== null) {
      acc.retryOkN++;
      if (rec.retryOk) acc.retryOkTrue++;
    }
    if (rec.duplicateFree !== null) {
      acc.duplicateFreeN++;
      if (rec.duplicateFree) acc.duplicateFreeTrue++;
    }
    if (rec.idempotencyOk !== null) {
      acc.idempotencyOkN++;
      if (rec.idempotencyOk) acc.idempotencyOkTrue++;
    }
  }

  if (correctnessFailRows > 0) {
    warnings.push(
      `${correctnessFailRows} row correctnessOk!==true dikecualikan dari statistik (correctness_fail).`,
    );
  }
  if (missingLatencyRows > 0) {
    warnings.push(`${missingLatencyRows} row tanpa latencyMs valid — tidak masuk n latency.`);
  }

  // Build per-cell descriptive summaries.
  const cells: CellSummary[] = [];
  for (const acc of accMap.values()) {
    const d = describe(acc.latency);
    const ci = confidenceInterval95(acc.latency);
    const rowsSum = sum(acc.rowsScanned);
    const bytesSum = sum(acc.bytesTransferred);
    const rssMax = acc.rss.length > 0 ? Math.max(...acc.rss) : null;
    const staleness: DescriptiveSummary | null =
      acc.staleness.length > 0
        ? {
            n: acc.staleness.length,
            p50: percentile(acc.staleness, 50),
            p95: percentile(acc.staleness, 95),
            mean: mean(acc.staleness),
            stddev: describe(acc.staleness).stddev,
            ci95: confidenceInterval95(acc.staleness),
          }
        : null;
    const recovery: DescriptiveSummary | null =
      acc.recovery.length > 0
        ? {
            n: acc.recovery.length,
            p50: percentile(acc.recovery, 50),
            p95: percentile(acc.recovery, 95),
            mean: mean(acc.recovery),
            stddev: describe(acc.recovery).stddev,
            ci95: confidenceInterval95(acc.recovery),
          }
        : null;
    const statusCounts: Record<string, number> | null =
      acc.statuses.size > 0 ? Object.fromEntries([...acc.statuses.entries()].sort()) : null;
    const cell: CellSummary = {
      cellId: acc.cellId,
      scenario: acc.scenario,
      strategy: acc.strategy,
      kind: acc.kind,
      n: d.n,
      correctnessOk: acc.rowsCorrect > 0 && acc.correctnessFail === 0,
      p50: d.p50,
      p95: d.p95,
      mean: d.mean,
      stddev: d.stddev,
      ci95: ci,
      rowsScanned: rowsSum,
      bytesTransferred: bytesSum,
      pushdownReductionVsNoPushdown: null,
      speedupVsNoPushdown: null,
      speedupVsNestedLoop: null,
      peakRssMb: rssMax,
      rowsTotal: acc.rowsTotal,
      rowsCorrect: acc.rowsCorrect,
      correctnessFail: acc.correctnessFail,
      warmupExcluded: acc.warmupExcluded,
      rowsScannedMean: mean(acc.rowsScanned),
      bytesTransferredMean: mean(acc.bytesTransferred),
      rowsScannedRatioVsNoPushdown: null,
      bytesReductionVsNoPushdown: null,
      stalenessMs: staleness,
      recoveryMs: recovery,
      mutationStatusCounts: statusCounts,
      probeOkRate: rate(acc.probeOkTrue, acc.probeOkN),
      compensationRate: rate(acc.compensationTrue, acc.compensationN),
      retryOkRate: rate(acc.retryOkTrue, acc.retryOkN),
      duplicateFreeRate: rate(acc.duplicateFreeTrue, acc.duplicateFreeN),
      idempotencyOkRate: rate(acc.idempotencyOkTrue, acc.idempotencyOkN),
      errorCount: acc.errorCount,
    };
    cells.push(cell);
  }

  cells.sort((a, b) => {
    const sr = scenarioRank(a.scenario) - scenarioRank(b.scenario);
    if (sr !== 0) return sr;
    if (a.scenario !== b.scenario) return a.scenario.localeCompare(b.scenario);
    const st = strategyRank(a.strategy) - strategyRank(b.strategy);
    if (st !== 0) return st;
    return a.strategy.localeCompare(b.strategy);
  });

  // Derived comparisons (p50-ratio speedups, rows/bytes pushdown reductions).
  const byScenario = new Map<string, Map<string, CellSummary>>();
  for (const cell of cells) {
    let m = byScenario.get(cell.scenario);
    if (m === undefined) {
      m = new Map<string, CellSummary>();
      byScenario.set(cell.scenario, m);
    }
    m.set(cell.strategy, cell);
  }

  for (const cell of cells) {
    if (cell.kind !== "read") continue;
    const group = byScenario.get(cell.scenario);
    const baseCell = group?.get(baseline);
    const nestedCell = group?.get("nested_loop");
    const rowsRatio = ratio(cell.rowsScanned, baseCell?.rowsScanned ?? null);
    cell.rowsScannedRatioVsNoPushdown = rowsRatio;
    cell.pushdownReductionVsNoPushdown =
      rowsRatio === null ? null : Number.isFinite(1 - rowsRatio) ? 1 - rowsRatio : null;
    const bytesRatio = ratio(cell.bytesTransferred, baseCell?.bytesTransferred ?? null);
    cell.bytesReductionVsNoPushdown =
      bytesRatio === null ? null : Number.isFinite(1 - bytesRatio) ? 1 - bytesRatio : null;
    const baseP50 = baseCell?.p50 ?? null;
    if (baseP50 !== null && cell.p50 !== null && cell.p50 > 0) {
      const s = baseP50 / cell.p50;
      cell.speedupVsNoPushdown = Number.isFinite(s) ? s : null;
    }
    const nestedP50 = nestedCell?.p50 ?? null;
    if (nestedP50 !== null && cell.p50 !== null && cell.p50 > 0) {
      const s = nestedP50 / cell.p50;
      cell.speedupVsNestedLoop = Number.isFinite(s) ? s : null;
    }
  }

  // Hypothesis tests for read scenarios (proposed vs baseline, proposed vs
  // nested_loop, Kruskal-Wallis across every strategy present). Write scenarios
  // get descriptive stats only, plus Kruskal-Wallis when >1 strategy exists.
  const tests: TestSummary[] = [];
  const testScenarios = [...byScenario.keys()]
    .filter((s) => cells.some((c) => c.scenario === s && c.kind === "read"))
    .sort((a, b) => scenarioRank(a) - scenarioRank(b) || a.localeCompare(b));
  for (const scenario of testScenarios) {
    const group = byScenario.get(scenario);
    if (group === undefined) continue;
    const proposedAcc = accMap.get(`${scenario}__proposed`);
    const baseAcc = accMap.get(`${scenario}__${baseline}`);
    const nestedAcc = accMap.get(`${scenario}__nested_loop`);

    const addMwu = (label: string, partner: Acc | undefined): void => {
      if (proposedAcc === undefined || partner === undefined) return;
      const m = mannWhitneyU(proposedAcc.latency, partner.latency);
      if (m === null) return;
      const effect = rankBiserialCorrelation(proposedAcc.latency, partner.latency);
      tests.push({
        scenario,
        pair: label,
        test: "mann_whitney_u",
        p: m.p,
        u: m.u,
        uMin: m.uMin,
        z: m.z,
        n1: m.n1,
        n2: m.n2,
        effectSizeRankBiserial: effect,
        alpha,
        significant: m.p < alpha,
        direction:
          effect === null
            ? null
            : effect < 0
              ? "proposed_lebih_cepat"
              : effect > 0
                ? "proposed_lebih_lambat"
                : "setara",
        method: "asymptotic_tie_continuity_corrected_two_sided",
      });
    };
    addMwu(`proposed_vs_${baseline}`, baseAcc);
    if (baseline !== "nested_loop") addMwu("proposed_vs_nested_loop", nestedAcc);

    const present = [...group.keys()].sort(
      (a, b) => strategyRank(a) - strategyRank(b) || a.localeCompare(b),
    );
    if (present.length >= 2) {
      const kw = kruskalWallis(
        present
          .map((s) => accMap.get(`${scenario}__${s}`)?.latency ?? [])
          .filter((lat) => lat.length > 0),
      );
      if (kw !== null) {
        tests.push({
          scenario,
          pair: "all_strategies",
          test: "kruskal_wallis_h",
          p: kw.p,
          h: kw.h,
          df: kw.df,
          strategies: present,
          alpha,
          significant: kw.p < alpha,
          method: "chi_square_df_k_minus_1_tie_corrected",
        });
      }
    }
    if (!group.has(baseline)) {
      warnings.push(`baseline '${baseline}' tidak ada untuk skenario ${scenario}.`);
    }
  }

  const writeScenarios = [...byScenario.keys()]
    .filter((s) => cells.some((c) => c.scenario === s && c.kind === "write"))
    .sort((a, b) => scenarioRank(a) - scenarioRank(b) || a.localeCompare(b));
  for (const scenario of writeScenarios) {
    const group = byScenario.get(scenario);
    if (group === undefined) continue;
    const present = [...group.keys()].sort(
      (a, b) => strategyRank(a) - strategyRank(b) || a.localeCompare(b),
    );
    if (present.length < 2) continue; // W1/W2 smoke = single strategy: descriptive only
    const kw = kruskalWallis(
      present
        .map((s) => accMap.get(`${scenario}__${s}`)?.latency ?? [])
        .filter((lat) => lat.length > 0),
    );
    if (kw !== null) {
      tests.push({
        scenario,
        pair: "all_strategies",
        test: "kruskal_wallis_h",
        p: kw.p,
        h: kw.h,
        df: kw.df,
        strategies: present,
        alpha,
        significant: kw.p < alpha,
        method: "chi_square_df_k_minus_1_tie_corrected",
      });
    }
  }

  const scenarios = [...new Set(cells.map((c) => c.scenario))].sort(
    (a, b) => scenarioRank(a) - scenarioRank(b) || a.localeCompare(b),
  );
  const strategies = [...new Set(cells.map((c) => c.strategy))].sort(
    (a, b) => strategyRank(a) - strategyRank(b) || a.localeCompare(b),
  );
  const runId =
    [...runIdCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ??
    "unknown-run";
  if (cells.length === 0) warnings.push("Tidak ada sel valid — raw.jsonl kosong atau semua baris gagal parse.");

  return {
    cells,
    tests,
    meta: {
      recordsTotal: records.length,
      recordsUsed,
      warmupExcluded,
      correctnessFailRows,
      unrecognizedRecords,
      missingLatencyRows,
      scenarios,
      strategies,
      filters: {
        sf: [...sfs].sort(),
        network: [...networks].sort(),
        cacheMode: [...caches].sort(),
      },
      warnings,
    },
    runId,
  };
}

/* ------------------------------------------------------------------ */
/* Output rendering                                                   */
/* ------------------------------------------------------------------ */

function sanitizeDeep(value: unknown): unknown {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map(sanitizeDeep);
  const r = asRecord(value);
  if (r !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      if (v === undefined) continue;
      out[k] = sanitizeDeep(v);
    }
    return out;
  }
  return value;
}

function round(n: number, digits: number): number {
  const f = 10 ** digits;
  const r = Math.round(n * f) / f;
  return Number.isFinite(r) ? r : 0;
}

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return "";
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Flat CSV columns (Excel-friendly, one row per cell). */
export function toCsv(payload: SummaryPayload): string {
  const header = [
    "scenario",
    "strategy",
    "kind",
    "cellId",
    "n",
    "rowsTotal",
    "rowsCorrect",
    "correctnessFail",
    "correctnessOk",
    "warmupExcluded",
    "p50",
    "p95",
    "mean",
    "stddev",
    "ci95Lo",
    "ci95Hi",
    "rowsScannedSum",
    "rowsScannedMean",
    "bytesTransferredSum",
    "bytesTransferredMean",
    "rowsScannedRatioVsNoPushdown",
    "pushdownReductionVsNoPushdown",
    "bytesReductionVsNoPushdown",
    "speedupVsNoPushdown",
    "speedupVsNestedLoop",
    "peakRssMb",
    "stalenessP50",
    "stalenessP95",
    "recoveryP50",
    "recoveryP95",
    "probeOkRate",
    "compensationRate",
    "retryOkRate",
    "duplicateFreeRate",
    "idempotencyOkRate",
    "errorCount",
  ];
  const rows: string[] = [header.join(",")];
  for (const c of payload.cells) {
    const row = [
      c.scenario,
      c.strategy,
      c.kind,
      c.cellId,
      c.n,
      c.rowsTotal,
      c.rowsCorrect,
      c.correctnessFail,
      c.correctnessOk ? "true" : "false",
      c.warmupExcluded,
      c.p50 === null ? "" : round(c.p50, 6),
      c.p95 === null ? "" : round(c.p95, 6),
      c.mean === null ? "" : round(c.mean, 6),
      c.stddev === null ? "" : round(c.stddev, 6),
      c.ci95 === null ? "" : round(c.ci95[0], 6),
      c.ci95 === null ? "" : round(c.ci95[1], 6),
      c.rowsScanned === null ? "" : round(c.rowsScanned, 3),
      c.rowsScannedMean === null ? "" : round(c.rowsScannedMean, 3),
      c.bytesTransferred === null ? "" : round(c.bytesTransferred, 3),
      c.bytesTransferredMean === null ? "" : round(c.bytesTransferredMean, 3),
      c.rowsScannedRatioVsNoPushdown === null
        ? ""
        : round(c.rowsScannedRatioVsNoPushdown, 6),
      c.pushdownReductionVsNoPushdown === null
        ? ""
        : round(c.pushdownReductionVsNoPushdown, 6),
      c.bytesReductionVsNoPushdown === null ? "" : round(c.bytesReductionVsNoPushdown, 6),
      c.speedupVsNoPushdown === null ? "" : round(c.speedupVsNoPushdown, 6),
      c.speedupVsNestedLoop === null ? "" : round(c.speedupVsNestedLoop, 6),
      c.peakRssMb === null ? "" : round(c.peakRssMb, 3),
      c.stalenessMs?.p50 ?? null,
      c.stalenessMs?.p95 ?? null,
      c.recoveryMs?.p50 ?? null,
      c.recoveryMs?.p95 ?? null,
      c.probeOkRate === null ? "" : round(c.probeOkRate, 6),
      c.compensationRate === null ? "" : round(c.compensationRate, 6),
      c.retryOkRate === null ? "" : round(c.retryOkRate, 6),
      c.duplicateFreeRate === null ? "" : round(c.duplicateFreeRate, 6),
      c.idempotencyOkRate === null ? "" : round(c.idempotencyOkRate, 6),
      c.errorCount,
    ];
    rows.push(row.map(csvEscape).join(","));
  }
  return `${rows.join("\n")}\n`;
}

function fmt(n: number | null, digits = 3): string {
  if (n === null || !Number.isFinite(n)) return "—";
  return n.toFixed(digits);
}

function fmtP(p: number | null): string {
  if (p === null || !Number.isFinite(p)) return "—";
  if (p < 0.0001) return p.toExponential(2);
  return p.toFixed(4);
}

function fmtRate(n: number | null): string {
  return n === null ? "—" : n.toFixed(3);
}

function fmtBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "—";
  if (Math.abs(bytes) >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (Math.abs(bytes) >= 1024) return `${(bytes / 1024).toFixed(2)} KiB`;
  return `${bytes.toFixed(0)} B`;
}

/** Markdown summary ready to paste into Bab IV. */
export function toMarkdown(payload: SummaryPayload): string {
  const { cells, tests, meta } = payload;
  const line = (s: string): string => `${s}\n`;
  const read = cells.filter((c) => c.kind === "read");
  const write = cells.filter((c) => c.kind === "write");
  let md = "";
  md += line(`# Ringkasan Hasil Benchmark — \`${payload.runId}\``);
  md += line("");
  md += line(`- Dibuat: ${payload.generatedAt}`);
  md += line(`- Input: \`${meta.input}\``);
  md += line(
    `- Filter: SF=${meta.filters.sf.join(",") || "—"} · network=${
      meta.filters.network.join(",") || "—"
    } · cache=${meta.filters.cacheMode.join(",") || "—"}`,
  );
  md += line(
    `- Baris: total=${meta.recordsTotal} · dipakai=${meta.recordsUsed} · warm-up dikecualikan=${meta.warmupExcluded} · correctness_fail=${meta.correctnessFailRows} · parse_error=${meta.parseErrors}`,
  );
  md += line("");
  md += line(
    "_Warm-up dan baris dengan `correctnessOk !== true` tidak diikutkan dalam statistik; keduanya dilaporkan terpisah._",
  );
  md += line("");

  // 1. Latency comparison per read scenario.
  md += line("## 1. Perbandingan strategi per skenario (read)");
  md += line("");
  md += line(
    "| Skenario | Strategi | n | p50 (ms) | p95 (ms) | Mean ± SD (ms) | CI95 (ms) | Correctness |",
  );
  md += line("|---|---|---:|---:|---:|---:|---|---|");
  for (const c of read) {
    const meanSd =
      c.mean === null
        ? "—"
        : `${fmt(c.mean, 3)} ± ${c.stddev === null ? "—" : fmt(c.stddev, 3)}`;
    const ci = c.ci95 === null ? "—" : `[${fmt(c.ci95[0], 3)}, ${fmt(c.ci95[1], 3)}]`;
    const ok = c.correctnessOk ? "✅" : `❌ (${c.correctnessFail} fail)`;
    md += line(
      `| ${c.scenario} | ${c.strategy} | ${c.n} | ${fmt(c.p50)} | ${fmt(c.p95)} | ${meanSd} | ${ci} | ${ok} |`,
    );
  }
  if (read.length === 0) md += line("| — | — | 0 | — | — | — | — | — |");
  md += line("");

  // 2. Pushdown / transfer / memory.
  const baseLabel = meta.baseline;
  md += line(`## 2. Pushdown, transfer data, dan memori (read; baseline = \`${baseLabel}\`)`);
  md += line("");
  md += line(
    `| Skenario | Strategi | Rows scanned (Σ) | Rows/iter (mean) | Bytes transfer (Σ) | Rasio rows vs ${baseLabel} | Reduksi rows | Reduksi bytes | Speedup p50 vs ${baseLabel} | Speedup vs nested_loop | Peak RSS (MB) |`,
  );
  md += line("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const c of read) {
    md += line(
      `| ${c.scenario} | ${c.strategy} | ${c.rowsScanned === null ? "—" : c.rowsScanned.toFixed(0)} | ${fmt(c.rowsScannedMean, 2)} | ${fmtBytes(c.bytesTransferred)} | ${c.rowsScannedRatioVsNoPushdown === null ? "—" : c.rowsScannedRatioVsNoPushdown.toFixed(3)} | ${c.pushdownReductionVsNoPushdown === null ? "—" : `${(c.pushdownReductionVsNoPushdown * 100).toFixed(1)}%`} | ${c.bytesReductionVsNoPushdown === null ? "—" : `${(c.bytesReductionVsNoPushdown * 100).toFixed(1)}%`} | ${c.speedupVsNoPushdown === null ? "—" : `${c.speedupVsNoPushdown.toFixed(3)}×`} | ${c.speedupVsNestedLoop === null ? "—" : `${c.speedupVsNestedLoop.toFixed(3)}×`} | ${fmt(c.peakRssMb, 1)} |`,
    );
  }
  if (read.length === 0) md += line("| — | — | — | — | — | — | — | — | — | — | — |");
  md += line("");

  // 3. Hypothesis tests.
  md += line("## 3. Uji hipotesis non-parametrik (dua sisi, α = 0.05)");
  md += line("");
  md += line(
    "| Skenario | Perbandingan | Uji | Statistik | p-value | Effect size (rank-biserial) | Arah | Signifikan |",
  );
  md += line("|---|---|---|---:|---:|---:|---|---|");
  for (const t of tests) {
    let stat = "—";
    if (t.test === "mann_whitney_u") {
      stat = `U=${fmt(t.u ?? null, 1)} (z=${fmt(t.z ?? null, 3)}, n₁=${t.n1 ?? "—"}, n₂=${t.n2 ?? "—"})`;
    } else if (t.test === "kruskal_wallis_h") {
      stat = `H=${fmt(t.h ?? null, 3)} (df=${t.df ?? "—"})`;
    }
    const r =
      t.effectSizeRankBiserial === undefined || t.effectSizeRankBiserial === null
        ? "—"
        : fmt(t.effectSizeRankBiserial, 3);
    md += line(
      `| ${t.scenario} | ${t.pair} | ${t.test} | ${stat} | ${fmtP(t.p)} | ${r} | ${t.direction ?? "—"} | ${t.significant ? "✅ ya" : "tidak"} |`,
    );
  }
  if (tests.length === 0) md += line("| — | — | — | — | — | — | — | — |");
  md += line("");
  md += line(
    "_Keterangan: Mann-Whitney U dua sisi dengan koreksi tie + koreksi kontinuitas (normal approximation); Kruskal-Wallis H dengan koreksi tie dan p dari χ²(df=k−1). Effect size rank-biserial `r = 2U₁/(n₁n₂) − 1`; r negatif berarti `proposed` cenderung lebih cepat (latensi lebih kecil)._",
  );
  md += line("");

  // 4. Write scenarios (W1/W2).
  md += line("## 4. Skenario tulis W1/W2 (deskriptif)");
  md += line("");
  md += line(
    "| Skenario | n | p50 (ms) | p95 (ms) | Staleness p50 (ms) | Recovery p50 (ms) | Mutation status | Compensation rate | Retry OK rate | Probe OK rate |",
  );
  md += line("|---|---:|---:|---:|---:|---:|---|---:|---:|---:|");
  for (const c of write) {
    const statuses =
      c.mutationStatusCounts === null
        ? "—"
        : Object.entries(c.mutationStatusCounts)
            .map(([k, v]) => `${k}:${v}`)
            .join(" / ");
    md += line(
      `| ${c.scenario} | ${c.n} | ${fmt(c.p50)} | ${fmt(c.p95)} | ${fmt(c.stalenessMs?.p50 ?? null)} | ${fmt(c.recoveryMs?.p50 ?? null)} | ${statuses} | ${fmtRate(c.compensationRate)} | ${fmtRate(c.retryOkRate)} | ${fmtRate(c.probeOkRate)} |`,
    );
  }
  if (write.length === 0) md += line("| — | 0 | — | — | — | — | — | — | — | — |");
  md += line("");

  // 5. Correctness & integrity note.
  md += line("## 5. Catatan correctness & integritas data");
  md += line("");
  md += line(`- Total baris JSONL terbaca: **${meta.recordsTotal}**; dipakai dalam statistik: **${meta.recordsUsed}**.`);
  md += line(`- Warm-up dikecualikan: **${meta.warmupExcluded}** (bukan bagian statistik, sesuai kontrak §3.3).`);
  md += line(
    `- Rows dengan \`correctnessOk !== true\`: **${meta.correctnessFailRows}** — dikecualikan dari statistik dan dihitung sebagai \`correctness_fail\`.`,
  );
  md += line(`- Baris gagal parse: **${meta.parseErrors}**; baris tak dikenali: **${meta.unrecognizedRecords}**.`);
  const failCells = cells.filter((c) => c.correctnessFail > 0);
  if (failCells.length > 0) {
    md += line(
      `- Sel dengan correctness_fail: ${failCells
        .map((c) => `\`${c.cellId}\` (${c.correctnessFail})`)
        .join(", ")}.`,
    );
  } else {
    md += line("- Tidak ada sel dengan correctness_fail.");
  }
  if (meta.warnings.length > 0) {
    md += line("- Peringatan:");
    for (const w of meta.warnings) md += line(`  - ${w}`);
  }
  return md;
}

/** Concise console rendering (stdout smoke view). */
export function renderConsole(payload: SummaryPayload): string {
  const { cells, tests, meta } = payload;
  const lines: string[] = [];
  const bar = "─".repeat(112);
  lines.push(bar);
  lines.push(` summarize  run=${payload.runId}`);
  lines.push(
    ` records=${meta.recordsTotal} used=${meta.recordsUsed} warmup=${meta.warmupExcluded} correctness_fail=${meta.correctnessFailRows} parse_errors=${meta.parseErrors}`,
  );
  lines.push(bar);
  lines.push(
    `${"scenario".padEnd(9)}${"strategy".padEnd(13)}${"kind".padEnd(6)}${"n".padStart(4)}${"p50".padStart(9)}${"p95".padStart(9)}${"mean±sd".padStart(17)}${"ci95".padStart(21)}${"rowsΣ".padStart(10)}${"speedup".padStart(9)}  ok`,
  );
  for (const c of cells) {
    const meanSd =
      c.mean === null ? "—" : `${fmt(c.mean, 2)}±${c.stddev === null ? "—" : fmt(c.stddev, 2)}`;
    const ci = c.ci95 === null ? "—" : `[${fmt(c.ci95[0], 2)},${fmt(c.ci95[1], 2)}]`;
    lines.push(
      `${c.scenario.padEnd(9)}${c.strategy.padEnd(13)}${c.kind.padEnd(6)}${String(c.n).padStart(4)}${fmt(c.p50).padStart(9)}${fmt(c.p95).padStart(9)}${meanSd.padStart(17)}${ci.padStart(21)}${(c.rowsScanned === null ? "—" : c.rowsScanned.toFixed(0)).padStart(10)}${(c.speedupVsNoPushdown === null ? "—" : `${c.speedupVsNoPushdown.toFixed(2)}x`).padStart(9)}  ${c.correctnessOk ? "ok" : "FAIL"}`,
    );
  }
  if (tests.length > 0) {
    lines.push(bar);
    lines.push(" hypothesis tests (two-sided, α=0.05):");
    for (const t of tests) {
      if (t.test === "mann_whitney_u") {
        lines.push(
          ` ${t.scenario} ${t.pair.padEnd(26)} MWU U=${fmt(t.u ?? null, 1)} z=${fmt(t.z ?? null, 2)} p=${fmtP(t.p)} r=${fmt(t.effectSizeRankBiserial ?? null, 3)} ${t.significant ? "SIGNIFIKAN" : "tidak"}`,
        );
      } else {
        lines.push(
          ` ${t.scenario} ${t.pair.padEnd(26)} KW  H=${fmt(t.h ?? null, 2)} df=${t.df ?? "—"} p=${fmtP(t.p)} ${t.significant ? "SIGNIFIKAN" : "tidak"}`,
        );
      }
    }
  }
  lines.push(bar);
  return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* CLI                                                                */
/* ------------------------------------------------------------------ */

const HELP = `summarize.ts — Tahap C statistical summarizer

Usage:
  bun run scripts/harness/summarize.ts --input <raw.jsonl> --out <summary-dir> [--baseline no_pushdown]

Options:
  --input <path>       Path to results/<run_id>/raw.jsonl (required)
  --out <dir>          Output directory for summary.{json,csv,md} (required)
  --baseline <name>    Baseline strategy for speedup/pushdown ratios (default: no_pushdown)
  -h, --help           Show this help

Exit code: 0 on success (correctness_fail rows are reported, not fatal),
1 on fatal I/O/argument errors. Output files never contain NaN/Infinity.`;

/** Parse argv (without the leading bun/node + script entries). */
export function parseArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = { input: "", out: "", baseline: "no_pushdown", help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = (): string => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`Nilai untuk ${arg} tidak ada.`);
      i++;
      return v;
    };
    switch (arg) {
      case "--input":
      case "-i":
        opts.input = next();
        break;
      case "--out":
      case "-o":
        opts.out = next();
        break;
      case "--baseline":
        opts.baseline = next();
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        if (arg.startsWith("--")) throw new Error(`Argumen tidak dikenal: ${arg}`);
        break;
    }
  }
  return opts;
}

function assertNoNonFinite(text: string, label: string): void {
  if (/(?<![\w.])(?:NaN|Infinity|-Infinity)(?![\w])/.test(text)) {
    throw new Error(`Sanitasi gagal: ${label} masih mengandung NaN/Infinity.`);
  }
}

/** Build the full JSON payload (sanitized) from raw records. */
export function buildPayload(
  records: readonly NormalizedRecord[],
  options: { input: string; out: string; baseline?: string; alpha?: number; parseErrors?: number; blankLines?: number },
): SummaryPayload {
  const built = summarizeRecords(records, {
    baseline: options.baseline,
    alpha: options.alpha,
  });
  const cells = built.cells;
  const payload: SummaryPayload = {
    runId: built.runId,
    generatedAt: new Date().toISOString(),
    cells,
    tests: built.tests,
    meta: {
      schemaVersion: "1c-1",
      tool: "scripts/harness/summarize.ts",
      input: options.input,
      outDir: options.out,
      baseline: options.baseline ?? "no_pushdown",
      alpha: options.alpha ?? 0.05,
      recordsTotal: built.meta.recordsTotal,
      recordsUsed: built.meta.recordsUsed,
      warmupExcluded: built.meta.warmupExcluded,
      correctnessFailRows: built.meta.correctnessFailRows,
      parseErrors: options.parseErrors ?? 0,
      blankLines: options.blankLines ?? 0,
      unrecognizedRecords: built.meta.unrecognizedRecords,
      missingLatencyRows: built.meta.missingLatencyRows,
      cellsTotal: cells.length,
      readCells: cells.filter((c) => c.kind === "read").length,
      writeCells: cells.filter((c) => c.kind === "write").length,
      scenarios: built.meta.scenarios,
      strategies: built.meta.strategies,
      filters: built.meta.filters,
      methods: {
        descriptive: "p50/p95 quantile linear (R type 7), mean, sample stddev (ddof=1)",
        ci95: "Student t: mean ± t(0.975, n−1)·s/√n",
        mannWhitneyU: "two-sided, normal approx, tie + continuity corrected (scipy-compatible)",
        wilcoxon: "paired signed-rank, normal approx, tie + continuity corrected (zero_method=wilcox)",
        kruskalWallis: "tie-corrected H, chi-square survival df=k−1",
        effectSize: "rank-biserial r = 2U1/(n1n2) − 1",
        exclusion: "warmup=true and correctnessOk!==true excluded from statistics",
      },
      warnings: built.meta.warnings,
    },
  };
  return sanitizeDeep(payload) as unknown as SummaryPayload;
}

/** CLI entry point. Returns the process exit code. */
export function main(argv: readonly string[] = process.argv.slice(2)): number {
  let opts: CliOptions;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`[summarize] ${(err as Error).message}`);
    console.error(HELP);
    return 2;
  }
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  if (!opts.input) {
    console.error("[summarize] --input wajib diisi.");
    console.error(HELP);
    return 2;
  }
  const outDir = opts.out || resolve(dirname(opts.input), "summary");
  const inputPath = resolve(opts.input);
  if (!existsSync(inputPath)) {
    console.error(`[summarize] input tidak ditemukan: ${inputPath}`);
    return 1;
  }
  let parsed: ReturnType<typeof readRawJsonl>;
  try {
    parsed = readRawJsonl(inputPath);
  } catch (err) {
    console.error(`[summarize] gagal membaca ${inputPath}: ${(err as Error).message}`);
    return 1;
  }
  const payload = buildPayload(parsed.records, {
    input: inputPath,
    out: resolve(outDir),
    parseErrors: parsed.parseErrors,
    blankLines: parsed.blankLines,
  });
  const json = `${JSON.stringify(payload, null, 2)}\n`;
  const csv = toCsv(payload);
  const markdown = toMarkdown(payload);
  try {
    assertNoNonFinite(json, "summary.json");
    assertNoNonFinite(csv, "summary.csv");
    assertNoNonFinite(markdown, "summary.md");
  } catch (err) {
    console.error(`[summarize] ${(err as Error).message}`);
    return 1;
  }
  try {
    mkdirSync(resolve(outDir), { recursive: true });
    writeFileSync(resolve(outDir, "summary.json"), json, "utf8");
    writeFileSync(resolve(outDir, "summary.csv"), csv, "utf8");
    writeFileSync(resolve(outDir, "summary.md"), markdown, "utf8");
  } catch (err) {
    console.error(`[summarize] gagal menulis output ke ${resolve(outDir)}: ${(err as Error).message}`);
    return 1;
  }
  console.log(renderConsole(payload));
  console.log(
    `[summarize] wrote ${resolve(outDir, "summary.json")}, summary.csv, summary.md (runId=${payload.runId})`,
  );
  if (payload.meta.correctnessFailRows > 0) {
    console.log(
      `[summarize] CATATAN: ${payload.meta.correctnessFailRows} row correctness_fail — dilaporkan, bukan kegagalan proses.`,
    );
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
