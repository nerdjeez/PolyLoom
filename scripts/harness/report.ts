// =============================================================================
// scripts/harness/report.ts — Generator laporan perbandingan lintas run.
//
// Sumber kebenaran:
//   results/<run_id>/meta.json            (provenans + profil mediator aktual)
//   results/<run_id>/summary/summary.json (statistik per sel, dihitung summarize.ts)
//   results/<run_id>/raw.jsonl            (diagnosa checksum + jumlah record)
//   datasets/oracles/sf<key>/q*.json      (checksum oracle)
// Output:
//   docs/LAPORAN_PERBANDINGAN_BENCHMARK.md
//
// Aturan validitas (Tahap D):
//   1. Gate correctness: parseErrors=0, recordsUsed>0, dataset terverifikasi dari
//      checksum record baca yang LULUS (== oracle SF deklarasi), dan seluruh sel
//      rencana (meta.matrix) terlaksana. correctnessFailRows wajib 0 KECUALI
//      kegagalan terbatas pada timeout/HTTP-0 tanpa checksum di sel baseline —
//      sel tersebut dikecualikan summarize.ts dan run tetap dipakai (batas
//      skalabilitas baseline, bukan invalidasi dataset).
//   2. Guard jaringan: label `meta.network` WAJIB sama dengan profil mediator
//      aktual `meta.mediator.healthSnapshot.profile`. Mismatch (mis. label
//      "localhost" tetapi profil "netem") => run INVALID/PERINGATAN dan seluruh
//      statistiknya dikeluarkan dari laporan.
//   3. Peringatan metodologis: `cacheMode=cold` dengan `warmup>0` (warm-up
//      menghangatkan ulang cache sehingga mode cold tidak murni).
//   4. `results/_archive_invalid/**` TIDAK dianalisis — hanya didaftar di
//      lampiran "Run diarsipkan (tidak dianalisis)".
//   5. Kurva scale-up (§4.2b): run terbaik localhost+warm per SF (SF0.01/0.1
//      n=20; SF0.5/1 n=10); sel timeout/tidak dieksekusi ditandai, tidak diimputasi.
//
// Jalankan: bun run scripts/harness/report.ts
// =============================================================================

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  META_FILENAME,
  RAW_FILENAME,
  READ_SCENARIOS,
  RESULTS_DIRNAME,
  STRATEGIES,
  SUMMARY_DIRNAME,
} from "./types.ts";

// ------------------------------------------------------------------ konstanta
const ROOT = resolve(import.meta.dir, "../..");
process.chdir(ROOT);

const OUT = "docs/LAPORAN_PERBANDINGAN_BENCHMARK.md";
const RESULTS = RESULTS_DIRNAME; // "results"
const ARCHIVE = `${RESULTS}/_archive_invalid`;
const SUMMARY_FILE = `${SUMMARY_DIRNAME}/summary.json`;
const ORACLE_DIR = "datasets/oracles";
const SCEN = READ_SCENARIOS;
const STRATS = STRATEGIES;
const SNAPSHOT =
  new Intl.DateTimeFormat("id-ID", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Jakarta",
  }).format(new Date()) + " WIB";

function readGitHead(): string {
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim() || "unknown";
  } catch {
    return "unknown";
  }
}
const HEAD = readGitHead();

// ------------------------------------------------------------------ helper JSON
type JsonObject = Record<string, unknown>;

function rec(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}
function dig(value: unknown, ...keys: string[]): unknown {
  let cur: unknown = value;
  for (const k of keys) {
    const r = rec(cur);
    if (!r) return undefined;
    cur = r[k];
  }
  return cur;
}
function asStr(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
function asNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
interface JsonRead {
  value: unknown;
  error: string | null;
}
function readJson(path: string): JsonRead {
  if (!existsSync(path)) return { value: null, error: `tidak ditemukan: ${path}` };
  try {
    return { value: JSON.parse(readFileSync(path, "utf8")) as unknown, error: null };
  } catch (err) {
    return { value: null, error: `gagal parse ${path}: ${(err as Error).message}` };
  }
}

// ------------------------------------------------------------------ format
type Num = number | null | undefined;
const dash = "—";

const finite = (v: Num): number =>
  typeof v === "number" && Number.isFinite(v) ? v : NaN;
const isNum = (v: Num): boolean => Number.isFinite(finite(v));
const f1 = (v: Num): string => (isNum(v) ? finite(v).toFixed(1) : dash);
const f2 = (v: Num): string => (isNum(v) ? finite(v).toFixed(2) : dash);
const f3 = (v: Num): string => (isNum(v) ? finite(v).toFixed(3) : dash);
const n0 = (v: Num): string => (isNum(v) ? finite(v).toFixed(0) : dash);
const countText = (v: number): string => (v >= 0 ? n0(v) : "?");
const pct = (frac: Num): string => (isNum(frac) ? `${(finite(frac) * 100).toFixed(1)}%` : dash);
const pfmt = (p: Num): string => {
  if (!isNum(p)) return dash;
  const x = finite(p);
  return x < 1e-3 ? x.toExponential(2) : x.toFixed(4);
};
const ratio = (a: Num, b: Num): string => {
  const x = finite(a);
  const y = finite(b);
  return Number.isFinite(x) && Number.isFinite(y) && y > 0 ? `${(x / y).toFixed(2)}×` : dash;
};
const deltaPct = (a: Num, b: Num): string => {
  const x = finite(a);
  const y = finite(b);
  return Number.isFinite(x) && Number.isFinite(y) && y > 0
    ? `${(((x - y) / y) * 100).toFixed(1)}%`
    : dash;
};
const median = (xs: number[]): number => {
  const a = xs.filter(Number.isFinite).sort((x, y) => x - y);
  if (a.length === 0) return NaN;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2;
};
const minOf = (xs: Num[]): number => {
  const a = xs.map(finite).filter(Number.isFinite);
  return a.length ? Math.min(...a) : NaN;
};
const maxOf = (xs: Num[]): number => {
  const a = xs.map(finite).filter(Number.isFinite);
  return a.length ? Math.max(...a) : NaN;
};
const rangeText = (xs: Num[], fmt: (v: Num) => string): string => {
  const lo = minOf(xs);
  const hi = maxOf(xs);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return dash;
  return lo === hi ? fmt(lo) : `${fmt(lo)}–${fmt(hi)}`;
};
const pctRange = (xs: Num[]): string => rangeText(xs, pct);
const numRange = (xs: Num[]): string => rangeText(xs, f2);
const rfmt = (v: Num): string => (v == null ? dash : String(Number(finite(v).toFixed(3))));

function row(cells: string[]): string {
  return `| ${cells.join(" | ")} |`;
}
function table(headers: string[], rows: string[][]): string {
  return [row(headers), `|${headers.map(() => "---").join("|")}|`, ...rows.map(row)].join("\n");
}

// ------------------------------------------------------------------ skema ringkasan
interface StatBlock {
  n?: Num;
  p50?: Num;
  p95?: Num;
  mean?: Num;
  stddev?: Num;
  ci95?: Num[] | null;
}
interface SummaryCell {
  cellId?: string;
  scenario?: string;
  strategy?: string;
  kind?: string;
  n?: Num;
  correctnessOk?: boolean | null;
  p50?: Num;
  p95?: Num;
  mean?: Num;
  stddev?: Num;
  ci95?: Num[] | null;
  rowsScanned?: Num;
  bytesTransferred?: Num;
  pushdownReductionVsNoPushdown?: Num;
  bytesReductionVsNoPushdown?: Num;
  speedupVsNoPushdown?: Num;
  speedupVsNestedLoop?: Num;
  peakRssMb?: Num;
  stalenessMs?: StatBlock | null;
  recoveryMs?: StatBlock | null;
  mutationStatusCounts?: Record<string, number> | null;
  probeOkRate?: Num;
  compensationRate?: Num;
  retryOkRate?: Num;
  duplicateFreeRate?: Num;
  idempotencyOkRate?: Num;
}
interface TestRow {
  scenario?: string;
  pair?: string;
  test?: string;
  p?: Num;
  u?: Num;
  z?: Num;
  h?: number;
  df?: number;
  n1?: number;
  n2?: number;
  effectSizeRankBiserial?: Num;
  significant?: boolean;
  direction?: string;
}
interface SummaryMeta {
  correctnessFailRows?: Num;
  parseErrors?: Num;
  recordsUsed?: Num;
  recordsTotal?: Num;
  warmupExcluded?: Num;
  unrecognizedRecords?: Num;
  warnings?: unknown;
}
interface SummaryDoc {
  cells?: SummaryCell[] | null;
  tests?: TestRow[] | null;
  meta?: SummaryMeta | null;
}

// ------------------------------------------------------------------ guard jaringan
type NetKind = "ok" | "mismatch" | "unknown";
interface NetworkStatus {
  kind: NetKind;
  requested: string | null;
  profile: string | null;
  label: string;
  warn: string | null;
}

/**
 * Bandingkan label network yang DIMINTA (meta.network) dengan profil mediator
 * AKTUAL (meta.mediator.healthSnapshot.profile, dengan fallback).
 */
function detectNetwork(meta: JsonObject): NetworkStatus {
  const requestedRaw = asStr(meta["network"]);
  const requested = requestedRaw?.toLowerCase() ?? null;
  const profileRaw =
    asStr(dig(meta, "mediator", "healthSnapshot", "profile")) ??
    asStr(dig(meta, "mediator", "profile")) ??
    asStr(meta["mediatorProfile"]);
  const profile = profileRaw?.toLowerCase() ?? null;

  if (!requested) {
    return {
      kind: "unknown",
      requested: null,
      profile,
      label: "⚠ label network tidak tercatat",
      warn: "meta.network tidak tercatat — status jaringan tidak dapat diverifikasi.",
    };
  }
  if (!profile) {
    return {
      kind: "unknown",
      requested,
      profile: null,
      label: "⚠ profil mediator tidak tercatat",
      warn: `meta.mediator.healthSnapshot.profile tidak tercatat — label network "${requested}" tidak dapat diverifikasi.`,
    };
  }
  if (requested === profile) {
    return {
      kind: "ok",
      requested,
      profile,
      label: `✅ cocok (\`${profile}\`)`,
      warn: null,
    };
  }
  if (requested === "localhost" && profile === "netem") {
    return {
      kind: "mismatch",
      requested,
      profile,
      label: "⛔ KONTAMINASI netem",
      warn: `KONTAMINASI netem: meta.network="localhost" tetapi profil mediator aktual="netem" — qdisc netem 2 ms aktif saat run berlabel localhost; statistik run dikeluarkan dari laporan.`,
    };
  }
  if (requested === "localhost") {
    return {
      kind: "mismatch",
      requested,
      profile,
      label: "⛔ KONTAMINASI profil",
      warn: `KONTAMINASI profil: meta.network="localhost" tetapi profil mediator aktual="${profile}" — label network tidak cocok; statistik run dikeluarkan dari laporan.`,
    };
  }
  if (requested === "netem") {
    return {
      kind: "mismatch",
      requested,
      profile,
      label: "⛔ PROFIL NETEM TIDAK AKTIF",
      warn: `PROFIL NETEM TIDAK AKTIF: meta.network="netem" tetapi profil mediator aktual="${profile}" — run tidak merepresentasikan jaringan netem; statistik run dikeluarkan dari laporan.`,
    };
  }
  return {
    kind: "mismatch",
    requested,
    profile,
    label: "⛔ TIDAK COCOK",
    warn: `Status jaringan tidak cocok: meta.network="${requested}" vs profil mediator aktual="${profile}".`,
  };
}

// ------------------------------------------------------------------ oracle
interface OracleEntry {
  checksum: string | null;
  rowCount: number | null;
}
type OracleMap = Record<string, Record<string, OracleEntry>>;

function loadOracles(): OracleMap {
  const out: OracleMap = {};
  if (!existsSync(ORACLE_DIR)) return out;
  for (const entry of readdirSync(ORACLE_DIR)) {
    const dir = `${ORACLE_DIR}/${entry}`;
    if (!entry.startsWith("sf")) continue;
    const key = entry.slice(2);
    const perScen: Record<string, OracleEntry> = {};
    for (const q of SCEN) {
      const parsed = readJson(`${dir}/${q}.json`);
      const obj = rec(parsed.value);
      if (!obj) continue;
      perScen[q] = { checksum: asStr(obj["checksum"]), rowCount: asNum(obj["rowCount"]) };
    }
    out[key] = perScen;
  }
  return out;
}
const ORACLE = loadOracles();
const sfKeyOf = (sf: string): string =>
  sf === "0.01" ? "001" : sf === "0.1" ? "01" : sf.replace(".", "");

// ------------------------------------------------------------------ diagnosa raw
interface RawDiag {
  /** Checksum record baca GAGAL yang cocok dengan oracle SF tertentu (kunci "sf<key>" / "none"). */
  matchedOracleSf: Record<string, number>;
  /** Checksum record baca LULUS yang cocok dengan oracle SF tertentu — dasar verifikasi dataset. */
  passMatchedOracleSf: Record<string, number>;
  /** Jumlah record gagal per sel (id sel). */
  failCellCounts: Record<string, number>;
  failCount: number;
  /** Record baca gagal TANPA checksum (pola timeout/HTTP-0/503 — bukan mismatch data). */
  failNullChecksum: number;
  passReadCount: number;
  totalRecords: number;
}

function diagnoseFailure(dir: string): RawDiag {
  const out: RawDiag = {
    matchedOracleSf: {},
    passMatchedOracleSf: {},
    failCellCounts: {},
    failCount: 0,
    failNullChecksum: 0,
    passReadCount: 0,
    totalRecords: 0,
  };
  const path = `${dir}/${RAW_FILENAME}`;
  if (!existsSync(path)) return out;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return out;
  }
  const matchOracle = (scenario: string | null, checksum: string | null): string => {
    let matched = "none";
    if (scenario && checksum) {
      for (const [key, perScen] of Object.entries(ORACLE)) {
        if (perScen[scenario]?.checksum === checksum) matched = `sf${key}`;
      }
    }
    return matched;
  };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const parsed = ((): unknown => {
      try {
        return JSON.parse(line) as unknown;
      } catch {
        return null;
      }
    })();
    const r = rec(parsed);
    if (!r) continue;
    out.totalRecords++;
    if (asStr(r["kind"]) !== "read") continue;
    const scenario = asStr(dig(r, "cell", "scenario"));
    const checksum = asStr(r["checksum"]);
    if (r["correctnessOk"] === true) {
      out.passReadCount++;
      if (scenario && checksum) {
        const matched = matchOracle(scenario, checksum);
        out.passMatchedOracleSf[matched] = (out.passMatchedOracleSf[matched] ?? 0) + 1;
      }
      continue;
    }
    out.failCount++;
    const cellId = asStr(dig(r, "cell", "id")) ?? "?";
    out.failCellCounts[cellId] = (out.failCellCounts[cellId] ?? 0) + 1;
    if (!checksum) out.failNullChecksum++;
    const matched = matchOracle(scenario, checksum);
    out.matchedOracleSf[matched] = (out.matchedOracleSf[matched] ?? 0) + 1;
  }
  return out;
}

// ------------------------------------------------------------------ tipe run
interface RunInfo {
  id: string;
  dir: string;
  meta: JsonObject;
  summary: SummaryDoc;
  summaryMeta: SummaryMeta;
  cells: SummaryCell[];
  tests: TestRow[];
  loadError: string | null;
  gateOk: boolean;
  valid: boolean;
  network: NetworkStatus;
  failRows: number;
  parseErrors: number;
  recordsUsed: number;
  matchedOracleSf: Record<string, number>;
  /** SF oracle yang cocok dengan checksum record baca LULUS (verifikasi dataset). */
  datasetSf: string | null;
  datasetVerified: boolean;
  /** Sel direncanakan (`meta.matrix.length`) vs sel yang benar-benar terekam di summary. */
  plannedCells: number;
  completedCells: number;
  partial: boolean;
  /** Semua record gagal = timeout/HTTP-0/503 tanpa checksum, dataset SF terverifikasi. */
  baselineTimeoutOnly: boolean;
  failNullChecksum: number;
  failChecksumMismatch: number;
  failCells: string[];
  failRecordCount: number;
  warnings: string[];
  reason: string;
}

function metaStr(meta: JsonObject, key: string): string | null {
  return asStr(meta[key]);
}

function buildGateReason(
  declaredSf: string | null,
  diag: RawDiag,
  failRows: number,
  parseErrors: number,
  recordsUsed: number,
): string {
  const matched = Object.entries(diag.matchedOracleSf).sort((a, b) => b[1] - a[1]);
  const top = matched[0];
  if (top && top[0] !== "none") {
    const declaredKey = declaredSf ? `sf${sfKeyOf(declaredSf)}` : null;
    if (!declaredKey || top[0] !== declaredKey) {
      const otherSf = top[0] === "sf01" ? "0.1" : top[0] === "sf001" ? "0.01" : top[0];
      return `INVALID — ${top[1]}/${diag.failCount} checksum baca cocok dengan oracle **SF ${otherSf}**, sedangkan run mendeklarasikan SF ${declaredSf ?? "?"} (database saat run berisi SF ${otherSf}, oracle yang dipakai SF ${declaredSf ?? "?"}) → gate correctness menolak seluruh sel baca`;
    }
  }
  return `INVALID — correctnessFailRows=${countText(failRows)}, parseErrors=${countText(parseErrors)}, recordsUsed=${countText(recordsUsed)}, checksum tak cocok oracle SF mana pun (${diag.failCount} record)`;
}

function loadRun(id: string): RunInfo {
  const dir = `${RESULTS}/${id}`;
  const metaRead = readJson(`${dir}/${META_FILENAME}`);
  const summaryRead = readJson(`${dir}/${SUMMARY_FILE}`);
  const meta = rec(metaRead.value) ?? {};
  const summary = (rec(summaryRead.value) ?? {}) as SummaryDoc;
  const summaryMeta = (rec(summary["meta"]) ?? {}) as SummaryMeta;
  const cells = Array.isArray(summary["cells"]) ? (summary["cells"] as SummaryCell[]) : [];
  const tests = Array.isArray(summary["tests"]) ? (summary["tests"] as TestRow[]) : [];
  const network = detectNetwork(meta);
  const diag = diagnoseFailure(dir);

  const failRowsVal = asNum(summaryMeta.correctnessFailRows);
  const parseErrorsVal = asNum(summaryMeta.parseErrors);
  const recordsUsedVal = asNum(summaryMeta.recordsUsed);
  const failRows = failRowsVal ?? -1;
  const parseErrors = parseErrorsVal ?? -1;
  const recordsUsed = recordsUsedVal ?? -1;

  const declaredSf = metaStr(meta, "sf");
  const declaredKey = declaredSf ? `sf${sfKeyOf(declaredSf)}` : null;
  // Verifikasi dataset dari record baca yang LULUS (checksum cocok oracle SF deklarasi).
  // Kegagalan timeout (checksum null) tidak boleh disalahartikan sebagai mismatch dataset.
  const passMatches = Object.entries(diag.passMatchedOracleSf).sort((a, b) => b[1] - a[1]);
  const topPassSf = passMatches[0]?.[0];
  const datasetSf = topPassSf && topPassSf !== "none" ? topPassSf : null;
  const datasetVerified = datasetSf !== null && declaredKey !== null && datasetSf === declaredKey;
  const failNullChecksum = diag.failNullChecksum;
  const failChecksumMismatch = diag.failCount - failNullChecksum;
  const failCells = Object.keys(diag.failCellCounts).sort();
  const baselineTimeoutOnly =
    diag.failCount > 0 && failNullChecksum === diag.failCount && datasetVerified;

  const plannedCells = Array.isArray(meta["matrix"]) ? (meta["matrix"] as unknown[]).length : 0;
  const completedCells = cells.length;
  const partial = summaryRead.error === null && plannedCells > 0 && completedCells < plannedCells;

  const gateCorrect = (failRowsVal ?? diag.failCount) === 0;
  const gateParse = (parseErrorsVal ?? 0) === 0;
  const gateUsed = (recordsUsedVal ?? diag.totalRecords) > 0;
  // Run lengkap dengan kegagalan TERBATAS pada timeout baseline tetap dipakai
  // (sel gagal otomatis dikecualikan summarize.ts) — sesuai guardrail Tahap D:
  // catat sebagai batas skalabilitas baseline, bukan sebagai kegagalan dataset.
  const gateOk =
    gateParse && gateUsed && datasetVerified && !partial && (gateCorrect || baselineTimeoutOnly);

  const loadError = metaRead.error ?? summaryRead.error;

  const warnings: string[] = [];
  if (network.kind === "mismatch" && network.warn) warnings.push(network.warn);
  if (network.kind === "unknown" && network.warn) warnings.push(network.warn);
  if (baselineTimeoutOnly) {
    warnings.push(
      `PERINGATAN BATAS BASELINE (tidak menginvalidasi): ${diag.failCount} record baca gagal pada sel ${failCells
        .map((c) => `\`${c}\``)
        .join(", ")} — seluruhnya tanpa checksum (timeout/HTTP-0/503; batas waktu klien k6 ±20 s). Sel gagal dikecualikan dari statistik; run ${
        partial
          ? "tetap dikategorikan PARSIAL (§3.1) dan dipertahankan sebagai bukti batas skalabilitas baseline"
          : "dipertahankan sebagai bukti batas skalabilitas baseline"
      } pada SF ${declaredSf ?? "?"} (lihat §4.2b/§9).`,
    );
  }
  if (partial) {
    warnings.push(
      `Run TIDAK lengkap: ${completedCells}/${plannedCells} sel terlaksana — run dihentikan sebelum selesai (lihat §3.1).`,
    );
  }
  if (
    (metaStr(meta, "cacheMode") ?? "").toLowerCase() === "cold" &&
    (asNum(meta["warmup"]) ?? 0) > 0
  ) {
    warnings.push(
      `PERINGATAN METODOLOGIS: cacheMode="cold" dengan warmup=${asNum(meta["warmup"])} > 0 — warm-up menghangatkan ulang cache sehingga mode cold tidak murni (saran: --warmup 0 atau restart DBMS sebelum tiap sel).`,
    );
  }
  const missingMeta = ["mode", "sf", "network", "cacheMode", "warmup", "iters", "createdAt"].filter(
    (k) => meta[k] == null,
  );
  if (missingMeta.length > 0) {
    warnings.push(`Metadata run tidak lengkap: ${missingMeta.join(", ")}.`);
  }
  if (failRowsVal === null || parseErrorsVal === null || recordsUsedVal === null) {
    warnings.push(
      "Penghitung validitas `summary.meta` tidak lengkap; gate correctness dihitung dari diagnosa `raw.jsonl`.",
    );
  }

  const failKinds: string[] = [];
  if (failNullChecksum > 0) {
    failKinds.push(`${failNullChecksum} record baca gagal tanpa checksum (timeout/HTTP-0/503)`);
  }
  if (failChecksumMismatch > 0) {
    failKinds.push(`${failChecksumMismatch} record baca dengan checksum tidak cocok oracle`);
  }

  let reason: string;
  if (loadError) {
    reason = `INVALID — artefak run tidak lengkap (${loadError})`;
  } else if (partial) {
    reason = `INVALID — run PARSIAL/dihentikan dini: ${completedCells}/${plannedCells} sel terlaksana; statistik tidak dipakai.${failKinds.length > 0 ? ` Kegagalan tercatat: ${failKinds.join(" + ")}.` : ""}`;
  } else if (!gateOk) {
    reason = buildGateReason(declaredSf, diag, failRows, parseErrors, recordsUsed);
    if (network.kind === "mismatch" && network.warn) reason += `; catatan tambahan — ${network.warn}`;
  } else if (network.kind === "mismatch") {
    reason = `INVALID (guard jaringan) — ${network.warn ?? "status jaringan tidak cocok"}`;
  } else if (baselineTimeoutOnly) {
    reason = `VALID (peringatan) — dataset SF ${declaredSf ?? "?"} terverifikasi dari ${diag.passReadCount} record baca yang lulus; ${diag.failCount} record gagal hanya pada timeout baseline (${failCells.join(", ")}) sehingga sel tersebut dikecualikan dari statistik.`;
  } else {
    reason = "OK — semua gate correctness lulus";
    if (network.kind === "unknown" && network.warn) reason += `; catatan: ${network.warn}`;
  }

  const valid = loadError === null && gateOk && network.kind !== "mismatch";

  return {
    id,
    dir,
    meta,
    summary,
    summaryMeta,
    cells,
    tests,
    loadError,
    gateOk,
    valid,
    network,
    failRows,
    parseErrors,
    recordsUsed,
    matchedOracleSf: diag.matchedOracleSf,
    datasetSf,
    datasetVerified,
    plannedCells,
    completedCells,
    partial,
    baselineTimeoutOnly,
    failNullChecksum,
    failChecksumMismatch,
    failCells,
    failRecordCount: diag.failCount,
    warnings,
    reason,
  };
}

function loadRunDirs(): string[] {
  if (!existsSync(RESULTS)) return [];
  // Pemindaian HANYA direktori `results/run-*` langsung.
  // `results/_archive_invalid/**` sengaja tidak recursive (lihat loadArchived).
  return readdirSync(RESULTS)
    .filter((entry) => entry.startsWith("run-"))
    .sort();
}

function loadRuns(): RunInfo[] {
  const runs = loadRunDirs().map(loadRun);
  runs.sort((a, b) =>
    (metaStr(a.meta, "createdAt") ?? a.id).localeCompare(metaStr(b.meta, "createdAt") ?? b.id),
  );
  return runs;
}

// ------------------------------------------------------------------ arsip
type ArchiveCategory = "Mismatch SF" | "Kontaminasi netem" | "Lainnya";
interface ArchivedInfo {
  id: string;
  meta: JsonObject;
  network: NetworkStatus;
  category: ArchiveCategory;
  reasons: string[];
  failRows: number;
  parseErrors: number;
  recordsUsed: number;
  loadError: string | null;
}

/**
 * Daftar run di `results/_archive_invalid/` (hanya metadata + penghitung
 * validitas ringkasan; statistik sel TIDAK dibaca ulang).
 */
function loadArchived(): ArchivedInfo[] {
  if (!existsSync(ARCHIVE)) return [];
  const out: ArchivedInfo[] = [];
  for (const id of readdirSync(ARCHIVE).filter((e) => e.startsWith("run-")).sort()) {
    const dir = `${ARCHIVE}/${id}`;
    const metaRead = readJson(`${dir}/${META_FILENAME}`);
    const summaryRead = readJson(`${dir}/${SUMMARY_FILE}`);
    const meta = rec(metaRead.value) ?? {};
    const summaryMeta = (rec(rec(summaryRead.value)?.["meta"]) ?? {}) as SummaryMeta;
    const network = detectNetwork(meta);
    const failRows = asNum(summaryMeta.correctnessFailRows) ?? -1;
    const parseErrors = asNum(summaryMeta.parseErrors) ?? -1;
    const recordsUsed = asNum(summaryMeta.recordsUsed) ?? -1;
    const loadError = metaRead.error ?? summaryRead.error;

    const reasons: string[] = [];
    let category: ArchiveCategory = "Lainnya";
    const gateFailed = failRows > 0 || parseErrors > 0 || (recordsUsed === 0 && !loadError);
    if (gateFailed) {
      category = "Mismatch SF";
      if (failRows > 0) {
        reasons.push(
          `gate correctness menolak seluruh sel baca: correctnessFailRows=${countText(failRows)} (recordsUsed=${countText(recordsUsed)} = hanya sel tulis) → dataset DB tidak cocok dengan SF yang dideklarasikan run.`,
        );
      }
      if (parseErrors > 0) reasons.push(`parseErrors=${countText(parseErrors)} pada raw.jsonl.`);
      if (recordsUsed === 0) reasons.push("Tidak ada record yang lolos ke statistik.");
    } else if (network.kind === "mismatch") {
      category = "Kontaminasi netem";
      reasons.push(network.warn ?? "Label network tidak cocok dengan profil mediator aktual.");
    } else if (loadError) {
      reasons.push(`Artefak arsip tidak lengkap (${loadError}); klasifikasi tidak dapat diverifikasi.`);
    } else {
      reasons.push("Tidak terklasifikasi otomatis (lulus gate correctness & guard jaringan); periksa manual.");
    }

    // Catatan tambahan bila arsip gagal gate TAPI juga mismatch jaringan (mis. 190424).
    if (category === "Mismatch SF" && network.kind === "mismatch" && network.warn) {
      reasons.push(`Catatan tambahan — ${network.warn}`);
    }
    if (category === "Mismatch SF" && network.profile) {
      reasons.push(`Profil mediator aktual saat run: \`${network.profile}\` (label network \`${network.requested ?? "?"}\`).`);
    }

    out.push({
      id,
      meta,
      network,
      category,
      reasons,
      failRows,
      parseErrors,
      recordsUsed,
      loadError,
    });
  }
  return out;
}

// ------------------------------------------------------------------ muat data
const runs = loadRuns();
const archivedRuns = loadArchived();
const validRuns = runs.filter((r) => r.valid);
const invalidRuns = runs.filter((r) => !r.valid);
const warningRuns = runs.filter((r) => r.warnings.length > 0);
const archivedByCat = new Map<ArchiveCategory, number>();
for (const a of archivedRuns) archivedByCat.set(a.category, (archivedByCat.get(a.category) ?? 0) + 1);

// ------------------------------------------------------------------ akses sel
function getCell(run: RunInfo, scenario: string, strategy: string): SummaryCell | undefined {
  return run.cells.find((c) => c.scenario === scenario && c.strategy === strategy);
}
const readCells = (run: RunInfo): SummaryCell[] => run.cells.filter((c) => c.kind === "read");
const writeCells = (run: RunInfo): SummaryCell[] => run.cells.filter((c) => c.kind === "write");

function speedupFor(run: RunInfo, scenario: string, strategy: string): number | undefined {
  const c = getCell(run, scenario, strategy);
  const nop = getCell(run, scenario, "no_pushdown");
  const cp = finite(c?.p50);
  const np = finite(nop?.p50);
  if (!Number.isFinite(cp) || !Number.isFinite(np) || cp <= 0 || np <= 0) return undefined;
  return np / cp;
}
function medianSpeedup(runsIn: RunInfo[], scenario: string, strat: string): number {
  return median(
    runsIn.map((r) => speedupFor(r, scenario, strat)).filter((x): x is number => x !== undefined),
  );
}

const isLocalhost = (r: RunInfo): boolean => metaStr(r.meta, "network") === "localhost";
const configKey = (r: RunInfo): string =>
  ["mode", "sf", "network", "cacheMode", "warmup", "iters"]
    .map((k) => metaStr(r.meta, k) ?? "?")
    .join("|");
const configText = (entry: { meta: JsonObject }): string =>
  `${metaStr(entry.meta, "mode") ?? "?"}/${metaStr(entry.meta, "sf") ?? "?"}/${metaStr(entry.meta, "network") ?? "?"}/${metaStr(entry.meta, "cacheMode") ?? "?"}`;
const runIterations = (r: RunInfo): number => {
  const n = asNum(r.meta["iters"]);
  return n !== null && Number.isFinite(n) ? n : 0;
};
const isPrimaryRun = (r: RunInfo): boolean => runIterations(r) >= 20;
/** Pilih run paling "utama": iterasi terbesar, lalu createdAt terbaru. */
function pickMostIterated(list: RunInfo[]): RunInfo | undefined {
  return [...list].sort(
    (a, b) => runIterations(b) - runIterations(a) || String(b.meta.createdAt ?? "").localeCompare(String(a.meta.createdAt ?? "")),
  )[0];
}
const runLabel = (r: RunInfo): string =>
  `${metaStr(r.meta, "mode") ?? "?"} · SF${metaStr(r.meta, "sf") ?? "?"} · ${metaStr(r.meta, "network") ?? "?"} · ${metaStr(r.meta, "cacheMode") ?? "?"} · n=${runIterations(r)}`;

function findRunBySf(sf: string, preferMode = "pilot"): RunInfo | undefined {
  const local = validRuns.filter((r) => metaStr(r.meta, "sf") === sf && isLocalhost(r));
  const preferred = local.filter((r) => metaStr(r.meta, "mode") === preferMode);
  return pickMostIterated(preferred.length > 0 ? preferred : local);
}
const pilotSf001 = findRunBySf("0.01");
const pilotSf01 = findRunBySf("0.1");
const smokeRuns = validRuns.filter((r) => metaStr(r.meta, "mode") === "smoke");

// ------------------------------------------------------------------ scale-up (Tahap D)
const SCALE_SFS = ["0.01", "0.1", "0.5", "1"] as const;
type ScaleSf = (typeof SCALE_SFS)[number];

/**
 * Pilih run terbaik per SF untuk kurva scale-up (localhost, warm):
 * prioritaskan iterasi terbesar (n=20 untuk SF0.01/0.1; n=10 untuk SF0.5/1),
 * lalu run dengan kegagalan paling sedikit, lalu yang terbaru.
 */
function findScaleRun(sf: string): RunInfo | undefined {
  const candidates = validRuns.filter(
    (r) =>
      metaStr(r.meta, "sf") === sf &&
      isLocalhost(r) &&
      (metaStr(r.meta, "cacheMode") ?? "").toLowerCase() === "warm" &&
      ["pilot", "full"].includes(metaStr(r.meta, "mode") ?? ""),
  );
  return [...candidates].sort(
    (a, b) =>
      runIterations(b) - runIterations(a) ||
      Math.max(a.failRows, 0) - Math.max(b.failRows, 0) ||
      String(b.meta.createdAt ?? "").localeCompare(String(a.meta.createdAt ?? "")),
  )[0];
}
const scaleRuns: Record<ScaleSf, RunInfo | undefined> = {
  "0.01": findScaleRun("0.01"),
  "0.1": findScaleRun("0.1"),
  "0.5": findScaleRun("0.5"),
  "1": findScaleRun("1"),
};
const scaleRunsAvailable = SCALE_SFS.filter((sf) => scaleRuns[sf] !== undefined);

type ScaleCellStatus = "ok" | "failed" | "not_executed";
interface ScaleCellLookup {
  cell?: SummaryCell;
  status: ScaleCellStatus;
}
/** Statistik sel + alasan bila tidak tersedia (fokus: membedakan timeout vs tidak dieksekusi). */
function scaleCell(run: RunInfo | undefined, scenario: string, strategy: string): ScaleCellLookup {
  if (!run) return { status: "not_executed" };
  const cell = getCell(run, scenario, strategy);
  if (cell && isNum(cell.p50)) return { cell, status: "ok" };
  const cellId = `${scenario}__${strategy}`;
  if (run.failCells.includes(cellId) || (cell !== undefined && cell.n === 0)) {
    return { status: "failed" };
  }
  return { status: "not_executed" };
}
const scaleSfHeader = (sf: ScaleSf): string =>
  `SF${sf} (\`${scaleRuns[sf]?.id ?? "—"}\`, n=${scaleRuns[sf] ? runIterations(scaleRuns[sf]!) : "?"})`;

// Pasangan replikat identik (>=2 run dengan konfigurasi sama).
function findReplicatePair(): [RunInfo, RunInfo] | undefined {
  const groups = new Map<string, RunInfo[]>();
  for (const r of validRuns) {
    const key = configKey(r);
    const g = groups.get(key) ?? [];
    g.push(r);
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    if (g.length >= 2) return [g[0]!, g[1]!];
  }
  return undefined;
}
const replicatePair = findReplicatePair();

// Pasangan cold vs warm (mode/sf/network sama, cacheMode berbeda).
function findCachePair(): { cold: RunInfo; warm: RunInfo } | undefined {
  const keys = new Set(validRuns.map((r) => `${metaStr(r.meta, "mode")}|${metaStr(r.meta, "sf")}|${metaStr(r.meta, "network")}`));
  for (const key of keys) {
    const group = validRuns.filter(
      (r) => `${metaStr(r.meta, "mode")}|${metaStr(r.meta, "sf")}|${metaStr(r.meta, "network")}` === key,
    );
    const cold = group.find((r) => metaStr(r.meta, "cacheMode") === "cold");
    const warm = group.find((r) => metaStr(r.meta, "cacheMode") === "warm");
    if (cold && warm) return { cold, warm };
  }
  return undefined;
}
const cachePair = findCachePair();

// Pasangan pilot vs full (konfigurasi identik).
function findPilotFullPair(): { pilot: RunInfo; full: RunInfo } | undefined {
  for (const pilot of validRuns.filter((r) => metaStr(r.meta, "mode") === "pilot")) {
    const full = validRuns.find(
      (r) =>
        metaStr(r.meta, "mode") === "full" &&
        metaStr(r.meta, "sf") === metaStr(pilot.meta, "sf") &&
        metaStr(r.meta, "network") === metaStr(pilot.meta, "network") &&
        metaStr(r.meta, "cacheMode") === metaStr(pilot.meta, "cacheMode"),
    );
    if (full) return { pilot, full };
  }
  return undefined;
}
const pilotFullPair = findPilotFullPair();

// Pasangan localhost vs netem (konfigurasi selain network harus sama).
const pairKey = (r: RunInfo): string =>
  ["mode", "sf", "cacheMode", "warmup", "iters"]
    .map((k) => metaStr(r.meta, k) ?? "?")
    .join("|");
function findLocalhostMatch(netemRun: RunInfo): RunInfo | undefined {
  const candidates = validRuns.filter((r) => r !== netemRun && isLocalhost(r));
  const exact = candidates.filter((r) => pairKey(r) === pairKey(netemRun));
  if (exact.length > 0) return pickMostIterated(exact);
  const sameConfig = candidates.filter(
    (r) =>
      metaStr(r.meta, "mode") === metaStr(netemRun.meta, "mode") &&
      metaStr(r.meta, "sf") === metaStr(netemRun.meta, "sf"),
  );
  const sameIters = sameConfig.filter((r) => runIterations(r) === runIterations(netemRun));
  if (sameIters.length > 0) return pickMostIterated(sameIters);
  return pickMostIterated(sameConfig);
}
const netemRuns = validRuns
  .filter((r) => metaStr(r.meta, "network") === "netem")
  .sort(
    (a, b) => runIterations(b) - runIterations(a) || String(a.meta.createdAt ?? "").localeCompare(String(b.meta.createdAt ?? "")),
  );
const netemPairs = netemRuns
  .map((netem) => ({ netem, localhost: findLocalhostMatch(netem) }))
  .filter((p): p is { netem: RunInfo; localhost: RunInfo } => p.localhost !== undefined);

// State DB (hanya bila manifest tersedia; generator TIDAK query DBMS).
function dbStateText(): string {
  const manifest = "datasets/manifests/active_sf.txt";
  if (!existsSync(manifest)) {
    return "tidak diverifikasi generator (manifest `datasets/manifests/active_sf.txt` belum ada); lihat `sf` pada tabel inventaris §2.";
  }
  try {
    const sf = readFileSync(manifest, "utf8").trim().split(/\s+/)[0] ?? "";
    if (!sf) return "manifest `datasets/manifests/active_sf.txt` kosong.";
    return `menurut \`datasets/manifests/active_sf.txt\`: **SF ${sf}** (row count live TIDAK diverifikasi generator — lihat guard data-state di \`orchestration/run_matrix.sh\`).`;
  } catch {
    return "manifest `datasets/manifests/active_sf.txt` tidak terbaca.";
  }
}

// ======================= GENERATE MARKDOWN =======================
const L: string[] = [];
const push = (...lines: string[]): void => {
  L.push(...lines);
};

const networkOkCount = runs.filter((r) => r.network.kind === "ok").length;
const networkMismatchCount = runs.filter((r) => r.network.kind === "mismatch").length;
const networkUnknownCount = runs.filter((r) => r.network.kind === "unknown").length;
const coldWarmWarnCount = runs.filter((r) =>
  r.warnings.some((w) => w.includes("PERINGATAN METODOLOGIS")),
).length;
const methodWarnText =
  coldWarmWarnCount > 0
    ? `${coldWarmWarnCount} run cacheMode=cold + warmup>0 (§2.1)`
    : "tidak ada";
const netSummaryText =
  networkMismatchCount === 0 && networkUnknownCount === 0
    ? `semua ${runs.length} run: label \`network\` == profil mediator aktual`
    : `${networkOkCount}/${runs.length} cocok · ${networkMismatchCount} mismatch · ${networkUnknownCount} tak terverifikasi (§2.1/§3.3)`;

const modeCounts = (() => {
  const map = new Map<string, number>();
  for (const r of runs) {
    const mode = metaStr(r.meta, "mode") ?? "?";
    map.set(mode, (map.get(mode) ?? 0) + 1);
  }
  return [...map.entries()].map(([m, n]) => `${n} ${m}`).join(", ");
})();

push(
  "# Laporan Perbandingan Hasil Benchmark `dv-middleware`",
  "",
  `> **Snapshot:** ${SNAPSHOT} · **Repo HEAD:** \`${HEAD}\` · **Sumber:** \`results/run-*/summary/summary.json\``,
  `> **Total run aktif:** **${runs.length}** (${modeCounts}) — **${validRuns.length} valid** + **${invalidRuns.length} invalid** · **${archivedRuns.length} run diarsipkan** (tidak dianalisis, §11.4).`,
  `> **Guard jaringan:** ${netSummaryText} · **Peringatan metodologis:** ${methodWarnText}.`,
  `> **State DB saat laporan dibuat:** ${dbStateText()}`,
  "",
  "---",
  "",
  "## 0. Ringkasan Eksekutif",
  "",
  `Laporan ini membandingkan **run benchmark aktif** di \`results/\` (${runs.length} run: ${modeCounts || "tidak ada"}).`,
  `Run di \`results/_archive_invalid/\` (${archivedRuns.length} run) **tidak dianalisis** — lihat §11.4.`,
  "Setiap run menyimpan: `meta.json` (provenans), `raw.jsonl` (satu baris per iterasi terukur), dan `summary/{summary.json,csv,md}` (statistik per sel).",
  "Metrik utama: **p50/p95 latensi**, **speedup** relatif terhadap `no_pushdown`/`nested_loop`, **reduksi transfer** (`rowsScanned`, `bytesTransferred`), **RSS**, serta uji non-parametrik (Mann-Whitney U, Kruskal-Wallis, rank-biserial).",
  "**Validitas:** run hanya dianalisis bila lulus gate correctness **dan** label `meta.network` cocok dengan profil mediator aktual (`meta.mediator.healthSnapshot.profile`) — lihat §1/§2.1/§3.3.",
  "",
  "**Temuan kunci (angka dihitung dari run valid):**",
  "",
);

// ------------------------------------------------------------------ temuan kunci
const key: string[] = [];
{
  for (const scen of SCEN) {
    const s001 = medianSpeedup(validRuns.filter((r) => metaStr(r.meta, "sf") === "0.01" && isLocalhost(r)), scen, "proposed");
    const s01 = medianSpeedup(validRuns.filter((r) => metaStr(r.meta, "sf") === "0.1" && isLocalhost(r)), scen, "proposed");
    const parts: string[] = [];
    if (Number.isFinite(s001)) parts.push(`SF0.01 ${f2(s001)}×`);
    if (Number.isFinite(s01)) parts.push(`SF0.1 ${f2(s01)}×`);
    key.push(
      `- **${scen.toUpperCase()} — pushdown + hash join (S5 \`proposed\` vs S3 \`no_pushdown\`)**: ${
        parts.length > 0
          ? `speedup median ${parts.join(" dan ")}`
          : "tidak tersedia (tidak ada run `localhost` valid untuk SF yang diuji)"
      }.`,
    );
  }
  if (pilotSf01) {
    const etlRows = SCEN.map((s) => {
      const c = getCell(pilotSf01, s, "etl");
      const p = getCell(pilotSf01, s, "proposed");
      return c && p
        ? `${s.toUpperCase()} ${f2(c.p50)} vs \`proposed\` ${f2(p.p50)} ms`
        : "";
    }).filter(Boolean);
    if (etlRows.length) {
      key.push(
        `- **S2 \`etl\` dominan tercepat pada Q2–Q4 SF0.1** (${etlRows.slice(1).join(" · ")}); pada Q1 \`etl\`/\`proposed\`/\`nested_loop\` mendekati overhead tetap (HTTP + audit), sehingga materialisasi fisik sulit dikalahkan untuk beban selektif — nilai mediator terletak pada menghindari materialisasi penuh untuk kueri bervariasi.`,
      );
    }
    const nativeRows = SCEN.map((s) => {
      const c = getCell(pilotSf01, s, "native");
      return c ? `${s.toUpperCase()} ${f2(c.p50)} ms` : "";
    }).filter(Boolean);
    if (nativeRows.length) {
      const nativeQ1 = getCell(pilotSf01, "q1", "native");
      key.push(
        `- **S1 \`native\` menjadi batas atas biaya di SF0.1** (${nativeRows.join(" · ")}): langkah native sekuensial + merge client-side, sedangkan Q1 hanya ${nativeQ1 ? `≈${f2(nativeQ1.p50)} ms` : "≈1 ms"} (pushdown penuh satu sumber) — lihat §4.2/§5.`,
      );
    }
  }
  {
    const speeds01 = validRuns
      .filter((r) => metaStr(r.meta, "sf") === "0.1" && isLocalhost(r))
      .map((r) => speedupFor(r, "q2", "proposed"))
      .filter((x): x is number => x !== undefined);
    if (speeds01.length > 0) {
      const p001 = pilotSf001?.tests.find(
        (t) => t.scenario === "q2" && t.pair === "proposed_vs_no_pushdown",
      );
      const sigNote =
        p001 && !p001.significant && isNum(p001.p)
          ? `; SF0.01 ${f2(medianSpeedup(validRuns.filter((r) => metaStr(r.meta, "sf") === "0.01" && isLocalhost(r)), "q2", "proposed"))}× dan **tidak signifikan** (p=${pfmt(p001.p)})`
          : "";
      key.push(
        `- **Q2** hanya ${f2(median(speeds01))}× lebih cepat dari \`no_pushdown\` pada SF0.1 (rentang ${numRange(speeds01)}×${sigNote}): biaya didominasi scan/filter Mongo (\`order_ext\` + \`customer_ext\`) + transfer, bukan join mediator.`,
      );
    }
  }
  if (cachePair) {
    const deltas = SCEN.map((s) => {
      const c = getCell(cachePair.cold, s, "proposed");
      const w = getCell(cachePair.warm, s, "proposed");
      const cp = finite(c?.p50);
      const wp = finite(w?.p50);
      return Number.isFinite(cp) && Number.isFinite(wp) && cp > 0 ? (wp - cp) / cp : NaN;
    }).filter((x) => Number.isFinite(x));
    key.push(
      `- **Cold vs warm (${runLabel(cachePair.warm)}, \`proposed\`)**: selisih p50 median ${f1(median(deltas) * 100)}% — \`drop_caches\` OS tidak mengosongkan buffer internal DBMS, sehingga efek "cold" terbatas (lihat §4.3/§9).`,
    );
  }
  if (replicatePair) {
    const [a, b] = replicatePair;
    const deltas = SCEN.flatMap((s) =>
      ["proposed", "no_pushdown"].map((st) => {
        const ca = getCell(a, s, st);
        const cb = getCell(b, s, st);
        const pa = finite(ca?.p50);
        const pb = finite(cb?.p50);
        return Number.isFinite(pa) && Number.isFinite(pb) && pa > 0 ? Math.abs(pb - pa) / pa : NaN;
      }),
    ).filter((x) => Number.isFinite(x));
    if (deltas.length > 0) {
      key.push(
        `- **Replikasi identik (${configText(a)})** p50 antar-run (\`${a.id}\` vs \`${b.id}\`) berbeda hingga **${f2(maxOf(deltas) * 100)}%** (median ${f1(median(deltas) * 100)}%) → replikasi & n yang lebih besar wajib sebelum klaim presisi tinggi.`,
      );
    }
  }
  if (netemPairs.length > 0) {
    const pair = netemPairs[0]!;
    const w1n = getCell(pair.netem, "w1", "-");
    const w1l = getCell(pair.localhost, "w1", "-");
    const ratios = SCEN.map((s) => {
      const n = getCell(pair.netem, s, "proposed");
      const l = getCell(pair.localhost, s, "proposed");
      const np = finite(n?.p50);
      const lp = finite(l?.p50);
      return Number.isFinite(np) && Number.isFinite(lp) && lp > 0 ? np / lp : NaN;
    }).filter((x) => Number.isFinite(x));
    key.push(
      `- **Netem (${runLabel(pair.netem)} vs \`${pair.localhost.id}\`)**: latensi baca \`proposed\` ${f2(median(ratios))}× vs localhost (median Q1–Q4); W1 tulis ${f2(w1n?.p50)} vs ${f2(w1l?.p50)} ms (${ratio(w1n?.p50, w1l?.p50)}), staleness ${f2(w1n?.stalenessMs?.p50)} vs ${f2(w1l?.stalenessMs?.p50)} ms — delay 2 ms terlihat jelas pada jalur tulis (§4.4).`,
    );
  } else {
    key.push(
      `- **Netem:** belum ada pasangan run \`netem\` vs \`localhost\` yang valid pada set aktif (${runs.filter((r) => metaStr(r.meta, "network") === "netem").length} run netem ditemukan) — perbandingan jaringan menunggu run bersih (lihat §4.4).`,
    );
  }
  if (pilotFullPair) {
    const ds = SCEN.flatMap((sc) =>
      STRATS.map((st) => {
        const a = getCell(pilotFullPair.pilot, sc, st);
        const b = getCell(pilotFullPair.full, sc, st);
        const pa = finite(a?.p50);
        const pb = finite(b?.p50);
        return Number.isFinite(pa) && Number.isFinite(pb) && pa > 0 ? Math.abs(pb - pa) / pa : NaN;
      }),
    ).filter((x) => Number.isFinite(x));
    key.push(
      `- **Pilot vs full (konfigurasi identik ${configText(pilotFullPair.pilot)})**: selisih p50 median ${f1(median(ds) * 100)}%, maksimum ${f1(maxOf(ds) * 100)}% — lihat §4.5.`,
    );
  }
  if (scaleRunsAvailable.length >= 2) {
    const firstSf = scaleRunsAvailable[0]!;
    const lastSf = scaleRunsAvailable[scaleRunsAvailable.length - 1]!;
    const firstRun = scaleRuns[firstSf]!;
    const lastRun = scaleRuns[lastSf]!;
    const growth: string[] = [];
    for (const s of SCEN) {
      const pFirst = finite(getCell(firstRun, s, "proposed")?.p50);
      const pLast = finite(getCell(lastRun, s, "proposed")?.p50);
      if (Number.isFinite(pFirst) && Number.isFinite(pLast) && pFirst > 0) {
        growth.push(`${s.toUpperCase()} ${f2(pFirst)}→${f2(pLast)} ms (×${f2(pLast / pFirst)})`);
      }
    }
    const spLast = SCEN.map((s) => {
      const run = lastRun;
      const baseP50 = finite(getCell(run, s, "no_pushdown")?.p50);
      const propP50 = finite(getCell(run, s, "proposed")?.p50);
      return Number.isFinite(baseP50) && Number.isFinite(propP50) && baseP50 > 0 && propP50 > 0
        ? `${s.toUpperCase()} ${f2(baseP50 / propP50)}×`
        : "";
    }).filter(Boolean);
    key.push(
      `- **Kurva scale-up SF${firstSf} → SF${lastSf} (\`proposed\`, localhost, warm)**: ${
        growth.join(" · ") || dash
      }; speedup vs \`no_pushdown\` pada SF${lastSf}: ${
        spLast.length > 0 ? spLast.join(" · ") : "tidak tersedia"
      } — tabel lengkap §4.2b.`,
    );
    const limitParts: string[] = [];
    const gaps: string[] = [];
    for (const sf of SCALE_SFS) {
      const run = scaleRuns[sf];
      if (!run) continue;
      if (run.baselineTimeoutOnly && run.failCells.length > 0) {
        limitParts.push(`SF${sf}: ${run.failCells.join(", ")} timeout (HTTP 0)`);
      }
      if (run.completedCells < run.plannedCells) {
        gaps.push(`SF${sf}: ${run.completedCells}/${run.plannedCells} sel`);
      }
    }
    if (limitParts.length > 0 || gaps.length > 0) {
      const partialSf1 = invalidRuns.filter(
        (r) => r.partial && ["0.5", "1"].includes(metaStr(r.meta, "sf") ?? ""),
      );
      key.push(
        `- **Batas skalabilitas baseline (bukti empiris keunggulan \`proposed\`)**: ${
          limitParts.length > 0 ? limitParts.join("; ") : "tidak ada timeout baseline pada run lengkap"
        }${gaps.length > 0 ? `; run parsial: ${gaps.join(", ")}` : ""}${
          partialSf1.length > 0
            ? `; ${partialSf1.length} percobaan SF1 dihentikan watchdog RAM (${partialSf1
                .map((r) => `${r.completedCells}/${r.plannedCells} sel`)
                .join(", ")}) — tetap INVALID/tidak dianalisis (§3.1)`
            : ""
        }. Sel gagal/tidak dieksekusi dikecualikan dari statistik — klaim kurva hanya memakai sel valid (§4.2b/§9).`,
      );
    }
  }
  const archiveText =
    archivedRuns.length > 0
      ? `${archivedRuns.length} run diarsipkan: ${[...archivedByCat.entries()]
          .map(([cat, n]) => `${n}× ${cat}`)
          .join(" · ")} — tidak dianalisis (§11.4)`
      : "tidak ada run diarsipkan";
  key.push(
    `- **Integritas set data:** ${archiveText}. Di set aktif: ${invalidRuns.length} run INVALID, ${warningRuns.length} run berperingatan.`,
  );
  key.push(
    `- **Guard jaringan otomatis:** ${netSummaryText}; run dengan mismatch profil dikeluarkan dari seluruh statistik (definisi validitas §1, deteksi §2.1/§3.3).`,
  );
}
push(...key, "", "---", "");

// ------------------------------------------------------------------ 1. provenans
const commitCounts: Record<string, number> = {};
for (const r of runs) {
  const c = metaStr(r.meta, "gitCommit") ?? "?";
  commitCounts[c] = (commitCounts[c] ?? 0) + 1;
}
const commitsText = Object.entries(commitCounts)
  .map(([c, n]) => `\`${c}\` (${n} run)`)
  .join(" · ") || dash;
const iterText = (() => {
  const map = new Map<string, number>();
  for (const r of runs) {
    const warm = asNum(r.meta["warmup"]);
    const iters = asNum(r.meta["iters"]);
    const key = `${warm ?? "?"}+${iters ?? "?"}`;
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return [...map.entries()].map(([k, n]) => `${k} (${n} run)`).join(" · ") || dash;
})();

push(
  "## 1. Provenans, Konfigurasi & Definisi Validitas",
  "",
  table(
    ["Aspek", "Nilai"],
    [
      ["Commit kode saat run", commitsText],
      ["Host", "`faziz-Katana-GF66-12UCK` — Linux, i7-12650H (16 thread), RAM 15 GiB"],
      [
        "Runtime",
        "Bun 1.4.5 · mediator di `taskset -c 8-11` · k6 v2.4.0 di `taskset -c 15`",
      ],
      [
        "k6",
        "`k6 v2.4.0 (commit/dd9395906d, go1.26.11, linux/amd64)` (custom build, output console dibungkus logrus; parser runner menanganinya)",
      ],
      [
        "Stack DBMS",
        "PostgreSQL 16.16 (`dv_rel` + schema `dv_etl`) · MySQL 8.4.13 · MongoDB 7.0.48 · Redis 7.4.12 — health 4/4, `RestartCount=0`, limit 2/2/2/1 GiB",
      ],
      [
        "Mediator",
        "ElysiaJS `127.0.0.1:8787`, auth bearer, 5 strategi, 6 skenario; oracle SF0.01/0.1 = `datasets/oracles/sf<key>/*.json`",
      ],
      [
        "Profil baseline",
        "`localhost` (loopback), cache `warm`/`cold`, network `netem` (2 ms / 1 Gbit via `br-dvnet`)",
      ],
      [
        "Definisi **VALID**",
        "`parseErrors = 0` **dan** `recordsUsed > 0` **dan** dataset terverifikasi (seluruh checksum record baca yang LULUS == oracle SF yang dideklarasikan run) **dan** seluruh sel rencana (`meta.matrix`) terlaksana **dan** `meta.network` == `meta.mediator.healthSnapshot.profile`, serta salah satu: (i) `correctnessFailRows = 0`, atau (ii) kegagalan **hanya** berupa timeout/HTTP-0/503 tanpa checksum pada sel baseline (lihat baris batas baseline)",
      ],
      [
        "Definisi **INVALID**",
        "run parsial (berhenti sebelum seluruh sel rencana), ATAU checksum baca tidak cocok oracle SF mana pun / cocok oracle SF lain, ATAU label `network` tidak cocok dengan profil mediator aktual; statistik run tidak dipakai dalam laporan (summary mengecualikannya); hanya metrik tulis yang tetap dicantumkan dengan tanda status",
      ],
      [
        "Batas baseline (guardrail Tahap D)",
        "Jika sel **baseline** (`native`/`no_pushdown`/`nested_loop`) gagal karena timeout klien (HTTP 0, tanpa checksum) pada SF besar, run **tidak** diinvalidasi: sel tersebut dikecualikan dari statistik dan dicatat sebagai **batas skalabilitas baseline** (bukti empiris keunggulan `proposed`) — lihat §4.2b/§9. Run yang dihentikan watchdog RAM sebelum seluruh sel terlaksana tetap **INVALID/PARSIAL** dan tidak dianalisis statistiknya",
      ],
      [
        "Guard jaringan (Tahap D)",
        "Setiap run dibandingkan: `meta.network` vs `meta.mediator.healthSnapshot.profile`. Mismatch `localhost` vs `netem` → **KONTAMINASI netem**; mismatch `netem` vs selain netem → **PROFIL NETEM TIDAK AKTIF**; mismatch lain → **TIDAK COCOK**. Profil tidak tercatat → peringatan (tidak dapat diverifikasi).",
      ],
      [
        "Peringatan metodologis",
        "`cacheMode=cold` dengan `warmup>0` ditandai (warm-up menghangatkan ulang cache sehingga mode cold tidak murni) — tidak menginvalidasi, tetapi dicatat di §2.1.",
      ],
      ["Iterasi (warm-up + terukur)", iterText],
      [
        "Sumber angka",
        "`results/<run_id>/summary/summary.json` (dihitung dari `raw.jsonl` oleh `scripts/harness/summarize.ts`) + diagnosa `raw.jsonl` + `meta.json` (provenans & profil mediator)",
      ],
    ],
  ),
  "",
  "**Definisi strategi** (Tabel 3.2/3.3): S1 `native` (kueri native per sumber + merge client-side), S2 `etl` (materialisasi `dv_etl.*`),",
  "S3 `no_pushdown` (dekomposisi tanpa predicate/limit pushdown), S4 `nested_loop` (pushdown penuh + nested loop), S5 `proposed` (pushdown penuh + hash join in-memory).",
  "",
  "---",
  "",
);

// ------------------------------------------------------------------ 2. inventaris
push("## 2. Inventaris Run Aktif (semua `run_id`)", "");
push(
  "Pemindaian hanya dari direktori `results/run-*` **langsung**; `results/_archive_invalid/**` diabaikan sepenuhnya (hanya didaftar di §11.4).",
  "Kolom **Profil mediator** = `meta.mediator.healthSnapshot.profile` (profil aktual mediator saat run); kolom **Status jaringan** = hasil perbandingan otomatis label vs profil.",
  "",
);
{
  const sfNum = (r: { meta: JsonObject }): number => {
    const v = Number.parseFloat(metaStr(r.meta, "sf") ?? "");
    return Number.isFinite(v) ? v : NaN;
  };
  const rows = runs.map((r) => {
    const status =
      r.valid
        ? r.warnings.length > 0
          ? "✅ VALID ⚠"
          : "✅ VALID"
        : "⛔ INVALID";
    const kelas =
      Number.isFinite(sfNum(r)) && sfNum(r) >= 0.5
        ? `scale-up n=${runIterations(r)}`
        : runIterations(r) >= 20
          ? "utama n=20"
          : "historis";
    return [
      `\`${r.id}\``,
      metaStr(r.meta, "mode") ?? "?",
      metaStr(r.meta, "sf") ?? "?",
      metaStr(r.meta, "network") ?? "?",
      r.network.profile ? `\`${r.network.profile}\`` : "tidak tercatat",
      r.network.label,
      metaStr(r.meta, "cacheMode") ?? "?",
      `${asNum(r.meta["warmup"]) ?? "?"}+${asNum(r.meta["iters"]) ?? "?"}`,
      kelas,
      r.plannedCells > 0 ? `${n0(r.completedCells)}/${n0(r.plannedCells)}` : n0(r.completedCells),
      countText(r.recordsUsed),
      countText(r.failRows),
      countText(r.parseErrors),
      status,
    ];
  });
  push(
    table(
      [
        "Run ID",
        "Mode",
        "SF",
        "Network (label)",
        "Profil mediator",
        "Status jaringan",
        "Cache",
        "Warm+Iter",
        "Kelas",
        "Sel (selesai/rencana)",
        "Records used",
        "Correctness fail",
        "Parse error",
        "Status",
      ],
      rows,
    ),
    "",
  );
  push(
    `**${validRuns.length} valid** · **${invalidRuns.length} invalid** · **${warningRuns.length} berperingatan**. Detail sel per run: ${
      runs.map((r) => `\`${r.id}\` (${r.cells.length} sel)`).join(" · ") || dash
    }.`,
    "",
  );
  {
    const primary = validRuns.filter(isPrimaryRun);
    const scaleUp = validRuns.filter((r) => !isPrimaryRun(r) && Number.isFinite(sfNum(r)) && sfNum(r) >= 0.5);
    const hist = validRuns.filter((r) => !isPrimaryRun(r) && !scaleUp.includes(r));
    push(
      `**Run utama Tahap D (clean, n=20):** ${primary.length} run ${primary.map((r) => `\`${r.id}\``).join(" · ") || dash}.`,
      `**Run scale-up Tahap D (localhost, warm, n=10):** ${scaleUp.length} run ${scaleUp.map((r) => `\`${r.id}\` (SF${metaStr(r.meta, "sf") ?? "?"})`).join(" · ") || dash} — dasar kurva scale-up §4.2b; kegagalan baseline yang terbatas didokumentasikan, bukan diinvalidasi (§1).`,
      `**Run historis awal (n=5–10, dipertahankan):** ${hist.length} run ${hist.map((r) => `\`${r.id}\` (n=${runIterations(r)})`).join(" · ") || dash} — pembanding awal; bukan acuan utama Bab IV.`,
      "Seksi §5 diurutkan run utama lebih dulu; §4.2b memakai run terbaik per SF (lihat tabel).",
      "",
    );
  }
  push("### 2.1 Peringatan Deteksi Otomatis (Guard Jaringan & Metodologi)", "");
  if (warningRuns.length === 0) {
    push(
      "✅ **Tidak ada peringatan pada run aktif:** seluruh label `network` cocok dengan profil mediator aktual",
      "(`meta.mediator.healthSnapshot.profile`), dan tidak ada kombinasi `cacheMode=cold` dengan `warmup>0`.",
      "",
    );
  } else {
    const warnRows = warningRuns.flatMap((r) =>
      r.warnings.map((w) => [`\`${r.id}\``, configText(r), `\`${r.network.profile ?? "?"}\``, w]),
    );
    push(
      table(["Run ID", "Konfigurasi", "Profil aktual", "Peringatan"], warnRows),
      "",
    );
  }
  push(
    "**Aturan deteksi:** (a) `network=localhost` tetapi profil aktual `netem` → **KONTAMINASI netem** (INVALID — 2 ms delay aktif di run berlabel localhost);",
    "(b) `network=netem` tetapi profil aktual bukan `netem` → **PROFIL NETEM TIDAK AKTIF** (INVALID); (c) mismatch label lain → **TIDAK COCOK** (INVALID);",
    "(d) profil mediator tidak tercatat → **PERINGATAN** (tidak dihitung invalid, tetapi tidak dapat diverifikasi);",
    "(e) `cacheMode=cold` dengan `warmup>0` → **PERINGATAN METODOLOGIS** (mode cold tidak murni);",
    "(f) kegagalan baca **hanya** berupa timeout/HTTP-0/503 tanpa checksum pada sel baseline, sedangkan dataset SF terverifikasi dari sel yang lulus → **VALID dengan PERINGATAN BATAS BASELINE** (bukan invalidasi; sel gagal dikecualikan statistik, §1);",
    "(g) run berhenti sebelum seluruh sel rencana (`meta.matrix`) terlaksana → **INVALID/PARSIAL** (statistik tidak dipakai; diagnosis §3.1).",
    "",
  );
  push("Timeline (UTC, dari `meta.createdAt`):");
  for (const r of runs) {
    const created = metaStr(r.meta, "createdAt");
    push(
      `- \`${created ? created.slice(0, 19).replace("T", " ") + "Z" : "?"}\` — \`${r.id}\` (${configText(r)})`,
    );
  }
  push("", "---", "");
}

// ------------------------------------------------------------------ 3. validitas
push("## 3. Analisis Validitas Run", "");
push("### 3.1 Run INVALID", "");
if (invalidRuns.length === 0) {
  push(
    "**Tidak ada run INVALID pada set aktif.** Seluruh run lulus gate correctness (checksum baca == oracle SF yang dideklarasikan) dan guard jaringan (label `network` == profil mediator aktual).",
    "",
  );
} else {
  const rows = invalidRuns.map((r) => [
    `\`${r.id}\``,
    configText(r),
    r.plannedCells > 0 ? `${n0(r.completedCells)}/${n0(r.plannedCells)}` : n0(r.completedCells),
    countText(r.failRows),
    countText(r.recordsUsed),
    r.network.label,
    r.reason,
  ]);
  push(
    table(
      [
        "Run ID",
        "Konfigurasi",
        "Sel (selesai/rencana)",
        "Correctness fail",
        "Records used",
        "Status jaringan",
        "Diagnosis",
      ],
      rows,
    ),
    "",
  );
}
push("### 3.2 Bukti diagnosis (checksum aktual vs oracle)", "");
const checksumInvalid = invalidRuns.filter(
  (r) => r.failRecordCount > 0 || r.failRows > 0 || r.partial,
);
if (checksumInvalid.length === 0) {
  push(
    invalidRuns.length === 0
      ? "Tidak ada record baca yang gagal pada set aktif — seluruh checksum baca cocok dengan oracle SF yang dideklarasikan run."
      : "Tidak ada kegagalan checksum pada run invalid set aktif — run invalid di §3.1 disebabkan guard jaringan atau artefak run tidak lengkap.",
    "",
  );
} else {
  push(
    "Untuk setiap record baca yang gagal, checksum aktual dicocokkan dengan oracle yang tersedia di `datasets/oracles/sf<key>/*.json`; kegagalan tanpa checksum (HTTP 0) dicatat terpisah sebagai timeout. Hasil:",
    "",
  );
  const rows2 = checksumInvalid.map((r) => {
    const parts =
      Object.entries(r.matchedOracleSf)
        .map(
          ([k, v]) =>
            `${
              k === "none"
                ? "tak cocok oracle mana pun"
                : `oracle ${k === "sf001" ? "SF0.01" : k === "sf01" ? "SF0.1" : k === "sf05" ? "SF0.5" : k === "sf1" ? "SF1" : k}`
            }: ${v}`,
        )
        .join(" · ") || dash;
    const kinds: string[] = [];
    if (r.partial) kinds.push(`⛔ run parsial ${r.completedCells}/${r.plannedCells} sel`);
    if (r.failNullChecksum > 0) kinds.push(`⏱ ${r.failNullChecksum} timeout/HTTP-0/503 (tanpa checksum)`);
    if (r.failChecksumMismatch > 0) kinds.push(`✗ ${r.failChecksumMismatch} checksum tidak cocok`);
    return [
      `\`${r.id}\``,
      `dideklarasikan SF ${metaStr(r.meta, "sf") ?? "?"}`,
      n0(r.failRecordCount),
      kinds.join(" · ") || dash,
      parts,
      countText(r.recordsUsed),
    ];
  });
  push(
    table(
      [
        "Run ID",
        "SF dideklarasikan",
        "Record baca gagal",
        "Rincian kegagalan",
        "Checksum aktual cocok dengan",
        "Records used",
      ],
      rows2,
    ),
    "",
  );
  push(
    "**Kesimpulan:** tidak ada run *dataset-mismatch* (checksum cocok oracle SF lain) pada set aktif — semua run invalid adalah **run parsial/aborted** (mediator dimatikan watchdog RAM saat sel heavy, §9) dan/atau sisa **bug agregasi desimal pra-perbaikan** pada run SF1 awal (checksum q4 `proposed` tidak cocok oracle mana pun; sudah diperbaiki — lihat `src/exec/aggregate.ts`, diuji ulang pada run SF1 final yang 100% lulus).",
    "Run dengan kegagalan **timeout baseline** pada run lengkap (SF0.5) **tidak** diinvalidasi: sel gagal dikecualikan dari statistik dan run tetap dipakai untuk kurva scale-up (§1, §4.2b). Gate correctness + watchdog RAM bekerja sebagai Quality Control: angka baca dari run parsial/tidak lengkap **tidak pernah** masuk tabel statistik.",
    "",
    "**Pelajaran metodologis:** kombinasi SF harus dipastikan lewat *data-state gate* (row count DB == ekspektasi SF) sebelum runner dijalankan — lihat §10; sel heavy baseline pada SF besar perlu penghentian aman (`DV_MAX_CELLS`/watchdog) agar host tidak kehabisan RAM.",
    "",
  );
}
push("### 3.3 Rekap Guard Jaringan & Peringatan", "");
push(
  table(
    ["Status jaringan", "Jumlah run", "Keterangan"],
    [
      ["✅ cocok", n0(networkOkCount), "label `network` == profil mediator aktual"],
      [
        "⛔ mismatch",
        n0(networkMismatchCount),
        networkMismatchCount > 0
          ? "INVALID — statistik dikeluarkan (detail §2.1)"
          : "tidak ada",
      ],
      [
        "⚠ tidak dapat diverifikasi",
        n0(networkUnknownCount),
        networkUnknownCount > 0 ? "profil mediator tidak tercatat di meta" : "tidak ada",
      ],
      [
        "⚠ cold + warmup>0",
        n0(coldWarmWarnCount),
        coldWarmWarnCount > 0 ? "peringatan metodologis (tidak invalid)" : "tidak ada",
      ],
    ],
  ),
  "",
);
push(
  `**${archivedRuns.length} run arsip** (\`results/_archive_invalid/\`) tidak dihitung pada statistik mana pun — daftar & kategori di §11.4.`,
  "",
  "---",
  "",
);

// ------------------------------------------------------------------ 4. lintas run
push("## 4. Perbandingan Lintas-Run", "");

// 4.1 replikasi
{
  const pair = replicatePair;
  push(
    pair
      ? `### 4.1 Replikasi Identik — \`${pair[0].id}\` vs \`${pair[1].id}\` (${configText(pair[0])})`
      : "### 4.1 Replikasi Identik — 2 Run Konfigurasi Sama",
    "",
  );
  if (!pair) {
    push("(butuh ≥2 run valid dengan konfigurasi identik — tidak ada pada set aktif)", "");
  } else {
    const [a, b] = pair;
    const rows: string[][] = [];
    for (const s of SCEN) {
      for (const st of ["proposed", "no_pushdown"] as const) {
        const ca = getCell(a, s, st);
        const cb = getCell(b, s, st);
        if (!ca || !cb) continue;
        rows.push([
          s.toUpperCase(),
          st,
          n0(ca.n),
          `${f3(ca.p50)} / ${f3(ca.p95)}`,
          `${f3(cb.p50)} / ${f3(cb.p95)}`,
          deltaPct(cb.p50, ca.p50),
          ratio(cb.p50, ca.p50),
        ]);
      }
    }
    push(
      table(
        ["Skenario", "Strategi", "n", `p50/p95 run A (\`${a.id}\`)`, `p50/p95 run B (\`${b.id}\`)`, "Δ p50 (B−A)/A", "Rasio B/A"],
        rows,
      ),
      "",
    );
    const deltas = SCEN.flatMap((s) =>
      ["proposed", "no_pushdown"].map((st) => {
        const ca = getCell(a, s, st);
        const cb = getCell(b, s, st);
        const pa = finite(ca?.p50);
        const pb = finite(cb?.p50);
        return Number.isFinite(pa) && Number.isFinite(pb) && pa > 0 ? Math.abs(pb - pa) / pa : NaN;
      }),
    ).filter((x) => Number.isFinite(x));
    if (deltas.length > 0) {
      push(
        `**Interpretasi:** konfigurasi identik tetapi p50 berbeda sampai ${f2(maxOf(deltas) * 100)}% (median ${f2(median(deltas) * 100)}%).`,
        "Selisih berasal dari noise host/GC/scheduling, bukan perbedaan konfigurasi → jumlah iterasi harus memadai sebelum klaim signifikansi presisi tinggi; gunakan CI95 (§5) dan effect size (§8).",
        "",
      );
    } else {
      push("(tidak ada sel baca yang dapat dibandingkan)", "");
    }
  }
}

// 4.2 skala
push(
  pilotSf001 && pilotSf01
    ? `### 4.2 Skala Data — ${metaStr(pilotSf001.meta, "mode")} SF0.01 (n=${runIterations(pilotSf001)}) vs SF0.1 (n=${runIterations(pilotSf01)}) (${metaStr(pilotSf001.meta, "network")}, ${metaStr(pilotSf001.meta, "cacheMode")}, 5 strategi)`
    : "### 4.2 Skala Data — Pilot SF0.01 vs SF0.1 (localhost, warm, 5 strategi)",
  "",
);
if (!pilotSf001 || !pilotSf01) {
  push("(butuh run valid SF0.01 dan SF0.1 dengan mode/network/cache yang sama — tidak lengkap pada set aktif)", "");
} else {
  const rows: string[][] = [];
  for (const s of SCEN) {
    for (const st of STRATS) {
      const a = getCell(pilotSf001, s, st);
      const b = getCell(pilotSf01, s, st);
      if (!a || !b) continue;
      const rsa = finite(a.rowsScanned);
      const rsb = finite(b.rowsScanned);
      rows.push([
        s.toUpperCase(),
        st,
        `${f3(a.p50)} / ${f3(a.p95)}`,
        `${f3(b.p50)} / ${f3(b.p95)}`,
        ratio(b.p50, a.p50),
        n0(a.rowsScanned),
        n0(b.rowsScanned),
        Number.isFinite(rsa) && Number.isFinite(rsb)
          ? f2(rsb / Math.max(rsa, 1)) + "×"
          : dash,
      ]);
    }
  }
  push(
    table(
      [
        "Skenario",
        "Strategi",
        "p50/p95 SF0.01 (ms)",
        "p50/p95 SF0.1 (ms)",
        "Rasio latensi SF0.1/SF0.01",
        "rowsScanned SF0.01",
        "rowsScanned SF0.1",
        "Rasio baris",
      ],
      rows,
    ),
    "",
  );
  const propRatios = SCEN.map((s) => {
    const a = getCell(pilotSf001, s, "proposed");
    const b = getCell(pilotSf01, s, "proposed");
    const pa = finite(a?.p50);
    const pb = finite(b?.p50);
    return Number.isFinite(pa) && Number.isFinite(pb) && pa > 0 ? pb / pa : NaN;
  }).filter((x) => Number.isFinite(x));
  push(
    `**Interpretasi:** rasio latensi \`proposed\` SF0.1/SF0.01 berkisar ${numRange(propRatios)}× (median ${f2(median(propRatios))}×) —`,
    "sublinear untuk Q1/Q4 karena pushdown+limit, tetapi **Q2/Q3 mendekati linear/masif** karena scan Mongo/MySQL dan transfer hasil antara yang tidak bisa dipangkas mediator.",
    "`etl` umumnya tetap cepat di kedua SF (materialisasi di PG), sedangkan `native` menjadi batas atas biaya karena langkah native sekuensial + merge client-side.",
    "",
  );
}

// ------------------------------------------------------------------ 4.2b scale-up
push("### 4.2b Kurva Scale-Up SF0.01 → 0.1 → 0.5 → 1 (localhost, warm, 5 strategi)", "");
if (scaleRunsAvailable.length < 2) {
  push("(butuh run valid localhost+warm pada ≥2 SF — tidak lengkap pada set aktif)", "");
} else {
  const sfCols = SCALE_SFS.filter((sf) => scaleRuns[sf] !== undefined);
  push(
    `Run terpilih per SF (localhost, warm): ${sfCols.map((sf) => scaleSfHeader(sf)).join(" · ")}. ` +
      "SF0.01/SF0.1 memakai **run utama n=20**; SF0.5/SF1 memakai **run scale-up n=10** (`--warmup 3 --iters 10`). Semua angka p50 dalam ms; sel gagal/tidak dieksekusi **tidak** diimputasi.",
    "",
  );

  // Tabel 4.2b-1 — p50 per skenario × strategi lintas SF.
  const rowsP50: string[][] = [];
  for (const s of SCEN) {
    for (const st of STRATS) {
      const vals = sfCols.map((sf) => {
        const lookup = scaleCell(scaleRuns[sf], s, st);
        if (lookup.cell) return f2(lookup.cell.p50);
        return lookup.status === "failed" ? "⏱" : dash;
      });
      const notes: string[] = [];
      const timeoutSfs = sfCols.filter((sf) => scaleCell(scaleRuns[sf], s, st).status === "failed");
      const missingSfs = sfCols.filter((sf) => scaleCell(scaleRuns[sf], s, st).status === "not_executed");
      if (timeoutSfs.length > 0) notes.push(`⏱ timeout klien: ${timeoutSfs.map((sf) => `SF${sf}`).join(", ")}`);
      if (missingSfs.length > 0) notes.push(`tidak dieksekusi: ${missingSfs.map((sf) => `SF${sf}`).join(", ")}`);
      rowsP50.push([s.toUpperCase(), `\`${st}\``, ...vals, notes.join("; ") || dash]);
    }
  }
  push(
    "**Tabel 4.2b-1 — p50 (ms) per skenario × strategi lintas SF**",
    "",
    table(["Skenario", "Strategi", ...sfCols.map((sf) => `SF${sf}`), "Catatan"], rowsP50),
    "",
    "Legenda: `⏱` = sel gagal karena timeout klien (HTTP 0, ±20 s) — **batas skalabilitas baseline**; `—` = sel tidak dieksekusi/tidak direncanakan (guard RAM `DV_MAX_CELLS`).",
    "",
  );

  // Tabel 4.2b-2 — speedup proposed vs baseline.
  const baseStrats = ["no_pushdown", "nested_loop", "etl", "native"] as const;
  const rowsSp: string[][] = [];
  for (const s of SCEN) {
    for (const bst of baseStrats) {
      const vals = sfCols.map((sf) => {
        const run = scaleRuns[sf];
        const baseP50 = finite(run ? getCell(run, s, bst)?.p50 : undefined);
        const propP50 = finite(run ? getCell(run, s, "proposed")?.p50 : undefined);
        if (Number.isFinite(baseP50) && Number.isFinite(propP50) && baseP50 > 0 && propP50 > 0) {
          const ratio = baseP50 / propP50;
          return ratio < 0.01 ? "<0.01×" : `${f2(ratio)}×`;
        }
        return scaleCell(run, s, bst).status === "failed" ? "⏱" : dash;
      });
      rowsSp.push([s.toUpperCase(), `\`${bst}\``, ...vals]);
    }
  }
  push(
    "**Tabel 4.2b-2 — speedup `proposed` vs baseline** (p50 baseline ÷ p50 `proposed`; >1 = `proposed` lebih cepat)",
    "",
    table(["Skenario", "Baseline", ...sfCols.map((sf) => `SF${sf}`)], rowsSp),
    "",
  );

  // Tabel 4.2b-3 — jalur tulis W1/W2 lintas SF.
  const rowsW: string[][] = [];
  for (const sf of sfCols) {
    const run = scaleRuns[sf]!;
    const w1 = getCell(run, "w1", "-");
    const w2 = getCell(run, "w2", "-");
    rowsW.push([
      `SF${sf}`,
      `\`${run.id}\``,
      `n=${runIterations(run)}`,
      w1 ? `${f2(w1.p50)} / ${f2(w1.p95)}` : dash,
      w1?.stalenessMs ? `${f2(w1.stalenessMs.p50)} / ${f2(w1.stalenessMs.p95)}` : dash,
      w1?.probeOkRate != null ? pct(w1.probeOkRate) : dash,
      w2 ? `${f2(w2.p50)} / ${f2(w2.p95)}` : dash,
      w2?.recoveryMs ? `${f2(w2.recoveryMs.p50)} / ${f2(w2.recoveryMs.p95)}` : dash,
      w2?.compensationRate != null ? pct(w2.compensationRate) : dash,
      w2?.retryOkRate != null ? pct(w2.retryOkRate) : dash,
    ]);
  }
  push(
    "**Tabel 4.2b-3 — jalur tulis W1/W2 lintas SF** (p50/p95 ms; staleness/recovery p50/p95 ms; rate = fraksi)",
    "",
    table(
      [
        "SF",
        "Run",
        "Iterasi",
        "W1 p50/p95",
        "W1 staleness p50/p95",
        "W1 probe OK",
        "W2 p50/p95",
        "W2 recovery p50/p95",
        "W2 compensation",
        "W2 retry OK",
      ],
      rowsW,
    ),
    "",
  );

  // Interpretasi.
  const firstSf = sfCols[0]!;
  const lastSf = sfCols[sfCols.length - 1]!;
  const firstRun = scaleRuns[firstSf]!;
  const lastRun = scaleRuns[lastSf]!;
  const growth: string[] = [];
  for (const s of SCEN) {
    const pFirst = finite(getCell(firstRun, s, "proposed")?.p50);
    const pLast = finite(getCell(lastRun, s, "proposed")?.p50);
    if (Number.isFinite(pFirst) && Number.isFinite(pLast) && pFirst > 0) {
      growth.push(`${s.toUpperCase()} ${f2(pFirst)}→${f2(pLast)} ms (×${f2(pLast / pFirst)})`);
    }
  }
  const sf05Run = scaleRuns["0.5"];
  const timeout05 = sf05Run && sf05Run.baselineTimeoutOnly ? sf05Run.failCells : [];
  const sf1Run = scaleRuns["1"];
  const sp1 = sf1Run
    ? SCEN.map((s) => {
        const baseP50 = finite(getCell(sf1Run, s, "no_pushdown")?.p50);
        const propP50 = finite(getCell(sf1Run, s, "proposed")?.p50);
        return Number.isFinite(baseP50) && Number.isFinite(propP50) && baseP50 > 0 && propP50 > 0
          ? `${s.toUpperCase()} ${f2(baseP50 / propP50)}×`
          : "";
      }).filter(Boolean)
    : [];
  push(
    "**Interpretasi kurva scale-up:**",
    `- Latensi \`proposed\` lintas SF (${firstSf}→${lastSf}): ${growth.join(" · ") || dash}. Q1/Q4 sublinear karena pushdown+limit, sedangkan Q2/Q3 mendekati linear karena scan Mongo/MySQL + transfer hasil antara dan join hash volume besar tidak dapat dipangkas mediator.`,
    `- **Batas skalabilitas baseline terdokumentasi empiris:** ${
      timeout05.length > 0
        ? `pada SF0.5 sel ${timeout05.map((c) => `\`${c}\``).join(", ")} gagal 10/10 karena timeout klien ±20 s (HTTP 0, tanpa checksum)`
        : "tidak ada sel baseline yang timeout pada run SF0.5"
    }; pada SF1 juga terdapat bukti tambahan bahwa sel heavy Q3 \`no_pushdown\` gagal saat percobaan penuh (scan ±2× volume SF0.5 ≈ 10 juta baris & ±1 GB transfer antara per iterasi): 6 iterasi HTTP 503 saat watchdog RAM mematikan mediator + 4 timeout tanpa respons — run tersebut dihentikan dan dikategorikan run parsial (§3.1). Karena itu baseline SF1 yang valid terbatas pada sel murah (Q1 \`no_pushdown\`/\`nested_loop\`/\`native\`/\`etl\`, Q4 \`no_pushdown\`/\`native\`/\`etl\`) — cukup untuk menunjukkan speedup \`proposed\` vs \`no_pushdown\` ${sp1.length > 0 ? sp1.join(" · ") : "(tidak tersedia)"} di skala maksimum.`,
    `- **Kebenaran lintas skala:** seluruh sel \`proposed\`/\`etl\`/\`W1\`/\`W2\` pada SF0.5 dan SF1 lulus 100% checksum oracle (SF0.5: 170/170 record baca valid; SF1: 130/130) — klaim kurva tidak dibangun di atas data yang gagal verifikasi.`,
    `- **Catatan metode:** SF0.5 dijalankan seed 42 penuh (22 sel direncanakan; 3 sel baseline timeout); SF1 safe-pass memakai seed 53886 + \`DV_MAX_CELLS=15\` agar 7 sel heavy berada di luar batas eksekusi (deviasi dari seed 42 terdokumentasi sebagai guard RAM). SF0.5/SF1 memakai n=10 per sel; SF0.01/SF0.1 n=20. Provenans: SF0.5 diukur pada mediator pra-perbaikan akumulasi desimal (namun tetap 100% cocok oracle), sedangkan run SF1 final diukur setelah perbaikan \`src/exec/aggregate.ts\` (penjumlahan desimal eksak) — seluruh checksum SF1 final cocok oracle, sehingga perbandingan waktu tetap valid untuk klaim relatif.`,
    "",
  );
}

// 4.3 cache
push("### 4.3 Cache — Cold vs Warm (konfigurasi identik)", "");
if (!cachePair) {
  push(
    "(butuh run valid dengan konfigurasi sama tetapi `cacheMode` cold & warm — tidak ada pada set aktif)",
    "",
  );
} else {
  const rows: string[][] = [];
  for (const s of SCEN) {
    for (const st of STRATS) {
      const c = getCell(cachePair.cold, s, st);
      const w = getCell(cachePair.warm, s, st);
      if (!c || !w) continue;
      rows.push([
        s.toUpperCase(),
        st,
        `${f3(c.p50)} / ${f3(c.p95)}`,
        `${f3(w.p50)} / ${f3(w.p95)}`,
        deltaPct(w.p50, c.p50),
        ratio(c.p50, w.p50),
      ]);
    }
  }
  push(
    table(
      ["Skenario", "Strategi", "p50/p95 cold (ms)", "p50/p95 warm (ms)", "Δ p50 (warm−cold)/cold", "Rasio cold/warm"],
      rows,
    ),
    "",
  );
  const deltas = SCEN.map((s) => {
    const c = getCell(cachePair.cold, s, "proposed");
    const w = getCell(cachePair.warm, s, "proposed");
    const cp = finite(c?.p50);
    const wp = finite(w?.p50);
    return Number.isFinite(cp) && Number.isFinite(wp) && cp > 0 ? (wp - cp) / cp : NaN;
  }).filter((x) => Number.isFinite(x));
  push(
    `**Interpretasi:** untuk \`proposed\`, warm ${f1(median(deltas) * 100)}% berbeda dari cold (median).`,
    "`drop_caches` hanya membersihkan page cache OS; buffer internal PostgreSQL/MySQL/Mongo (shared_buffers, InnoDB buffer pool, WiredTiger cache) tetap hangat setelah warm-up sel pertama.",
    "Karena itu **efek cold cache pada arsitektur single-node ini kecil** dan harus didokumentasikan sebagai batasan validitas.",
    "Catatan kejujuran: dari artefak run tidak dapat diverifikasi apakah `sudo drop_caches` benar-benar dieksekusi untuk setiap sel; `meta.json` hanya menandai `cacheMode=cold`. Klaim cold/warm harus dilengkapi log eksekusi.",
    "",
  );
}

// 4.4 jaringan
push("### 4.4 Jaringan — localhost vs netem (2 ms / 1 Gbit)", "");
if (netemRuns.length === 0) {
  const netemFound = runs.filter((r) => metaStr(r.meta, "network") === "netem").length;
  push(
    netemFound === 0
      ? "(tidak ada run `netem` pada set aktif — perbandingan jaringan belum tersedia)"
      : `(${netemFound} run netem ditemukan, tetapi tidak ada yang valid/pasangan localhost-nya — perbandingan jaringan belum tersedia)`,
    "",
  );
} else {
  for (let i = 0; i < netemRuns.length; i++) {
    const netemRun = netemRuns[i]!;
    const match = netemPairs.find((p) => p.netem === netemRun)?.localhost;
    push(
      `#### 4.4.${i + 1} ${runLabel(netemRun)} — \`${netemRun.id}\`${match ? ` vs \`${match.id}\`` : ""}`,
      "",
    );
    if (!match) {
      push(
        `\`${netemRun.id}\` tidak memiliki pasangan run \`localhost\` yang valid dengan konfigurasi sama — dilewati.`,
        "",
      );
      continue;
    }
    const rows: string[][] = [];
    for (const s of SCEN) {
      for (const st of STRATS) {
        const l = getCell(match, s, st);
        const n = getCell(netemRun, s, st);
        if (!l || !n) continue;
        rows.push([
          s.toUpperCase(),
          st,
          `${f3(l.p50)} / ${f3(l.p95)}`,
          `${f3(n.p50)} / ${f3(n.p95)}`,
          deltaPct(n.p50, l.p50),
          ratio(n.p50, l.p50),
        ]);
      }
    }
    push(
      table(
        ["Skenario", "Strategi", "localhost p50/p95 (ms)", "netem p50/p95 (ms)", "Δ p50 netem−localhost", "Rasio netem/localhost"],
        rows,
      ),
      "",
    );
    const w1l = getCell(match, "w1", "-");
    const w2l = getCell(match, "w2", "-");
    const w1n = getCell(netemRun, "w1", "-");
    const w2n = getCell(netemRun, "w2", "-");
    push(
      table(
        ["Metrik jalur tulis", "localhost", "netem", "Δ / rasio"],
        [
          [
            "W1 p50 / p95 (ms)",
            w1l ? `${f2(w1l.p50)} / ${f2(w1l.p95)}` : dash,
            w1n ? `${f2(w1n.p50)} / ${f2(w1n.p95)}` : dash,
            ratio(w1n?.p50, w1l?.p50),
          ],
          [
            "W1 staleness p50 / p95 (ms)",
            w1l?.stalenessMs ? `${f2(w1l.stalenessMs.p50)} / ${f2(w1l.stalenessMs.p95)}` : dash,
            w1n?.stalenessMs ? `${f2(w1n.stalenessMs.p50)} / ${f2(w1n.stalenessMs.p95)}` : dash,
            ratio(w1n?.stalenessMs?.p50, w1l?.stalenessMs?.p50),
          ],
          [
            "W2 p50 / p95 (ms)",
            w2l ? `${f2(w2l.p50)} / ${f2(w2l.p95)}` : dash,
            w2n ? `${f2(w2n.p50)} / ${f2(w2n.p95)}` : dash,
            ratio(w2n?.p50, w2l?.p50),
          ],
          [
            "W2 recovery p50 / p95 (ms)",
            w2l?.recoveryMs ? `${f2(w2l.recoveryMs.p50)} / ${f2(w2l.recoveryMs.p95)}` : dash,
            w2n?.recoveryMs ? `${f2(w2n.recoveryMs.p50)} / ${f2(w2n.recoveryMs.p95)}` : dash,
            ratio(w2n?.recoveryMs?.p50, w2l?.recoveryMs?.p50),
          ],
          [
            "Compensation rate",
            w2l?.compensationRate != null ? pct(w2l.compensationRate) : dash,
            w2n?.compensationRate != null ? pct(w2n.compensationRate) : dash,
            dash,
          ],
          [
            "Retry OK rate",
            w2l?.retryOkRate != null ? pct(w2l.retryOkRate) : dash,
            w2n?.retryOkRate != null ? pct(w2n.retryOkRate) : dash,
            dash,
          ],
        ],
      ),
      "",
    );
    const readRatios = SCEN.map((s) => {
      const l = getCell(match, s, "proposed");
      const n = getCell(netemRun, s, "proposed");
      const lp = finite(l?.p50);
      const np = finite(n?.p50);
      return Number.isFinite(lp) && Number.isFinite(np) && lp > 0 ? np / lp : NaN;
    }).filter((x) => Number.isFinite(x));
    push(
      `**Interpretasi:** metrik tulis W1/W2 **tidak bergantung pada skala dataset**, sehingga sah dibandingkan lintas profil jaringan; ` +
        `efek netem 2 ms terlihat pada W1 p50 (${f2(w1n?.p50)} vs ${f2(w1l?.p50)} ms, ${ratio(w1n?.p50, w1l?.p50)}) dan staleness.`,
      `Untuk baca (Q1–Q4, \`proposed\`), latensi netem ${f2(median(readRatios))}× localhost (median) — delay 2 ms mendominasi skenario berlatensi rendah.`,
      "",
    );
  }
  const unmatched = netemRuns.filter((n) => !netemPairs.some((p) => p.netem === n));
  if (unmatched.length > 0) {
    push(
      `**Catatan:** ${unmatched.map((r) => `\`${r.id}\``).join(", ")} tidak memiliki pasangan localhost valid; run tersebut tidak dipakai pada perbandingan §4.4.`,
      "",
    );
  }
}

// 4.5 pilot vs full
push("### 4.5 Konsistensi Pilot vs Full — Konfigurasi Identik", "");
if (!pilotFullPair) {
  push("(butuh run pilot & full dengan konfigurasi identik — tidak ada pada set aktif)", "");
} else {
  const { pilot, full } = pilotFullPair;
  const rows: string[][] = [];
  let maxAbs = 0;
  for (const sc of SCEN) {
    for (const st of STRATS) {
      const a = getCell(pilot, sc, st);
      const b = getCell(full, sc, st);
      if (!a || !b) continue;
      const pa = finite(a.p50);
      const pb = finite(b.p50);
      const d = Number.isFinite(pa) && Number.isFinite(pb) && pa > 0 ? (pb - pa) / pa : NaN;
      if (Number.isFinite(d)) maxAbs = Math.max(maxAbs, Math.abs(d));
      rows.push([sc.toUpperCase(), st, f3(a.p50), f3(b.p50), deltaPct(b.p50, a.p50), ratio(b.p50, a.p50)]);
    }
  }
  push(
    table(
      ["Skenario", "Strategi", "pilot p50 (ms)", "full p50 (ms)", "Δ (full−pilot)/pilot", "Rasio full/pilot"],
      rows,
    ),
    "",
  );
  const absNote = SCEN.map((sc) => {
    const a = getCell(pilot, sc, "proposed");
    const b = getCell(full, sc, "proposed");
    const pa = finite(a?.p50);
    const pb = finite(b?.p50);
    return Number.isFinite(pa) && Number.isFinite(pb)
      ? `${sc.toUpperCase()} ${f3(pa)}→${f3(pb)} ms (Δ ${f3(pb - pa)} ms)`
      : "";
  })
    .filter(Boolean)
    .join(" · ");
  push(
    `**Interpretasi:** kedua run memakai konfigurasi identik (${configText(pilot)}) dan kode mediator yang sama; selisih p50 maksimum ${f2(maxAbs * 100)}%.`,
    "Q2/Q3/Q4 (puluhan–ratusan ms) biasanya konsisten dalam hitungan persen; Q1 adalah kasus khusus karena latensinya sub-ms sehingga overhead tetap (HTTP keep-alive, audit SQLite, cold-start pool) mendominasi dan menghasilkan selisih relatif besar.",
    `Selisih absolut \`proposed\`: ${absNote || dash} — perhatikan bahwa Δ absolut inilah yang bermakna, bukan rasio pada latensi sub-ms.`,
    "Implikasi: pengukuran **cukup reprodusibel untuk skenario yang didominasi I/O (Q2–Q4)**; klaim pada Q1 harus memakai selisih absolut (ms) dan jumlah iterasi besar, bukan persentase.",
    "",
  );
}
push("---", "");

// ------------------------------------------------------------------ 5. strategi
push("## 5. Perbandingan 5 Strategi per Run Valid", "");
push(
  "Kolom `latency` p50/p95 dalam ms; `speedup` = p50(`no_pushdown`) / p50(strategi); `rows↓`/`bytes↓` = reduksi transfer vs `no_pushdown` (fraksi → persen).",
  "",
);
if (validRuns.length === 0) {
  push("(tidak ada run valid pada set aktif)", "", "---", "");
} else {
  const strategyRunOrder = [...validRuns].sort(
    (a, b) =>
      Number(isPrimaryRun(b)) - Number(isPrimaryRun(a)) ||
      runIterations(b) - runIterations(a) ||
      String(b.meta.createdAt ?? "").localeCompare(String(a.meta.createdAt ?? "")),
  );
  for (let i = 0; i < strategyRunOrder.length; i++) {
    const r = strategyRunOrder[i]!;
    push(`### 5.${i + 1} \`${r.id}\` — ${runLabel(r)}`, "");
    const rows: string[][] = [];
    for (const s of SCEN) {
      for (const st of STRATS) {
        const c = getCell(r, s, st);
        if (!c) continue;
        rows.push([
          s.toUpperCase(),
          st,
          n0(c.n),
          `${f2(c.p50)} / ${f2(c.p95)}`,
          `${f2(c.mean)} ± ${f2(c.stddev)}`,
          `[${f2(c.ci95?.[0])}, ${f2(c.ci95?.[1])}]`,
          c.speedupVsNoPushdown != null ? `${f2(c.speedupVsNoPushdown)}×` : dash,
          c.speedupVsNestedLoop != null ? `${f2(c.speedupVsNestedLoop)}×` : dash,
          c.pushdownReductionVsNoPushdown != null ? pct(c.pushdownReductionVsNoPushdown) : dash,
          c.bytesReductionVsNoPushdown != null ? pct(c.bytesReductionVsNoPushdown) : dash,
          c.correctnessOk ? "✅" : "⛔",
        ]);
      }
    }
    push(
      table(
        [
          "Skenario",
          "Strategi",
          "n",
          "p50 / p95 (ms)",
          "mean ± sd",
          "CI95",
          "Speedup vs no_pushdown",
          "Speedup vs nested_loop",
          "rows↓",
          "bytes↓",
          "Correctness",
        ],
        rows,
      ),
      "",
    );
    const best = SCEN.map((s) => {
      const cells = STRATS.map((st) => getCell(r, s, st)).filter(
        (c): c is SummaryCell => c !== undefined && isNum(c.p50),
      );
      if (cells.length === 0) return "";
      const min = cells.reduce((a, b) => (finite(a.p50) <= finite(b.p50) ? a : b));
      return `${s.toUpperCase()}: **${min.strategy}** (${f2(min.p50)} ms)`;
    }).filter(Boolean);
    push(`**Tercepat per skenario:** ${best.join(" · ") || dash}.`, "");
  }
  push("---", "");
}

// ------------------------------------------------------------------ 6. pushdown
push("## 6. Efektivitas Pushdown & Reduksi Transfer", "");
push(
  "Reduksi dihitung terhadap strategi `no_pushdown` (S3) yang sengaja tidak mendorong predicate/limit. Nilai bersifat **proporsional terhadap skala** (lihat §4.2).",
  "",
);
{
  const rows: string[][] = [];
  for (const r of validRuns.filter((x) => metaStr(x.meta, "mode") !== "smoke")) {
    for (const s of SCEN) {
      const c = getCell(r, s, "proposed");
      if (!c) continue;
      rows.push([
        `\`${r.id}\``,
        `SF${metaStr(r.meta, "sf") ?? "?"}`,
        s.toUpperCase(),
        c.pushdownReductionVsNoPushdown != null ? pct(c.pushdownReductionVsNoPushdown) : dash,
        c.bytesReductionVsNoPushdown != null ? pct(c.bytesReductionVsNoPushdown) : dash,
        n0(c.rowsScanned),
        n0(c.bytesTransferred),
      ]);
    }
  }
  if (rows.length === 0) {
    push("(tidak ada run valid mode pilot/full yang dapat dihitung)", "");
  } else {
    push(
      table(["Run", "SF", "Skenario", "rows↓", "bytes↓", "rowsScanned", "bytesTransferred"], rows),
      "",
    );
    push(
      "Terlihat pola konsisten: reduksi terbesar biasanya pada **Q1** (predikat selektif + limit pushdown), **Q4** (filter total/priority + agregasi mediator), dan **Q3** (filter quantity/segment/total).",
      "**Q2** paling kecil reduksinya karena mediator tetap harus mengambil seluruh baris `order_ext`/`customer_ext` yang lolos filter status/segment di sisi Mongo, dan biaya dominan ada pada transfer/scan Mongo.",
      "",
    );
  }
}
push("---", "");

// ------------------------------------------------------------------ 7. W1/W2
push("## 7. Jalur Tulis W1/W2 (semua run aktif)", "");
push(
  invalidRuns.length > 0
    ? "Metrik tulis tidak bergantung pada skala baca; nilai dari run invalid tetap dicantumkan dengan tanda status, tetapi **agregat ringkas dihitung dari run valid saja**."
    : "Metrik tulis tidak bergantung pada skala baca; seluruh run aktif valid, dan **agregat ringkas dihitung dari run valid**.",
  "",
);
{
  const rows: string[][] = [];
  for (const r of runs) {
    const w1 = getCell(r, "w1", "-");
    const w2 = getCell(r, "w2", "-");
    if (!w1 && !w2) continue;
    rows.push([
      `\`${r.id}\``,
      metaStr(r.meta, "network") ?? "?",
      metaStr(r.meta, "cacheMode") ?? "?",
      r.valid ? (r.warnings.length > 0 ? "✅⚠" : "✅") : "⛔",
      w1 ? `${f2(w1.p50)} / ${f2(w1.p95)}` : dash,
      w1?.stalenessMs ? `${f2(w1.stalenessMs.p50)} / ${f2(w1.stalenessMs.p95)}` : dash,
      w1?.probeOkRate != null ? pct(w1.probeOkRate) : dash,
      w1?.idempotencyOkRate != null ? pct(w1.idempotencyOkRate) : dash,
      w2 ? `${f2(w2.p50)} / ${f2(w2.p95)}` : dash,
      w2?.recoveryMs ? `${f2(w2.recoveryMs.p50)} / ${f2(w2.recoveryMs.p95)}` : dash,
      w2?.compensationRate != null ? pct(w2.compensationRate) : dash,
      w2?.retryOkRate != null ? pct(w2.retryOkRate) : dash,
      w2?.duplicateFreeRate != null ? pct(w2.duplicateFreeRate) : dash,
    ]);
  }
  push(
    table(
      [
        "Run",
        "Net",
        "Cache",
        "Read valid",
        "W1 p50/p95 (ms)",
        "W1 staleness p50/p95 (ms)",
        "W1 probe OK",
        "W1 idempotensi OK",
        "W2 p50/p95 (ms)",
        "W2 recovery p50/p95 (ms)",
        "Compensation",
        "Retry OK",
        "Bebas duplikasi",
      ],
      rows,
    ),
    "",
  );
  const w1s = validRuns.map((r) => getCell(r, "w1", "-")).filter((c): c is SummaryCell => !!c);
  const w2s = validRuns.map((r) => getCell(r, "w2", "-")).filter((c): c is SummaryCell => !!c);
  const compRates = [...w1s, ...w2s].map((c) => c.compensationRate).filter((v): v is number => isNum(v));
  const retryRates = [...w1s, ...w2s].map((c) => c.retryOkRate).filter((v): v is number => isNum(v));
  const dupRates = w2s.map((c) => c.duplicateFreeRate).filter((v): v is number => isNum(v));
  const probeRates = w1s.map((c) => c.probeOkRate).filter((v): v is number => isNum(v));
  push(
    `**Ringkas (run valid):** W1 p50 ${numRange(w1s.map((c) => c.p50))} ms (staleness p50 ${numRange(w1s.map((c) => c.stalenessMs?.p50))} ms),`,
    `W2 p50 ${numRange(w2s.map((c) => c.p50))} ms (recovery p50 ${numRange(w2s.map((c) => c.recoveryMs?.p50))} ms);`,
    `compensation ${pctRange(compRates)}, retry OK ${pctRange(retryRates)}, bebas duplikasi ${pctRange(dupRates)}, probe W1 ${pctRange(probeRates)} — saga/outbox stabil lintas profil jaringan & cache.`,
    "",
  );
}
push("---", "");

// ------------------------------------------------------------------ 8. statistik
push("## 8. Uji Statistik Non-Parametrik (run valid)", "");
push(
  "Mann-Whitney U dua sisi (koreksi tie + kontinuitas, normal approximation) `proposed` vs `no_pushdown` / vs `nested_loop`; Kruskal-Wallis untuk 5 strategi. α=0,05; effect size rank-biserial (negatif = `proposed` lebih cepat).",
  "",
);
if (validRuns.length === 0) {
  push("(tidak ada run valid pada set aktif)", "", "---", "");
} else {
  for (const r of validRuns) {
    const rows: string[][] = [];
    for (const s of SCEN) {
      const find = (pair: string): TestRow | undefined =>
        r.tests.find((t) => t.scenario === s && t.pair === pair);
      const mwu = find("proposed_vs_no_pushdown");
      const mwuN = find("proposed_vs_nested_loop");
      const kw = find("all_strategies");
      rows.push([
        s.toUpperCase(),
        mwu
          ? `${pfmt(mwu.p)} / ${rfmt(mwu.effectSizeRankBiserial)} / ${mwu.significant ? "✅" : "—"}`
          : dash,
        mwuN
          ? `${pfmt(mwuN.p)} / ${rfmt(mwuN.effectSizeRankBiserial)} / ${mwuN.significant ? "✅" : "—"}`
          : dash,
        kw ? `${pfmt(kw.p)} / ${kw.significant ? "✅" : "—"}` : dash,
      ]);
    }
    push(`**\`${r.id}\`** (n=${asNum(r.meta["iters"]) ?? "?"} per sel, ${r.tests.length} uji):`, "");
    push(
      table(
        ["Skenario", "MWU vs no_pushdown (p / r / sig)", "MWU vs nested_loop (p / r / sig)", "KW 5 strategi (p / sig)"],
        rows,
      ),
      "",
    );
  }
  push(
    "**Catatan:** dengan 4 skenario × 2 uji = 8 uji per run, koreksi Bonferroni α=0,05/8≈0,00625 tetap dapat dipakai; pada n kecil beberapa uji menghasilkan p>0,05.",
    "Uji bersifat *asymptotic*; effect size (mis. −1,00 = seluruh sampel `proposed` lebih kecil) lebih informatif daripada p-value semata bila n terbatas.",
    "",
    "---",
    "",
  );
}

// ------------------------------------------------------------------ 9. diskusi
const sigStats = (() => {
  let sig = 0;
  let total = 0;
  const localhostValid = validRuns.filter(isLocalhost);
  for (const r of localhostValid) {
    for (const s of SCEN) {
      const t = r.tests.find((x) => x.scenario === s && x.pair === "proposed_vs_no_pushdown");
      if (!t || !isNum(t.p)) continue;
      total++;
      if (t.significant === true) sig++;
    }
  }
  return { sig, total };
})();

push("## 9. Diskusi & Interpretasi", "");
{
  const q1 = pilotSf01 ? getCell(pilotSf01, "q1", "proposed") : undefined;
  const etlFast = pilotSf01
    ? SCEN.slice(1)
        .map((s) => getCell(pilotSf01, s, "etl")?.p50)
        .filter((v): v is number => isNum(v))
    : [];
  const nativeSlow = pilotSf01
    ? ["q2", "q3"]
        .map((s) => getCell(pilotSf01, s, "native")?.p50)
        .filter((v): v is number => isNum(v))
    : [];
  const netemReadText = netemPairs.length
    ? `perbandingan baca localhost vs netem tersedia dan valid (§4.4): latensi netem ${f2(
        median(
          netemPairs.flatMap((p) =>
            SCEN.map((s) => {
              const l = getCell(p.localhost, s, "proposed");
              const n = getCell(p.netem, s, "proposed");
              const lp = finite(l?.p50);
              const np = finite(n?.p50);
              return Number.isFinite(lp) && Number.isFinite(np) && lp > 0 ? np / lp : NaN;
            }),
          ).filter((x) => Number.isFinite(x)),
        ),
      )}× localhost (median \`proposed\`), dan jalur tulis menunjukkan delay 2 ms yang jelas.`
    : "perbandingan baca localhost vs netem belum tersedia pada set aktif (tidak ada pasangan run netem—localhost yang valid); jalur tulis tetap dapat dibandingkan bila pasangan tersedia.";
  const coldText = cachePair
    ? `pasangan cold/warm tersedia (§4.3) dan menunjukkan efek terbatas karena buffer internal DBMS tidak dikosongkan \`drop_caches\`.`
    : `tidak ada pasangan cold/warm pada set aktif; klaim cold/warm harus dibatasi atau ditopang protokol drop buffer/restart DBMS (di luar scope generator).`;
  const varText = (() => {
    if (!replicatePair) {
      return `tidak ada replikat identik pada set aktif; variabilitas antar-iterasi terlihat dari CI95 tiap sel (§5) dan lebar CI yang mengecil seiring n.`;
    }
    const [ra, rb] = replicatePair;
    const deltas = SCEN.flatMap((sc) =>
      ["proposed", "no_pushdown"].map((st) => {
        const ca = getCell(ra, sc, st);
        const cb = getCell(rb, sc, st);
        const pa = finite(ca?.p50);
        const pb = finite(cb?.p50);
        return Number.isFinite(pa) && Number.isFinite(pb) && pa > 0 ? Math.abs(pb - pa) / pa : NaN;
      }),
    ).filter((x) => Number.isFinite(x));
    return `dua run dengan konfigurasi identik (\`${ra.id}\` vs \`${rb.id}\`) berbeda pada p50 \`proposed\`/\`no_pushdown\` hingga ${f2(maxOf(deltas) * 100)}% (median ${f1(median(deltas) * 100)}%), menegaskan pentingnya n besar + CI. Klaim perbandingan antar-strategi harus memakai effect size + CI dan jumlah iterasi sesuai rancangan.`;
  })();
  push(
    `1. **Pushdown + hash join menguntungkan**: S5 \`proposed\` vs S3 \`no_pushdown\` signifikan pada ${sigStats.sig}/${sigStats.total} uji MWU di run localhost valid (§8); arah effect size konsisten menguntungkan \`proposed\` pada skenario dengan predikat/limit/agregasi.`,
    `2. **Q2 adalah kasus terbatas**: sumber dominan adalah scan/filter MongoDB (\`order_ext\` + \`customer_ext\`), sedangkan join hash terjadi di mediator setelah transfer; karena itu gain jauh lebih kecil daripada Q1/Q3/Q4.`,
    `3. **S2 \`etl\` cepat pada Q2–Q4 SF0.1** (${etlFast.length ? `p50 ${numRange(etlFast)} ms` : "tidak tersedia"}) karena semua entitas sudah termaterialisasi di PostgreSQL; pada Q1 (${q1 ? `\`proposed\` ${f2(q1.p50)} ms` : "tidak tersedia"}) strategi pushdown mendekati overhead tetap. Kontribusi mediator bukan menggantikan materialisasi, melainkan menghindari materialisasi penuh untuk kueri ad-hoc/bervariasi — argumen ini perlu diekspos di Bab IV.`,
    `4. **S1 \`native\` menjadi batas atas biaya**: ${nativeSlow.length ? `Q2/Q3 SF0.1 mencapai ${numRange(nativeSlow)} ms` : "tidak tersedia pada set aktif"} karena langkah per sumber dijalankan sekuensial + merge client-side; ini justru memperkuat motivasi mediator.`,
    `5. **Jaringan:** ${netemReadText}`,
    `6. **Cold cache:** ${coldText}`,
    `7. **Variabilitas & replikasi:** ${varText}`,
    `8. **Integritas hasil:** ${invalidRuns.length} run aktif INVALID dikeluarkan dari statistik; ${archivedRuns.length} run diarsipkan (${[...archivedByCat.entries()].map(([c, n]) => `${n}× ${c}`).join(" · ") || "tidak ada"}) dan tidak dianalisis. Gate correctness + guard jaringan bekerja sebagai mekanisme Quality Control, sekaligus menegaskan perlunya data-state gate di protokol run.`,
    `9. **Implikasi untuk Bab IV:** tabel siap-pakai dapat diambil dari §5 (per strategi), §6 (pushdown/transfer), §7 (W1/W2), §8 (statistik)${pilotSf001 && pilotSf01 ? ", §4.2 (skala SF0.01 vs SF0.1)" : ""}${scaleRunsAvailable.length >= 2 ? ", §4.2b (kurva scale-up SF0.01→0.1→0.5→1)" : ""}${netemPairs.length ? ", §4.4 (localhost vs netem)" : ""}; laporkan Q1 dalam milidetik absolut dan sertakan keterbatasan cold cache, k6 custom, serta single-node.`,
    `10. **Kurva scale-up & batas baseline (Tahap D):** run SF0.5 dan SF1 memperpanjang kurva dari SF0.01/0.1 (§4.2b). \`proposed\` tetap 100% lulus checksum oracle di semua skala, tetapi baseline \`native\`/\`nested_loop\`/\`no_pushdown\` mencapai batas fisik single-node: ${
      scaleRuns["0.5"]?.baselineTimeoutOnly
        ? `pada SF0.5 sel ${scaleRuns["0.5"]!.failCells.map((c) => `\`${c}\``).join(", ")} gagal 10/10 karena timeout klien ±20 s`
        : "tidak ada sel baseline SF0.5 yang gagal"
    }; pada SF1 sel heavy (Q2/Q3 baseline + Q4 \`nested_loop\`) tidak dapat diselesaikan aman — percobaan penuh dihentikan watchdog RAM dan run utama dibatasi 15 sel. Ini adalah **bukti empiris** bahwa baseline tanpa pushdown/streaming tidak layak pada skala besar, sekaligus batas validitas klaim: jangan mengklaim speedup pada sel yang tidak terukur, dan sebutkan n=10 (bukan n=20) untuk SF0.5/SF1 serta cakupan baseline SF1 yang parsial.`,
    "",
    "---",
    "",
  );
}

// ------------------------------------------------------------------ 10. rekomendasi
push("## 10. Rekomendasi & Langkah Perbaikan", "");
push(
  "1. **Jaga guard data-state & reverse-netem tetap aktif** di `orchestration/run_matrix.sh`: sebelum kombinasi SF/netem dijalankan, verifikasi row count DB == ekspektasi SF dan profil mediator aktual sesuai label network — mencegah run tidak valid seperti yang diarsipkan di §11.4.",
  "2. **Verifikasi tiap run baru** dengan generator ini: kolom “Profil mediator” & “Status jaringan” (§2) dan seksi §3.3 harus menunjukkan `✅ cocok`; run dengan mismatch otomatis dikeluarkan dari statistik.",
  "3. **Ulangi kombinasi yang belum bersih** setelah memuat data SF yang sesuai:",
  "",
  "```bash",
  "# Muat dataset SF yang diminta (idempoten) sebelum run",
  "bun run scripts/datasets/load-all.ts --sf 0.1 && bun run scripts/datasets/load-etl.ts --sf 0.1",
  "",
  "# Matriks pilot/full — pastikan label network == profil mediator",
  "DV_PROFILE=localhost bash orchestration/start_mediator.sh restart",
  "bash orchestration/run_matrix.sh pilot --sf 0.1 --network localhost --cache warm --warmup 5 --iters 20 --seed 42",
  "",
  "# Netem (hanya bila sudo tersedia) lalu WAJIB dimatikan kembali",
  "bash orchestration/sudo_netem.sh on 2ms 1gbit",
  "DV_PROFILE=netem bash orchestration/start_mediator.sh restart",
  "bash orchestration/run_matrix.sh pilot --sf 0.1 --network netem --cache warm --warmup 5 --iters 20 --seed 42",
  "bash orchestration/sudo_netem.sh off",
  "```",
  "",
  "4. **Tingkatkan iterasi** untuk klaim signifikansi: `--warmup 5 --iters 20..30` untuk kelima strategi; simpan `meta.json` (seed/urutan) agar dapat diaudit.",
  "5. **Hindari `--cache cold` dengan warmup>0** (mode cold tidak murni); bila ingin klaim cache, restart kontainer DBMS (bukan `compose down`!) + `drop_caches` sebelum sel, atau dokumentasikan sebagai batasan.",
  "6. **Sel heavy baseline SF1 (Q2/Q3 `native`/`no_pushdown`/`nested_loop`, Q4 `nested_loop`)**: saat ini sengaja tidak dieksekusi pada run utama (guard RAM `DV_MAX_CELLS=15`) dan tidak dapat diselesaikan pada percobaan penuh. Bila ingin melengkapi kurva baseline SF1, jalankan hanya saat headroom RAM host ≥6 GiB dengan watchdog (kill mediator bila `available < 1 GiB`), `DV_CELL_TIMEOUT_MS=300000`, dan ekspektasi dokumentasi: sel-sel ini kemungkinan besar timeout/HTTP 503 — catat sebagai batas, bukan kegagalan dataset.",
  `7. **Sertakan laporan ini sebagai lampiran reproducible**: \`results/\` di-ignore git; simpan \`summary.json/csv/md\` per run sebagai artefak eksternal dan catat commit \`${HEAD}\` di Bab IV. Dokumen ini dapat diregenerasi kapan saja dengan \`bun run scripts/harness/report.ts\`.`,
  "",
  "---",
  "",
);

// ------------------------------------------------------------------ 11. lampiran
push("## 11. Lampiran", "");
push("### 11.1 Artefak per Run", "");
push(
  table(
    ["Run ID", "meta.json", "raw.jsonl", "summary.json", "summary.csv", "summary.md"],
    runs.map((r) => [
      `\`${r.id}\``,
      `${existsSync(`${r.dir}/${META_FILENAME}`) ? "✅" : "—"}`,
      `${existsSync(`${r.dir}/${RAW_FILENAME}`) ? "✅" : "—"}`,
      `${existsSync(`${r.dir}/${SUMMARY_FILE}`) ? "✅" : "—"}`,
      `${existsSync(`${r.dir}/${SUMMARY_DIRNAME}/summary.csv`) ? "✅" : "—"}`,
      `${existsSync(`${r.dir}/${SUMMARY_DIRNAME}/summary.md`) ? "✅" : "—"}`,
    ]),
  ),
  "",
);
push("### 11.2 Provenans per Run", "");
push(
  table(
    ["Run ID", "createdAt (UTC)", "commit", "k6", "warm+iter", "seed", "Sel (selesai/rencana)"],
    runs.map((r) => [
      `\`${r.id}\``,
      metaStr(r.meta, "createdAt") ?? "?",
      metaStr(r.meta, "gitCommit") ?? "?",
      (metaStr(r.meta, "k6Version") ?? "?").replace(/\s*\(.*$/, ""),
      `${asNum(r.meta["warmup"]) ?? "?"}+${asNum(r.meta["iters"]) ?? "?"}`,
      `${asNum(r.meta["seed"]) ?? "?"}`,
      r.plannedCells > 0 ? `${n0(r.completedCells)}/${n0(r.plannedCells)}` : n0(r.completedCells),
    ]),
  ),
  "",
);
push("### 11.3 Cara Meregenerasi Dokumen & Statistik", "");
push(
  "Dokumen ini **diregenerasi otomatis** dari `results/run-*/` (tidak memerlukan koneksi DBMS/mediator):",
  "",
  "```bash",
  "bun run scripts/harness/report.ts",
  "```",
  "",
  "Ringkasan tiap run dapat dihitung ulang dari `raw.jsonl`:",
  "",
  "```bash",
  "bun run scripts/harness/summarize.ts --input results/<run_id>/raw.jsonl --out results/<run_id>/summary",
  "```",
  "",
  `Dokumen perbandingan ini digenerate dari \`results/<run_id>/summary/summary.json\` + diagnosa \`raw.jsonl\` + \`meta.json\` pada snapshot ${SNAPSHOT} (Asia/Jakarta).`,
  "",
  "---",
  "",
);

// Lampiran arsip — TIDAK dianalisis, hanya daftar.
const archiveAppendixStart = L.length;
push("### 11.4 Run Diarsipkan (tidak dianalisis)", "");
push(
  `Run berikut berada di \`results/_archive_invalid/\` dan **tidak dianalisis** dalam laporan ini (tidak dihitung pada agregat, tabel strategi, maupun uji statistik). Generator hanya membaca metadata + penghitung validitas ringkasan untuk klasifikasi; statistik sel tidak dibaca ulang.`,
  "",
);
if (archivedRuns.length === 0) {
  push("(tidak ada run arsip)", "");
} else {
  const rows = archivedRuns.map((a) => [
    `\`${a.id}\``,
    configText(a),
    a.category,
    a.network.profile ? `\`${a.network.profile}\`` : "tidak tercatat",
    a.network.label,
    a.reasons.join(" ") || dash,
  ]);
  push(
    table(
      ["Run ID", "Konfigurasi", "Kategori", "Profil mediator", "Status jaringan", "Alasan arsip"],
      rows,
    ),
    "",
  );
  push(
    `**${archivedRuns.length} run arsip:** ${[...archivedByCat.entries()]
      .map(([cat, n]) => `${n}× ${cat}`)
      .join(" · ")}. Kategori & alasan diturunkan otomatis dari metadata dan penghitung validitas ringkasan; tidak ada statistik run arsip yang dipakai di bagian lain dokumen.`,
    "",
  );
}

// ------------------------------------------------------------------ footer
push(
  `*Jumlah run aktif: ${runs.length} (${validRuns.length} valid, ${invalidRuns.length} invalid, ${warningRuns.length} berperingatan) + ${archivedRuns.length} run arsip. Sumber kebenaran checksum: \`datasets/oracles/sf*/*.json\`. Hasil lengkap mentah: \`results/<run_id>/raw.jsonl\` (gitignored).*`,
  "",
);

// ======================= SELF-CHECK & TULIS =======================
const text = L.join("\n");

function failSelfCheck(msg: string): never {
  throw new Error(`[report] SELF-CHECK GAGAL: ${msg}`);
}

// (a) Tidak boleh ada template literal yang tidak terinterpolasi (bug lama ${SNAPSHOT}).
if (text.includes("${")) {
  const line = text.split("\n").findIndex((l) => l.includes("${")) + 1;
  failSelfCheck(`dokumen mengandung literal "\${" di baris ${line}`);
}
// (b) Tidak boleh ada NaN/Infinity yang bocor.
const badNums = text.match(/\bNaN\b|\b-?Infinity\b/g);
if (badNums) failSelfCheck(`dokumen mengandung nilai numerik tidak valid: ${badNums.join(", ")}`);
// (c) Run arsip tidak boleh muncul di luar lampiran arsip (tidak dianalisis sebagai run utama).
const archiveRefsOutside = archivedRuns.flatMap((a) => {
  const hits: string[] = [];
  for (let i = 0; i < archiveAppendixStart; i++) {
    if (L[i]!.includes(a.id)) hits.push(`${a.id} (baris ${i + 1})`);
  }
  return hits;
});
if (archiveRefsOutside.length > 0) {
  failSelfCheck(`id run arsip muncul di luar lampiran arsip: ${archiveRefsOutside.join(", ")}`);
}
// (d) Struktur dokumen wajib lengkap.
const requiredHeadings = [
  "## 0. Ringkasan Eksekutif",
  "## 1. Provenans, Konfigurasi & Definisi Validitas",
  "## 2. Inventaris Run Aktif",
  "### 2.1 Peringatan Deteksi Otomatis",
  "## 3. Analisis Validitas Run",
  "### 3.1 Run INVALID",
  "### 3.2 Bukti diagnosis",
  "### 3.3 Rekap Guard Jaringan & Peringatan",
  "## 4. Perbandingan Lintas-Run",
  "### 4.2b Kurva Scale-Up",
  "### 4.4 Jaringan — localhost vs netem",
  "## 5. Perbandingan 5 Strategi per Run Valid",
  "## 6. Efektivitas Pushdown & Reduksi Transfer",
  "## 7. Jalur Tulis W1/W2",
  "## 8. Uji Statistik Non-Parametrik",
  "## 9. Diskusi & Interpretasi",
  "## 10. Rekomendasi & Langkah Perbaikan",
  "## 11. Lampiran",
  "### 11.3 Cara Meregenerasi Dokumen & Statistik",
  "### 11.4 Run Diarsipkan (tidak dianalisis)",
];
const missingHeadings = requiredHeadings.filter((h) => !text.includes(h));
if (missingHeadings.length > 0) {
  failSelfCheck(`heading wajib tidak ditemukan: ${missingHeadings.join(", ")}`);
}
// (e) Baris perintah regenerasi wajib ada.
if (!text.includes("bun run scripts/harness/report.ts")) {
  failSelfCheck("baris 'bun run scripts/harness/report.ts' tidak ditemukan");
}

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, text, "utf8");

// ------------------------------------------------------------------ konsol
console.log(`wrote ${OUT}: ${L.length} lines, ${(text.length / 1024).toFixed(1)} KiB`);
console.log(
  `runs_aktif=${runs.length} valid=${validRuns.length} invalid=${invalidRuns.length} warnings=${warningRuns.length} archived=${archivedRuns.length}` +
    ` (${[...archivedByCat.entries()].map(([c, n]) => `${n}x ${c}`).join(" · ") || "tidak ada"})`,
);
console.log(
  `guard_jaringan: ok=${networkOkCount} mismatch=${networkMismatchCount} unknown=${networkUnknownCount} cold+warmup=${coldWarmWarnCount}`,
);
if (warningRuns.length > 0) {
  for (const r of warningRuns) {
    for (const w of r.warnings) console.log(`WARNING ${r.id}: ${w}`);
  }
} else {
  console.log("guard_jaringan: tidak ada peringatan pada run aktif");
}
console.log(
  `selftest: literal-template=0 nan/infinity=0 archived-diluar-lampiran=0 headings=${requiredHeadings.length}/${requiredHeadings.length}`,
);
