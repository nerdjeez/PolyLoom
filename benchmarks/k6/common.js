// =============================================================================
// benchmarks/k6/common.js — helper bersama 6 skrip k6 Tahap C (dv-middleware)
//
// Kontrak: `.run/TAHAP_C_HARNESS_CONTRACT.md` §3.1 (env per sel) + §3.2 (baris
// `DV_ITER` / `DV_SUMMARY`). SEMUA nilai oracle diinject runner lewat env
// (`EXPECTED_CHECKSUM`, `EXPECTED_ROWCOUNT`); skrip ini TIDAK membuka file
// oracle/scenario saat runtime (tidak ada `open()` dinamis).
//
// Fakta build k6 lokal (`k6 v2.4.0`, custom): ESM local import OK,
// `k6/http` + `k6` (check/sleep) + `k6/metrics` OK, `__ENV` OK, `options=
// {vus:1, iterations:N}` OK. `console.log()` dibungkus logrus menjadi
// `time=... level=info msg="DV_ITER {...}" source=console` (runner mem-parse
// regex §3.2); `handleSummary()` mencetak `DV_SUMMARY` TANPA wrapper.
//
// PENTING: `handleSummary()` berjalan di konteks terpisah — module-scope
// counter VU TIDAK terlihat dari sana. Karena itu ringkasan dibangun murni dari
// `data.metrics` (Counter `dv_warmup_iters`/`dv_measured_iters`).
//
// Metrik custom (kontrak §4-1A): `e2e_latency_ms` (Trend, ms),
// `bytes_transferred` (Counter, byte), `pushdown_ratio` (Trend, rasio),
// `correctness_ok` (Rate). Metrik bookkeeping: `dv_warmup_iters`,
// `dv_measured_iters`.
// =============================================================================

import http from 'k6/http';
import { check } from 'k6';
import { Trend, Counter, Rate } from 'k6/metrics';

// ---------------------------------------------------------------- env (3.1)

function envStr(name, fallback) {
  const value = __ENV[name];
  if (typeof value === 'string' && value.length > 0) return value;
  return fallback;
}

function envInt(name, fallback) {
  const value = envStr(name, '');
  if (value === '') return fallback;
  const parsed = parseInt(value, 10);
  return isFinite(parsed) ? parsed : fallback;
}

function trimTrailingSlash(url) {
  let out = url;
  while (out.length > 1 && out.charAt(out.length - 1) === '/') out = out.slice(0, -1);
  return out;
}

export const BASE_URL = trimTrailingSlash(envStr('BASE_URL', 'http://127.0.0.1:8787'));
export const AUTH_TOKEN = envStr('AUTH_TOKEN', 'dv-bench-token');
/** Strategi dibaca dari env (q1..q4: native|etl|no_pushdown|nested_loop|proposed). */
export const SCENARIO = envStr('SCENARIO', '');
export const STRATEGY = envStr('STRATEGY', 'proposed');
export const SF = envStr('SF', '0.01');
export const WARMUP_ITERS = Math.max(0, envInt('WARMUP_ITERS', 0));
export const MEASURED_ITERS = Math.max(1, envInt('MEASURED_ITERS', 10));
/** Total iterasi k6 = warm-up + terukur (vus=1, sekuensial) — kontrak §3.1. */
export const TOTAL_ITERS = WARMUP_ITERS + MEASURED_ITERS;
export const EXPECTED_CHECKSUM = envStr('EXPECTED_CHECKSUM', '');
export const EXPECTED_ROWCOUNT = envInt('EXPECTED_ROWCOUNT', -1);
export const RUN_ID = envStr('RUN_ID', 'run-local');
export const NETWORK = envStr('NETWORK', 'localhost');
export const CACHE_MODE = envStr('CACHE_MODE', 'warm');
export const CELL_ID = envStr('CELL_ID', '');
/** Opsional (informatif saja; skrip tidak membuka file — lihat header). */
export const ORACLE_PATH = envStr('ORACLE_PATH', '');
/** Opsional dari runner (path skenario; tetap tidak dibuka skrip k6). */
export const SCENARIO_PATH = envStr('SCENARIO_PATH', '');

// ------------------------------------------------------------- custom metric

/** e2e_latency_ms: read = durasi HTTP query client; write = wall time iterasi. */
export const e2eLatencyMs = new Trend('e2e_latency_ms', true);
/** bytes_transferred: read = meta.metrics.bytesTransferred; write = byte body respons. */
export const bytesTransferred = new Counter('bytes_transferred');
/**
 * pushdown_ratio: proksi selektivitas pushdown = rowCount / rowsScanned
 * (mendekati 1 = predikat/projeksi/limit benar-benar dipushdown; strategi
 * tanpa pushdown memindai jauh lebih banyak baris sehingga rasionya kecil).
 */
export const pushdownRatio = new Trend('pushdown_ratio');
/** correctness_ok: 1 bila status+checksum+rowCount (read) / saga (write) valid. */
export const correctnessOkRate = new Rate('correctness_ok');
/** Bookkeeping warm-up/terukur — satu-satunya sumber angka di handleSummary. */
export const warmupIters = new Counter('dv_warmup_iters');
export const measuredIters = new Counter('dv_measured_iters');

// ------------------------------------------------------------- util & helper

export function nowIso() {
  return new Date().toISOString();
}

export function round4(value) {
  return (typeof value === 'number' && isFinite(value)) ? Math.round(value * 10000) / 10000 : null;
}

export function intOr(value, fallback) {
  return (typeof value === 'number' && isFinite(value)) ? Math.trunc(value) : fallback;
}

export function numOr(value, fallback) {
  return (typeof value === 'number' && isFinite(value)) ? value : fallback;
}

/** Byte body respons (untuk Counter bytes_transferred pada skenario write). */
export function bodyBytes(res) {
  return (res && typeof res.body === 'string') ? res.body.length : 0;
}

/** Parse JSON body defensif (tidak pernah throw; null bila kosong/invalid). */
export function resJson(res) {
  if (!res || typeof res.body !== 'string' || res.body.length === 0) return null;
  try {
    const parsed = JSON.parse(res.body);
    return (parsed && typeof parsed === 'object') ? parsed : null;
  } catch (err) {
    return null;
  }
}

function requestParams() {
  return {
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + AUTH_TOKEN,
    },
    timeout: '20s',
  };
}

/** POST JSON + bearer token; respons k6 apa adanya (status/body/timings). */
export function postJson(path, body) {
  const payload = (body === undefined || body === null) ? '{}' : JSON.stringify(body);
  return http.post(BASE_URL + path, payload, requestParams());
}

/** GET JSON + bearer token. */
export function getJson(path) {
  return http.get(BASE_URL + path, requestParams());
}

/** Satu baris `DV_ITER <json>` per iterasi TERUKUR (kontrak §3.2). */
export function record(rec) {
  console.log('DV_ITER ' + JSON.stringify(rec));
}

// --------------------------------------------- index iterasi (vus=1, sekuensial)

/**
 * Module-scope counter: iterasi ke-0..WARMUP_ITERS-1 = warm-up (request tetap
 * dijalankan, DV_ITER tidak dicetak, metrik dibuang), sisanya diukur.
 * Aman karena vus=1 & iterations ditetapkan (tiap VU punya runtime modul sendiri).
 */
let iterationIndex = 0;

export function beginIteration() {
  const index = iterationIndex++;
  return {
    /** Indeks global (termasuk warm-up) — dipakai ID uji W1/W2 agar unik. */
    index: index,
    /** Indeks relatif iterasi TERUKUR (0..MEASURED_ITERS-1) untuk field `iteration`. */
    measuredIndex: index - WARMUP_ITERS,
    warmup: index < WARMUP_ITERS,
  };
}

/** `options` standar: vus=1 sekuensial, total = WARMUP + MEASURED (kontrak §3.1). */
export function makeOptions() {
  return { vus: 1, iterations: Math.max(1, TOTAL_ITERS) };
}

// ------------------------------------------------------------------- probe

const PROBE_SOURCES = ['postgres', 'mongodb'];

/**
 * `POST /v1/admin/probe` + normalisasi hasil:
 * `{ res, body, sources:{postgres:found,...}, ok }`.
 */
export function probe(entity, key) {
  const res = postJson('/v1/admin/probe', { entity: entity, key: key, expect: 'any' });
  const body = resJson(res);
  const sources = {};
  if (body && Array.isArray(body.sources)) {
    for (let i = 0; i < body.sources.length; i++) {
      const item = body.sources[i];
      if (item && typeof item.source === 'string') {
        sources[item.source] = intOr(item.found, 0);
      }
    }
  }
  return { res: res, body: body, sources: sources, ok: res.status === 200 && body !== null };
}

/** found untuk satu sumber pada hasil `probe()` (-1 bila sumber tak dilaporkan). */
export function probeFound(probeResult, source) {
  if (!probeResult || !probeResult.sources) return -1;
  const value = probeResult.sources[source];
  return typeof value === 'number' ? value : -1;
}

/** true bila entity tepat `want` baris di PG DAN Mongo (default want=1). */
export function probeExact(probeResult, want) {
  const expected = typeof want === 'number' ? want : 1;
  return probeFound(probeResult, 'postgres') === expected
    && probeFound(probeResult, 'mongodb') === expected;
}

// ------------------------------------------------------ logout ringkasan DV

function metricValues(metrics, name) {
  const metric = metrics ? metrics[name] : null;
  if (!metric || !metric.values) return null;
  return metric.values;
}

function metricCount(metrics, name) {
  const values = metricValues(metrics, name);
  return (values && typeof values.count === 'number') ? values.count : 0;
}

function metricRate(metrics, name) {
  // Build k6 lokal: Rate di data.metrics memakai `rate`, sedangkan file
  // --summary-export memakai `value`; dukung keduanya.
  const values = metricValues(metrics, name);
  if (!values) return null;
  if (typeof values.rate === 'number') return values.rate;
  if (typeof values.value === 'number') return values.value;
  return null;
}

/**
 * Stats Trend dari data.metrics. Build k6 lokal TIDAK menyertakan `count` di
 * values Trend; jumlah sampel diambil dari Counter bookkeeping (fallbackN).
 */
function trendStats(metrics, name, fallbackN) {
  const values = metricValues(metrics, name);
  if (!values || typeof values.avg !== 'number') return null;
  let n = null;
  if (typeof values.count === 'number') n = values.count;
  else if (typeof fallbackN === 'number') n = fallbackN;
  if (n === 0) return null;
  return {
    n: n,
    min: round4(values.min),
    avg: round4(values.avg),
    med: round4(values.med),
    max: round4(values.max),
    p90: round4(values['p(90)']),
    p95: round4(values['p(95)']),
  };
}

function counterTotal(metrics, name) {
  const values = metricValues(metrics, name);
  return (values && typeof values.count === 'number') ? values.count : 0;
}

/**
 * `handleSummary()` standar (kontrak §3.1): satu baris
 * `DV_SUMMARY <json>` di stdout. Semua angka dari `data.metrics` karena
 * konteks handleSummary terpisah dari VU.
 *
 * @param {object} data   objek `data` yang diberikan k6 ke handleSummary
 * @param {{kind:string, scenario:string, strategy?:string, extra?:object}} info
 */
export function summary(data, info) {
  const metrics = (data && data.metrics) ? data.metrics : {};
  const checks = metricValues(metrics, 'checks');
  const measuredCount = metricCount(metrics, 'dv_measured_iters');
  const payload = {
    kind: info.kind,
    scenario: info.scenario,
    strategy: info.strategy || STRATEGY,
    runId: RUN_ID,
    cellId: CELL_ID,
    sf: SF,
    network: NETWORK,
    cacheMode: CACHE_MODE,
    expected: {
      warmupIters: WARMUP_ITERS,
      measuredIters: MEASURED_ITERS,
      totalIters: TOTAL_ITERS,
      expectedChecksum: EXPECTED_CHECKSUM || null,
      expectedRowCount: (EXPECTED_ROWCOUNT >= 0) ? EXPECTED_ROWCOUNT : null,
    },
    actual: {
      k6Iterations: metricCount(metrics, 'iterations'),
      warmupIters: metricCount(metrics, 'dv_warmup_iters'),
      measuredIters: metricCount(metrics, 'dv_measured_iters'),
      httpRequests: metricCount(metrics, 'http_reqs'),
      httpFailedRate: metricRate(metrics, 'http_req_failed'),
      correctnessOkRate: metricRate(metrics, 'correctness_ok'),
      checks: (checks && typeof checks.passes === 'number')
        ? {
            passes: checks.passes,
            fails: checks.fails,
            rate: (typeof checks.rate === 'number')
              ? checks.rate
              : ((checks.passes + checks.fails) > 0 ? checks.passes / (checks.passes + checks.fails) : null),
          }
        : null,
      e2eLatencyMs: trendStats(metrics, 'e2e_latency_ms', measuredCount),
      bytesTransferred: counterTotal(metrics, 'bytes_transferred'),
      pushdownRatio: trendStats(metrics, 'pushdown_ratio', measuredCount),
    },
    oraclePath: ORACLE_PATH || null,
    timestamp: nowIso(),
  };
  if (info.extra) {
    const keys = Object.keys(info.extra);
    for (let i = 0; i < keys.length; i++) payload[keys[i]] = info.extra[keys[i]];
  }
  // Trailing newline: build k6 lokal mencetak stdout handleSummary tanpa \n;
  // runner mem-parse per baris sehingga newline eksplisit lebih aman.
  return { stdout: 'DV_SUMMARY ' + JSON.stringify(payload) + '\n' };
}

// ------------------------------------------------------------- skenario baca

/**
 * Satu iterasi skenario baca Q1–Q4 (kontrak §3.2 skema READ):
 * 1 request `POST /v1/query {strategy, scenario}`; validasi k6 `check()`
 * status/checksum/rowCount; emit DV_ITER hanya untuk iterasi terukur.
 * Warm-up tetap menjalankan request (memanaskan koneksi/plan cache/DB buffer).
 */
export function runReadIteration(scenario) {
  const iteration = beginIteration();
  const requestBody = { strategy: STRATEGY, scenario: scenario };
  const res = postJson('/v1/query', requestBody);
  const body = resJson(res);
  const meta = (body && body.meta) ? body.meta : null;
  const qMetrics = (meta && meta.metrics) ? meta.metrics : {};

  const httpStatus = res ? res.status : 0;
  const rowCount = (meta && typeof meta.rowCount === 'number') ? meta.rowCount : null;
  const checksum = (meta && typeof meta.checksum === 'string') ? meta.checksum : null;
  const rowsScanned = intOr(qMetrics.rowsScanned, 0);
  const bytes = intOr(qMetrics.bytesTransferred, 0);
  const rssMb = numOr(qMetrics.rssMb, null);
  // Latency dari respons (`meta.metrics.totalMs`), fallback durasi client.
  const latencyMs = round4(numOr(qMetrics.totalMs, res ? res.timings.duration : null));

  const expectedGiven = EXPECTED_CHECKSUM !== '' && EXPECTED_ROWCOUNT >= 0;
  const statusOk = httpStatus === 200;
  const checksumOk = checksum !== null && checksum === EXPECTED_CHECKSUM;
  const rowCountOk = rowCount !== null && rowCount === EXPECTED_ROWCOUNT;
  const correctnessOk = statusOk && checksumOk && rowCountOk;

  let error = null;
  if (!statusOk) {
    error = 'HTTP ' + httpStatus + (body && body.error && body.error.code ? ' ' + body.error.code : '');
  } else if (!expectedGiven) {
    error = 'EXPECTED_CHECKSUM/EXPECTED_ROWCOUNT tidak diinject runner';
  } else if (!checksumOk) {
    error = 'checksum mismatch: ' + String(checksum) + ' != ' + EXPECTED_CHECKSUM;
  } else if (!rowCountOk) {
    error = 'rowCount mismatch: ' + String(rowCount) + ' != ' + String(EXPECTED_ROWCOUNT);
  }

  if (!iteration.warmup) {
    // Gate kebenaran (kontrak §2/prompt §2.4): mismatch tidak boleh lolos diam-diam.
    check(
      { httpStatus: httpStatus, checksum: checksum, rowCount: rowCount, correctnessOk: correctnessOk },
      {
        'read: httpStatus == 200': function (v) { return v.httpStatus === 200; },
        'read: checksum == oracle': function (v) { return v.checksum === EXPECTED_CHECKSUM; },
        'read: rowCount == oracle': function (v) { return v.rowCount === EXPECTED_ROWCOUNT; },
        'read: correctnessOk': function (v) { return v.correctnessOk === true; },
      },
    );

    record({
      kind: 'read',
      scenario: scenario,
      strategy: STRATEGY,
      iteration: iteration.measuredIndex,
      warmup: false,
      httpStatus: httpStatus,
      latencyMs: latencyMs,
      correctnessOk: correctnessOk,
      rowCount: rowCount,
      expectedRowCount: (EXPECTED_ROWCOUNT >= 0) ? EXPECTED_ROWCOUNT : null,
      checksum: checksum,
      expectedChecksum: EXPECTED_CHECKSUM || null,
      rowsScanned: rowsScanned,
      bytesTransferred: bytes,
      rssMb: rssMb,
      error: error,
      timestamp: nowIso(),
    });

    e2eLatencyMs.add(res ? res.timings.duration : 0);
    bytesTransferred.add(bytes);
    pushdownRatio.add((rowsScanned > 0 && rowCount !== null) ? round4(rowCount / rowsScanned) : 0);
    correctnessOkRate.add(correctnessOk);
    measuredIters.add(1);
  } else {
    warmupIters.add(1);
  }
}
