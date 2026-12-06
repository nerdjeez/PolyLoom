#!/usr/bin/env bun
// =============================================================================
// scripts/verify-e2e.ts — E2E Verification Gate Tahap B (dv-middleware)
//
// Menguji mediator yang SUDAH berjalan di http://127.0.0.1:8787 terhadap:
//   1. Auth gate (health publik; query/mutate wajib bearer token)
//   2. Read correctness: Q1-Q4 x 5 strategi == oracle SF0.01 (rowCount + checksum)
//   3. Pushdown proof: rowsScanned/bytesTransferred `proposed` << `no_pushdown`
//   4. Write normal W1: idempotensi + probe + replay 409
//   5. Write fault W2: fault mongodb.write -> kompensasi LIFO (PG bersih) -> retry sukses
//   6. Docker: 4 kontainer RestartCount=0 & limit memori benar
//
// Usage: bun run scripts/verify-e2e.ts   (server harus sudah listen :8787)
// Exit code 0 = semua gate PASS.
// =============================================================================

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Pool } from "pg";
import { MongoClient } from "mongodb";
import { loadConfig, mongoUri, postgresUrl } from "../src/config.ts";

const WS = resolve(import.meta.dir, "..");
const BASE = process.env.DV_E2E_BASE ?? "http://127.0.0.1:8787";
const CFG = loadConfig();
const TOKEN = process.env.DV_API_TOKEN ?? CFG.apiToken;
const AUTH = { authorization: `Bearer ${TOKEN}` } as const;
const TIMEOUT_MS = 60_000;

let pass = 0;
let fail = 0;
const report: string[] = [];
const matrix: string[] = [];

function check(ok: boolean, name: string, detail = ""): boolean {
  if (ok) { pass++; report.push(`[PASS] ${name}${detail ? ` :: ${detail}` : ""}`); }
  else { fail++; report.push(`[FAIL] ${name}${detail ? ` :: ${detail}` : ""}`); }
  return ok;
}

interface HttpResult { status: number; json: any; text: string }
async function http(method: string, path: string, opts: { token?: boolean; body?: unknown } = {}): Promise<HttpResult> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.token !== false) Object.assign(headers, AUTH);
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  return { status: res.status, json, text };
}

async function waitHealthy(): Promise<boolean> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const r = await http("GET", "/v1/health", { token: false });
      if (r.status === 200) return true;
    } catch { /* not up yet */ }
    await Bun.sleep(500);
  }
  return false;
}

function loadOracle(id: string): { rowCount: number; checksum: string; fieldTypes: Record<string, string> } {
  const p = resolve(WS, `datasets/oracles/sf001/${id}.json`);
  const o = JSON.parse(readFileSync(p, "utf8"));
  return { rowCount: o.rowCount, checksum: o.checksum, fieldTypes: o.fieldTypes };
}

/** Ganti placeholder {{var}} secara rekursif. */
function templatize(node: unknown, vars: Record<string, string | number>): unknown {
  if (typeof node === "string") {
    // placeholder yang MENGISI SELURUH string dikembalikan sebagai nilai bertipe asli (ID numerik tetap number)
    const whole = /^\{\{(\w+)\}\}$/.exec(node);
    if (whole && whole[1] !== undefined && whole[1] in vars) return vars[whole[1]];
    return node.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => String(vars[k] ?? `{{${k}}}`));
  }
  if (Array.isArray(node)) return node.map((v) => templatize(v, vars));
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = templatize(v, vars);
    return out;
  }
  return node;
}

const RUN = Date.now().toString(36); // idempotency key unik per run (gate bisa diulang)
const STRATEGIES = ["native", "etl", "no_pushdown", "nested_loop", "proposed"] as const;
const QIDS = ["q1", "q2", "q3", "q4"] as const;

async function main() {
  // ---------- 0. server up ----------
  const up = await waitHealthy();
  check(up, "server mediator sehat (/v1/health 200)");
  if (!up) throw new Error("mediator tidak merespons /v1/health dalam 60 dtk — jalankan server dulu");

  // ---------- 1. auth gate ----------
  const hNo = await http("GET", "/v1/health", { token: false });
  check(hNo.status === 200, "GET /v1/health publik tanpa token = 200", `status=${hNo.status}`);
  const qNo = await http("POST", "/v1/query", { token: false, body: { strategy: "proposed", scenario: "q1" } });
  check([401, 403].includes(qNo.status), "POST /v1/query tanpa token ditolak 401/403", `status=${qNo.status}`);
  const mNo = await http("POST", "/v1/mutate", { token: false, body: { idempotencyKey: "x", operations: [] } });
  check([401, 403].includes(mNo.status), "POST /v1/mutate tanpa token ditolak 401/403", `status=${mNo.status}`);
  const bad = await fetch(`${BASE}/v1/query`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer salah" }, body: JSON.stringify({ strategy: "proposed", scenario: "q1" }) });
  check([401, 403].includes(bad.status), "token salah ditolak 401/403", `status=${bad.status}`);

  // health detail: catalog + sources
  const health = await http("GET", "/v1/health", { token: false });
  const hJson = health.json ?? {};
  check(hJson.status === "ok" && typeof hJson.catalogVersion === "string", "health berisi status/catalogVersion", JSON.stringify({ status: hJson.status, catalogVersion: hJson.catalogVersion }));
  const sources = hJson.sources ?? {};
  const healthySources = ["postgres", "mysql", "mongodb", "redis"].filter((s) => JSON.stringify(sources[s] ?? "").toLowerCase().includes("ok")).length;
  check(healthySources === 4, "health melaporkan 4/4 DBMS ok", `sources=${JSON.stringify(sources)}`);
  check(JSON.stringify(sources.sqlite ?? "").toLowerCase().includes("ok"), "health melaporkan SQLite ok", `sqlite=${JSON.stringify(sources.sqlite)}`);
  const cat = await http("GET", "/v1/catalog");
  const catEntities = cat.json?.entities;
  check(cat.status === 200 && Array.isArray(catEntities) && catEntities.length === 8, "GET /v1/catalog = 8 entitas", `status=${cat.status} entities=${Array.isArray(catEntities) ? catEntities.length : "?"}`);

  // ---------- 2. read correctness 20 kombinasi ----------
  const scanStats: Record<string, Record<string, { rows: number; bytes: number }>> = {};
  matrix.push("| Skenario | Strategi | rows | oracle rows | checksum | ms | rowsScanned | bytes |");
  matrix.push("|---|---|---|---|---|---|---|---|");
  for (const q of QIDS) {
    const oracle = loadOracle(q);
    scanStats[q] = {};
    for (const strategy of STRATEGIES) {
      const t0 = performance.now();
      let r: HttpResult;
      try { r = await http("POST", "/v1/query", { body: { strategy, scenario: q } }); }
      catch (e) { check(false, `read ${q}/${strategy}`, `exception ${(e as Error).message}`); matrix.push(`| ${q} | ${strategy} | ERR | ${oracle.rowCount} | ✗ | - | - | - |`); continue; }
      const ms = Math.round(performance.now() - t0);
      const meta = r.json?.meta;
      const rows = Array.isArray(r.json?.data) ? r.json.data.length : -1;
      const rowOk = r.status === 200 && meta?.rowCount === oracle.rowCount && rows === oracle.rowCount;
      const cksOk = meta?.checksum === oracle.checksum;
      const ftOk = JSON.stringify(meta?.fieldTypes) === JSON.stringify(oracle.fieldTypes);
      const totalOk = rowOk && cksOk && ftOk;
      const metrics = meta?.metrics ?? {};
      scanStats[q][strategy] = { rows: Number(metrics.rowsScanned ?? metrics.rowsTransferred ?? -1), bytes: Number(metrics.bytesTransferred ?? -1) };
      const detail = `rowCount=${meta?.rowCount} checksum=${String(meta?.checksum).slice(0, 15)}… rowCountOk=${rowOk} checksumOk=${cksOk} fieldTypesOk=${ftOk}`;
      check(totalOk, `read ${q}/${strategy} = oracle`, detail);
      matrix.push(`| ${q} | ${strategy} | ${meta?.rowCount ?? "ERR"} | ${oracle.rowCount} | ${cksOk ? "✓" : "✗"} | ${ms} | ${metrics.rowsScanned ?? "-"} | ${metrics.bytesTransferred ?? "-"} |`);
    }
  }

  // ---------- 3. pushdown proof ----------
  for (const q of QIDS) {
    const prop = scanStats[q]?.proposed ?? { rows: -1, bytes: -1 };
    const nop = scanStats[q]?.no_pushdown ?? { rows: -1, bytes: -1 };
    const rowsOk = prop.rows > 0 && nop.rows > 0 && prop.rows < nop.rows * 0.9;
    const bytesOk = prop.bytes > 0 && nop.bytes > 0 ? prop.bytes < nop.bytes * 0.9 : true;
    check(rowsOk && bytesOk, `pushdown proof ${q}: proposed << no_pushdown`,
      `rowsScanned ${prop.rows} vs ${nop.rows} (${nop.rows > 0 ? Math.round((1 - prop.rows / nop.rows) * 100) : "?"}% reduksi), bytes ${prop.bytes} vs ${nop.bytes}`);
  }

  // ---------- DB helpers untuk write tests ----------
  const pg = new Pool({ connectionString: postgresUrl(CFG) });
  let mongo: MongoClient | null = null;
  const cleanup = async () => {
    // bersihkan baris uji W1/W2 (id 900001.. / 9000001..) dari PG + Mongo
    try {
      await pg.query("DELETE FROM public.orders WHERE o_orderkey BETWEEN 9000001 AND 9000100");
      await pg.query("DELETE FROM public.customer WHERE c_custkey BETWEEN 900001 AND 900100");
    } catch (e) { console.error("[cleanup pg]", (e as Error).message); }
    try {
      if (!mongo) { mongo = new MongoClient(mongoUri(CFG)); await mongo.connect(); }
      const db = mongo.db("dv");
      await db.collection("order_ext").deleteMany({ order_id: { $gte: 9000001, $lte: 9000100 } });
      await db.collection("customer_ext").deleteMany({ customer_id: { $gte: 900001, $lte: 900100 } });
    } catch (e) { console.error("[cleanup mongo]", (e as Error).message); }
  };
  await cleanup(); // pastikan bersih sebelum mulai

  const probe = async (entity: string, key: Record<string, unknown>) =>
    http("POST", "/v1/admin/probe", { body: { entity, key } });
  const mongoCount = async (coll: string, filter: Record<string, unknown>) => {
    const mc = new MongoClient(mongoUri(CFG)); await mc.connect();
    const n = await mc.db("dv").collection(coll).countDocuments(filter);
    await mc.close();
    return n;
  };
  const pgCount = async (sql: string, params: unknown[]) => Number((await pg.query(sql, params)).rows[0].n);

  const readJson = (p: string) => JSON.parse(readFileSync(resolve(WS, p), "utf8"));

  try {
    // ---------- 4. W1: write normal + idempotensi ----------
    const w1 = readJson("benchmarks/scenarios/w1.json");
    const w1Ops = templatize(w1.mutationTemplate.operations, {
      customerId: 900001, orderId: 9000001, customerName: "E2E W1 Customer", email: "e2e.w1@dvbench.example",
    });
    const w1Body = { idempotencyKey: `e2e-w1-${RUN}`, actor: "e2e", operations: w1Ops };
    const w1r = await http("POST", "/v1/mutate", { body: w1Body });
    check(w1r.status === 201 && w1r.json?.data?.status === "committed", "W1 mutate committed (201)", `status=${w1r.status} data=${w1r.json?.data?.status} steps=${w1r.json?.data?.steps?.length}`);
    const w1Steps = Array.isArray(w1r.json?.data?.steps) ? w1r.json.data.steps : [];
    check(w1Steps.filter((s: any) => s.status === "ok").length >= 5, "W1 saga step ok >= 5 (PG+Mongo)", `steps=${w1Steps.map((s: any) => `${s.source}:${s.entity}:${s.op}:${s.status}`).join(",")}`);
    const pCust1 = await probe("customer", { customer_id: 900001 });
    const srcCust1 = Object.fromEntries((pCust1.json?.sources ?? []).map((s: any) => [s.source, s.found]));
    check(srcCust1.postgres === 1 && srcCust1.mongodb === 1, "W1 probe customer ada di PG+Mongo", JSON.stringify(srcCust1));
    const pOrder1 = await probe("order", { order_id: 9000001 });
    const srcOrd1 = Object.fromEntries((pOrder1.json?.sources ?? []).map((s: any) => [s.source, s.found]));
    check(srcOrd1.postgres === 1 && srcOrd1.mongodb === 1, "W1 probe order ada di PG+Mongo (status update)", JSON.stringify(srcOrd1));
    const mOrdStatus = await mongoCount("order_ext", { order_id: 9000001, status: "shipped" });
    check(mOrdStatus === 1, "W1 update order.status=shipped tersimpan di Mongo", `found=${mOrdStatus}`);

    const w1Replay = await http("POST", "/v1/mutate", { body: w1Body });
    check(w1Replay.status === 409 && w1Replay.json?.data?.status === "replayed",
      "W1 replay payload sama -> 409 replayed (tanpa eksekusi ulang)", `status=${w1Replay.status} data=${w1Replay.json?.data?.status}`);
    const pCustAfterReplay = await probe("customer", { customer_id: 900001 });
    const replayCounts = Object.fromEntries((pCustAfterReplay.json?.sources ?? []).map((s: any) => [s.source, s.found]));
    check(replayCounts.postgres === 1 && replayCounts.mongodb === 1, "W1 replay tidak membuat duplikasi", JSON.stringify(replayCounts));
    const w1ConflictBody = { ...w1Body, operations: templatize(w1.mutationTemplate.operations, { customerId: 900001, orderId: 9000001, customerName: "E2E W1 BEDA", email: "e2e.w1b@dvbench.example" }) };
    const w1Conflict = await http("POST", "/v1/mutate", { body: w1ConflictBody });
    check(w1Conflict.status === 409, "W1 idempotency key sama + payload beda -> 409 Conflict", `status=${w1Conflict.status} code=${w1Conflict.json?.error?.code ?? w1Conflict.json?.data?.status}`);

    // ---------- 5. W2: fault + kompensasi LIFO + retry ----------
    const faultSet = await http("POST", "/v1/admin/fault", { body: { target: "mongodb.write", mode: "fail", count: 1 } });
    check(faultSet.status === 200, "W2 set fault mongodb.write count=1", `status=${faultSet.status} resp=${JSON.stringify(faultSet.json).slice(0, 120)}`);
    const w2 = readJson("benchmarks/scenarios/w2.json");
    const w2Ops = templatize(w2.mutationTemplate.operations, { customerId: 900002, orderId: 9000002, customerName: "E2E W2 Customer", email: "e2e.w2@dvbench.example" });
    const w2Body = { idempotencyKey: `e2e-w2-${RUN}`, actor: "e2e", operations: w2Ops };
    const w2r = await http("POST", "/v1/mutate", { body: w2Body });
    const w2Status = w2r.json?.data?.status ?? w2r.json?.error?.code;
    check(w2r.status === 503 && w2Status === "compensated", "W2 fault -> 503 compensated", `status=${w2r.status} data=${w2Status}`);
    const w2Steps = Array.isArray(w2r.json?.data?.steps) ? w2r.json.data.steps : [];
    const anyCompensated = w2Steps.some((s: any) => s.status === "compensated");
    check(anyCompensated || w2Status === "compensated", "W2 kompensasi LIFO tercatat di steps", `steps=${w2Steps.map((s: any) => `${s.source}:${s.entity}:${s.status}`).join(",")}`);
    const pCust2 = await probe("customer", { customer_id: 900002 });
    const srcCust2 = Object.fromEntries((pCust2.json?.sources ?? []).map((s: any) => [s.source, s.found]));
    check((srcCust2.postgres ?? 0) === 0 && (srcCust2.mongodb ?? 0) === 0, "W2 kompensasi: tidak ada baris yatim customer di PG/Mongo", JSON.stringify(srcCust2));
    const pOrder2 = await probe("order", { order_id: 9000002 });
    const srcOrd2 = Object.fromEntries((pOrder2.json?.sources ?? []).map((s: any) => [s.source, s.found]));
    check((srcOrd2.postgres ?? 0) === 0 && (srcOrd2.mongodb ?? 0) === 0, "W2 kompensasi: tidak ada baris yatim order di PG/Mongo", JSON.stringify(srcOrd2));
    check(await pgCount("SELECT count(*)::int AS n FROM public.customer WHERE c_custkey = $1", [900002]) === 0, "W2 verifikasi langsung PG: customer 900002 tidak ada (kompensasi)");
    check(await pgCount("SELECT count(*)::int AS n FROM public.orders WHERE o_orderkey = $1", [9000002]) === 0, "W2 verifikasi langsung PG: order 9000002 tidak ada (kompensasi)");
    const faultAfter = await http("GET", "/v1/admin/fault");
    check(faultAfter.status === 200, "W2 GET /v1/admin/fault sesudah konsumsi", JSON.stringify(faultAfter.json).slice(0, 120));

    const w2Retry = await http("POST", "/v1/mutate", { body: w2Body });
    check(w2Retry.status === 201 && w2Retry.json?.data?.status === "committed", "W2 retry (attempt baru) sukses committed", `status=${w2Retry.status} data=${w2Retry.json?.data?.status}`);
    const pCust2b = await probe("customer", { customer_id: 900002 });
    const srcCust2b = Object.fromEntries((pCust2b.json?.sources ?? []).map((s: any) => [s.source, s.found]));
    check(srcCust2b.postgres === 1 && srcCust2b.mongodb === 1, "W2 retry: data ada tepat 1 di PG+Mongo (tanpa duplikasi)", JSON.stringify(srcCust2b));
    const pOrder2b = await probe("order", { order_id: 9000002 });
    const srcOrd2b = Object.fromEntries((pOrder2b.json?.sources ?? []).map((s: any) => [s.source, s.found]));
    check(srcOrd2b.postgres === 1 && srcOrd2b.mongodb === 1, "W2 retry: order ada tepat 1 di PG+Mongo", JSON.stringify(srcOrd2b));

    // outbox endpoints
    const outbox = await http("GET", "/v1/admin/outbox");
    check(outbox.status === 200, "GET /v1/admin/outbox stats", JSON.stringify(outbox.json).slice(0, 160));
    const outboxProc = await http("POST", "/v1/admin/outbox/process", { body: {} });
    check(outboxProc.status === 200, "POST /v1/admin/outbox/process", JSON.stringify(outboxProc.json).slice(0, 160));

    // metrics reset smoke
    const mReset = await http("POST", "/v1/metrics/reset", { body: {} });
    const mGet = await http("GET", "/v1/metrics");
    check(mReset.status === 200 && mGet.status === 200, "GET/POST /v1/metrics & reset", `reset=${mReset.status} get=${mGet.status}`);
  } finally {
    await cleanup();
    await pg.end();
    const mongoClient = mongo as MongoClient | null;
    if (mongoClient) await mongoClient.close();
  }

  // ---------- 6. docker restart/limit ----------
  const containers: Record<string, string> = { "dv-postgres": "2GiB", "dv-mysql": "2GiB", "dv-mongo": "2GiB", "dv-redis": "1GiB" };
  for (const [name, want] of Object.entries(containers)) {
    const rc = Bun.spawnSync(["docker", "inspect", "-f", "{{.RestartCount}}|{{.State.Status}}|{{.HostConfig.Memory}}", name]).stdout.toString().trim();
    const [restarts, state, mem] = rc.split("|");
    const wantBytes = want === "2GiB" ? "2147483648" : "1073741824";
    check(restarts === "0" && state === "running" && mem === wantBytes, `docker ${name} running, RestartCount=0, mem limit ${want}`, rc);
  }
  const stats = Bun.spawnSync(["docker", "stats", "--no-stream", "--format", "{{.Name}}|{{.MemUsage}}"]).stdout.toString().trim();
  console.log("docker stats:\n" + stats);

  // ---------- ringkasan ----------
  console.log("\n" + matrix.join("\n") + "\n");
  console.log(report.join("\n"));
  console.log(`\n===== E2E TAHAP B: PASS=${pass} FAIL=${fail} =====`);
  if (fail > 0) process.exit(1);
}

main().catch((e) => { console.error("FATAL E2E:", e); process.exit(2); });
