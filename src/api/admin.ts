// =============================================================================
// dv-middleware — Plugin admin (probe, fault injection, outbox) (Wave 2B)
//
// Route (kontrak P1 §3 / TAHAP B §4.8):
//   POST /v1/admin/probe           ProbeRequest  -> ProbeResult
//   POST /v1/admin/fault           FaultSpec     -> FaultSpec aktif
//   GET  /v1/admin/fault                          -> FaultSpec aktif
//   POST /v1/admin/outbox/process  {limit?}      -> {processed,committed,failed}
//   POST /v1/admin/outbox/retry    alias process
//   GET  /v1/admin/outbox                         -> statistik store (outboxStats)
//
// Semua galat `DvError` dipetakan ke `status(err.httpStatus, errorBody(...))`.
// Tidak ada `listen`/koneksi: plugin hanya mendaftarkan route pada instance
// Elysia yang diberikan bootstrap.
// =============================================================================

import type { Elysia } from "elysia";
import { status } from "elysia";
import type { FaultRegistry, MetricsRegistry, WriteService } from "../contracts/modules.ts";
import { invalidRequest } from "../contracts/modules.ts";
import type { FaultSpec, FaultTarget, JsonValue, ProbeRequest } from "../contracts/types.ts";
import { errorBody, httpStatusOf, makeApiContext } from "./errors.ts";

export interface AdminPluginDeps {
  writeService: WriteService;
  faults: FaultRegistry;
  metrics: MetricsRegistry;
}

type HeaderMap = Record<string, string | undefined>;

/** Target fault yang dikenal kontrak (FaultTarget di types.ts). */
const FAULT_TARGETS: readonly FaultTarget[] = [
  "mongodb.write",
  "postgres.write",
  "mysql.write",
  "redis.write",
];

const FAULT_MODES: readonly FaultSpec["mode"][] = ["off", "fail", "slow"];

const PROBE_EXPECTATIONS: readonly NonNullable<ProbeRequest["expect"]>[] = ["any", "present", "absent"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function headerMapOf(headers: HeaderMap | undefined): HeaderMap {
  if (headers === undefined) return {};
  const map: HeaderMap = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    map[name.toLowerCase()] = value;
  }
  return map;
}

function bodyObjectOf(body: unknown): Record<string, unknown> {
  if (typeof body === "object" && body !== null && !Array.isArray(body)) {
    return { ...(body as Record<string, unknown>) };
  }
  return {};
}

/** Validasi + normalisasi body `ProbeRequest`. */
function parseProbeRequest(body: Record<string, unknown>): ProbeRequest {
  const entity = body["entity"];
  if (typeof entity !== "string" || entity.trim() === "") {
    throw invalidRequest("ProbeRequest.entity wajib string tidak kosong");
  }
  const key = body["key"];
  if (!isPlainObject(key) || Object.keys(key).length === 0) {
    throw invalidRequest("ProbeRequest.key wajib object attribute->value tidak kosong", { entity });
  }
  const expect = body["expect"];
  if (expect !== undefined && !PROBE_EXPECTATIONS.includes(expect as NonNullable<ProbeRequest["expect"]>)) {
    throw invalidRequest('ProbeRequest.expect harus "any" | "present" | "absent"', {
      expect: expect as JsonValue,
    });
  }
  return {
    entity,
    key: key as ProbeRequest["key"],
    ...(expect !== undefined ? { expect: expect as NonNullable<ProbeRequest["expect"]> } : {}),
  };
}

/** Validasi + normalisasi body `FaultSpec`. */
function parseFaultSpec(body: Record<string, unknown>): FaultSpec {
  const target = body["target"];
  if (typeof target !== "string" || !FAULT_TARGETS.includes(target as FaultTarget)) {
    throw invalidRequest(`FaultSpec.target harus salah satu: ${FAULT_TARGETS.join(", ")}`, {
      target: target as JsonValue,
    });
  }
  const mode = body["mode"];
  if (typeof mode !== "string" || !FAULT_MODES.includes(mode as FaultSpec["mode"])) {
    throw invalidRequest('FaultSpec.mode harus "off" | "fail" | "slow"', { mode: mode as JsonValue });
  }
  const rawCount = body["count"];
  let count: number;
  if (rawCount === undefined) {
    count = mode === "off" ? 0 : 1;
  } else if (typeof rawCount === "number" && Number.isInteger(rawCount) && rawCount >= -1) {
    count = rawCount;
  } else {
    throw invalidRequest("FaultSpec.count harus integer >= -1 (-1 = sampai dimatikan)", {
      count: rawCount as JsonValue,
    });
  }
  const rawLatency = body["latencyMs"];
  if (
    rawLatency !== undefined
    && (typeof rawLatency !== "number" || !Number.isFinite(rawLatency) || rawLatency < 0)
  ) {
    throw invalidRequest("FaultSpec.latencyMs harus number >= 0", { latencyMs: rawLatency as JsonValue });
  }
  return {
    target: target as FaultTarget,
    mode: mode as FaultSpec["mode"],
    count,
    ...(rawLatency !== undefined ? { latencyMs: rawLatency as number } : {}),
  };
}

/** Body opsional `POST /v1/admin/outbox/process` -> limit (undefined = default). */
function parseOutboxLimit(body: Record<string, unknown>): number | undefined {
  const limit = body["limit"];
  if (limit === undefined) return undefined;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) {
    throw invalidRequest("limit outbox harus integer >= 0", { limit: limit as JsonValue });
  }
  return limit;
}

/**
 * Plugin Elysia admin: probe keberadaan data, fault injection W2, dan
 * pemrosesan/statistik outbox. Mengembalikan instance app yang sama.
 */
export function createAdminPlugin(deps: AdminPluginDeps): (app: Elysia) => Elysia {
  const { writeService, faults, metrics } = deps;
  // `metrics` disediakan kontrak deps (dipakai lead untuk /v1/metrics); plugin
  // admin tidak menambahkan metrik baru selain yang dicatat WriteService.
  void metrics;

  return (app: Elysia): Elysia => {
    const withContext = (context: { headers?: HeaderMap }) => {
      const headers = headerMapOf(context.headers);
      return { headers, ctx: makeApiContext({ headers }) };
    };

    app.post("/v1/admin/probe", async (context) => {
      const { ctx } = withContext(context as { headers?: HeaderMap });
      try {
        const probe = parseProbeRequest(bodyObjectOf(context.body));
        const result = await writeService.probe(probe);
        context.set.status = 200;
        return status(200, result);
      } catch (error) {
        const code = httpStatusOf(error);
        context.set.status = code;
        return status(code, errorBody(error, ctx.requestId));
      }
    });

    app.post("/v1/admin/fault", (context) => {
      const { ctx } = withContext(context as { headers?: HeaderMap });
      try {
        const spec = parseFaultSpec(bodyObjectOf(context.body));
        const applied = writeService.setFault(spec);
        context.set.status = 200;
        return status(200, applied);
      } catch (error) {
        const code = httpStatusOf(error);
        context.set.status = code;
        return status(code, errorBody(error, ctx.requestId));
      }
    });

    app.get("/v1/admin/fault", (context) => {
      const { ctx } = withContext(context as { headers?: HeaderMap });
      try {
        const current = writeService.getFault();
        context.set.status = 200;
        return status(200, current);
      } catch (error) {
        const code = httpStatusOf(error);
        context.set.status = code;
        return status(code, errorBody(error, ctx.requestId));
      }
    });

    const processOutboxHandler = async (context: {
      headers?: HeaderMap;
      body?: unknown;
      set: { status?: number | string };
    }) => {
      const { ctx } = withContext(context);
      try {
        const limit = parseOutboxLimit(bodyObjectOf(context.body));
        const result = await writeService.processOutbox(limit);
        context.set.status = 200;
        return status(200, result);
      } catch (error) {
        const code = httpStatusOf(error);
        context.set.status = code;
        return status(code, errorBody(error, ctx.requestId));
      }
    };

    app.post("/v1/admin/outbox/process", processOutboxHandler);
    app.post("/v1/admin/outbox/retry", processOutboxHandler);

    app.get("/v1/admin/outbox", (context) => {
      const { ctx } = withContext(context as { headers?: HeaderMap });
      try {
        const stats = writeService.outboxStats();
        context.set.status = 200;
        return status(200, stats);
      } catch (error) {
        const code = httpStatusOf(error);
        context.set.status = code;
        return status(code, errorBody(error, ctx.requestId));
      }
    });

    // Referensi eksplisit agar `faults` (FaultRegistry) tetap tercatat sebagai
    // dependensi kontrak meski set/get didelegasikan lewat WriteService.
    void faults;

    return app;
  };
}
