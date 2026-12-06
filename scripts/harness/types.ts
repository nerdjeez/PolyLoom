// =============================================================================
// scripts/harness/types.ts — Kontrak tipe harness benchmark Tahap C
//
// Sumber kebenaran: `.run/TAHAP_C_HARNESS_CONTRACT.md` §3.3 (skema
// `IterationRecord` + `RunMetadata` WAJIB persis). File ini PURE TYPES +
// konstanta kecil; tidak boleh menyentuh I/O (agar aman diimpor summarizer,
// runner, dan unit test).
//
// Dependency internal: HANYA `node:*`/tipe. Runner boleh mengimpor
// `src/config.ts` (read-only) untuk kredensial cleanup defensif.
// =============================================================================

// ------------------------------------------------------------------ enum-ish
/** Profil matriks yang dijalankan runner. */
export type RunMode = "smoke" | "pilot" | "full";
/** Profil jaringan mediator (lihat docs/P1_CONTRACT.md D2). */
export type NetworkProfile = "localhost" | "netem";
/** Mode cache OS: `cold` = drop_caches sebelum tiap sel. */
export type CacheMode = "warm" | "cold";
/** 5 strategi eksekusi read. */
export type Strategy = "native" | "etl" | "no_pushdown" | "nested_loop" | "proposed";
/** Skenario baca. */
export type ReadScenario = "q1" | "q2" | "q3" | "q4";
/** Skenario tulis. */
export type WriteScenario = "w1" | "w2";
/** Semua skenario benchmark. */
export type ScenarioId = ReadScenario | WriteScenario;
/** Jenis record iterasi. */
export type RecordKind = "read" | "write";
/** Strategi sel tulis (tidak memakai strategi read). */
export type WriteCellStrategy = "-";
/** Status ringkas satu sel (dipakai runner untuk konsol + exit code). */
export type CellStatus = "ok" | "k6_failed" | "no_records" | "timeout" | "sampler_error";

// ------------------------------------------------------------------ konstanta
export const STRATEGIES = [
  "native",
  "etl",
  "no_pushdown",
  "nested_loop",
  "proposed",
] as const satisfies readonly Strategy[];

export const READ_SCENARIOS = ["q1", "q2", "q3", "q4"] as const satisfies readonly ReadScenario[];
export const WRITE_SCENARIOS = ["w1", "w2"] as const satisfies readonly WriteScenario[];
export const ALL_SCENARIOS = [
  "q1",
  "q2",
  "q3",
  "q4",
  "w1",
  "w2",
] as const satisfies readonly ScenarioId[];

/** Strategi read yang diuji pada profil `smoke` (kontrak §2). */
export const SMOKE_READ_STRATEGIES = [
  "proposed",
  "no_pushdown",
] as const satisfies readonly Strategy[];

/** Penanda strategi untuk sel tulis (kontrak §3.3: `cell.strategy = "-"`). */
export const WRITE_CELL_STRATEGY: WriteCellStrategy = "-";

export const RUN_MODES = ["smoke", "pilot", "full"] as const satisfies readonly RunMode[];
export const NETWORK_PROFILES = [
  "localhost",
  "netem",
] as const satisfies readonly NetworkProfile[];
export const CACHE_MODES = ["warm", "cold"] as const satisfies readonly CacheMode[];

/** SF yang dikenal oracle/matriks penuh (validasi ramah; bukan pembatas keras). */
export const KNOWN_SF = ["0.01", "0.1", "0.5", "1"] as const;

export const DEFAULT_BASE_URL = "http://127.0.0.1:8787";
export const DEFAULT_AUTH_TOKEN = "dv-bench-token";

/** CPU pinning default bila `scripts/cpu-map.env` tidak terbaca (kontrak §5). */
export const DEFAULT_CPU_MAP = { bun: "8-11", k6: "15" } as const;

/**
 * Rentang ID uji KHUSUS harness (kontrak §4) — JANGAN pakai 900001/900002
 * milik E2E Tahap B. Cleanup defensif runner HANYA menghapus rentang ini.
 */
export const HARNESS_RANGES = {
  customer: { min: 920_001, max: 920_100 },
  order: { min: 9_200_001, max: 9_200_100 },
} as const;

/** Default warm-up/iterasi per profil (kontrak §2). CLI dapat menimpa. */
export const MODE_DEFAULTS = {
  smoke: { warmup: 2, iters: 5 },
  pilot: { warmup: 5, iters: 10 },
  full: { warmup: 5, iters: 10 },
} as const satisfies Record<RunMode, { warmup: number; iters: number }>;

/** Nama file/direktori artefak run (kontrak §2). */
export const RAW_FILENAME = "raw.jsonl";
export const META_FILENAME = "meta.json";
export const K6_DIRNAME = "k6";
export const SUMMARY_DIRNAME = "summary";
export const RESULTS_DIRNAME = "results";

/** Semua source yang dilaporkan `GET /v1/metrics` (urutan tetap). */
export const KNOWN_SOURCES = ["postgres", "mysql", "mongodb", "redis"] as const;
export type KnownSource = (typeof KNOWN_SOURCES)[number];

// ------------------------------------------------------------------ matriks
/**
 * Satu sel matriks. `id = "<scenario>__<strategy>"` (kontrak §3.3) — untuk sel
 * tulis strategi = `-`, mis. `w1__-`.
 */
export interface MatrixCell {
  id: string;
  scenario: ScenarioId;
  strategy: Strategy | WriteCellStrategy;
  /** SF sebagai string persis seperti argumen CLI, mis. "0.01". */
  sf: string;
  network: NetworkProfile;
  cacheMode: CacheMode;
}

/** Matriks yang dibangun runner sebelum eksekusi (sudah teracak deterministik). */
export interface RunMatrix {
  mode: RunMode;
  sf: string;
  network: NetworkProfile;
  cacheMode: CacheMode;
  warmup: number;
  iters: number;
  seed: number;
  cells: MatrixCell[];
}

// ------------------------------------------------------------------ konfigurasi
/** Konfigurasi hasil parsing CLI + environment (bukan bagian skema JSONL). */
export interface RunConfig {
  mode: RunMode;
  /** Daftar SF (biasanya satu; multi-SF hanya kemudahan orkestrasi). */
  sfs: string[];
  sf: string;
  network: NetworkProfile;
  cacheMode: CacheMode;
  warmup: number;
  iters: number;
  seed: number;
  baseUrl: string;
  authToken: string;
  dryRun: boolean;
  fallbackSummary: boolean;
  /** Root repo absolut (hasil `resolve(import.meta.dir, "../..")`). */
  repoRoot: string;
  runId: string;
  k6Bin: string;
  k6Cpus: string;
  bunCpus: string;
  /** Batas waktu satu sel k6 (ms). */
  cellTimeoutMs: number;
  /** Polling RSS opsional selama k6 berjalan (0 = nonaktif, fidelity maksimal). */
  samplerPollMs: number;
  /**
   * Batas jumlah sel setelah shuffle (0/undefined = semua). Guard eksekusi
   * scale-up berat: hanya N sel pertama yang dijalankan enum guardrail RAM.
   */
  maxCells?: number;
  /**
   * Path file (opsional) tempat runner menulis `run_id` final — dipakai
   * `orchestration/run_matrix.sh` (`--run-id-out`) untuk deteksi hasil run.
   */
  runIdOutPath?: string;
}

// ------------------------------------------------------------------ sampler
/** Gambaran subset `GET /v1/metrics` yang dipakai harness. */
export interface SourceMetricSnapshot {
  queries: number;
  rowsReturned: number;
  bytesReturned: number;
  latencyMs: number;
}

export interface JoinMetricSnapshot {
  count: number;
  buildRows: number;
  probeRows: number;
  matches: number;
  latencyMs: number;
}

export interface RedisLookupMetricSnapshot {
  count: number;
  keys: number;
  hits: number;
  latencyMs: number;
}

export interface MediatorMetricsSnapshot {
  requests: { query: number; mutate: number; errors: number };
  byStrategy: Record<string, { count: number; latencyMs: number }>;
  sources: Record<string, SourceMetricSnapshot>;
  joins: Record<string, JoinMetricSnapshot>;
  redisLookups: RedisLookupMetricSnapshot;
  rssMb: number;
  uptimeMs: number;
}

/** Delta per sumber; selalu memuat 4 source PostgreSQL/MySQL/MongoDB/Redis. */
export type SourceRows = Record<KnownSource, number>;
export type SourceBytes = Record<KnownSource, number>;

/**
 * Objek `sampler` pada `IterationRecord` (kontrak §3.3): snapshot SEBELUM sel
 * (setelah reset metrik) vs SESUDAH sel, ditambah RSS puncak + memori docker.
 * `assembleMs` = 0 karena mediator melaporkan `assembleMs: 0` di QueryMetrics
 * (lihat src/mediator/coordinator.ts) dan snapshot `/v1/metrics` tidak
 * mengekspos agregat assemble; nilai dipertahankan agar skema persis.
 */
export interface IterationSampler {
  sourceRows: SourceRows;
  sourceBytes: SourceBytes;
  joinMs: number;
  assembleMs: number;
  queryTotalMs: number;
  redisLookups: RedisLookupMetricSnapshot;
  peakRssMb: number;
  dockerMem: Record<string, string>;
}

/** Hasil `finishCell()` sampler (delta + error non-fatal). */
export interface CellSamplerResult {
  sampler: IterationSampler;
  errors: string[];
}

// ------------------------------------------------------------------ record
/**
 * Payload DV_ITER dari skrip k6 (lihat kontrak §3.2). Semua field opsional saat
 * parsing karena runner harus defensif terhadap variasi skrip 1A; runner
 * menormalkannya menjadi `IterationRecord`.
 */
export interface DvIterPayload {
  kind?: "read" | "write";
  scenario?: string;
  strategy?: string;
  iteration?: number;
  warmup?: boolean;
  httpStatus?: number;
  latencyMs?: number;
  correctnessOk?: boolean;
  rowCount?: number | null;
  expectedRowCount?: number | null;
  checksum?: string | null;
  expectedChecksum?: string | null;
  rowsScanned?: number;
  bytesTransferred?: number;
  rssMb?: number;
  mutationStatus?: string | null;
  idempotencyOk?: boolean | null;
  probeOk?: boolean | null;
  stalenessMs?: number | null;
  compensationOk?: boolean | null;
  recoveryMs?: number | null;
  retryOk?: boolean | null;
  duplicateFree?: boolean | null;
  error?: string | null;
  timestamp?: string;
  [key: string]: unknown;
}

/** Field tambahan khas skenario tulis (kontrak §3.3, `extras`). */
export interface IterationExtras {
  mutationStatus: string | null;
  probeOk: boolean | null;
  stalenessMs: number | null;
  compensationOk: boolean | null;
  retryOk: boolean | null;
  /** Ekstra informatif W1 (bukan bagian minimal kontrak). */
  idempotencyOk?: boolean | null;
  /** Ekstra informatif W2 (bukan bagian minimal kontrak). */
  duplicateFree?: boolean | null;
  /** Ekstra informatif W2 (bukan bagian minimal kontrak). */
  recoveryMs?: number | null;
}

/**
 * Satu baris `results/<run_id>/raw.jsonl` — SKEMA WAJIB PERSIS kontrak §3.3.
 * Dikonsumsi `scripts/harness/summarize.ts` (1C) dan verifikasi Wave 2.
 */
export interface IterationRecord {
  runId: string;
  cell: MatrixCell;
  kind: RecordKind;
  iteration: number;
  warmup: boolean;
  latencyMs: number;
  httpStatus: number;
  correctnessOk: boolean;
  rowCount: number | null;
  expectedRowCount: number | null;
  checksum: string | null;
  expectedChecksum: string | null;
  metrics: {
    rowsScanned: number;
    bytesTransferred: number;
    rssMb: number;
  };
  sampler: IterationSampler;
  extras: IterationExtras;
  error: string | null;
  timestamp: string;
}

/** Status health mediator pada awal run (string agar meta.json ringkas). */
export type MediatorHealthStatus = "ok" | "down" | "skipped";

/** `results/<run_id>/meta.json` — SKEMA WAJIB PERSIS kontrak §3.3. */
export interface RunMetadata {
  runId: string;
  mode: RunMode;
  network: NetworkProfile;
  cacheMode: CacheMode;
  /** String SF persis argumen CLI (multi-SF digabung koma). */
  sf: string;
  seed: number;
  /** ISO-8601 UTC. */
  createdAt: string;
  gitCommit: string;
  host: string;
  cpuMap: { bun: string; k6: string };
  warmup: number;
  iters: number;
  k6Version: string;
  mediator: {
    baseUrl: string;
    health: MediatorHealthStatus;
    /** Snapshot `/v1/health` mentah bila tersedia (null saat dry-run). */
    healthSnapshot?: unknown;
  };
  matrix: MatrixCell[];
}

/** Ringkasan hasil satu sel untuk konsol runner + exit code. */
export interface CellSummary {
  cellId: string;
  scenario: ScenarioId;
  strategy: string;
  kind: RecordKind;
  sf: string;
  network: NetworkProfile;
  cacheMode: CacheMode;
  /** Jumlah record terukur yang berhasil ditulis ke raw.jsonl. */
  records: number;
  /** Jumlah record dengan `correctnessOk=false`. */
  correctnessFails: number;
  /** Jumlah record dengan `error != null`. */
  errors: number;
  k6ExitCode: number;
  status: CellStatus;
  /** True bila record disintesis dari summary-export (fallback, default OFF). */
  fallbackUsed: boolean;
  /** False bila cleanup defensif setelah sel tulis gagal/tidak terverifikasi. */
  cleanupOk: boolean;
  durationMs: number;
}

/** Hasil parsing output k6 satu sel (stdout + stderr) sebelum digabung sampler. */
export interface ParsedK6Output {
  /** Baris DV_ITER terparse, urut kemunculan; warm-up difilter di runner. */
  records: DvIterPayload[];
  /** Satu baris `DV_SUMMARY <json>` dari handleSummary (bila ada). */
  dvSummary: unknown | null;
  /** Jumlah baris `DV_ITER ` mentah yang terlihat (untuk diagnostik). */
  dvIterLinesSeen: number;
  /** Baris yang mengandung DV_ITER tapi gagal diparse (untuk diagnostik). */
  parseFailures: string[];
  stdout: string;
  stderr: string;
}

/** Hasil cleanup defensif rentang ID uji (kontrak §4). */
export interface CleanupReport {
  ranges: typeof HARNESS_RANGES;
  deleted: {
    pgCustomers: number;
    pgOrders: number;
    mongoCustomerExt: number;
    mongoOrderExt: number;
  };
  remaining: {
    pgCustomers: number;
    pgOrders: number;
    mongoCustomerExt: number;
    mongoOrderExt: number;
  };
  verifiedZero: boolean;
  errors: string[];
  durationMs: number;
}
