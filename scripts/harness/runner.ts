// =============================================================================
// scripts/harness/runner.ts — Matrix runner benchmark Tahap C (dv-middleware)
//
// Tanggung jawab (lihat `.run/TAHAP_C_HARNESS_CONTRACT.md`):
//   1. Parse CLI + `scripts/cpu-map.env` (BUN_CPUS/K6_CPUS, bisa di-override env).
//   2. Validasi mediator `GET /v1/health` (kecuali `--dry-run`).
//   3. Bangun daftar sel matriks per profil (smoke/pilot/full), acak deterministik
//      dengan PRNG `--seed`.
//   4. Per sel: reset metrik → sampler "sebelum" → `taskset -c <K6_CPUS> k6 run
//      --quiet --summary-export ... --env ... benchmarks/k6/<scenario>.js` →
//      parse baris `DV_ITER` (logrus wrapper) → gabung sampler "sesudah" →
//      append `IterationRecord` ke `results/<run_id>/raw.jsonl`.
//   5. Simpan summary-export k6 ke `results/<run_id>/k6/<cellId>.json`.
//   6. Cleanup defensif rentang ID uji 920001–920100 / 9200001–9200100 via
//      driver `pg`/`mongodb` setelah sel tulis, di awal, dan di akhir run.
//   7. Tulis `meta.json` (RunMetadata) di awal + ringkasan konsol di akhir.
//
// `--dry-run`: hanya bangun matriks + tulis meta.json + cetak sel; TIDAK
// menghubungi k6/DB/mediator (dipakai Wave 1 untuk uji tanpa mediator 8787).
//
// Semua import `src/config.ts` bersifat READ-ONLY (kredensial cleanup); runner
// tidak pernah memodifikasi logika mediator maupun data di luar rentang uji.
// =============================================================================

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";

import { MongoClient } from "mongodb";
import { Pool } from "pg";

import {
  loadConfig,
  mongoUri,
  postgresUrl,
  type AppConfig,
} from "../../src/config.ts";
import {
  createJsonlWriter,
  createRunDir,
  formatRunTimestamp,
  makeRunId,
  writeMeta,
  type JsonlWriter,
} from "./jsonl.ts";
import {
  DEFAULT_AUTH_TOKEN,
  DEFAULT_BASE_URL,
  DEFAULT_CPU_MAP,
  HARNESS_RANGES,
  KNOWN_SF,
  MODE_DEFAULTS,
  READ_SCENARIOS,
  RUN_MODES,
  SMOKE_READ_STRATEGIES,
  STRATEGIES,
  WRITE_CELL_STRATEGY,
  WRITE_SCENARIOS,
  type CacheMode,
  type CellStatus,
  type CellSummary,
  type CleanupReport,
  type DvIterPayload,
  type IterationRecord,
  type IterationSampler,
  type MatrixCell,
  type NetworkProfile,
  type ParsedK6Output,
  type ReadScenario,
  type RunConfig,
  type RunMatrix,
  type RunMetadata,
  type RunMode,
  type ScenarioId,
  type Strategy,
} from "./types.ts";
import {
  Sampler,
  mediatorHealth,
  type HealthResult,
} from "./sampler.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const DV_ITER_PREFIX = "DV_ITER ";
const DV_SUMMARY_PREFIX = "DV_SUMMARY ";
const WRITE_STRATEGY_MARKER = WRITE_CELL_STRATEGY;

// =============================================================================
// Utilities kecil
// =============================================================================

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function nullableBool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isReadScenario(scenario: ScenarioId): scenario is ReadScenario {
  return scenario === "q1" || scenario === "q2" || scenario === "q3" || scenario === "q4";
}

function isWriteScenario(scenario: ScenarioId): boolean {
  return scenario === "w1" || scenario === "w2";
}

function sumRecord(values: Record<string, number>): number {
  let total = 0;
  for (const value of Object.values(values)) total += finiteNumber(value);
  return total;
}

function round3(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : 0;
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

// =============================================================================
// CLI
// =============================================================================

export const USAGE = `dv-middleware harness runner (Tahap C) — matrix benchmark + JSONL

Usage:
  bun run scripts/harness/runner.ts [flags]

Flags:
  --mode <smoke|pilot|full>   Profil matriks (default: smoke)
  --sf <nilai[,nilai...]>     Scale factor (default: 0.01)
  --network <localhost|netem> Profil jaringan mediator (default: localhost)
  --cache <warm|cold>         Mode cache OS (default: warm)
  --warmup <n>                Iterasi warm-up per sel (default: smoke=2, pilot/full=5)
  --iters <n>                 Iterasi terukur per sel (default: smoke=5, pilot/full=10)
  --seed <n>                  Seed acak urutan sel (default: 42)
  --base-url <url>            Base URL mediator (default: ${DEFAULT_BASE_URL})
  --auth-token <token>        Bearer token (default: env DV_API_TOKEN / "${DEFAULT_AUTH_TOKEN}")
  --run-id <id>               Override run_id (default: env DV_RUN_ID / run-<ts>-<mode>-<network>-<cache>)
  --run-id-out <path>         Tulis run_id final ke <path> (dipakai run_matrix.sh)
  --max-cells <n>             Batasi jumlah sel SETELAH shuffle (default 0 = semua; env DV_MAX_CELLS).
                              Guard eksekusi scale-up berat (mis. SF1: hanya 15 sel aman/cepat).
  --dry-run                   Hanya bangun matriks + tulis meta.json + cetak sel
  -h, --help                  Tampilkan bantuan

Contoh:
  bun run scripts/harness/runner.ts --mode smoke --sf 0.01 --network localhost --cache warm \\
      --warmup 2 --iters 5 --seed 42
  bun run scripts/harness/runner.ts --mode smoke --dry-run

Env override: DV_MODE, DV_SF, DV_NETWORK, DV_CACHE, DV_WARMUP, DV_ITERS, DV_SEED,
DV_BASE_URL, DV_API_TOKEN, DV_RUN_ID, DV_K6_BIN, DV_CELL_TIMEOUT_MS,
DV_SAMPLER_POLL_MS, BUN_CPUS, K6_CPUS.

Output (kontrak §2/§3.3):
  results/<run_id>/raw.jsonl   satu IterationRecord per iterasi terukur
  results/<run_id>/meta.json   RunMetadata
  results/<run_id>/k6/*.json   summary-export k6 per sel
Runner mencetak baris terakhir \`RUN_ID=<id>\` dan \`RESULTS_DIR=<path>\` untuk
dipakai orchestration/run_matrix.sh saat memanggil summarize.ts.`;

export interface ParsedCli {
  config: RunConfig;
  help: boolean;
  errors: string[];
  warnings: string[];
}

function envString(name: string): string | undefined {
  const raw = process.env[name];
  return raw === undefined || raw.trim() === "" ? undefined : raw.trim();
}

function envInt(name: string): number | undefined {
  const raw = envString(name);
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isRunMode(value: string): value is RunMode {
  return (RUN_MODES as readonly string[]).includes(value);
}

function isNetwork(value: string): value is NetworkProfile {
  return value === "localhost" || value === "netem";
}

function isCacheMode(value: string): value is CacheMode {
  return value === "warm" || value === "cold";
}

/** Parse satu argumen `--flag=value` / `--flag value`; null bila bukan flag nilai. */
interface RawArgs {
  values: Map<string, string>;
  flags: Set<string>;
  errors: string[];
}

function parseRawArgs(argv: string[]): RawArgs {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const errors: string[] = [];
  const takesValue = new Set([
    "mode",
    "sf",
    "network",
    "cache",
    "warmup",
    "iters",
    "seed",
    "base-url",
    "auth-token",
    "run-id",
    "k6-bin",
    "cell-timeout-ms",
    "sampler-poll-ms",
    "max-cells",
    "run-id-out",
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "-h" || arg === "--help") {
      flags.add("help");
      continue;
    }
    if (!arg.startsWith("--")) {
      errors.push(`argumen tidak dikenal: ${arg}`);
      continue;
    }
    let name = arg.slice(2);
    let value: string | undefined;
    const eq = name.indexOf("=");
    if (eq >= 0) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (takesValue.has(name)) {
      if (value === undefined) {
        const next = argv[index + 1];
        if (next === undefined || next.startsWith("--")) {
          errors.push(`flag --${name} membutuhkan nilai`);
          continue;
        }
        value = next;
        index += 1;
      }
      values.set(name, value);
    } else if (name === "dry-run" || name === "fallback-summary") {
      flags.add(name);
    } else {
      errors.push(`flag tidak dikenal: --${name}`);
    }
  }
  return { values, flags, errors };
}

function parseBoundedInt(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  errors: string[],
): number {
  if (raw === undefined) return fallback;
  if (!/^-?\d+$/.test(raw.trim())) {
    errors.push(`--${name} harus integer, dapat: ${raw}`);
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  if (value < min || value > max) {
    errors.push(`--${name} harus di rentang ${min}..${max}, dapat: ${value}`);
    return fallback;
  }
  return value;
}

/** Parse CLI + env menjadi RunConfig. Fungsi murni (tidak menyentuh I/O). */
export function parseCli(argv: string[], repoRoot: string = REPO_ROOT): ParsedCli {
  const raw = parseRawArgs(argv);
  const errors = [...raw.errors];
  const warnings: string[] = [];

  if (raw.flags.has("help")) {
    return {
      config: {
        mode: "smoke",
        sfs: ["0.01"],
        sf: "0.01",
        network: "localhost",
        cacheMode: "warm",
        warmup: 2,
        iters: 5,
        seed: 42,
        baseUrl: DEFAULT_BASE_URL,
        authToken: DEFAULT_AUTH_TOKEN,
        dryRun: true,
        fallbackSummary: false,
        repoRoot,
        runId: makeRunId({ mode: "smoke", network: "localhost", cacheMode: "warm" }),
        k6Bin: "k6",
        k6Cpus: DEFAULT_CPU_MAP.k6,
        bunCpus: DEFAULT_CPU_MAP.bun,
        cellTimeoutMs: 900_000,
        samplerPollMs: 0,
      },
      help: true,
      errors,
      warnings,
    };
  }

  const modeRaw = raw.values.get("mode") ?? envString("DV_MODE") ?? "smoke";
  const mode: RunMode = isRunMode(modeRaw) ? modeRaw : "smoke";
  if (!isRunMode(modeRaw)) errors.push(`--mode harus smoke|pilot|full, dapat: ${modeRaw}`);

  const networkRaw = raw.values.get("network") ?? envString("DV_NETWORK") ?? "localhost";
  const network: NetworkProfile = isNetwork(networkRaw) ? networkRaw : "localhost";
  if (!isNetwork(networkRaw)) errors.push(`--network harus localhost|netem, dapat: ${networkRaw}`);

  const cacheRaw = raw.values.get("cache") ?? envString("DV_CACHE") ?? "warm";
  const cacheMode: CacheMode = isCacheMode(cacheRaw) ? cacheRaw : "warm";
  if (!isCacheMode(cacheRaw)) errors.push(`--cache harus warm|cold, dapat: ${cacheRaw}`);

  const sfRaw = raw.values.get("sf") ?? envString("DV_SF") ?? "0.01";
  const sfs = [...new Set(sfRaw.split(",").map((part) => part.trim()).filter((part) => part !== ""))];
  if (sfs.length === 0) errors.push("--sf tidak boleh kosong");
  for (const sf of sfs) {
    if (!/^\d+(\.\d+)?$/.test(sf)) errors.push(`--sf bukan angka valid: ${sf}`);
    else if (!(KNOWN_SF as readonly string[]).includes(sf)) {
      warnings.push(
        `SF ${sf} tidak ada di daftar oracle dikenal (${KNOWN_SF.join(", ")}) — pastikan data & oracle tersedia`,
      );
    }
  }

  const defaults = MODE_DEFAULTS[mode];
  const warmup = parseBoundedInt(
    "warmup",
    raw.values.get("warmup") ?? (envInt("DV_WARMUP") !== undefined ? String(envInt("DV_WARMUP")) : undefined),
    defaults.warmup,
    0,
    1_000,
    errors,
  );
  const iters = parseBoundedInt(
    "iters",
    raw.values.get("iters") ?? (envInt("DV_ITERS") !== undefined ? String(envInt("DV_ITERS")) : undefined),
    defaults.iters,
    1,
    1_000,
    errors,
  );
  if (warmup + iters > 2_000) errors.push(`warmup+iters terlalu besar: ${warmup + iters}`);

  const seed = parseBoundedInt(
    "seed",
    raw.values.get("seed") ?? envString("DV_SEED"),
    42,
    Number.MIN_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER,
    errors,
  );

  const baseUrl = raw.values.get("base-url") ?? envString("DV_BASE_URL") ?? DEFAULT_BASE_URL;
  const authToken = raw.values.get("auth-token") ?? envString("DV_API_TOKEN") ?? DEFAULT_AUTH_TOKEN;
  const k6Bin = raw.values.get("k6-bin") ?? envString("DV_K6_BIN") ?? "k6";
  const cellTimeoutMs = parseBoundedInt(
    "cell-timeout-ms",
    raw.values.get("cell-timeout-ms") ?? envString("DV_CELL_TIMEOUT_MS"),
    900_000,
    1_000,
    24 * 60 * 60 * 1000,
    errors,
  );
  const samplerPollMs = parseBoundedInt(
    "sampler-poll-ms",
    raw.values.get("sampler-poll-ms") ?? envString("DV_SAMPLER_POLL_MS"),
    0,
    0,
    60_000,
    errors,
  );
  const maxCells = parseBoundedInt(
    "max-cells",
    raw.values.get("max-cells") ?? envString("DV_MAX_CELLS"),
    0,
    0,
    10_000,
    errors,
  );

  const runIdInput =
    raw.values.get("run-id") ?? envString("DV_RUN_ID") ?? makeRunId({ mode, network, cacheMode });
  if (/\s/.test(runIdInput)) errors.push(`--run-id tidak boleh mengandung spasi: ${runIdInput}`);

  if (mode === "smoke") {
    const compliant = sfs.length === 1 && sfs[0] === "0.01" && network === "localhost" && cacheMode === "warm";
    if (!compliant) {
      warnings.push(
        "kontrak §2: profil smoke = SF0.01 + localhost + warm — argumen menyimpang (lanjut sesuai argumen)",
      );
    }
  }

  const sf = sfs.join(",");
  const config: RunConfig = {
    mode,
    sfs,
    sf,
    network,
    cacheMode,
    warmup,
    iters,
    seed,
    baseUrl,
    authToken,
    dryRun: raw.flags.has("dry-run"),
    fallbackSummary: raw.flags.has("fallback-summary"),
    repoRoot,
    runId: runIdInput,
    k6Bin,
    k6Cpus: DEFAULT_CPU_MAP.k6,
    bunCpus: DEFAULT_CPU_MAP.bun,
    cellTimeoutMs,
    samplerPollMs,
    maxCells,
    runIdOutPath: raw.values.get("run-id-out") ?? envString("DV_RUN_ID_OUT"),
  };
  return { config, help: false, errors, warnings };
}

// =============================================================================
// CPU map (scripts/cpu-map.env)
// =============================================================================

export interface CpuMap {
  bun: string;
  k6: string;
  all: Record<string, string>;
  source: string;
  warnings: string[];
}

function stripInlineComment(value: string): string {
  const hash = value.indexOf("#");
  return hash >= 0 ? value.slice(0, hash) : value;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parse `scripts/cpu-map.env` (baris `export NAME="value" # komentar`).
 * `process.env.BUN_CPUS` / `process.env.K6_CPUS` menimpa nilai file.
 */
export function loadCpuMap(repoRoot: string = REPO_ROOT): CpuMap {
  const path = resolve(repoRoot, "scripts/cpu-map.env");
  const all: Record<string, string> = {};
  const warnings: string[] = [];
  let source = "default";
  if (existsSync(path)) {
    source = "scripts/cpu-map.env";
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
      const match = /^\s*export\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (match === null) continue;
      const name = match[1]!;
      const rawValue = stripInlineComment(match[2] ?? "");
      const value = unquote(rawValue);
      if (value !== "") all[name] = value;
    }
  } else {
    warnings.push(`scripts/cpu-map.env tidak ditemukan — memakai default BUN=${DEFAULT_CPU_MAP.bun}, K6=${DEFAULT_CPU_MAP.k6}`);
  }

  const envBun = envString("BUN_CPUS");
  const envK6 = envString("K6_CPUS");
  const bun = envBun ?? all.BUN_CPUS ?? DEFAULT_CPU_MAP.bun;
  const k6 = envK6 ?? all.K6_CPUS ?? DEFAULT_CPU_MAP.k6;
  if (envBun !== undefined) source += " + env BUN_CPUS";
  if (envK6 !== undefined) source += " + env K6_CPUS";

  const validCpuList = /^\d+(?:[,-]\d+)*$/;
  if (!validCpuList.test(bun)) {
    warnings.push(`BUN_CPUS tidak valid (${bun}) — fallback ke ${DEFAULT_CPU_MAP.bun}`);
  }
  if (!validCpuList.test(k6)) {
    warnings.push(`K6_CPUS tidak valid (${k6}) — fallback ke ${DEFAULT_CPU_MAP.k6}`);
  }
  return {
    bun: validCpuList.test(bun) ? bun : DEFAULT_CPU_MAP.bun,
    k6: validCpuList.test(k6) ? k6 : DEFAULT_CPU_MAP.k6,
    all,
    source,
    warnings,
  };
}

// =============================================================================
// Matriks + seeded shuffle (deterministik)
// =============================================================================

/** PRNG mulberry32 (32-bit). Deterministik lintas run/platform untuk seed sama. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Fisher–Yates dengan PRNG seeded; mengembalikan array baru. */
export function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const out = items.slice();
  const rand = mulberry32(seed);
  for (let index = out.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rand() * (index + 1));
    const value = out[index]!;
    out[index] = out[swap]!;
    out[swap] = value;
  }
  return out;
}

export interface MatrixBuildInput {
  mode: RunMode;
  sfs: string[];
  network: NetworkProfile;
  cacheMode: CacheMode;
}

/**
 * Daftar sel kanonik (belum diacak) per profil:
 *   smoke : Q1–Q4 × {proposed,no_pushdown} + w1 + w2                  = 10 sel
 *   pilot : Q1–Q4 × 5 strategi + w1 + w2                              = 22 sel
 *   full  : idem pilot, untuk setiap SF × network × cache yang diminta (orkestrasi
 *           outer `run_matrix.sh` yang memutar kombinasi mediator/netem/cold).
 */
export function buildMatrix(input: MatrixBuildInput): MatrixCell[] {
  const readStrategies: readonly Strategy[] =
    input.mode === "smoke" ? SMOKE_READ_STRATEGIES : STRATEGIES;
  const cells: MatrixCell[] = [];
  for (const sf of input.sfs) {
    for (const scenario of READ_SCENARIOS) {
      for (const strategy of readStrategies) {
        cells.push({
          id: `${scenario}__${strategy}`,
          scenario,
          strategy,
          sf,
          network: input.network,
          cacheMode: input.cacheMode,
        });
      }
    }
    for (const scenario of WRITE_SCENARIOS) {
      cells.push({
        id: `${scenario}__${WRITE_STRATEGY_MARKER}`,
        scenario,
        strategy: WRITE_STRATEGY_MARKER,
        sf,
        network: input.network,
        cacheMode: input.cacheMode,
      });
    }
  }
  return cells;
}

/** Matriks run dengan urutan sel teracak deterministik. */
export function buildRunMatrix(
  input: MatrixBuildInput & { warmup: number; iters: number; seed: number; maxCells?: number },
): RunMatrix {
  const shuffled = seededShuffle(buildMatrix(input), input.seed);
  const limit =
    input.maxCells !== undefined && input.maxCells > 0
      ? Math.min(input.maxCells, shuffled.length)
      : shuffled.length;
  const cells = shuffled.slice(0, limit);
  return {
    mode: input.mode,
    sf: input.sfs.join(","),
    network: input.network,
    cacheMode: input.cacheMode,
    warmup: input.warmup,
    iters: input.iters,
    seed: input.seed,
    cells,
  };
}

// =============================================================================
// Oracle & path skrip k6
// =============================================================================

export interface OracleExpectation {
  scenario: ReadScenario;
  sf: string;
  rowCount: number | null;
  checksum: string | null;
  source: string | null;
  error: string | null;
}

/** "0.01" → "001", "0.1" → "01" (nama direktori `datasets/oracles/sf<key>`). */
export function sfKey(sf: string): string {
  return sf.replace(/\./g, "");
}

export function oraclePathFor(repoRoot: string, sf: string, scenario: ReadScenario): string {
  return resolve(repoRoot, "datasets/oracles", `sf${sfKey(sf)}`, `${scenario}.json`);
}

export function scenarioPathFor(repoRoot: string, scenario: ScenarioId): string {
  return resolve(repoRoot, "benchmarks/scenarios", `${scenario}.json`);
}

export function k6ScriptPathFor(repoRoot: string, scenario: ScenarioId): string {
  return resolve(repoRoot, "benchmarks/k6", `${scenario}.js`);
}

function readOracleFile(path: string): { rowCount: number; checksum: string } | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const rowCount = nullableNumber(parsed.rowCount);
    const checksum = nullableString(parsed.checksum) ?? nullableString(parsed.sha256);
    if (rowCount === null || checksum === null) return null;
    return { rowCount, checksum: checksum.startsWith("sha256:") ? checksum : `sha256:${checksum}` };
  } catch {
    return null;
  }
}

/**
 * Baca oracle SF+skenario. Prioritas: `datasets/oracles/sf<key>/<scenario>.json`
 * lalu fallback `benchmarks/oracles/<sf>.json` (`scenarios.<scenario>`).
 */
export function loadOracleExpectation(
  repoRoot: string,
  sf: string,
  scenario: ReadScenario,
): OracleExpectation {
  const primary = oraclePathFor(repoRoot, sf, scenario);
  const direct = readOracleFile(primary);
  if (direct !== null) {
    return { scenario, sf, rowCount: direct.rowCount, checksum: direct.checksum, source: primary, error: null };
  }
  const fallbackPath = resolve(repoRoot, "benchmarks/oracles", `${sf}.json`);
  if (existsSync(fallbackPath)) {
    try {
      const parsed = JSON.parse(readFileSync(fallbackPath, "utf8")) as Record<string, unknown>;
      const scenarios = isObject(parsed.scenarios) ? parsed.scenarios : {};
      const node = isObject(scenarios[scenario]) ? (scenarios[scenario] as Record<string, unknown>) : null;
      const rowCount = node === null ? null : nullableNumber(node.rowCount);
      const rawChecksum = node === null ? null : nullableString(node.checksum);
      if (rowCount !== null && rawChecksum !== null) {
        return {
          scenario,
          sf,
          rowCount,
          checksum: rawChecksum.startsWith("sha256:") ? rawChecksum : `sha256:${rawChecksum}`,
          source: fallbackPath,
          error: null,
        };
      }
    } catch {
      /* jatuh ke error di bawah */
    }
  }
  return {
    scenario,
    sf,
    rowCount: null,
    checksum: null,
    source: null,
    error: `oracle tidak ditemukan: ${primary} (atau ${fallbackPath})`,
  };
}

// =============================================================================
// Parser DV_ITER (logrus wrapper) — kontrak §3.2
// =============================================================================

/** Unescape string Go-quoted dari logrus menjadi teks mentah. */
export function decodeGoQuoted(inner: string): string | null {
  try {
    const value = JSON.parse(`"${inner}"`) as unknown;
    if (typeof value === "string") return value;
  } catch {
    /* fallback di bawah */
  }
  try {
    // Go dapat memakai \xNN untuk byte non-printable; JSON memakai \u00NN.
    const patched = inner.replace(/\\x([0-9a-fA-F]{2})/g, "\\u00$1");
    const value = JSON.parse(`"${patched}"`) as unknown;
    if (typeof value === "string") return value;
  } catch {
    /* gagal total */
  }
  return null;
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Parse satu baris yang memuat `DV_ITER `:
 *   1. Format logrus nyata (contract §3.2):
 *      `time="..." level=info msg="DV_ITER {json-escaped}" source=console`
 *   2. Fallback baris mentah/stdout: `DV_ITER {json}` (mis. handleSummary/stdout).
 * Mengembalikan null bila bukan baris DV_ITER atau gagal parse.
 */
export function parseDvIterLine(line: string): DvIterPayload | null {
  if (!line.includes(DV_ITER_PREFIX)) return null;
  const candidates: string[] = [];

  const logrusMatch =
    /msg="(DV_ITER .*)"\s+source=console\s*$/.exec(line) ??
    /msg="(DV_ITER .*)"\s*$/.exec(line);
  if (logrusMatch !== null && logrusMatch[1] !== undefined) {
    const decoded = decodeGoQuoted(logrusMatch[1]);
    if (decoded !== null && decoded.startsWith(DV_ITER_PREFIX)) {
      candidates.push(decoded.slice(DV_ITER_PREFIX.length));
    }
  }

  const marker = line.indexOf(DV_ITER_PREFIX);
  if (marker >= 0) {
    const tail = line
      .slice(marker + DV_ITER_PREFIX.length)
      .trimEnd()
      .replace(/\s+source=\S+\s*$/, "");
    candidates.push(tail);
  }

  for (const candidate of candidates) {
    const parsed = tryParseJson(candidate);
    if (isObject(parsed)) return parsed as DvIterPayload;
  }
  return null;
}

/** Parse seluruh output k6 satu sel: DV_ITER (stderr utama) + DV_SUMMARY (stdout). */
export function parseK6Output(stdout: string, stderr: string): ParsedK6Output {
  const records: DvIterPayload[] = [];
  const parseFailures: string[] = [];
  let dvIterLinesSeen = 0;

  const consumeIterLines = (text: string): void => {
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.includes(DV_ITER_PREFIX)) continue;
      dvIterLinesSeen += 1;
      const payload = parseDvIterLine(line);
      if (payload === null) parseFailures.push(line.slice(0, 300));
      else records.push(payload);
    }
  };
  consumeIterLines(stderr);
  consumeIterLines(stdout);

  let dvSummary: unknown | null = null;
  const consumeSummary = (text: string): void => {
    if (dvSummary !== null) return;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      const marker = line.indexOf(DV_SUMMARY_PREFIX);
      if (marker < 0) continue;
      const tail = line.slice(marker + DV_SUMMARY_PREFIX.length).trim();
      const parsed = tryParseJson(tail);
      if (parsed !== undefined) {
        dvSummary = parsed;
        return;
      }
      const decoded = decodeGoQuoted(tail);
      if (decoded !== null) {
        const reparsed = tryParseJson(decoded);
        if (reparsed !== undefined) {
          dvSummary = reparsed;
          return;
        }
      }
    }
  };
  consumeSummary(stdout);
  consumeSummary(stderr);

  return {
    records,
    dvSummary,
    dvIterLinesSeen,
    parseFailures,
    stdout,
    stderr,
  };
}

/** Normalisasi satu payload DV_ITER → `IterationRecord` (skema kontrak §3.3). */
export function toIterationRecord(input: {
  runId: string;
  cell: MatrixCell;
  payload: DvIterPayload;
  sampler: IterationSampler;
  sequence: number;
}): IterationRecord {
  const { runId, cell, payload, sampler, sequence } = input;
  const kind = payload.kind === "write" || isWriteScenario(cell.scenario) ? "write" : "read";

  const extras: IterationRecord["extras"] = {
    mutationStatus: nullableString(payload.mutationStatus),
    probeOk: nullableBool(payload.probeOk),
    stalenessMs: nullableNumber(payload.stalenessMs),
    compensationOk: nullableBool(payload.compensationOk),
    retryOk: nullableBool(payload.retryOk),
  };
  if (hasOwn(payload, "idempotencyOk")) extras.idempotencyOk = nullableBool(payload.idempotencyOk);
  if (hasOwn(payload, "duplicateFree")) extras.duplicateFree = nullableBool(payload.duplicateFree);
  if (hasOwn(payload, "recoveryMs")) extras.recoveryMs = nullableNumber(payload.recoveryMs);

  const rawTimestamp = nullableString(payload.timestamp);
  const timestamp =
    rawTimestamp !== null && !Number.isNaN(Date.parse(rawTimestamp))
      ? rawTimestamp
      : new Date().toISOString();

  const iteration =
    typeof payload.iteration === "number" && Number.isInteger(payload.iteration)
      ? payload.iteration
      : sequence;

  return {
    runId,
    cell,
    kind,
    iteration,
    warmup: payload.warmup === true,
    latencyMs: round3(finiteNumber(payload.latencyMs)),
    httpStatus: Math.trunc(finiteNumber(payload.httpStatus)),
    correctnessOk: payload.correctnessOk === true,
    rowCount: nullableNumber(payload.rowCount),
    expectedRowCount: nullableNumber(payload.expectedRowCount),
    checksum: nullableString(payload.checksum),
    expectedChecksum: nullableString(payload.expectedChecksum),
    metrics: {
      rowsScanned:
        typeof payload.rowsScanned === "number" && Number.isFinite(payload.rowsScanned)
          ? Math.round(payload.rowsScanned)
          : Math.round(sumRecord(sampler.sourceRows as unknown as Record<string, number>)),
      bytesTransferred:
        typeof payload.bytesTransferred === "number" && Number.isFinite(payload.bytesTransferred)
          ? Math.round(payload.bytesTransferred)
          : Math.round(sumRecord(sampler.sourceBytes as unknown as Record<string, number>)),
      rssMb: round3(
        typeof payload.rssMb === "number" && Number.isFinite(payload.rssMb)
          ? payload.rssMb
          : sampler.peakRssMb,
      ),
    },
    sampler,
    extras,
    error:
      payload.error === null || payload.error === undefined
        ? null
        : typeof payload.error === "string"
          ? payload.error
          : String(payload.error),
    timestamp,
  };
}

// =============================================================================
// Eksekusi subprocess (k6, drop_caches, version)
// =============================================================================

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

/** Jalankan perintah (buffered) dengan timeout + kill SIGKILL. */
export async function runCommand(
  command: string[],
  opts: { cwd?: string; timeoutMs?: number; env?: Record<string, string | undefined> } = {},
): Promise<CommandResult> {
  const startedAt = performance.now();
  const proc = Bun.spawn(command, {
    cwd: opts.cwd ?? REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: opts.env ?? process.env,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      /* sudah exit */
    }
  }, opts.timeoutMs ?? 120_000);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
      new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
    ]);
    const exitCode = await proc.exited;
    return {
      exitCode,
      stdout,
      stderr,
      timedOut,
      durationMs: Math.round(performance.now() - startedAt),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** `k6 version` (read-only) untuk meta.json. */
export function readK6Version(k6Bin: string): string {
  try {
    const result = Bun.spawnSync([k6Bin, "version"]);
    if (result.exitCode !== 0) return `unavailable (exit=${result.exitCode})`;
    const first = result.stdout.toString().split(/\r?\n/).find((line) => line.trim() !== "");
    return first?.trim() ?? "unknown";
  } catch (error) {
    return `unavailable (${(error as Error).message})`;
  }
}

/** `git rev-parse --short HEAD` (read-only). */
export function readGitCommit(repoRoot: string = REPO_ROOT): string {
  try {
    const result = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: repoRoot });
    if (result.exitCode !== 0) return "unknown";
    return result.stdout.toString().trim() || "unknown";
  } catch {
    return "unknown";
  }
}

/** Env per sel untuk k6 (kontrak §3.1; tambahan ORACLE_PATH/SCENARIO_PATH). */
export function buildK6Env(input: {
  cfg: RunConfig;
  cell: MatrixCell;
  expected: OracleExpectation | null;
  runId: string;
}): Record<string, string> {
  const { cfg, cell, expected, runId } = input;
  const env: Record<string, string> = {
    BASE_URL: cfg.baseUrl,
    AUTH_TOKEN: cfg.authToken,
    SCENARIO: cell.scenario,
    STRATEGY: cell.strategy,
    SF: cell.sf,
    WARMUP_ITERS: String(cfg.warmup),
    MEASURED_ITERS: String(cfg.iters),
    RUN_ID: runId,
    NETWORK: cell.network,
    CACHE_MODE: cell.cacheMode,
    CELL_ID: cell.id,
    SCENARIO_PATH: scenarioPathFor(cfg.repoRoot, cell.scenario),
  };
  if (isReadScenario(cell.scenario)) {
    const expectedRowCount = expected?.rowCount ?? null;
    env.EXPECTED_CHECKSUM = expected?.checksum ?? "";
    env.EXPECTED_ROWCOUNT = expectedRowCount === null ? "" : String(expectedRowCount);
    env.ORACLE_PATH = oraclePathFor(cfg.repoRoot, cell.sf, cell.scenario);
  }
  return env;
}

export interface K6CellRun {
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  summaryPath: string;
}

/** Jalankan k6 satu sel dengan CPU pinning `taskset -c <K6_CPUS>`. */
export async function runK6Cell(input: {
  cfg: RunConfig;
  cell: MatrixCell;
  expected: OracleExpectation | null;
  runId: string;
  summaryPath: string;
}): Promise<K6CellRun> {
  const { cfg, cell, expected, runId, summaryPath } = input;
  const scriptPath = k6ScriptPathFor(cfg.repoRoot, cell.scenario);
  const k6Env = buildK6Env({ cfg, cell, expected, runId });
  const args = [
    "taskset",
    "-c",
    cfg.k6Cpus,
    cfg.k6Bin,
    "run",
    "--quiet",
    "--summary-export",
    summaryPath,
  ];
  for (const [key, value] of Object.entries(k6Env)) args.push("--env", `${key}=${value}`);
  args.push(scriptPath);

  const result = await runCommand(args, {
    cwd: cfg.repoRoot,
    timeoutMs: cfg.cellTimeoutMs,
    env: process.env,
  });
  return {
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    stdout: result.stdout,
    stderr: result.stderr,
    summaryPath,
  };
}

/** Nama file summary-export; multi-SF diberi sufiks agar tidak saling menimpa. */
export function summaryFileName(cfg: RunConfig, cell: MatrixCell): string {
  if (cfg.sfs.length > 1) return `${cell.id}__sf${sfKey(cell.sf)}.json`;
  return `${cell.id}.json`;
}

// =============================================================================
// Cold cache
// =============================================================================

/**
 * Mode `--cache cold`: panggil wrapper `orchestration/sudo_dropcaches.sh` (1D).
 * Runner TIDAK memanggil sudo sendiri; bila wrapper tidak ada/gagal → error
 * dengan instruksi manual agar run tidak diam-diam berjalan warm.
 */
export async function prepareColdCache(repoRoot: string = REPO_ROOT): Promise<void> {
  const script = resolve(repoRoot, "orchestration/sudo_dropcaches.sh");
  if (!existsSync(script)) {
    throw new Error(
      `[cold] ${script} tidak ditemukan. Cache cold butuh wrapper 1D; sementara jalankan manual:\n` +
        `  sync && echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null\n` +
        `lalu ulangi runner.`,
    );
  }
  const result = await runCommand(["bash", script], { cwd: repoRoot, timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    throw new Error(
      `[cold] orchestration/sudo_dropcaches.sh exit=${result.exitCode}: ${(result.stderr || result.stdout).trim().slice(0, 400)}\n` +
        `Jalankan manual dari terminal: bash orchestration/sudo_dropcaches.sh (butuh sudo), lalu ulangi runner.`,
    );
  }
}

// =============================================================================
// Cleanup defensif rentang ID uji (kontrak §4)
// =============================================================================

/** Format ringkas report cleanup untuk konsol. */
export function formatCleanupReport(report: CleanupReport): string {
  return (
    `deleted pg.customer=${report.deleted.pgCustomers} pg.orders=${report.deleted.pgOrders} ` +
    `mongo.customer_ext=${report.deleted.mongoCustomerExt} mongo.order_ext=${report.deleted.mongoOrderExt} | ` +
    `remaining pg.customer=${report.remaining.pgCustomers} pg.orders=${report.remaining.pgOrders} ` +
    `mongo.customer_ext=${report.remaining.mongoCustomerExt} mongo.order_ext=${report.remaining.mongoOrderExt} | ` +
    `verifiedZero=${report.verifiedZero} errors=${report.errors.length} (${report.durationMs}ms)`
  );
}

/**
 * Hapus HANYA rentang ID uji harness:
 *   customer 920001..920100 (PG public.customer.c_custkey, Mongo customer_ext.customer_id)
 *   order    9200001..9200100 (PG public.orders.o_orderkey, Mongo order_ext.order_id)
 * lalu verifikasi 0 baris tersisa. TIDAK menyentuh baris lain.
 */
export async function cleanupHarnessRows(
  cfg: AppConfig = loadConfig(),
  opts: { timeoutMs?: number } = {},
): Promise<CleanupReport> {
  const startedAt = performance.now();
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const report: CleanupReport = {
    ranges: HARNESS_RANGES,
    deleted: { pgCustomers: 0, pgOrders: 0, mongoCustomerExt: 0, mongoOrderExt: 0 },
    remaining: { pgCustomers: 0, pgOrders: 0, mongoCustomerExt: 0, mongoOrderExt: 0 },
    verifiedZero: false,
    errors: [],
    durationMs: 0,
  };
  const customerMin = HARNESS_RANGES.customer.min;
  const customerMax = HARNESS_RANGES.customer.max;
  const orderMin = HARNESS_RANGES.order.min;
  const orderMax = HARNESS_RANGES.order.max;

  // ---------- PostgreSQL
  let pool: Pool | null = null;
  try {
    pool = new Pool({
      connectionString: postgresUrl(cfg),
      connectionTimeoutMillis: timeoutMs,
      max: 2,
      application_name: "dv-harness-cleanup",
    });
    const delCustomers = await pool.query(
      "DELETE FROM public.customer WHERE c_custkey BETWEEN $1 AND $2",
      [customerMin, customerMax],
    );
    const delOrders = await pool.query(
      "DELETE FROM public.orders WHERE o_orderkey BETWEEN $1 AND $2",
      [orderMin, orderMax],
    );
    report.deleted.pgCustomers = delCustomers.rowCount ?? 0;
    report.deleted.pgOrders = delOrders.rowCount ?? 0;
    const remainCustomers = await pool.query(
      "SELECT count(*)::int AS n FROM public.customer WHERE c_custkey BETWEEN $1 AND $2",
      [customerMin, customerMax],
    );
    const remainOrders = await pool.query(
      "SELECT count(*)::int AS n FROM public.orders WHERE o_orderkey BETWEEN $1 AND $2",
      [orderMin, orderMax],
    );
    report.remaining.pgCustomers = Number(remainCustomers.rows[0]?.n ?? -1);
    report.remaining.pgOrders = Number(remainOrders.rows[0]?.n ?? -1);
  } catch (error) {
    report.errors.push(`postgres cleanup: ${(error as Error).message}`);
  } finally {
    if (pool !== null) {
      try {
        await pool.end();
      } catch (error) {
        report.errors.push(`postgres close: ${(error as Error).message}`);
      }
    }
  }

  // ---------- MongoDB
  let mongo: MongoClient | null = null;
  try {
    mongo = new MongoClient(mongoUri(cfg), {
      serverSelectionTimeoutMS: timeoutMs,
      connectTimeoutMS: timeoutMs,
    });
    await mongo.connect();
    const db = mongo.db(cfg.endpoints.mongodb.database);
    const customerDel = await db
      .collection("customer_ext")
      .deleteMany({ customer_id: { $gte: customerMin, $lte: customerMax } });
    const orderDel = await db
      .collection("order_ext")
      .deleteMany({ order_id: { $gte: orderMin, $lte: orderMax } });
    report.deleted.mongoCustomerExt = customerDel.deletedCount;
    report.deleted.mongoOrderExt = orderDel.deletedCount;
    report.remaining.mongoCustomerExt = await db
      .collection("customer_ext")
      .countDocuments({ customer_id: { $gte: customerMin, $lte: customerMax } });
    report.remaining.mongoOrderExt = await db
      .collection("order_ext")
      .countDocuments({ order_id: { $gte: orderMin, $lte: orderMax } });
  } catch (error) {
    report.errors.push(`mongodb cleanup: ${(error as Error).message}`);
  } finally {
    if (mongo !== null) {
      try {
        await mongo.close();
      } catch (error) {
        report.errors.push(`mongodb close: ${(error as Error).message}`);
      }
    }
  }

  report.verifiedZero =
    report.errors.length === 0 &&
    report.remaining.pgCustomers === 0 &&
    report.remaining.pgOrders === 0 &&
    report.remaining.mongoCustomerExt === 0 &&
    report.remaining.mongoOrderExt === 0;
  report.durationMs = Math.round(performance.now() - startedAt);
  return report;
}

// =============================================================================
// Fallback summary-export (opsional, default OFF)
// =============================================================================

interface SummaryChecks {
  passes: number;
  fails: number;
}

function collectChecks(node: unknown, acc: SummaryChecks, depth = 0): void {
  if (depth > 6 || !isObject(node)) return;
  const checks = node.checks;
  if (isObject(checks)) {
    for (const value of Object.values(checks)) {
      if (!isObject(value)) continue;
      acc.passes += finiteNumber(value.passes);
      acc.fails += finiteNumber(value.fails);
    }
  }
  const groups = node.groups;
  if (Array.isArray(groups)) {
    for (const group of groups) collectChecks(group, acc, depth + 1);
  }
}

function summaryMetricAvg(summary: unknown, names: readonly string[]): number | null {
  if (!isObject(summary) || !isObject(summary.metrics)) return null;
  for (const name of names) {
    const metric = summary.metrics[name];
    if (!isObject(metric) || !isObject(metric.values)) continue;
    const avg = nullableNumber(metric.values.avg);
    if (avg !== null) return avg;
    const med = nullableNumber(metric.values.med);
    if (med !== null) return med;
  }
  return null;
}

/**
 * Sintesis record minimal dari `--summary-export` bila tidak ada baris DV_ITER
 * (fallback kontrak §3.2; hanya aktif dengan `--fallback-summary`).
 * Latensi memakai rata-rata/median agregat sehingga statistik n>1 identik —
 * TIDAK boleh dianggap pengukuran per-iterasi valid.
 */
export function synthesizeRecordsFromSummary(input: {
  summaryPath: string;
  cell: MatrixCell;
  iters: number;
}): { payloads: DvIterPayload[]; error: string | null } {
  const { summaryPath, cell, iters } = input;
  if (!existsSync(summaryPath)) return { payloads: [], error: `summary-export tidak ada: ${summaryPath}` };
  let summary: unknown = null;
  try {
    summary = JSON.parse(readFileSync(summaryPath, "utf8")) as unknown;
  } catch (error) {
    return { payloads: [], error: `summary-export bukan JSON valid: ${(error as Error).message}` };
  }
  const checks: SummaryChecks = { passes: 0, fails: 0 };
  collectChecks(summary, checks);
  const correctnessOk = checks.passes > 0 && checks.fails === 0;
  const latency = summaryMetricAvg(summary, ["e2e_latency_ms", "http_req_duration"]) ?? 0;
  const rowsScanned = summaryMetricAvg(summary, ["dv_rows_scanned", "rows_scanned"]);
  const bytesTransferred = summaryMetricAvg(summary, ["bytes_transferred", "dv_bytes_transferred"]);
  const rssMb = summaryMetricAvg(summary, ["dv_rss_mb", "rss_mb"]);
  const payloads: DvIterPayload[] = [];
  for (let iteration = 0; iteration < iters; iteration += 1) {
    payloads.push({
      kind: isWriteScenario(cell.scenario) ? "write" : "read",
      scenario: cell.scenario,
      strategy: cell.strategy,
      iteration,
      warmup: false,
      httpStatus: correctnessOk ? (isWriteScenario(cell.scenario) ? 201 : 200) : 0,
      latencyMs: latency,
      correctnessOk,
      rowCount: null,
      expectedRowCount: null,
      checksum: null,
      expectedChecksum: null,
      rowsScanned: rowsScanned ?? undefined,
      bytesTransferred: bytesTransferred ?? undefined,
      rssMb: rssMb ?? undefined,
      error: null,
      timestamp: new Date().toISOString(),
    });
  }
  return { payloads, error: null };
}

// =============================================================================
// Main run
// =============================================================================

function isoNow(): string {
  return new Date().toISOString();
}

async function writeRunMetadata(input: {
  cfg: RunConfig;
  matrix: RunMatrix;
  runId: string;
  runDir: string;
  k6Version: string;
  health: HealthResult | null;
}): Promise<string> {
  const { cfg, matrix, runId, runDir, k6Version, health } = input;
  const meta: RunMetadata = {
    runId,
    mode: cfg.mode,
    network: cfg.network,
    cacheMode: cfg.cacheMode,
    sf: cfg.sf,
    seed: cfg.seed,
    createdAt: isoNow(),
    gitCommit: readGitCommit(cfg.repoRoot),
    host: hostname(),
    cpuMap: { bun: cfg.bunCpus, k6: cfg.k6Cpus },
    warmup: cfg.warmup,
    iters: cfg.iters,
    k6Version,
    mediator: {
      baseUrl: cfg.baseUrl,
      health: health === null ? "skipped" : health.ok ? "ok" : "down",
      healthSnapshot: health === null ? null : health.json,
    },
    matrix: matrix.cells,
  };
  return writeMeta(runDir, meta);
}

function printDryRun(input: { cfg: RunConfig; matrix: RunMatrix; metaPath: string; runDir: string; runId: string }): void {
  const { cfg, matrix, metaPath, runDir, runId } = input;
  console.log("");
  console.log(
    `[dry-run] matriks ${cfg.mode}: ${matrix.cells.length} sel | SF ${cfg.sf} | ${cfg.network} | ${cfg.cacheMode} | ` +
      `warmup=${cfg.warmup} iters=${cfg.iters} seed=${cfg.seed}`,
  );
  console.log(
    `${pad("#", 4)}${pad("cellId", 24)}${pad("scenario", 10)}${pad("strategy", 13)}${pad("sf", 7)}${pad("network", 11)}cache`,
  );
  matrix.cells.forEach((cell, index) => {
    console.log(
      `${pad(String(index + 1), 4)}${pad(cell.id, 24)}${pad(cell.scenario, 10)}${pad(cell.strategy, 13)}` +
        `${pad(cell.sf, 7)}${pad(cell.network, 11)}${cell.cacheMode}`,
    );
  });
  console.log("");
  console.log("meta.json   : " + metaPath);
  console.log("DRY-RUN: tidak menjalankan k6/DB/mediator; matriks + meta.json saja.");
  console.log(`RUN_ID=${runId}`);
  console.log(`RESULTS_DIR=${runDir}`);
}

interface LiveRunResult {
  exitCode: number;
  summaries: CellSummary[];
  records: number;
  correctnessFails: number;
  recordErrors: number;
  fallbackCells: number;
  aborted: boolean;
  warnings: string[];
  fatalError: string | null;
  cleanupOk: boolean;
  durationMs: number;
}

function printCellLine(index: number, total: number, summary: CellSummary): void {
  const badge = summary.status === "ok" ? "ok  " : summary.status;
  console.log(
    `[${pad(`${index + 1}/${total}`, 7)}] ${pad(summary.cellId, 22)} k6=${pad(String(summary.k6ExitCode), 3)} ` +
      `n=${pad(String(summary.records), 3)} fail=${pad(String(summary.correctnessFails), 2)} ` +
      `cleanup=${summary.cleanupOk ? "ok" : "FAIL"} ${pad(String(summary.durationMs) + "ms", 9)} ${badge}` +
      (summary.fallbackUsed ? " [SUMMARY-FALLBACK]" : ""),
  );
}

async function runLive(input: {
  cfg: RunConfig;
  matrix: RunMatrix;
  artifacts: ReturnType<typeof createRunDir>;
  runId: string;
  rawWriter: JsonlWriter;
  warnings: string[];
}): Promise<LiveRunResult> {
  const { cfg, matrix, artifacts, runId, rawWriter, warnings } = input;
  const startedAt = performance.now();
  const sampler = new Sampler({
    baseUrl: cfg.baseUrl,
    token: cfg.authToken,
    pollMs: cfg.samplerPollMs,
    docker: true,
  });
  const summaries: CellSummary[] = [];
  let records = 0;
  let correctnessFails = 0;
  let recordErrors = 0;
  let fallbackCells = 0;
  let aborted = false;
  let cleanupOk = true;
  let fatalError: string | null = null;

  // Oracle per (sf, scenario) — preflight sudah memastikan semua ada.
  const oracleCache = new Map<string, OracleExpectation>();
  for (const cell of matrix.cells) {
    if (!isReadScenario(cell.scenario)) continue;
    const key = `${cell.sf}::${cell.scenario}`;
    if (!oracleCache.has(key)) {
      oracleCache.set(key, loadOracleExpectation(cfg.repoRoot, cell.sf, cell.scenario));
    }
  }

  try {
    for (let index = 0; index < matrix.cells.length; index += 1) {
      const cell = matrix.cells[index]!;
      const cellStartedAt = performance.now();

      // ---------- cold cache (opsional, sebelum reset)
      try {
        if (cfg.cacheMode === "cold") await prepareColdCache(cfg.repoRoot);
      } catch (error) {
        fatalError = (error as Error).message;
        aborted = true;
        break;
      }

      // ---------- reset metrik mediator (gagal = pengukuran tidak valid → abort)
      try {
        await sampler.resetMetrics();
      } catch (error) {
        fatalError = `reset metrik mediator gagal sebelum sel ${cell.id}: ${(error as Error).message}`;
        summaries.push({
          cellId: cell.id,
          scenario: cell.scenario,
          strategy: cell.strategy,
          kind: isWriteScenario(cell.scenario) ? "write" : "read",
          sf: cell.sf,
          network: cell.network,
          cacheMode: cell.cacheMode,
          records: 0,
          correctnessFails: 0,
          errors: 1,
          k6ExitCode: -1,
          status: "sampler_error",
          fallbackUsed: false,
          cleanupOk: false,
          durationMs: Math.round(performance.now() - cellStartedAt),
        });
        aborted = true;
        break;
      }

      // ---------- sampler "sebelum"
      const handle = await sampler.startCellSampler(cell);

      // ---------- k6
      const summaryPath = join(artifacts.k6Dir, summaryFileName(cfg, cell));
      const expected = isReadScenario(cell.scenario) ? oracleCache.get(`${cell.sf}::${cell.scenario}`) ?? null : null;
      let k6Result: K6CellRun;
      try {
        k6Result = await runK6Cell({ cfg, cell, expected, runId, summaryPath });
      } catch (error) {
        k6Result = {
          exitCode: -1,
          timedOut: false,
          durationMs: 0,
          stdout: "",
          stderr: `[runner] gagal spawn k6: ${(error as Error).message}`,
          summaryPath,
        };
      }

      // ---------- sampler "sesudah" (walau k6 gagal)
      const samplerResult = await handle.finishCell();
      for (const samplerError of samplerResult.errors) {
        warnings.push(`${cell.id}: ${samplerError}`);
      }

      // ---------- parse DV_ITER
      const parsed = parseK6Output(k6Result.stdout, k6Result.stderr);
      if (parsed.parseFailures.length > 0) {
        warnings.push(
          `${cell.id}: ${parsed.parseFailures.length} baris DV_ITER gagal diparse (contoh: ${parsed.parseFailures[0]})`,
        );
      }
      let payloads = parsed.records.filter((payload) => payload.warmup !== true);
      let fallbackUsed = false;
      if (payloads.length === 0 && k6Result.exitCode === 0 && cfg.fallbackSummary) {
        const synthesized = synthesizeRecordsFromSummary({
          summaryPath,
          cell,
          iters: cfg.iters,
        });
        if (synthesized.error === null && synthesized.payloads.length > 0) {
          payloads = synthesized.payloads;
          fallbackUsed = true;
          fallbackCells += 1;
          warnings.push(
            `${cell.id}: TIDAK ada baris DV_ITER — record disintesis dari summary-export (latensi agregat, BUKAN data per-iterasi valid)`,
          );
        } else {
          warnings.push(`${cell.id}: fallback summary gagal: ${synthesized.error ?? "payload kosong"}`);
        }
      }
      if (payloads.length === 0) {
        warnings.push(
          `${cell.id}: 0 record terukur (k6Exit=${k6Result.exitCode}, timeout=${k6Result.timedOut}, dvIterSeen=${parsed.dvIterLinesSeen})`,
        );
      } else if (payloads.length !== cfg.iters) {
        warnings.push(
          `${cell.id}: jumlah record ${payloads.length} != iters ${cfg.iters} (k6Exit=${k6Result.exitCode})`,
        );
      }

      const cellRecords: IterationRecord[] = [];
      for (let sequence = 0; sequence < payloads.length; sequence += 1) {
        const record = toIterationRecord({
          runId,
          cell,
          payload: payloads[sequence]!,
          sampler: samplerResult.sampler,
          sequence,
        });
        cellRecords.push(record);
        rawWriter.append(record);
      }

      // ---------- cleanup defensif setelah sel tulis
      let cellCleanupOk = true;
      if (isWriteScenario(cell.scenario)) {
        try {
          const report = await cleanupHarnessRows(loadConfig());
          cellCleanupOk = report.verifiedZero;
          console.log(`[cleanup] ${cell.id}: ${formatCleanupReport(report)}`);
          if (!report.verifiedZero) {
            cleanupOk = false;
            warnings.push(`${cell.id}: cleanup defensif TIDAK terverifikasi nol — ${report.errors.join("; ")}`);
          }
        } catch (error) {
          cellCleanupOk = false;
          cleanupOk = false;
          warnings.push(`${cell.id}: cleanup defensif error: ${(error as Error).message}`);
        }
      }

      const cellCorrectnessFails = cellRecords.filter((record) => !record.correctnessOk).length;
      const cellRecordErrors = cellRecords.filter((record) => record.error !== null).length;
      let status: CellStatus = "ok";
      if (k6Result.timedOut) status = "timeout";
      else if (k6Result.exitCode !== 0) status = "k6_failed";
      else if (cellRecords.length === 0) status = "no_records";
      else if (samplerResult.errors.length > 0) status = "sampler_error";

      const cellSummary: CellSummary = {
        cellId: cell.id,
        scenario: cell.scenario,
        strategy: cell.strategy,
        kind: isWriteScenario(cell.scenario) ? "write" : "read",
        sf: cell.sf,
        network: cell.network,
        cacheMode: cell.cacheMode,
        records: cellRecords.length,
        correctnessFails: cellCorrectnessFails,
        errors: cellRecordErrors,
        k6ExitCode: k6Result.exitCode,
        status,
        fallbackUsed,
        cleanupOk: cellCleanupOk,
        durationMs: Math.round(performance.now() - cellStartedAt),
      };
      summaries.push(cellSummary);
      records += cellRecords.length;
      correctnessFails += cellCorrectnessFails;
      recordErrors += cellRecordErrors;
      printCellLine(index, matrix.cells.length, cellSummary);
    }
  } catch (error) {
    fatalError = (error as Error).message;
  } finally {
    // ---------- cleanup akhir run (selalu, best-effort)
    try {
      const finalReport = await cleanupHarnessRows(loadConfig());
      console.log(`[cleanup] akhir run: ${formatCleanupReport(finalReport)}`);
      if (!finalReport.verifiedZero) {
        cleanupOk = false;
        warnings.push(`cleanup akhir run TIDAK terverifikasi nol: ${finalReport.errors.join("; ")}`);
      }
    } catch (error) {
      cleanupOk = false;
      warnings.push(`cleanup akhir run error: ${(error as Error).message}`);
    }
    rawWriter.close();
  }

  return {
    exitCode: 0, // dihitung pemanggil
    summaries,
    records,
    correctnessFails,
    recordErrors,
    fallbackCells,
    aborted,
    warnings,
    fatalError,
    cleanupOk,
    durationMs: Math.round(performance.now() - startedAt),
  };
}

/** Entrypoint program (exit code 0 sukses; 1 kegagalan data/sel; 2 fatal). */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const parsed = parseCli(argv, REPO_ROOT);
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }
  for (const warning of parsed.warnings) console.warn(`[warn] ${warning}`);
  if (parsed.errors.length > 0) {
    for (const error of parsed.errors) console.error(`[arg error] ${error}`);
    console.error("");
    console.error(USAGE);
    return 2;
  }
  const cfg = parsed.config;

  // ---------- CPU map (kontrak §5)
  const cpuMap = loadCpuMap(cfg.repoRoot);
  cfg.k6Cpus = cpuMap.k6;
  cfg.bunCpus = cpuMap.bun;
  for (const warning of cpuMap.warnings) console.warn(`[warn] ${warning}`);
  console.log(
    `[cpu] BUN_CPUS=${cfg.bunCpus} K6_CPUS=${cfg.k6Cpus} (${cpuMap.source}) | k6 -> taskset -c ${cfg.k6Cpus}`,
  );

  // ---------- matriks
  const matrix = buildRunMatrix({
    mode: cfg.mode,
    sfs: cfg.sfs,
    network: cfg.network,
    cacheMode: cfg.cacheMode,
    warmup: cfg.warmup,
    iters: cfg.iters,
    seed: cfg.seed,
    maxCells: cfg.maxCells,
  });

  // ---------- direktori hasil
  const artifacts = createRunDir(cfg.repoRoot, cfg.runId);
  const runId = artifacts.runId;
  if (runId !== cfg.runId) console.warn(`[warn] run_id "${cfg.runId}" sudah ada — memakai "${runId}"`);

  // `--run-id-out`: komunikasi run_id final ke orchestration/run_matrix.sh (1D).
  if (cfg.runIdOutPath !== undefined) {
    try {
      mkdirSync(dirname(resolve(cfg.repoRoot, cfg.runIdOutPath)), { recursive: true });
      writeFileSync(resolve(cfg.repoRoot, cfg.runIdOutPath), `${runId}\n`, "utf8");
    } catch (error) {
      console.warn(`[warn] gagal menulis --run-id-out ${cfg.runIdOutPath}: ${(error as Error).message}`);
    }
  }

  const startedWall = Date.now();
  console.log("");
  console.log(`=== dv-middleware HARNESS RUN (Tahap C) ===`);
  console.log(`runId    : ${runId}`);
  console.log(`mode     : ${cfg.mode} | sf=${cfg.sf} | network=${cfg.network} | cache=${cfg.cacheMode}`);
  console.log(`iterasi  : warmup=${cfg.warmup} + measured=${cfg.iters} per sel | seed=${cfg.seed}`);
  const canonicalCellCount = buildMatrix({ mode: cfg.mode, sfs: cfg.sfs, network: cfg.network, cacheMode: cfg.cacheMode }).length;
  const maxCellsNote = cfg.maxCells !== undefined && cfg.maxCells > 0 ? ` — DIBATASI --max-cells=${matrix.cells.length}/${canonicalCellCount}` : "";
  console.log(`sel      : ${matrix.cells.length} (${canonicalCellCount} kanonik, teracak${maxCellsNote})`);
  console.log(`baseUrl  : ${cfg.baseUrl}`);

  const warnings: string[] = [];
  let k6Version = "skipped(dry-run)";
  let health: HealthResult | null = null;
  let rawWriter: JsonlWriter | null = null;
  let live: LiveRunResult | null = null;

  try {
    // ---------- preflight (kecuali dry-run: tanpa kontak k6/DB/mediator)
    if (cfg.dryRun) {
      const missingScripts = [...new Set(matrix.cells.map((cell) => cell.scenario))]
        .filter((scenario) => !existsSync(k6ScriptPathFor(cfg.repoRoot, scenario)))
        .map((scenario) => `benchmarks/k6/${scenario}.js`);
      if (missingScripts.length > 0) {
        console.warn(`[warn] skrip k6 belum ada (dry-run lanjut): ${missingScripts.join(", ")}`);
      }
      const missingOracles = [...new Set(matrix.cells.filter((cell) => isReadScenario(cell.scenario)))]
        .map((cell) => loadOracleExpectation(cfg.repoRoot, cell.sf, cell.scenario as ReadScenario))
        .filter((oracle) => oracle.error !== null);
      if (missingOracles.length > 0) {
        console.warn(`[warn] oracle belum lengkap (dry-run lanjut): ${missingOracles.map((oracle) => `${oracle.scenario}@${oracle.sf}`).join(", ")}`);
      }
      if (cfg.cacheMode === "cold" && !existsSync(resolve(cfg.repoRoot, "orchestration/sudo_dropcaches.sh"))) {
        console.warn("[warn] orchestration/sudo_dropcaches.sh belum ada — cache cold akan gagal saat run nyata");
      }
    } else {
      // k6 tersedia?
      k6Version = readK6Version(cfg.k6Bin);
      if (k6Version.startsWith("unavailable")) {
        throw new Error(
          `binary k6 tidak dapat dijalankan (${cfg.k6Bin}): ${k6Version}. Set --k6-bin /usr/bin/k6 atau pastikan k6 ada di PATH.`,
        );
      }
      // mediator sehat?
      health = await mediatorHealth(cfg.baseUrl);
      if (!health.ok) {
        throw new Error(
          `mediator tidak sehat di ${cfg.baseUrl} (GET /v1/health): ${health.error}. ` +
            `Jalankan mediator dulu: bash orchestration/start_mediator.sh start ` +
            `(atau taskset -c ${cfg.bunCpus} bun run src/index.ts) lalu ulangi.`,
        );
      }
      const unhealthySources = Object.entries(health.sources).filter(
        ([, status]) => !status.toLowerCase().includes("ok"),
      );
      if (unhealthySources.length > 0) {
        warnings.push(`health mediator melaporkan source tidak ok: ${JSON.stringify(Object.fromEntries(unhealthySources))}`);
      }
      console.log(`[health] mediator ok di ${cfg.baseUrl} (sumber: ${JSON.stringify(health.sources)})`);

      // skrip k6 lengkap?
      const missingScripts = [...new Set(matrix.cells.map((cell) => cell.scenario))]
        .filter((scenario) => !existsSync(k6ScriptPathFor(cfg.repoRoot, scenario)))
        .map((scenario) => k6ScriptPathFor(cfg.repoRoot, scenario));
      if (missingScripts.length > 0) {
        throw new Error(
          `skrip k6 belum ada: ${missingScripts.join(", ")}. ` +
            `Milestone 1A (benchmarks/k6/*.js) harus selesai sebelum runner nyata dijalankan.`,
        );
      }
      // oracle lengkap untuk sel read?
      const missingOracles: string[] = [];
      for (const cell of matrix.cells) {
        if (!isReadScenario(cell.scenario)) continue;
        const oracle = loadOracleExpectation(cfg.repoRoot, cell.sf, cell.scenario);
        if (oracle.error !== null) missingOracles.push(`${cell.scenario}@sf${cell.sf}`);
      }
      if (missingOracles.length > 0) {
        throw new Error(
          `oracle tidak lengkap untuk: ${[...new Set(missingOracles)].join(", ")}. ` +
            `Bangun oracle SF tersebut lebih dulu (scripts/datasets) atau gunakan --sf 0.01.`,
        );
      }
      // cold cache: pastikan wrapper tersedia sebelum sel pertama
      if (cfg.cacheMode === "cold") {
        const script = resolve(cfg.repoRoot, "orchestration/sudo_dropcaches.sh");
        if (!existsSync(script)) {
          throw new Error(
            `mode --cache cold butuh ${script} dari milestone 1D. ` +
              `Sementara jalankan manual: sync && echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null`,
          );
        }
      }
      // cleanup awal run (kontrak §4)
      console.log("[cleanup] awal run ...");
      const startReport = await cleanupHarnessRows(loadConfig());
      console.log(`[cleanup] awal run: ${formatCleanupReport(startReport)}`);
      if (!startReport.verifiedZero) {
        throw new Error(
          `cleanup defensif awal run gagal (${startReport.errors.join("; ") || "baris sisa"}). ` +
            `Pastikan PostgreSQL & MongoDB hidup (docker compose up -d) dan kredensial DV_PG_*/DV_MONGO_* benar.`,
        );
      }
    }

    // ---------- meta.json
    const metaPath = await writeRunMetadata({
      cfg,
      matrix,
      runId,
      runDir: artifacts.dir,
      k6Version,
      health,
    });
    console.log(`[meta] ${metaPath}`);

    if (cfg.dryRun) {
      printDryRun({ cfg, matrix, metaPath, runDir: artifacts.dir, runId });
      return 0;
    }

    rawWriter = createJsonlWriter(artifacts.rawPath);
    live = await runLive({ cfg, matrix, artifacts, runId, rawWriter, warnings });
  } catch (error) {
    console.error(`FATAL: ${(error as Error).message}`);
    return 2;
  } finally {
    rawWriter?.close();
  }

  // ---------- ringkasan akhir
  const durationMs = live?.durationMs ?? Date.now() - startedWall;
  const summaries = live?.summaries ?? [];
  const okCells = summaries.filter((summary) => summary.status === "ok").length;
  const failedCells = summaries.filter((summary) => summary.status !== "ok").length;
  const fallbackCells = live?.fallbackCells ?? 0;
  const fatalError = live?.fatalError ?? null;
  const allWarnings = [...warnings, ...(live?.warnings ?? [])];
  const cleanupOk = live?.cleanupOk ?? false;
  const notRun = matrix.cells.length - summaries.length;

  console.log("");
  console.log("=== RINGKASAN RUN ===");
  console.log(`runId    : ${runId}`);
  console.log(`mode     : ${cfg.mode} | sf=${cfg.sf} | network=${cfg.network} | cache=${cfg.cacheMode} | seed=${cfg.seed}`);
  console.log(
    `sel      : ${summaries.length}/${matrix.cells.length} dieksekusi, ${okCells} ok, ${failedCells} gagal` +
      (notRun > 0 ? `, ${notRun} tidak dijalankan` : ""),
  );
  console.log(
    `record   : ${live?.records ?? 0} terukur | correctnessFail=${live?.correctnessFails ?? 0} | error=${live?.recordErrors ?? 0}` +
      (fallbackCells > 0 ? ` | fallbackSummary=${fallbackCells} sel` : ""),
  );
  console.log(`cleanup  : ${cleanupOk ? "ok (rentang uji terverifikasi 0)" : "GAGAL/TIDAK TERVERIFIKASI"}`);
  console.log(`durasi   : ${(durationMs / 1000).toFixed(1)}s | createdAt=${formatRunTimestamp(new Date(startedWall))} UTC`);
  console.log(`k6       : ${k6Version}`);
  console.log(`hasil    : ${join(artifacts.dir, "raw.jsonl")}`);
  console.log(`           ${join(artifacts.dir, "meta.json")}`);
  console.log(`           ${join(artifacts.dir, "k6")} (${summaries.length} summary-export k6)`);
  if (allWarnings.length > 0) {
    console.log("peringatan:");
    for (const warning of allWarnings.slice(0, 20)) console.log(`  - ${warning}`);
    if (allWarnings.length > 20) console.log(`  - ... (${allWarnings.length - 20} peringatan lain)`);
    console.log(`  (total ${allWarnings.length} peringatan)`);
  }
  console.log(`RUN_ID=${runId}`);
  console.log(`RESULTS_DIR=${artifacts.dir}`);

  if (fatalError !== null) {
    console.error(`FATAL: ${fatalError}`);
    return 2;
  }
  if (live?.aborted) return 2;
  if (notRun > 0) return 2;
  if (
    failedCells > 0 ||
    (live?.records ?? 0) === 0 ||
    (live?.correctnessFails ?? 0) > 0 ||
    fallbackCells > 0 ||
    !cleanupOk
  ) {
    return 1;
  }
  return 0;
}

// Jalankan hanya bila dieksekusi langsung (bukan diimpor unit test/validasi).
if (import.meta.main) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error("FATAL (uncaught):", error);
      process.exitCode = 2;
    });
}
