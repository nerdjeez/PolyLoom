// =============================================================================
// dv-middleware — Plugin Elysia `GET /v1/catalog` + `GET /v1/health` (Wave 2A)
//
// Signature dibekukan (docs/P1_CONTRACT.md §3):
//   createCatalogPlugin(service: QueryService): (app: Elysia) => Elysia
//
// `/v1/health` WAJIB publik (auth 2B mengecualikan path ini) dan toleran:
// `service.health()` dipakai lewat duck-typing; bila tidak tersedia / gagal,
// plugin mengembalikan fallback statis (status "degraded") agar endpoint tidak
// pernah 500. `/v1/catalog` mengembalikan ringkasan katalog GAV.
// =============================================================================

import type { Elysia } from "elysia";
import { status } from "elysia";

import type { QueryService } from "../contracts/modules.ts";
import type { JsonValue } from "../contracts/types.ts";
import { errorBody, httpStatusOf, makeApiContext } from "./errors.ts";

/** QueryService + health opsional (dimiliki MediatorQueryService 2A). */
type HealthCapableService = QueryService & {
  health?: () => Promise<JsonValue> | JsonValue;
};

function currentRssMb(): number {
  return Math.round(process.memoryUsage().rss / 1024 / 1024);
}

/** Fallback graceful bila `health()` tidak tersedia/gagal (tidak pernah 500). */
function fallbackHealth(service: QueryService): JsonValue {
  let catalogVersion: JsonValue = null;
  let gavVersion: JsonValue = null;
  try {
    const info: unknown = service.catalogInfo();
    if (info !== null && typeof info === "object" && !Array.isArray(info)) {
      const record = info as Record<string, unknown>;
      if (typeof record["catalogVersion"] === "string") catalogVersion = record["catalogVersion"];
      if (typeof record["gavVersion"] === "string") gavVersion = record["gavVersion"];
    }
  } catch {
    // katalog gagal dibaca -> biarkan null
  }
  return {
    status: "degraded",
    catalogVersion,
    gavVersion,
    profile: "localhost",
    uptimeMs: 0,
    rssMb: currentRssMb(),
    sources: {
      postgres: "unknown",
      mysql: "unknown",
      mongodb: "unknown",
      redis: "unknown",
      sqlite: "unknown",
    },
  };
}

export function createCatalogPlugin(service: QueryService): (app: Elysia) => Elysia {
  // Elysia 1.4: `app.get(...)` memutasi instance dan mengembalikan `this`.
  return (app: Elysia): Elysia => {
    app.get("/v1/catalog", (context) => {
      const ctx = makeApiContext({ headers: context.headers });
      try {
        return service.catalogInfo();
      } catch (error) {
        return status(httpStatusOf(error), errorBody(error, ctx.requestId));
      }
    });
    app.get("/v1/health", async (context) => {
      const ctx = makeApiContext({ headers: context.headers });
      void ctx;
      const capable = service as HealthCapableService;
      try {
        if (typeof capable.health === "function") {
          const health = await capable.health();
          if (health !== null && typeof health === "object" && !Array.isArray(health)) {
            return health;
          }
        }
        return fallbackHealth(service);
      } catch {
        // Health publik: jangan pernah melempar 500; laporkan degraded.
        return fallbackHealth(service);
      }
    });
    return app;
  };
}
