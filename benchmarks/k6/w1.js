// =============================================================================
// benchmarks/k6/w1.js — W1: tulis dua arah normal (PG + MongoDB), idempotensi,
// probe staleness, replay 409, cleanup di teardown.
//
// Kontrak Tahap C §4 (W1) + §3.2 (skema WRITE):
//   per iterasi: 1 mutasi template `benchmarks/scenarios/w1.json` (3 operasi:
//   insert customer, insert order, update order.status=shipped) dengan
//   idempotencyKey unik `harness-w1-<RUN_ID>-<i>` -> 201 committed;
//   probe customer & order (PG+Mongo found=1) sambil mengukur stalenessMs
//   (dari respons mutation sampai probe sukses, poll <= 500 ms);
//   replay payload+key sama -> 409 `data.status="replayed"` tanpa duplikasi.
// ID uji harness: customer 920001..920100, order 9200001..9200100 (unik per
// iterasi global i = 920000 + (i+1) / 9200000 + (i+1); i=0 tetap di rentang).
// Warm-up: request tetap dijalankan (memanaskan koneksi/saga/store), DV_ITER
// tidak dicetak dan metrik tidak diakumulasi. Cleanup WAJIB di teardown():
// untuk semua id deterministik (index 0..TOTAL_ITERS-1) kirim mutation delete
// (order lalu customer); error diabaikan.
// =============================================================================

import { check, sleep } from 'k6';
import {
  makeOptions, summary, postJson, resJson, probe, probeExact, record, beginIteration,
  bodyBytes, nowIso, numOr, round4, intOr,
  e2eLatencyMs, bytesTransferred, correctnessOkRate, measuredIters, warmupIters,
  RUN_ID, TOTAL_ITERS,
} from './common.js';

const SCENARIO = 'w1';
const KIND = 'write';
const ACTOR = 'harness-k6-w1';

// Rentang id uji khusus harness (kontrak §4) — jangan pakai 900001/900002 (E2E).
const CUSTOMER_ID_BASE = 920001; // = 920000 + (i+1)
const ORDER_ID_BASE = 9200001;   // = 9200000 + (i+1)

// k6 `sleep(n)` memakai SATUAN DETIK: 0.01 s = 10 ms.
const PROBE_POLL_INTERVAL_SECONDS = 0.01;
const PROBE_TIMEOUT_MS = 500;

export const options = makeOptions();

/** Template W1 dari benchmarks/scenarios/w1.json; placeholder diganti angka/string. */
function buildOperations(customerId, orderId) {
  const suffix = String(customerId);
  return [
    {
      entity: 'customer',
      op: 'insert',
      values: {
        customer_id: customerId,
        name: 'Harness W1 Customer ' + suffix,
        address: 'Jl. Benchmark W1',
        nation_id: 15,
        phone: '25-000-000-0000',
        acctbal: 1234.56,
        market_segment: 'BUILDING',
        email: 'harness.w1.' + suffix + '@dvbench.example',
        segment: 'retail',
      },
    },
    {
      entity: 'order',
      op: 'insert',
      values: {
        order_id: orderId,
        customer_id: customerId,
        total: 500000.0,
        order_date: '1996-01-02',
        priority: '1-URGENT',
        core_status: 'O',
        status: 'paid',
        history: [{ event: 'created', source: 'w1' }],
      },
    },
    { entity: 'order', op: 'update', key: { order_id: orderId }, values: { status: 'shipped' } },
  ];
}

function buildMutation(customerId, orderId, idempotencyKey) {
  return { idempotencyKey: idempotencyKey, actor: ACTOR, operations: buildOperations(customerId, orderId) };
}

function mutationLatencyMs(body, res) {
  const meta = (body && body.meta) ? body.meta : null;
  const total = meta ? numOr(meta.totalMs, null) : null;
  return round4(total !== null ? total : (res ? res.timings.duration : null));
}

export default function () {
  const iteration = beginIteration();
  // ID unik per iterasi global (termasuk warm-up) — tetap di rentang harness.
  const customerId = CUSTOMER_ID_BASE + iteration.index;
  const orderId = ORDER_ID_BASE + iteration.index;
  const idempotencyKey = 'harness-w1-' + RUN_ID + '-' + iteration.index;
  const payload = buildMutation(customerId, orderId, idempotencyKey);
  const startedAt = Date.now();
  let responseBytes = 0;

  // 1) Mutasi normal -> 201 committed (insert customer, insert order, update order).
  const mutateRes = postJson('/v1/mutate', payload);
  responseBytes += bodyBytes(mutateRes);
  const mutateJson = resJson(mutateRes);
  const mutationStatus = (mutateJson && mutateJson.data) ? mutateJson.data.status : null;
  const committed = mutateRes.status === 201 && mutationStatus === 'committed';

  // 2) Probe customer+order sampai terlihat (found=1 di PG & Mongo); ukur stalenessMs.
  const probeStartedAt = Date.now();
  const probeDeadline = probeStartedAt + PROBE_TIMEOUT_MS;
  let probeOk = false;
  let stalenessMs = null;
  if (committed) {
    while (!probeOk && Date.now() <= probeDeadline) {
      const customerProbe = probe('customer', { customer_id: customerId });
      const orderProbe = probe('order', { order_id: orderId });
      responseBytes += bodyBytes(customerProbe.res) + bodyBytes(orderProbe.res);
      probeOk = probeExact(customerProbe, 1) && probeExact(orderProbe, 1);
      if (probeOk) {
        stalenessMs = round4(Date.now() - probeStartedAt);
      } else if (Date.now() <= probeDeadline) {
        sleep(PROBE_POLL_INTERVAL_SECONDS);
      }
    }
  } else {
    // Satu probe diagnostik (tidak dipoll) agar record error informatif.
    const diagnostic = probe('customer', { customer_id: customerId });
    responseBytes += bodyBytes(diagnostic.res);
  }

  // 3) Replay payload+key SAMA -> 409 replayed tanpa eksekusi/duplikasi.
  const replayRes = postJson('/v1/mutate', payload);
  responseBytes += bodyBytes(replayRes);
  const replayJson = resJson(replayRes);
  const replayStatus = (replayJson && replayJson.data) ? replayJson.data.status : null;
  const replayOk = replayRes.status === 409 && replayStatus === 'replayed';
  let noDuplicate = false;
  if (replayOk) {
    const customerProbe = probe('customer', { customer_id: customerId });
    const orderProbe = probe('order', { order_id: orderId });
    responseBytes += bodyBytes(customerProbe.res) + bodyBytes(orderProbe.res);
    noDuplicate = probeExact(customerProbe, 1) && probeExact(orderProbe, 1);
  }
  const idempotencyOk = replayOk && noDuplicate;

  // 4) Rekaman iterasi terukur.
  const elapsedMs = Date.now() - startedAt;
  const correctnessOk = committed && probeOk && idempotencyOk;
  let error = null;
  if (!committed) {
    error = 'mutate status=' + mutateRes.status + ' data.status=' + String(mutationStatus);
  } else if (!probeOk) {
    error = 'probe customer/order bukan found=1 di PG+Mongo dalam ' + PROBE_TIMEOUT_MS + ' ms';
  } else if (!replayOk) {
    error = 'replay status=' + replayRes.status + ' data.status=' + String(replayStatus);
  } else if (!noDuplicate) {
    error = 'replay menyebabkan duplikasi (found != 1)';
  }

  if (!iteration.warmup) {
    check(
      { committed: committed, probeOk: probeOk, idempotencyOk: idempotencyOk, correctnessOk: correctnessOk },
      {
        'w1: mutate 201 committed': function (v) { return v.committed === true; },
        'w1: probe customer+order found=1 PG+Mongo': function (v) { return v.probeOk === true; },
        'w1: replay 409 replayed tanpa duplikasi': function (v) { return v.idempotencyOk === true; },
        'w1: correctnessOk': function (v) { return v.correctnessOk === true; },
      },
    );

    record({
      kind: KIND,
      scenario: SCENARIO,
      strategy: '-',
      iteration: iteration.measuredIndex,
      warmup: false,
      httpStatus: mutateRes.status,
      latencyMs: mutationLatencyMs(mutateJson, mutateRes),
      correctnessOk: correctnessOk,
      mutationStatus: mutationStatus,
      idempotencyOk: idempotencyOk,
      probeOk: probeOk,
      stalenessMs: stalenessMs,
      checksum: null,
      rowCount: null,
      error: error,
      timestamp: nowIso(),
    });

    e2eLatencyMs.add(elapsedMs);
    bytesTransferred.add(responseBytes);
    correctnessOkRate.add(correctnessOk);
    measuredIters.add(1);
  } else {
    warmupIters.add(1);
  }
}

/**
 * Cleanup deterministik SEMUA id yang mungkin dibuat (teardown berjalan di
 * konteks terpisah sehingga tidak melihat state VU): delete order dulu lalu
 * customer, idempotencyKey unik; semua galat diabaikan (defensive cleanup
 * runner tetap menjadi lapisan terakhir).
 */
export function teardown(data) {
  const total = intOr(TOTAL_ITERS, 0);
  for (let i = 0; i < total; i++) {
    const customerId = CUSTOMER_ID_BASE + i;
    const orderId = ORDER_ID_BASE + i;
    postJson('/v1/mutate', {
      idempotencyKey: 'harness-w1-cleanup-' + RUN_ID + '-' + i,
      actor: ACTOR,
      operations: [
        { entity: 'order', op: 'delete', key: { order_id: orderId } },
        { entity: 'customer', op: 'delete', key: { customer_id: customerId } },
      ],
    });
  }
}

export function handleSummary(data) {
  return summary(data, { kind: KIND, scenario: SCENARIO, strategy: '-' });
}
