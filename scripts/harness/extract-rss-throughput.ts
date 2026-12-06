// =============================================================================
// scripts/harness/extract-rss-throughput.ts — Ekstraksi Puncak RSS & Throughput
//
// Tugas (Tahap D, audit telemetry — READ-ONLY):
//   Membaca 6 run utama yang sudah ada di `results/` TANPA mengubah artefaknya,
//   mengekstrak:
//     1. Memori mediator: Peak RSS (MB) & Median RSS (MB) per sel/iterasi,
//        snapshot RSS awal (`meta.json`), dan puncak memori kontainer Docker
//        (`sampler.dockerMem`).
//     2. Throughput: QPS/hasil per detik dari iterasi terukur yang LULUS
//        correctness gate (single-VU sequential, formula 1000/latensi), plus
//        referensi silang laju iterasi aktual k6 (`results/<run>/k6/<cell>.json`).
//
// Output (ditulis, bukan artefak run):
//     results/rss_throughput_summary.json   — data terstruktur siap pakai
//     results/RSS_THROUGHPUT_SUMMARY.md     — tabel rapi untuk revisi Bab IV
//
// Aturan kejujuran:
//   - Tidak ada imputasi: sel timeout / tidak dieksekusi ditandai "timeout" /
//     "n/e" dan nilainya null.
//   - `heapMb` TIDAK terekam di artefak mana pun → dilaporkan absen, tidak dikarang.
//   - Throughput TIDAK tersimpan langsung di summary/raw → dihitung dari latensi
//     dan dinyatakan eksplisit sebagai single-VU sequential throughput.
//
// Jalankan: bun run scripts/harness/extract-rss-throughput.ts
// =============================================================================

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { READ_SCENARIOS, STRATEGIES, WRITE_SCENARIOS } from "./types.ts";

// ------------------------------------------------------------------ konstanta
const ROOT = resolve(import.meta.dir, "../..");
process.chdir(ROOT);

const RESULTS = "results";
const OUT_JSON = `${RESULTS}/rss_throughput_summary.json`;
const OUT_MD = `${RESULTS}/RSS_THROUGHPUT_SUMMARY.md`;
const WRITE_STRATEGY = "-";
const WRITE_CELL_IDS = WRITE_SCENARIOS.map((scenario) => `${scenario}__${WRITE_STRATEGY}`);
const READ_CELL_IDS = READ_SCENARIOS.flatMap((scenario) =>
  STRATEGIES.map((strategy) => `${scenario}__${strategy}`),
);
const CANONICAL_CELL_IDS = [...READ_CELL_IDS, ...WRITE_CELL_IDS];

interface RunSpec {
  id: string;
  sf: string;
  network: "localhost" | "netem";
  role: string;
}

/** 6 run utama yang diaudit (urut sesuai prompt; jangan tambah run invalid/arsip). */
const RUNS: readonly RunSpec[] = [
  {
    id: "run-20261130-205920-pilot-localhost-warm",
    sf: "0.01",
    network: "localhost",
    role: "scale-up SF0.01",
  },
  {
    id: "run-20261130-210128-pilot-netem-warm",
    sf: "0.01",
    network: "netem",
    role: "pembanding jaringan SF0.01",
  },
  {
    id: "run-20261130-204704-pilot-localhost-warm",
    sf: "0.1",
    network: "localhost",
    role: "scale-up SF0.1",
  },
  {
    id: "run-20261130-203455-pilot-netem-warm",
    sf: "0.1",
    network: "netem",
    role: "pembanding jaringan SF0.1",
  },
  {
    id: "run-20261201-023634-pilot-localhost-warm",
    sf: "0.5",
    network: "localhost",
    role: "scale-up SF0.5",
  },
  {
    id: "run-20261201-044105-pilot-localhost-warm",
    sf: "1",
    network: "localhost",
    role: "scale-up SF1 (15/22 sel; 7 sel heavy tidak dieksekusi guard RAM)",
  },
];

/** Run localhost untuk kurva scale-up (urutan SF). */
const LOCALHOST_SCALE_RUNS: readonly RunSpec[] = RUNS.filter((run) => run.network === "localhost");

/** Run SF0.1 untuk tabel A (localhost vs netem). */
const SF01_LOCALHOST = RUNS.find((run) => run.sf === "0.1" && run.network === "localhost")!;
const SF01_NETEM = RUNS.find((run) => run.sf === "0.1" && run.network === "netem")!;

// ------------------------------------------------------------------ helper JSON
type JsonObject = Record<string, unknown>;

function rec(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function readJson(path: string): JsonObject | null {
  if (!existsSync(path)) return null;
  try {
    return rec(JSON.parse(readFileSync(path, "utf8")) as unknown);
  } catch {
    return null;
  }
}

function asNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStr(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// ------------------------------------------------------------------ statistik
function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const lo = sorted[mid - 1];
  const hi = sorted[mid];
  if (lo === undefined || hi === undefined) return null;
  return (lo + hi) / 2;
}

function maxOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let out = values[0];
  if (out === undefined) return null;
  for (const value of values) if (value > out) out = value;
  return out;
}

function meanOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function percentileOf(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? null;
}

// ------------------------------------------------------------------ memori docker
interface MemUsage {
  usedMiB: number;
  limitMiB: number | null;
}

function toMiB(value: number, unit: string): number {
  switch (unit.toLowerCase()) {
    case "gib":
      return value * 1024;
    case "mib":
      return value;
    case "kib":
      return value / 1024;
    default:
      return value / (1024 * 1024);
  }
}

/** Parse string `docker stats` mis. "1.592GiB / 2GiB" → {usedMiB, limitMiB}. */
function parseMemSpec(spec: string): MemUsage | null {
  const match = /^\s*([\d.]+)\s*(GiB|MiB|KiB|B)\s*(?:\/\s*([\d.]+)\s*(GiB|MiB|KiB|B))?\s*$/i.exec(
    spec,
  );
  if (!match) return null;
  const used = Number.parseFloat(match[1] ?? "");
  const usedUnit = match[2] ?? "";
  const limit = match[3] === undefined ? null : Number.parseFloat(match[3]);
  const limitUnit = match[4] ?? usedUnit;
  if (!Number.isFinite(used) || !(usedUnit.length > 0)) return null;
  return {
    usedMiB: round(toMiB(used, usedUnit), 2),
    limitMiB: limit !== null && Number.isFinite(limit) ? round(toMiB(limit, limitUnit), 2) : null,
  };
}

// ------------------------------------------------------------------ tipe artefak
interface RawRecordLite {
  cellId: string;
  kind: string;
  warmup: boolean;
  latencyMs: number | null;
  httpStatus: number | null;
  correctnessOk: boolean;
  error: string | null;
  metricsRssMb: number | null;
  samplerPeakRssMb: number | null;
  dockerMem: Record<string, string>;
}

interface SummaryCellLite {
  cellId: string;
  scenario: string;
  strategy: string;
  kind: string;
  n: number;
  correctnessOk: boolean;
  p50: number | null;
  p95: number | null;
  mean: number | null;
  peakRssMb: number | null;
}

interface K6CellLite {
  iterationRate: number | null;
  iterationCount: number | null;
  measuredCount: number | null;
  measuredRate: number | null;
}

type CellStatus = "ok" | "timeout" | "not_executed";

interface CellResult {
  cellId: string;
  scenario: string;
  strategy: string;
  kind: string;
  status: CellStatus;
  n: number;
  latencyMeanMs: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  qpsMean: number | null;
  qpsP50: number | null;
  qpsK6: number | null;
  rssPeakMb: number | null;
  rssMedianMb: number | null;
  rssP95Mb: number | null;
  rssSamples: number;
  samplerPeakRssMb: number | null;
  containers: Record<string, MemUsage>;
  failureNote: string | null;
  note: string | null;
}

interface RunResult {
  id: string;
  sf: string;
  network: string;
  role: string;
  mode: string | null;
  cacheMode: string | null;
  warmup: number | null;
  iters: number | null;
  seed: number | null;
  createdAt: string | null;
  initialRssMb: number | null;
  plannedCells: number;
  summaryCells: number;
  recordsTotal: number;
  recordsUsed: number | null;
  correctnessFailRows: number | null;
  /** Puncak RSS proses mediator dalam satu run (max metrics.rssMb iterasi valid). */
  runRssPeakMb: number | null;
  /** Sel tempat puncak RSS run terjadi. */
  runRssPeakCellId: string | null;
  cells: Record<string, CellResult>;
}

function loadK6Cell(runId: string, cellId: string): K6CellLite {
  const doc = readJson(`${RESULTS}/${runId}/k6/${cellId}.json`);
  const metrics = rec(doc?.["metrics"]);
  const iterations = rec(metrics?.["iterations"]);
  const measured = rec(metrics?.["dv_measured_iters"]);
  return {
    iterationRate: asNum(iterations?.["rate"]),
    iterationCount: asNum(iterations?.["count"]),
    measuredCount: asNum(measured?.["count"]),
    measuredRate: asNum(measured?.["rate"]),
  };
}

function describeFailure(records: readonly RawRecordLite[]): string {
  const statuses = [...new Set(records.map((r) => (r.httpStatus === null ? "?" : String(r.httpStatus))))];
  const errors = [...new Set(records.map((r) => r.error).filter((e): e is string => e !== null))];
  const latencies = records
    .map((r) => r.latencyMs)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const med = medianOf(latencies);
  const parts: string[] = [
    `gagal ${records.length} iterasi`,
    `HTTP ${statuses.join("/")}`,
    errors.length > 0 ? `error=${errors.slice(0, 2).join(" | ")}` : "",
    med !== null ? `median latency ${round(med, 1)} ms` : "",
  ].filter((part) => part.length > 0);
  return parts.join("; ");
}

function loadRun(spec: RunSpec): RunResult {
  const base = `${RESULTS}/${spec.id}`;
  const meta = readJson(`${base}/meta.json`);
  const summary = readJson(`${base}/summary/summary.json`);
  if (meta === null) throw new Error(`[extract] meta.json tidak terbaca: ${base}/meta.json`);
  if (summary === null) throw new Error(`[extract] summary.json tidak terbaca: ${base}/summary/summary.json`);

  const mediator = rec(meta["mediator"]);
  const health = rec(mediator?.["healthSnapshot"]);
  const matrix = Array.isArray(meta["matrix"]) ? (meta["matrix"] as unknown[]) : [];
  const plannedIds = new Set<string>();
  for (const entry of matrix) {
    const cellId = asStr(rec(entry)?.["id"]);
    if (cellId !== null) plannedIds.add(cellId);
  }

  const summaryCellsRaw = Array.isArray(summary["cells"]) ? (summary["cells"] as unknown[]) : [];
  const summaryCells: Record<string, SummaryCellLite> = {};
  for (const entry of summaryCellsRaw) {
    const obj = rec(entry);
    const cellId = asStr(obj?.["cellId"]);
    if (obj === null || cellId === null) continue;
    summaryCells[cellId] = {
      cellId,
      scenario: asStr(obj["scenario"]) ?? "?",
      strategy: asStr(obj["strategy"]) ?? "?",
      kind: asStr(obj["kind"]) ?? "?",
      n: asNum(obj["n"]) ?? 0,
      correctnessOk: obj["correctnessOk"] === true,
      p50: asNum(obj["p50"]),
      p95: asNum(obj["p95"]),
      mean: asNum(obj["mean"]),
      peakRssMb: asNum(obj["peakRssMb"]),
    };
  }

  const rawPath = `${base}/raw.jsonl`;
  if (!existsSync(rawPath)) throw new Error(`[extract] raw.jsonl tidak ada: ${rawPath}`);
  const rawByCell: Record<string, RawRecordLite[]> = {};
  let recordsTotal = 0;
  for (const line of readFileSync(rawPath, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    const obj = rec(parsed);
    if (obj === null) continue;
    const cell = rec(obj["cell"]);
    const cellId = asStr(cell?.["id"]);
    if (cellId === null) continue;
    recordsTotal += 1;
    const metrics = rec(obj["metrics"]);
    const sampler = rec(obj["sampler"]);
    const dockerMemRaw = rec(sampler?.["dockerMem"]);
    const dockerMem: Record<string, string> = {};
    if (dockerMemRaw !== null) {
      for (const [key, value] of Object.entries(dockerMemRaw)) {
        if (typeof value === "string") dockerMem[key] = value;
      }
    }
    const record: RawRecordLite = {
      cellId,
      kind: asStr(obj["kind"]) ?? "?",
      warmup: obj["warmup"] === true,
      latencyMs: asNum(obj["latencyMs"]),
      httpStatus: asNum(obj["httpStatus"]),
      correctnessOk: obj["correctnessOk"] === true,
      error: asStr(obj["error"]),
      metricsRssMb: asNum(metrics?.["rssMb"]),
      samplerPeakRssMb: asNum(sampler?.["peakRssMb"]),
      dockerMem,
    };
    const bucket = rawByCell[cellId] ?? [];
    bucket.push(record);
    rawByCell[cellId] = bucket;
  }

  const cells: Record<string, CellResult> = {};
  for (const cellId of CANONICAL_CELL_IDS) {
    const [scenario = "?", strategy = "?"] = cellId.split("__");
    const kind = WRITE_SCENARIOS.some((w) => w === scenario) ? "write" : "read";
    const sumCell = summaryCells[cellId];
    const records = (rawByCell[cellId] ?? []).filter((record) => !record.warmup);
    const validRecords = records.filter((record) => record.correctnessOk);

    let status: CellStatus;
    let failureNote: string | null = null;
    if (sumCell !== undefined && sumCell.n > 0 && sumCell.correctnessOk) {
      status = "ok";
    } else if (records.length > 0) {
      status = "timeout";
      failureNote = describeFailure(records);
    } else {
      status = "not_executed";
      failureNote = plannedIds.has(cellId)
        ? "sel direncanakan tetapi tidak ada record terukur di raw.jsonl"
        : "tidak dieksekusi oleh guard RAM (sel tidak ada di meta.matrix maupun summary)";
    }

    let latencyMeanMs: number | null = null;
    let latencyP50Ms: number | null = null;
    let latencyP95Ms: number | null = null;
    let qpsMean: number | null = null;
    let qpsP50: number | null = null;
    let qpsK6: number | null = null;
    let note: string | null = null;

    if (status === "ok" && sumCell !== undefined) {
      latencyMeanMs = sumCell.mean;
      latencyP50Ms = sumCell.p50;
      latencyP95Ms = sumCell.p95;
      if (latencyMeanMs !== null && latencyMeanMs > 0) qpsMean = round(1000 / latencyMeanMs, 3);
      if (latencyP50Ms !== null && latencyP50Ms > 0) qpsP50 = round(1000 / latencyP50Ms, 3);
      if (latencyP50Ms === 0) {
        note = "p50 = 0 ms (resolusi latensi 1 ms) → QPS-p50 tak terdefinisi; pakai QPS-mean";
      }
      qpsK6 = loadK6Cell(spec.id, cellId).iterationRate;
    }

    const rssValues = validRecords
      .map((record) => record.metricsRssMb)
      .filter((value): value is number => value !== null && Number.isFinite(value));
    const samplerPeaks = records
      .map((record) => record.samplerPeakRssMb)
      .filter((value): value is number => value !== null && Number.isFinite(value));
    const rssAvailable = rssValues.length > 0;
    const rssPeakMb = rssAvailable ? round(maxOf(rssValues) ?? 0, 2) : null;
    const rssMedianMb = rssAvailable ? round(medianOf(rssValues) ?? 0, 2) : null;
    const rssP95Mb = rssAvailable ? round(percentileOf(rssValues, 95) ?? 0, 2) : null;
    const samplerPeakRssMb = samplerPeaks.length > 0 ? round(maxOf(samplerPeaks) ?? 0, 2) : null;

    // Snapshot docker memori kontainer (satu snapshot per sel; ambil yang pertama non-kosong).
    const containers: Record<string, MemUsage> = {};
    const dockerSource = records.find((record) => Object.keys(record.dockerMem).length > 0);
    if (dockerSource !== undefined) {
      for (const [container, specText] of Object.entries(dockerSource.dockerMem)) {
        const parsed = parseMemSpec(specText);
        if (parsed !== null) containers[container] = parsed;
      }
    }

    cells[cellId] = {
      cellId,
      scenario,
      strategy,
      kind,
      status,
      n: status === "ok" ? (sumCell?.n ?? validRecords.length) : 0,
      latencyMeanMs,
      latencyP50Ms,
      latencyP95Ms,
      qpsMean,
      qpsP50,
      qpsK6,
      rssPeakMb,
      rssMedianMb,
      rssP95Mb,
      rssSamples: rssValues.length,
      samplerPeakRssMb,
      containers,
      failureNote,
      note,
    };
  }

  let runRssPeakMb: number | null = null;
  let runRssPeakCellId: string | null = null;
  for (const cellId of CANONICAL_CELL_IDS) {
    const cell = cells[cellId];
    if (cell === undefined || cell.rssPeakMb === null) continue;
    if (runRssPeakMb === null || cell.rssPeakMb > runRssPeakMb) {
      runRssPeakMb = cell.rssPeakMb;
      runRssPeakCellId = cellId;
    }
  }

  const summaryMeta = rec(summary["meta"]);
  return {
    id: spec.id,
    sf: spec.sf,
    network: spec.network,
    role: spec.role,
    mode: asStr(meta["mode"]),
    cacheMode: asStr(meta["cacheMode"]),
    warmup: asNum(meta["warmup"]),
    iters: asNum(meta["iters"]),
    seed: asNum(meta["seed"]),
    createdAt: asStr(meta["createdAt"]),
    initialRssMb: asNum(health?.["rssMb"]),
    plannedCells: plannedIds.size,
    summaryCells: summaryCellsRaw.length,
    recordsTotal,
    recordsUsed: asNum(summaryMeta?.["recordsUsed"]),
    correctnessFailRows: asNum(summaryMeta?.["correctnessFailRows"]),
    runRssPeakMb,
    runRssPeakCellId,
    cells,
  };
}

// ------------------------------------------------------------------ format MD
const dash = "—";

function fmtQps(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return dash;
  if (value >= 1000) return value.toFixed(0);
  if (value >= 100) return value.toFixed(1);
  if (value >= 10) return value.toFixed(2);
  return value.toFixed(3);
}

function fmtMb(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return dash;
  return value >= 100 ? value.toFixed(0) : value.toFixed(1);
}

function fmtMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return dash;
  return value >= 100 ? value.toFixed(0) : value.toFixed(2);
}

function statusText(cell: CellResult): string {
  if (cell.status === "timeout") return "timeout";
  if (cell.status === "not_executed") return "n/e";
  return "";
}

/** Isi sel tabel scale-up: "qps-mean (qps-p50)" atau penanda status. */
function scaleCellText(cell: CellResult): string {
  if (cell.status !== "ok") return statusText(cell);
  return `${fmtQps(cell.qpsMean)} (${fmtQps(cell.qpsP50)})`;
}

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const lines: string[] = [];
  lines.push(`| ${headers.join(" | ")} |`);
  lines.push(`|${headers.map(() => "---").join("|")}|`);
  for (const row of rows) lines.push(`| ${row.join(" | ")} |`);
  return lines.join("\n");
}

// ------------------------------------------------------------------ eksekusi
const runs: RunResult[] = RUNS.map((spec) => loadRun(spec));
const runsById: Record<string, RunResult> = {};
for (const run of runs) runsById[run.id] = run;

// ---- validasi silang: mean latensi summary vs hitung ulang dari raw
interface MeanCrossCheck {
  run: string;
  cellId: string;
  summaryMean: number;
  rawMean: number;
  absDiff: number;
}
const crossChecks: MeanCrossCheck[] = [];

// Hitung ulang mean dari raw secara eksplisit (tanpa mengandalkan summary).
for (const run of runs) {
  const rawPath = `${RESULTS}/${run.id}/raw.jsonl`;
  const rawMeanByCell: Record<string, number[]> = {};
  for (const line of readFileSync(rawPath, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    const obj = rec(parsed);
    if (obj === null || obj["warmup"] === true || obj["correctnessOk"] !== true) continue;
    const cell = rec(obj["cell"]);
    const cellId = asStr(cell?.["id"]);
    const latency = asNum(obj["latencyMs"]);
    if (cellId === null || latency === null) continue;
    const bucket = rawMeanByCell[cellId] ?? [];
    bucket.push(latency);
    rawMeanByCell[cellId] = bucket;
  }
  for (const cellId of CANONICAL_CELL_IDS) {
    const cell = run.cells[cellId];
    if (cell === undefined || cell.status !== "ok" || cell.latencyMeanMs === null) continue;
    const rawMean = meanOf(rawMeanByCell[cellId] ?? []);
    if (rawMean === null) continue;
    crossChecks.push({
      run: run.id,
      cellId,
      summaryMean: round(cell.latencyMeanMs, 4),
      rawMean: round(rawMean, 4),
      absDiff: round(Math.abs(cell.latencyMeanMs - rawMean), 4),
    });
  }
}
const maxMeanDiff = maxOf(crossChecks.map((check) => check.absDiff)) ?? 0;

// ---- table A: SF0.1 localhost vs netem
const sf01Local = runsById[SF01_LOCALHOST.id]!;
const sf01Netem = runsById[SF01_NETEM.id]!;
const tableARows: string[][] = [];
for (const cellId of CANONICAL_CELL_IDS) {
  const local = sf01Local.cells[cellId]!;
  const netem = sf01Netem.cells[cellId]!;
  const ratio =
    local.qpsMean !== null && netem.qpsMean !== null && local.qpsMean > 0
      ? `${(netem.qpsMean / local.qpsMean).toFixed(2)}×`
      : dash;
  tableARows.push([
    local.scenario.toUpperCase(),
    local.strategy,
    fmtQps(local.qpsMean),
    fmtQps(local.qpsP50),
    fmtQps(local.qpsK6),
    fmtQps(netem.qpsMean) === dash ? statusText(netem) || dash : fmtQps(netem.qpsMean),
    fmtQps(netem.qpsP50) === dash ? statusText(netem) || dash : fmtQps(netem.qpsP50),
    fmtQps(netem.qpsK6) === dash ? statusText(netem) || dash : fmtQps(netem.qpsK6),
    ratio,
  ]);
}

// ---- table B: scale-up throughput (localhost)
const tableBRows: string[][] = [];
for (const cellId of CANONICAL_CELL_IDS) {
  const first = runsById[LOCALHOST_SCALE_RUNS[0]!.id]!.cells[cellId]!;
  const row: string[] = [first.scenario.toUpperCase(), first.strategy];
  for (const runSpec of LOCALHOST_SCALE_RUNS) {
    const run = runsById[runSpec.id]!;
    row.push(scaleCellText(run.cells[cellId]!));
  }
  tableBRows.push(row);
}

// ---- table C: peak/median RSS per sel (localhost)
const tableCRows: string[][] = [];
for (const cellId of CANONICAL_CELL_IDS) {
  const first = runsById[LOCALHOST_SCALE_RUNS[0]!.id]!.cells[cellId]!;
  const row: string[] = [first.scenario.toUpperCase(), first.strategy];
  for (const runSpec of LOCALHOST_SCALE_RUNS) {
    const cell = runsById[runSpec.id]!.cells[cellId]!;
    if (cell.status !== "ok" || cell.rssPeakMb === null) {
      row.push(statusText(cell) || dash);
    } else {
      row.push(`${fmtMb(cell.rssPeakMb)} / ${fmtMb(cell.rssMedianMb)}`);
    }
  }
  tableCRows.push(row);
}

// ---- table D: puncak memori kontainer docker
interface ContainerPeak {
  run: RunResult;
  peak: Record<string, MemUsage>;
}
const containerPeaks: ContainerPeak[] = runs.map((run) => {
  const peak: Record<string, MemUsage> = {};
  for (const cellId of CANONICAL_CELL_IDS) {
    const cell = run.cells[cellId];
    if (cell === undefined) continue;
    for (const [container, usage] of Object.entries(cell.containers)) {
      const current = peak[container];
      if (current === undefined || usage.usedMiB > current.usedMiB) peak[container] = usage;
    }
  }
  return { run, peak };
});
const containerNames = [
  ...new Set(containerPeaks.flatMap((entry) => Object.keys(entry.peak))),
].sort();
const tableDRows: string[][] = containerPeaks.map(({ run, peak }) => [
  `\`${run.id}\``,
  run.sf,
  run.network,
  ...containerNames.map((container) => {
    const usage = peak[container];
    if (usage === undefined) return dash;
    const limitText = usage.limitMiB === null ? "?" : fmtMb(usage.limitMiB);
    return `${fmtMb(usage.usedMiB)} / ${limitText}`;
  }),
]);

// ---- agregat status
const allCells = runs.flatMap((run) => CANONICAL_CELL_IDS.map((cellId) => run.cells[cellId]!));
const okCells = allCells.filter((cell) => cell.status === "ok");
const timeoutCells = allCells.filter((cell) => cell.status === "timeout");
const notExecutedCells = allCells.filter((cell) => cell.status === "not_executed");
const rssCells = okCells.filter((cell) => cell.rssPeakMb !== null);
const maxRssCell = rssCells.reduce<CellResult | null>((best, cell) => {
  if (cell.rssPeakMb === null) return best;
  if (best === null || best.rssPeakMb === null || cell.rssPeakMb > best.rssPeakMb) return cell;
  return best;
}, null);
const maxRssRun = (() => {
  if (maxRssCell === null) return null;
  return runs.find((run) => CANONICAL_CELL_IDS.some((cellId) => run.cells[cellId] === maxRssCell)) ?? null;
})();

// ------------------------------------------------------------------ output JSON
interface JsonCell {
  cellId: string;
  scenario: string;
  strategy: string;
  kind: string;
  status: CellStatus;
  n: number;
  latencyMeanMs: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  throughputQpsMean: number | null;
  throughputQpsP50: number | null;
  k6IterationsPerSec: number | null;
  rssPeakMb: number | null;
  rssMedianMb: number | null;
  rssP95Mb: number | null;
  rssSamples: number;
  samplerPeakRssMb: number | null;
  containers: Record<string, MemUsage>;
  failureNote: string | null;
  note: string | null;
}

function jsonCell(cell: CellResult): JsonCell {
  return {
    cellId: cell.cellId,
    scenario: cell.scenario,
    strategy: cell.strategy,
    kind: cell.kind,
    status: cell.status,
    n: cell.n,
    latencyMeanMs: finiteOrNull(cell.latencyMeanMs),
    latencyP50Ms: finiteOrNull(cell.latencyP50Ms),
    latencyP95Ms: finiteOrNull(cell.latencyP95Ms),
    throughputQpsMean: finiteOrNull(cell.qpsMean),
    throughputQpsP50: finiteOrNull(cell.qpsP50),
    k6IterationsPerSec: finiteOrNull(cell.qpsK6),
    rssPeakMb: finiteOrNull(cell.rssPeakMb),
    rssMedianMb: finiteOrNull(cell.rssMedianMb),
    rssP95Mb: finiteOrNull(cell.rssP95Mb),
    rssSamples: cell.rssSamples,
    samplerPeakRssMb: finiteOrNull(cell.samplerPeakRssMb),
    containers: cell.containers,
    failureNote: cell.failureNote,
    note: cell.note,
  };
}

const jsonDoc = {
  schemaVersion: "rss-throughput-extract-1",
  generatedAt: new Date().toISOString(),
  generator: "scripts/harness/extract-rss-throughput.ts",
  scope: {
    description: "6 run utama (4 pilot n=20 SF0.01/0.1 localhost+netem; SF0.5 & SF1 localhost n=10).",
    runs: RUNS.map((run) => ({ ...run })),
  },
  availability: {
    rssPerIteration: {
      present: true,
      source: "results/<run>/raw.jsonl → metrics.rssMb (per iterasi)",
      derivation:
        "process.memoryUsage().rss mediator (MB) yang dilaporkan di respons query/benchmark pada saat respons dibangun.",
      note: "Proksi RSS per iterasi (bukan sampler kontinu); heap tidak termasuk.",
    },
    rssSamplerPerCell: {
      present: true,
      source: "results/<run>/raw.jsonl → sampler.peakRssMb (diulang tiap record sel)",
      note: "Snapshot sebelum/sesudah sel; poll sampler default = 0 (nonaktif) sehingga angka ini UNDERCOUNT dibanding peak per-request metrics.rssMb.",
    },
    rssInitialSnapshot: {
      present: true,
      source: "results/<run>/meta.json → mediator.healthSnapshot.rssMb",
      note: "Snapshot health mediator saat run dimulai.",
    },
    dockerContainerMemory: {
      present: true,
      source: "results/<run>/raw.jsonl → sampler.dockerMem (4 kontainer, format 'x / limit')",
      note: "Satu snapshot per sel (akhir sel), diparse menjadi MiB.",
    },
    heapMb: {
      present: false,
      source: null,
      note: "Tidak ada field heapMb/heapUsed/heapTotal di raw.jsonl, summary.json, maupun meta.json. Tidak dikarang.",
    },
    throughputRecordedInSummaryOrRaw: {
      present: false,
      source: null,
      note: "summary.json hanya menyimpan n/p50/p95/mean/stddev; raw.jsonl hanya latencyMs per iterasi. Tidak ada field req/s atau durationMs per record.",
    },
    k6ActualIterationRate: {
      present: true,
      source: "results/<run>/k6/<cell>.json → metrics.iterations.rate",
      note: "Laju iterasi wall-clock k6 (termasuk warmup + overhead skrip k6), BUKAN throughput iterasi terukur saja; dipakai hanya sebagai referensi silang.",
    },
  },
  formulas: {
    throughputQpsMean: "1000 / meanLatencyMs (iterasi terukur yang lulus correctness gate) — single-VU sequential throughput.",
    throughputQpsP50: "1000 / p50LatencyMs — single-VU sequential throughput pada median.",
    k6IterationsPerSec: "metrics.iterations.rate dari k6 summary-export — wall-clock (termasuk warmup + overhead).",
    rssPeakMb: "max(metrics.rssMb pada iterasi valid) per sel.",
    rssMedianMb: "median(metrics.rssMb pada iterasi valid) per sel.",
    rssP95Mb: "persentil-95(metrics.rssMb pada iterasi valid) per sel.",
    notImputed: "Sel timeout/not-executed bernilai null dan ditandai timeout/n/e pada laporan.",
  },
  validation: {
    cellsEvaluated: allCells.length,
    cellsOk: okCells.length,
    cellsTimeout: timeoutCells.length,
    cellsNotExecuted: notExecutedCells.length,
    cellsWithRssSamples: rssCells.length,
    maxMeanLatencyDiffSummaryVsRaw: round(maxMeanDiff, 4),
    maxMeanLatencyDiffTolerance: 0.01,
    meanLatencyConsistent: maxMeanDiff <= 0.01,
    maxRssCell:
      maxRssCell === null
        ? null
        : {
            runId: maxRssRun?.id ?? null,
            cellId: maxRssCell.cellId,
            peakMb: maxRssCell.rssPeakMb,
            medianMb: maxRssCell.rssMedianMb,
            nSamples: maxRssCell.rssSamples,
          },
  },
  notes: [
    "Throughput di laporan ini adalah single-VU sequential (vus=1, k6) — BUKAN throughput multi-VU/concurrent.",
    "Rumus throughput memakai iterasi yang lulus correctness gate saja; sel timeout/tidak dieksekusi tidak diimputasi.",
    "metrics.rssMb = RSS proses Bun saat respons mediator dibangun (proxy peak per iterasi); heapUsed/heapTotal tidak terekam.",
    "sampler.peakRssMb adalah snapshot sebelum/sesudah sel (poll sampler default nonaktif) sehingga undercount; jangan dipakai sebagai satu-satunya 'peak'.",
    "Laju k6 (iterations.rate) memasukkan warmup + overhead skrip, sehingga lebih rendah dari 1000/meanLatencyMs; keduanya dilaporkan terpisah.",
    "SF0.5: 3 sel baseline timeout (q2__native, q3__native, q3__nested_loop) → throughput/RSS sel tersebut null + tanda timeout.",
    "SF1: 7 sel heavy tidak dieksekusi (guard RAM DV_MAX_CELLS=15) → throughput/RSS null + tanda n/e.",
    "Q4 etl SF0.01: p50 = 0 ms (resolusi latensi 1 ms) → QPS-p50 tak terdefinisi, gunakan QPS-mean.",
    "RSS per sel volatil: metrics.rssMb adalah snapshot proses saat respons diukur, dipengaruhi GC/riwayat alokasi; bukan alokasi bersih per strategi. Gunakan run-level peak (runRssPeakMb) atau probe terkontrol untuk klaim memori.",
  ],
  runs: runs.map((run) => ({
    runId: run.id,
    role: run.role,
    sf: run.sf,
    network: run.network,
    mode: run.mode,
    cacheMode: run.cacheMode,
    warmup: run.warmup,
    iters: run.iters,
    seed: run.seed,
    createdAt: run.createdAt,
    initialRssMb: run.initialRssMb,
    plannedCells: run.plannedCells,
    summaryCells: run.summaryCells,
    recordsTotal: run.recordsTotal,
    recordsUsed: run.recordsUsed,
    correctnessFailRows: run.correctnessFailRows,
    runRssPeakMb: run.runRssPeakMb,
    runRssPeakCellId: run.runRssPeakCellId,
    cells: CANONICAL_CELL_IDS.map((cellId) => jsonCell(run.cells[cellId]!)),
  })),
  tableA_sf01_localhost_vs_netem: CANONICAL_CELL_IDS.map((cellId) => ({
    cellId,
    scenario: sf01Local.cells[cellId]!.scenario,
    strategy: sf01Local.cells[cellId]!.strategy,
    localhost: {
      qpsMean: sf01Local.cells[cellId]!.qpsMean,
      qpsP50: sf01Local.cells[cellId]!.qpsP50,
      k6IterationsPerSec: sf01Local.cells[cellId]!.qpsK6,
      rssPeakMb: sf01Local.cells[cellId]!.rssPeakMb,
    },
    netem: {
      qpsMean: sf01Netem.cells[cellId]!.qpsMean,
      qpsP50: sf01Netem.cells[cellId]!.qpsP50,
      k6IterationsPerSec: sf01Netem.cells[cellId]!.qpsK6,
      rssPeakMb: sf01Netem.cells[cellId]!.rssPeakMb,
    },
  })),
  tableB_scaleUpQps: CANONICAL_CELL_IDS.map((cellId) => ({
    cellId,
    scenario: runsById[LOCALHOST_SCALE_RUNS[0]!.id]!.cells[cellId]!.scenario,
    strategy: runsById[LOCALHOST_SCALE_RUNS[0]!.id]!.cells[cellId]!.strategy,
    bySf: Object.fromEntries(
      LOCALHOST_SCALE_RUNS.map((runSpec) => {
        const cell = runsById[runSpec.id]!.cells[cellId]!;
        return [
          runSpec.sf,
          {
            status: cell.status,
            qpsMean: cell.qpsMean,
            qpsP50: cell.qpsP50,
            rssPeakMb: cell.rssPeakMb,
            rssMedianMb: cell.rssMedianMb,
          },
        ];
      }),
    ),
  })),
  tableD_containerMemoryPeakMiB: containerPeaks.map(({ run, peak }) => ({
    runId: run.id,
    sf: run.sf,
    network: run.network,
    containers: Object.fromEntries(
      containerNames.map((container) => [container, peak[container] ?? null]),
    ),
  })),
  sanityChecks: {
    q1ProposedSf01LocalhostQpsMean:
      sf01Local.cells["q1__proposed"]?.qpsMean ?? null,
    q1ProposedSf01LocalhostExpectedRange: [900, 1400],
    q2ProposedSf01LocalhostQpsMean:
      sf01Local.cells["q2__proposed"]?.qpsMean ?? null,
    q2ProposedSf01LocalhostExpectedRange: [1.5, 1.9],
    q1ProposedSf01NetemQpsMean: sf01Netem.cells["q1__proposed"]?.qpsMean ?? null,
  },
};

const jsonText = JSON.stringify(jsonDoc, null, 2);

// ------------------------------------------------------------------ output MD
const L: string[] = [];
const push = (...lines: string[]): void => {
  L.push(...lines);
};

push(
  "# Ekstraksi Metrik Puncak RSS & Throughput — 6 Run Utama `dv-middleware`",
  "",
  `> **Snapshot ekstraksi:** ${new Date().toISOString()} · **Generator:** \`scripts/harness/extract-rss-throughput.ts\` (read-only, tanpa run ulang benchmark).`,
  `> **Cakupan:** 6 run utama — SF0.01 \`localhost\`/\`netem\` (n=20), SF0.1 \`localhost\`/\`netem\` (n=20), SF0.5 \`localhost\` (n=10), SF1 \`localhost\` (n=10).`,
  "",
  "---",
  "",
  "## 1. Status Ketersediaan Telemetry",
  "",
  "### 1.1 Field yang benar-benar tersimpan di `results/`",
  "",
  table(
    ["Field", "Tersedia?", "Sumber persis", "Catatan"],
    [
      [
        "RSS per iterasi (`metrics.rssMb`)",
        "✅ ya",
        "`raw.jsonl` → `metrics.rssMb`",
        "RSS proses Bun (`process.memoryUsage().rss`, MB) saat respons mediator dibangun (`currentRssMb()` di `src/mediator/service.ts`; `src/runtime/metrics.ts`), dibulatkan ke MB — proksi memori per iterasi; **bukan** heap.",
      ],
      [
        "RSS puncak per sel (`sampler.peakRssMb`)",
        "✅ ya",
        "`raw.jsonl` → `sampler.peakRssMb`",
        "Snapshot sebelum/sesudah sel; poll sampler default **nonaktif** → **undercount** (contoh Q3 `proposed` SF0.1: 488 MB vs 716–747 MB per-request).",
      ],
      [
        "Memori kontainer Docker",
        "✅ ya",
        "`raw.jsonl` → `sampler.dockerMem`",
        "4 kontainer (PG/MySQL/Mongo/Redis), snapshot akhir sel, format `x / limit`.",
      ],
      [
        "RSS awal mediator",
        "✅ ya",
        "`meta.json` → `mediator.healthSnapshot.rssMb`",
        "Snapshot health saat run dimulai.",
      ],
      ["Heap (`heapMb`/`heapUsed`)", "⛔ tidak", "—", "Tidak ada di `raw.jsonl`, `summary.json`, maupun `meta.json`. Tidak dikarang."],
      [
        "Durasi per record (`durationMs`)",
        "⛔ tidak",
        "—",
        "Tidak ada di `raw.jsonl`; hanya `latencyMs` per iterasi + `timestamp`.",
      ],
      [
        "Throughput req/s di summary/raw",
        "⛔ tidak",
        "—",
        "`summary.json` hanya menyimpan n/p50/p95/mean/stddev; `raw.jsonl` hanya latensi per iterasi.",
      ],
      [
        "Laju iterasi aktual k6",
        "✅ ya (referensi)",
        "`results/<run>/k6/<cell>.json` → `metrics.iterations.rate`",
        "Wall-clock k6 (termasuk warmup + overhead skrip), dipakai sebagai referensi silang — bukan throughput iterasi terukur.",
      ],
    ],
  ),
  "",
  "### 1.2 Rumus yang dipakai",
  "",
  "- **Prioritas 1 (aktual tercatat di summary/raw): TIDAK tersedia** — tidak ada field `req/s`/`throughput`/`durationMs` per sel di `summary.json` maupun `raw.jsonl`.",
  "- **Prioritas 2 (dihitung dari latensi iterasi valid):** `QPS = 1000 / latencyMs`.",
  "  - `QPS-mean = 1000 / mean(latensi terukur)` dan `QPS-p50 = 1000 / p50(latensi)`.",
  "  - Hanya iterasi `correctnessOk === true` (gate correctness) yang dipakai; sel timeout / tidak dieksekusi **tidak diimputasi**.",
  "  - Ini adalah **single-VU sequential throughput** (k6 `vus=1`, `iterations` tetap) — **bukan** throughput multi-VU/concurrent.",
  "- **Referensi silang aktual:** `k6 iterations.rate` = jumlah iterasi / durasi total k6 (termasuk warmup 5/3 iterasi dan overhead skrip k6) sehingga lebih rendah dari `1000/meanLatencyMs`; keduanya dilaporkan terpisah dan tidak dicampur.",
  "- **RSS:** `Peak = max(metrics.rssMb)`; `Median = median(metrics.rssMb)`; `P95 = persentil-95(metrics.rssMb)` — dihitung dari iterasi valid per sel.",
  "",
  "### 1.3 Provenans 6 run utama",
  "",
  table(
    ["Run ID", "SF", "Network", "n", "Sel (summary/rencana)", "Records", "RSS awal (MB)"],
    runs.map((run) => [
      `\`${run.id}\``,
      run.sf,
      run.network,
      `${run.iters ?? "?"} (+warmup ${run.warmup ?? "?"})`,
      `${run.summaryCells}/${run.plannedCells}`,
      `${run.recordsTotal}`,
      fmtMb(run.initialRssMb),
    ]),
  ),
  "",
  "---",
  "",
  "## 2. Tabel Throughput (kueri/detik & tulis/detik)",
  "",
  "### 2.1 Tabel A — SF0.1 `n=20`: localhost vs netem (5 strategi × Q1–Q4 + W1/W2)",
  "",
  "> `QPS` = single-VU sequential (1000/latensi). `k6 iters/s` = laju iterasi wall-clock k6 (termasuk warmup + overhead).",
  "",
  table(
    [
      "Skenario",
      "Strategi",
      "localhost QPS-mean",
      "localhost QPS-p50",
      "localhost k6 iters/s",
      "netem QPS-mean",
      "netem QPS-p50",
      "netem k6 iters/s",
      "Rasio netem/localhost (mean)",
    ],
    tableARows,
  ),
  "",
  "> **Catatan W1/W2:** latensi W1/W2 mencakup polling probe/staleness (jeda `sleep` 10 ms) — `QPS-mean` di sini adalah throughput jalur tulis **end-to-end termasuk konsistensi**, bukan mutation-only; `k6 iters/s` lebih rendah lagi karena overhead skrip k6. Jangan dibandingkan langsung dengan QPS baca.",
  "",
  "### 2.2 Tabel B — Kurva scale-up throughput `localhost`, 5 strategi × Q1–Q4 + W1/W2",
  "",
  `> Kolom per SF berisi \`QPS-mean (QPS-p50)\`. Run: ${LOCALHOST_SCALE_RUNS.map(
    (run) => `SF${run.sf} n=${runsById[run.id]!.iters ?? "?"}`,
  ).join(" · ")}. Penanda: \`timeout\` = sel gagal karena timeout klien; \`n/e\` = tidak dieksekusi (guard RAM).`,
  "",
  table(
    ["Skenario", "Strategi", ...LOCALHOST_SCALE_RUNS.map((run) => `SF${run.sf}`)],
    tableBRows,
  ),
  "",
  "---",
  "",
  "## 3. Tabel Puncak Memori RSS/Heap (MB)",
  "",
  "### 3.1 RSS mediator per skenario × strategi lintas SF `localhost`",
  "",
  "> Setiap sel: `Peak / Median` RSS proses Bun (MB) dari iterasi valid. Penanda: `timeout` = sel gagal; `n/e` = tidak dieksekusi. Heap **tidak terekam**. **Peringatan interpretasi:** nilai RSS per sel adalah **snapshot RSS proses Bun pada saat respons diukur**, sangat dipengaruhi GC/riwayat alokasi sel sebelumnya — **bukan alokasi bersih per strategi**. Contoh SF0.5: Q1 `native` 1611 MB vs Q1 `proposed` 148 MB padahal keduanya kueri trivial (native diukur setelah sel heavy, proposed setelah GC). Untuk klaim memori per strategi: gunakan puncak per run (§3.3) atau probe terkontrol (restart/forced GC per sel).",
  "",
  table(
    ["Skenario", "Strategi", ...LOCALHOST_SCALE_RUNS.map((run) => `SF${run.sf} Peak / Median`)],
    tableCRows,
  ),
  "",
  "### 3.2 Puncak memori kontainer Docker (MiB / limit MiB) — snapshot per sel",
  "",
  table(
    ["Run ID", "SF", "Network", ...containerNames.map((name) => `${name} (MiB)`)]
      .map((header) => header.replace(" (MiB)", " used/limit (MiB)")),
    tableDRows,
  ),
  "",
  "### 3.3 Puncak RSS per run (max `metrics.rssMb` pada iterasi valid)",
  "",
  table(
    ["Run ID", "SF", "Network", "Puncak RSS run (MB)", "Sel puncak", "Sel ok"],
    runs.map((run) => [
      `\`${run.id}\``,
      run.sf,
      run.network,
      fmtMb(run.runRssPeakMb),
      `\`${run.runRssPeakCellId ?? dash}\``,
      String(Object.values(run.cells).filter((cell) => cell.status === "ok").length),
    ]),
  ),
  "",
  "### 3.4 Snapshot RSS awal mediator (`meta.json`)",
  "",
  table(
    ["Run ID", "SF", "Network", "RSS awal (MB)"],
    runs.map((run) => [`\`${run.id}\``, run.sf, run.network, fmtMb(run.initialRssMb)]),
  ),
  "",
  "### 3.5 Rekomendasi singkat",
  "",
  `- **RSS peak/median per iterasi TERSEDIA** (\`metrics.rssMb\`) → **tidak perlu** run ulang matriks untuk RSS; cukup luruskan definisi di Bab III/IV: "RSS proses Bun (proksi memori proses, bukan heap) diukur per respons".`,
  "- **`sampler.peakRssMb` jangan dipakai sebagai satu-satunya 'peak'** karena sampler poll default nonaktif (snapshot sebelum/sesudah sel) sehingga undercount; gunakan `max(metrics.rssMb)` per sel (kolom Peak di §3.1).",
  "- **Heap TIDAK tersedia.** Jika naskah benar-benar butuh `heapMb`, opsi termurah adalah **1 kali lightweight RSS/heap probe** (bukan matriks penuh): mis. 3 sel `proposed` (Q1/Q2/Q3) pada SF0.1 dan SF1 dengan `--sampler-poll-ms 200` + endpoint metrics yang juga melaporkan `process.memoryUsage().heapUsed/heapTotal`; tanpa probe, cukup nyatakan di Bab III bahwa metrik memori yang dipakai adalah RSS, bukan heap.",
  "",
  "---",
  "",
  "## 4. Catatan Kejujuran, Sel Gagal & Validasi",
  "",
  `- Sel dievaluasi: **${allCells.length}** (6 run × 22 sel kanonik); **${okCells.length} ok**, **${timeoutCells.length} timeout**, **${notExecutedCells.length} tidak dieksekusi**.`,
  `- **SF0.5 timeout**: ${timeoutCells
    .map((cell) => `\`${cell.cellId}\``)
    .filter((value, index, array) => array.indexOf(value) === index)
    .join(", ")} — HTTP 0 (timeout klien ±20 s); throughput/RSS sel tersebut **null** (tidak diimputasi).`,
  `- **SF1 tidak dieksekusi** (guard RAM \`DV_MAX_CELLS=15\`): ${notExecutedCells
    .map((cell) => `\`${cell.cellId}\``)
    .filter((value, index, array) => array.indexOf(value) === index)
    .join(", ")}.`,
  `- **Q4 \`etl\` SF0.01**: p50 = 0 ms (resolusi latensi 1 ms) → QPS-p50 tak terdefinisi; gunakan QPS-mean.`,
  `- **Konsistensi mean latensi** summary vs hitung ulang dari raw: selisih maksimum **${round(maxMeanDiff, 4)} ms** (toleransi 0,01 ms) → ${maxMeanDiff <= 0.01 ? "**konsisten**" : "**PERIKSA**"}.`,
  `- **RSS tertinggi** yang teramati: ${maxRssCell === null ? "—" : `${maxRssCell.cellId} = ${fmtMb(maxRssCell.rssPeakMb)} MB (peak) / ${fmtMb(maxRssCell.rssMedianMb)} MB (median)`}${maxRssRun === null ? "" : ` pada SF${maxRssRun.sf} ${maxRssRun.network}`}.`,
  "- **RSS per sel bersifat volatil (GC/riwayat alokasi)**: snapshot `metrics.rssMb` dapat berubah drastis antar sel pada run yang sama (contoh SF0.5: Q1 `native` 1611 MB vs Q1 `proposed` 148 MB). Jangan menafsirkan RSS per sel sebagai biaya memori murni strategi; gunakan puncak per run (§3.3) atau probe terkontrol untuk klaim memori.",
  "- **Throughput bukan concurrent**: seluruh QPS dihitung dari iterasi sequential `vus=1`; jangan diklaim sebagai kapasitas server multi-klien.",
  "",
  "*Dokumen ini dihasilkan otomatis dari artefak `results/` (read-only) — tidak ada benchmark yang dijalankan ulang dan tidak ada artefak run yang diubah.*",
);

const mdText = L.join("\n");

// ------------------------------------------------------------------ self-check
function failSelfCheck(message: string): void {
  throw new Error(`[extract] SELF-CHECK GAGAL: ${message}`);
}

function collectNumbers(value: unknown, path: string, out: { path: string; value: number }[]): void {
  if (typeof value === "number") {
    out.push({ path, value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => collectNumbers(entry, `${path}[${index}]`, out));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      collectNumbers(entry, `${path}.${key}`, out);
    }
  }
}

const numbers: { path: string; value: number }[] = [];
collectNumbers(jsonDoc, "$", numbers);
const nonFinite = numbers.filter((entry) => !Number.isFinite(entry.value));
if (nonFinite.length > 0) {
  failSelfCheck(`nilai tidak valid: ${nonFinite.map((entry) => entry.path).join(", ")}`);
}

const badTokens = /\bNaN\b|\b-?Infinity\b|\bundefined\b/;
if (badTokens.test(jsonText)) failSelfCheck("JSON mengandung token NaN/Infinity/undefined");
if (badTokens.test(mdText)) failSelfCheck("Markdown mengandung token NaN/Infinity/undefined");
if (crossChecks.length === 0) failSelfCheck("tidak ada sel ok untuk validasi silang mean latensi");
if (maxMeanDiff > 0.01) failSelfCheck(`mean latensi summary vs raw tidak konsisten (max ${maxMeanDiff} ms)`);

// Sanity check eksplisit sesuai prompt §Wave 2.
const q1Expected = jsonDoc.sanityChecks.q1ProposedSf01LocalhostQpsMean;
const q2Expected = jsonDoc.sanityChecks.q2ProposedSf01LocalhostQpsMean;
const q1Pass = q1Expected !== null && q1Expected >= 900 && q1Expected <= 1400;
const q2Pass = q2Expected !== null && q2Expected >= 1.5 && q2Expected <= 1.9;
if (!q1Pass) {
  process.stderr.write(
    `[extract] WARN sanity Q1 proposed SF0.1 = ${q1Expected} QPS (harapan 900–1400)\n`,
  );
}
if (!q2Pass) {
  process.stderr.write(
    `[extract] WARN sanity Q2 proposed SF0.1 = ${q2Expected} QPS (harapan 1,5–1,9)\n`,
  );
}

writeFileSync(OUT_JSON, `${jsonText}\n`, "utf8");
writeFileSync(OUT_MD, `${mdText}\n`, "utf8");

// ------------------------------------------------------------------ konsol
process.stdout.write(
  [
    `[extract] wrote ${OUT_JSON} (${(jsonText.length / 1024).toFixed(1)} KiB)`,
    `[extract] wrote ${OUT_MD} (${(mdText.length / 1024).toFixed(1)} KiB)`,
    `[extract] runs=${runs.length} cells=${allCells.length} ok=${okCells.length} timeout=${timeoutCells.length} not_executed=${notExecutedCells.length}`,
    `[extract] validation: mean-latency maxDiff=${round(maxMeanDiff, 4)}ms ok=${maxMeanDiff <= 0.01} finite-numbers=${numbers.length} bad=0`,
    `[extract] sanity: Q1 proposed SF0.1 localhost=${fmtQps(q1Expected)} QPS (harapan 900-1400) ok=${q1Pass}`,
    `[extract] sanity: Q2 proposed SF0.1 localhost=${fmtQps(q2Expected)} QPS (harapan 1,5-1,9) ok=${q2Pass}`,
    `[extract] rss peak tertinggi: ${
      maxRssCell === null
        ? "—"
        : `${maxRssCell.cellId} ${fmtMb(maxRssCell.rssPeakMb)} MB (SF${maxRssRun?.sf ?? "?"})`
    }`,
  ].join("\n") + "\n",
);
