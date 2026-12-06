// =============================================================================
// scripts/harness/sampler.ts — Sampling metrik mediator, RSS, & memori docker
//
// Dipakai runner per sel matriks (kontrak §3.3):
//   1. `POST /v1/metrics/reset`  (reset metrik mediator sebelum sel)
//   2. `startCellSampler(cell)`  (snapshot "sebelum")
//   3. … runner menjalankan k6 …
//   4. `finishCell()`            (snapshot "sesudah" + `docker stats`)
//      → objek `sampler` {sourceRows, sourceBytes, joinMs, assembleMs,
//        queryTotalMs, redisLookups, peakRssMb, dockerMem}
//
// Modul ini TIDAK memanggil k6 (itu tugas runner). Semua akses jaringan memakai
// `fetch` dengan timeout eksplisit; `docker stats` memakai `Bun.spawn`
// (read-only — tidak ada mutasi docker).
//
// Catatan metodologis `assembleMs`: mediator melaporkan `assembleMs: 0` di
// QueryMetrics (src/mediator/coordinator.ts) dan `GET /v1/metrics` tidak
// mengekspos agregat assemble, jadi nilainya 0 (bukan NaN) sesuai skema.
// =============================================================================

import { DEFAULT_AUTH_TOKEN, DEFAULT_BASE_URL, KNOWN_SOURCES } from "./types.ts";
import type {
  CellSamplerResult,
  IterationSampler,
  JoinMetricSnapshot,
  MatrixCell,
  MediatorMetricsSnapshot,
  RedisLookupMetricSnapshot,
  SourceBytes,
  SourceMetricSnapshot,
  SourceRows,
} from "./types.ts";

const DEFAULT_TIMEOUT_MS = 10_000;
const DOCKER_TIMEOUT_MS = 15_000;

// ------------------------------------------------------------------ util
function round3(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1000) / 1000;
}

function clampNonNegative(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value;
}

function delta(after: number | undefined, before: number | undefined): number {
  return clampNonNegative((after ?? 0) - (before ?? 0));
}

function emptySourceRows(): SourceRows {
  return { postgres: 0, mysql: 0, mongodb: 0, redis: 0 };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// ------------------------------------------------------------------ HTTP
export interface HttpJsonResult {
  status: number;
  json: unknown;
  text: string;
}

/** Fetch JSON dengan timeout; tidak melempar untuk status HTTP non-2xx. */
export async function fetchJson(
  url: string,
  init: { method?: string; token?: string; timeoutMs?: number; body?: unknown } = {},
): Promise<HttpJsonResult> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(url, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(init.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  const text = await response.text();
  let json: unknown = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, text };
}

export interface HealthResult {
  baseUrl: string;
  ok: boolean;
  status: number | null;
  json: unknown;
  error: string | null;
  /** Ringkasan status per source dari payload health (string apa adanya). */
  sources: Record<string, string>;
}

/** `GET /v1/health` (publik) + validasi `{status:"ok"}`. */
export async function mediatorHealth(
  baseUrl: string = DEFAULT_BASE_URL,
  timeoutMs = 5_000,
): Promise<HealthResult> {
  const base = baseUrl.replace(/\/+$/, "");
  try {
    const result = await fetchJson(`${base}/v1/health`, { timeoutMs });
    const body = asRecord(result.json);
    const isOk = result.status === 200 && body.status === "ok";
    const sources: Record<string, string> = {};
    for (const [key, value] of Object.entries(asRecord(body.sources))) {
      sources[key] = String(value);
    }
    return {
      baseUrl: base,
      ok: isOk,
      status: result.status,
      json: result.json,
      error: isOk ? null : `status=${result.status} body=${result.text.slice(0, 200)}`,
      sources,
    };
  } catch (error) {
    return {
      baseUrl: base,
      ok: false,
      status: null,
      json: null,
      error: (error as Error).message,
      sources: {},
    };
  }
}

/** `POST /v1/metrics/reset` — reset metrik mediator sebelum sel. */
export async function resetMetrics(
  baseUrl: string = DEFAULT_BASE_URL,
  token: string = DEFAULT_AUTH_TOKEN,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<void> {
  const base = baseUrl.replace(/\/+$/, "");
  const result = await fetchJson(`${base}/v1/metrics/reset`, {
    method: "POST",
    token,
    timeoutMs,
    body: {},
  });
  if (result.status !== 200) {
    throw new Error(
      `[sampler] POST /v1/metrics/reset gagal: status=${result.status} body=${result.text.slice(0, 200)}`,
    );
  }
}

/** Normalisasi payload `GET /v1/metrics` menjadi snapshot yang aman dipakai. */
function normalizeSnapshot(raw: unknown): MediatorMetricsSnapshot {
  const body = asRecord(raw);
  const sources: Record<string, SourceMetricSnapshot> = {};
  for (const source of KNOWN_SOURCES) {
    const s = asRecord(asRecord(body.sources)[source]);
    sources[source] = {
      queries: num(s.queries),
      rowsReturned: num(s.rowsReturned),
      bytesReturned: num(s.bytesReturned),
      latencyMs: num(s.latencyMs),
    };
  }
  const rawJoins = asRecord(body.joins);
  const joins: Record<string, JoinMetricSnapshot> = {};
  for (const [key, value] of Object.entries(rawJoins)) {
    const j = asRecord(value);
    joins[key] = {
      count: num(j.count),
      buildRows: num(j.buildRows),
      probeRows: num(j.probeRows),
      matches: num(j.matches),
      latencyMs: num(j.latencyMs),
    };
  }
  const byStrategy: Record<string, { count: number; latencyMs: number }> = {};
  for (const [key, value] of Object.entries(asRecord(body.byStrategy))) {
    const s = asRecord(value);
    byStrategy[key] = { count: num(s.count), latencyMs: num(s.latencyMs) };
  }
  const redis = asRecord(body.redisLookups);
  const requests = asRecord(body.requests);
  return {
    requests: {
      query: num(requests.query),
      mutate: num(requests.mutate),
      errors: num(requests.errors),
    },
    byStrategy,
    sources,
    joins,
    redisLookups: {
      count: num(redis.count),
      keys: num(redis.keys),
      hits: num(redis.hits),
      latencyMs: num(redis.latencyMs),
    },
    rssMb: num(body.rssMb),
    uptimeMs: num(body.uptimeMs),
  };
}

/** `GET /v1/metrics` (bearer) → snapshot metrik mediator. */
export async function snapshotMetrics(
  baseUrl: string = DEFAULT_BASE_URL,
  token: string = DEFAULT_AUTH_TOKEN,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<MediatorMetricsSnapshot> {
  const base = baseUrl.replace(/\/+$/, "");
  const result = await fetchJson(`${base}/v1/metrics`, { token, timeoutMs });
  if (result.status !== 200) {
    throw new Error(
      `[sampler] GET /v1/metrics gagal: status=${result.status} body=${result.text.slice(0, 200)}`,
    );
  }
  return normalizeSnapshot(result.json);
}

// ------------------------------------------------------------------ docker
/**
 * `docker stats --no-stream` → `{ "<container>": "<MemUsage>" }`,
 * mis. `{ "dv-postgres": "174.1MiB / 2GiB" }`. Hanya kontainer `dv-*` bila ada
 * (sesuai contoh kontrak §3.3). Read-only; TIDAK memutasi docker.
 */
export async function dockerStats(
  timeoutMs = DOCKER_TIMEOUT_MS,
): Promise<Record<string, string>> {
  const dockerBin = process.env.DOCKER_BIN ?? "docker";
  const spawnDocker = () =>
    Bun.spawn(
      [dockerBin, "stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}"],
      { stdout: "pipe", stderr: "pipe", env: process.env },
    );
  let proc: ReturnType<typeof spawnDocker>;
  try {
    proc = spawnDocker();
  } catch (error) {
    throw new Error(`[sampler] gagal spawn docker stats: ${(error as Error).message}`);
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      /* sudah exit */
    }
  }, timeoutMs);

  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    if (timedOut) throw new Error(`[sampler] docker stats timeout ${timeoutMs}ms`);
    if (exitCode !== 0) {
      throw new Error(
        `[sampler] docker stats exit=${exitCode}: ${stderr.trim().slice(0, 200)}`,
      );
    }
    const all: Record<string, string> = {};
    for (const line of stdout.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      const tab = line.indexOf("\t");
      const name = (tab === -1 ? line : line.slice(0, tab)).trim();
      const usage = (tab === -1 ? "" : line.slice(tab + 1)).trim();
      if (name !== "") all[name] = usage;
    }
    const filtered: Record<string, string> = {};
    for (const [name, usage] of Object.entries(all)) {
      if (name.startsWith("dv-")) filtered[name] = usage;
    }
    return Object.keys(filtered).length > 0 ? filtered : all;
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ sampler
export interface SamplerOptions {
  baseUrl?: string;
  token?: string;
  timeoutMs?: number;
  /** Nonaktifkan `docker stats` (mis. saat uji unit tanpa docker). */
  docker?: boolean;
  /** Polling RSS selama sel (ms); 0 = hanya snapshot sebelum/sesudah. */
  pollMs?: number;
}

export interface CellSamplerHandle {
  readonly cell: MatrixCell;
  /** Snapshot sebelum sel (null bila gagal). */
  readonly before: MediatorMetricsSnapshot | null;
  /** Snapshot sesudah + hitung delta; idempoten (dipanggil sekali). */
  finishCell(): Promise<CellSamplerResult>;
  /** Bersihkan timer polling tanpa mengambil snapshot (untuk abort). */
  cancel(): void;
}

export class Sampler {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly useDocker: boolean;
  private readonly pollMs: number;

  constructor(opts: SamplerOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.token = opts.token ?? DEFAULT_AUTH_TOKEN;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.useDocker = opts.docker ?? true;
    this.pollMs = opts.pollMs ?? 0;
  }

  resetMetrics(): Promise<void> {
    return resetMetrics(this.baseUrl, this.token, this.timeoutMs);
  }

  snapshotMetrics(): Promise<MediatorMetricsSnapshot> {
    return snapshotMetrics(this.baseUrl, this.token, this.timeoutMs);
  }

  dockerStats(): Promise<Record<string, string>> {
    return dockerStats();
  }

  mediatorHealth(): Promise<HealthResult> {
    return mediatorHealth(this.baseUrl, Math.min(this.timeoutMs, 5_000));
  }

  /**
   * Mulai sampling satu sel: ambil snapshot "sebelum" dan (opsional) polling RSS.
   * Pemanggil WAJIB sudah memanggil `resetMetrics()` sebelumnya.
   */
  async startCellSampler(cell: MatrixCell): Promise<CellSamplerHandle> {
    const errors: string[] = [];
    let before: MediatorMetricsSnapshot | null = null;
    try {
      before = await this.snapshotMetrics();
    } catch (error) {
      errors.push(`snapshot sebelum sel gagal: ${(error as Error).message}`);
    }

    let peakRssMb = before?.rssMb ?? 0;
    let polling = true;
    let inflight: Promise<void> | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    if (this.pollMs > 0) {
      timer = setInterval(() => {
        if (!polling || inflight !== null) return;
        inflight = this.snapshotMetrics()
          .then((snap) => {
            if (Number.isFinite(snap.rssMb)) peakRssMb = Math.max(peakRssMb, snap.rssMb);
          })
          .catch(() => {
            /* polling bersifat best-effort */
          })
          .finally(() => {
            inflight = null;
          });
      }, this.pollMs);
    }

    const stopPolling = async (): Promise<void> => {
      polling = false;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      if (inflight !== null) {
        try {
          await inflight;
        } catch {
          /* best-effort */
        }
      }
    };

    let finished: CellSamplerResult | null = null;
    const finishCell = async (): Promise<CellSamplerResult> => {
      if (finished !== null) return finished;
      await stopPolling();

      let after: MediatorMetricsSnapshot | null = null;
      try {
        after = await this.snapshotMetrics();
      } catch (error) {
        errors.push(`snapshot sesudah sel gagal: ${(error as Error).message}`);
      }
      let dockerMem: Record<string, string> = {};
      if (this.useDocker) {
        try {
          dockerMem = await this.dockerStats();
        } catch (error) {
          errors.push(`docker stats gagal: ${(error as Error).message}`);
        }
      }

      const sampler = computeSamplerDelta(before, after, dockerMem, peakRssMb);
      finished = { sampler, errors };
      return finished;
    };

    const cancel = (): void => {
      void stopPolling();
    };

    return { cell, before, finishCell, cancel };
  }
}

/**
 * Hitung objek `sampler` kontrak §3.3 dari snapshot sebelum/sesudah.
 * Ekspor terpisah agar dapat diuji unit tanpa jaringan.
 */
export function computeSamplerDelta(
  before: MediatorMetricsSnapshot | null,
  after: MediatorMetricsSnapshot | null,
  dockerMem: Record<string, string>,
  polledPeakRssMb = 0,
): IterationSampler {
  const sourceRows = emptySourceRows();
  const sourceBytes = emptySourceRows() as SourceBytes;
  for (const source of KNOWN_SOURCES) {
    const b = before?.sources[source];
    const a = after?.sources[source];
    sourceRows[source] = Math.round(delta(a?.rowsReturned, b?.rowsReturned));
    sourceBytes[source] = Math.round(delta(a?.bytesReturned, b?.bytesReturned));
  }

  const joinKeys = new Set<string>([
    ...Object.keys(before?.joins ?? {}),
    ...Object.keys(after?.joins ?? {}),
  ]);
  let joinMs = 0;
  for (const key of joinKeys) {
    joinMs += delta(after?.joins[key]?.latencyMs, before?.joins[key]?.latencyMs);
  }

  const strategyKeys = new Set<string>([
    ...Object.keys(before?.byStrategy ?? {}),
    ...Object.keys(after?.byStrategy ?? {}),
  ]);
  let queryTotalMs = 0;
  for (const key of strategyKeys) {
    queryTotalMs += delta(
      after?.byStrategy[key]?.latencyMs,
      before?.byStrategy[key]?.latencyMs,
    );
  }

  const redisLookups: RedisLookupMetricSnapshot = {
    count: Math.round(delta(after?.redisLookups.count, before?.redisLookups.count)),
    keys: Math.round(delta(after?.redisLookups.keys, before?.redisLookups.keys)),
    hits: Math.round(delta(after?.redisLookups.hits, before?.redisLookups.hits)),
    latencyMs: round3(
      delta(after?.redisLookups.latencyMs, before?.redisLookups.latencyMs),
    ),
  };

  const peakRssMb = round3(
    Math.max(polledPeakRssMb, before?.rssMb ?? 0, after?.rssMb ?? 0),
  );

  return {
    sourceRows,
    sourceBytes,
    joinMs: round3(joinMs),
    // Kontrak QueryMetrics mediator: assembleMs selalu 0 (lihat header file).
    assembleMs: 0,
    queryTotalMs: round3(queryTotalMs),
    redisLookups,
    peakRssMb,
    dockerMem: { ...dockerMem },
  };
}

/** Helper modul-level: `new Sampler(opts).startCellSampler(cell)`. */
export function startCellSampler(
  cell: MatrixCell,
  opts: SamplerOptions = {},
): Promise<CellSamplerHandle> {
  return new Sampler(opts).startCellSampler(cell);
}
