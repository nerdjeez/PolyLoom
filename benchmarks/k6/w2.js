// =============================================================================
// benchmarks/k6/w2.js — W2: tulis dengan fault injection MongoDB (saga,
// kompensasi LIFO, recovery, retry idempoten tanpa duplikasi).
//
// Kontrak Tahap C §4 (W2) + §3.2 (skema WRITE):
//   per iterasi: pastikan fault `off` -> set fault `{target:"mongodb.write",
//   mode:"fail", count:1}` -> mutasi template w2.json (3 operasi) harus
//   **503** `data.status="compensated"` -> probe customer+order: 0 di semua
//   sumber (kompensasi LIFO, ukur recoveryMs dari respons compensated sampai
//   probe absen, poll <= 500 ms) -> retry payload+key SAMA harus **201
//   committed** -> probe tepat 1 di PG+Mongo (`duplicateFree`) -> fault off.
// ID uji harness: customer 920050 + i, order 9200050 + i (unik per iterasi
// global, tetap di rentang 920001..920100 / 9200001..9200100).
// Warm-up: request tetap dijalankan, DV_ITER tidak dicetak. Cleanup WAJIB di
// teardown(): fault off dulu, lalu mutation delete deterministik semua id.
// =============================================================================

import { check, sleep } from 'k6';
import {
  makeOptions, summary, postJson, resJson, probe, probeExact, record, beginIteration,
  bodyBytes, nowIso, numOr, round4, intOr,
  e2eLatencyMs, bytesTransferred, correctnessOkRate, measuredIters, warmupIters,
  RUN_ID, TOTAL_ITERS,
} from './common.js';

const SCENARIO = 'w2';
const KIND = 'write';
const ACTOR = 'harness-k6-w2';

// Rentang id uji khusus harness (kontrak §4).
const CUSTOMER_ID_BASE = 920050;  // 920050 + i
const ORDER_ID_BASE = 9200050;    // 9200050 + i

const FAULT_TARGET = 'mongodb.write';
const FAULT_ON = { target: FAULT_TARGET, mode: 'fail', count: 1 };
const FAULT_OFF = { target: FAULT_TARGET, mode: 'off', count: 0 };

// k6 `sleep(n)` memakai SATUAN DETIK: 0.01 s = 10 ms.
const PROBE_POLL_INTERVAL_SECONDS = 0.01;
const PROBE_TIMEOUT_MS = 500;

export const options = makeOptions();

/** Template W2 dari benchmarks/scenarios/w2.json (sama dengan W1; sumber w2). */
function buildOperations(customerId, orderId) {
  const suffix = String(customerId);
  return [
    {
      entity: 'customer',
      op: 'insert',
      values: {
        customer_id: customerId,
        name: 'Harness W2 Customer ' + suffix,
        address: 'Jl. Benchmark W2',
        nation_id: 15,
        phone: '25-000-000-0000',
        acctbal: 1234.56,
        market_segment: 'BUILDING',
        email: 'harness.w2.' + suffix + '@dvbench.example',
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
        history: [{ event: 'created', source: 'w2' }],
      },
    },
    { entity: 'order', op: 'update', key: { order_id: orderId }, values: { status: 'shipped' } },
  ];
}

function buildMutation(customerId, orderId, idempotencyKey) {
  return { idempotencyKey: idempotencyKey, actor: ACTOR, operations: buildOperations(customerId, orderId) };
}

function setFault(spec) {
  return postJson('/v1/admin/fault', spec);
}

function mutationLatencyMs(body, res) {
  const meta = (body && body.meta) ? body.meta : null;
  const total = meta ? numOr(meta.totalMs, null) : null;
  return round4(total !== null ? total : (res ? res.timings.duration : null));
}

export default function () {
  const iteration = beginIteration();
  const customerId = CUSTOMER_ID_BASE + iteration.index;
  const orderId = ORDER_ID_BASE + iteration.index;
  const idempotencyKey = 'harness-w2-' + RUN_ID + '-' + iteration.index;
  const payload = buildMutation(customerId, orderId, idempotencyKey);
  const startedAt = Date.now();
  let responseBytes = 0;

  // 1) Fault OFF dulu (defensif: sisa fault iterasi sebelumnya tidak boleh bocor).
  const faultOffBefore = setFault(FAULT_OFF);
  responseBytes += bodyBytes(faultOffBefore);

  // 2) Set fault mongodb.write fail count=1 -> langkah Mongo gagal sekali.
  const faultOn = setFault(FAULT_ON);
  responseBytes += bodyBytes(faultOn);
  const faultSetOk = faultOffBefore.status === 200 && faultOn.status === 200;

  // 3) Mutasi -> 503 data.status="compensated" (kompensasi LIFO PG dibatalkan).
  const mutateRes = postJson('/v1/mutate', payload);
  responseBytes += bodyBytes(mutateRes);
  const mutateJson = resJson(mutateRes);
  const mutationStatus = (mutateJson && mutateJson.data) ? mutateJson.data.status : null;
  const compensated = mutateRes.status === 503 && mutationStatus === 'compensated';

  // 4) Probe customer+order sampai 0 di semua sumber; ukur recoveryMs.
  const recoveryStartedAt = Date.now();
  const recoveryDeadline = recoveryStartedAt + PROBE_TIMEOUT_MS;
  let compensationOk = false;
  let recoveryMs = null;
  if (compensated) {
    let absent = false;
    while (!absent && Date.now() <= recoveryDeadline) {
      const customerProbe = probe('customer', { customer_id: customerId });
      const orderProbe = probe('order', { order_id: orderId });
      responseBytes += bodyBytes(customerProbe.res) + bodyBytes(orderProbe.res);
      absent = probeExact(customerProbe, 0) && probeExact(orderProbe, 0);
      if (absent) {
        recoveryMs = round4(Date.now() - recoveryStartedAt);
      } else if (Date.now() <= recoveryDeadline) {
        sleep(PROBE_POLL_INTERVAL_SECONDS);
      }
    }
    compensationOk = absent;
  } else {
    const diagnostic = probe('customer', { customer_id: customerId });
    responseBytes += bodyBytes(diagnostic.res);
  }

  // 5) Retry payload+key SAMA -> attempt baru (record COMPENSATED boleh attempt
  //    baru di mediator) dan harus 201 committed.
  const retryRes = postJson('/v1/mutate', payload);
  responseBytes += bodyBytes(retryRes);
  const retryJson = resJson(retryRes);
  const retryStatus = (retryJson && retryJson.data) ? retryJson.data.status : null;
  const retryOk = retryRes.status === 201 && retryStatus === 'committed';

  // 6) Probe tepat 1 di PG+Mongo untuk customer & order (tanpa duplikasi).
  let duplicateFree = false;
  if (retryOk) {
    const customerProbe = probe('customer', { customer_id: customerId });
    const orderProbe = probe('order', { order_id: orderId });
    responseBytes += bodyBytes(customerProbe.res) + bodyBytes(orderProbe.res);
    duplicateFree = probeExact(customerProbe, 1) && probeExact(orderProbe, 1);
  }

  // 7) Fault OFF (jangan pernah meninggalkan fault aktif untuk iterasi berikut).
  const faultOffAfter = setFault(FAULT_OFF);
  responseBytes += bodyBytes(faultOffAfter);
  const faultOffOk = faultOffAfter.status === 200;

  // 8) Rekaman iterasi terukur.
  const elapsedMs = Date.now() - startedAt;
  const correctnessOk = faultSetOk && compensated && compensationOk && retryOk && duplicateFree && faultOffOk;
  let error = null;
  if (!faultSetOk) {
    error = 'fault set gagal: before=' + faultOffBefore.status + ' on=' + faultOn.status;
  } else if (!compensated) {
    error = 'mutate fault status=' + mutateRes.status + ' data.status=' + String(mutationStatus) + ' (harapan 503 compensated)';
  } else if (!compensationOk) {
    error = 'kompensasi tidak bersih: customer/order masih found>0 di PG/Mongo dalam ' + PROBE_TIMEOUT_MS + ' ms';
  } else if (!retryOk) {
    error = 'retry status=' + retryRes.status + ' data.status=' + String(retryStatus) + ' (harapan 201 committed)';
  } else if (!duplicateFree) {
    error = 'retry menyebabkan duplikasi (found != 1)';
  } else if (!faultOffOk) {
    error = 'fault off gagal: status=' + faultOffAfter.status;
  }

  if (!iteration.warmup) {
    check(
      {
        compensated: compensated,
        compensationOk: compensationOk,
        retryOk: retryOk,
        duplicateFree: duplicateFree,
        correctnessOk: correctnessOk,
      },
      {
        'w2: mutasi fault 503 compensated': function (v) { return v.compensated === true; },
        'w2: kompensasi bersih (0 di PG+Mongo)': function (v) { return v.compensationOk === true; },
        'w2: retry 201 committed': function (v) { return v.retryOk === true; },
        'w2: retry tanpa duplikasi (found=1)': function (v) { return v.duplicateFree === true; },
        'w2: correctnessOk': function (v) { return v.correctnessOk === true; },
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
      compensationOk: compensationOk,
      recoveryMs: recoveryMs,
      retryOk: retryOk,
      duplicateFree: duplicateFree,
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
 * Cleanup deterministik (teardown = konteks terpisah): matikan fault lebih
 * dulu, lalu delete order+customer untuk semua index 0..TOTAL_ITERS-1.
 * Semua galat diabaikan.
 */
export function teardown(data) {
  setFault(FAULT_OFF);
  const total = intOr(TOTAL_ITERS, 0);
  for (let i = 0; i < total; i++) {
    const customerId = CUSTOMER_ID_BASE + i;
    const orderId = ORDER_ID_BASE + i;
    postJson('/v1/mutate', {
      idempotencyKey: 'harness-w2-cleanup-' + RUN_ID + '-' + i,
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
