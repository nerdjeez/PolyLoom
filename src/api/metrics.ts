// =============================================================================
// dv-middleware — Plugin Elysia `GET /v1/metrics` + `POST /v1/metrics/reset`
//
// Signature dibekukan (docs/P1_CONTRACT.md §3):
//   createMetricsPlugin(metrics: MetricsRegistry): (app: Elysia) => Elysia
//
// `GET /v1/metrics` -> `metrics.snapshot()`; `POST /v1/metrics/reset` ->
// `{ok:true}` setelah reset (harness memakainya sebelum tiap kombinasi).
// =============================================================================

import type { Elysia } from "elysia";
import { status } from "elysia";

import type { MetricsRegistry } from "../contracts/modules.ts";
import { errorBody, httpStatusOf, makeApiContext } from "./errors.ts";

export function createMetricsPlugin(metrics: MetricsRegistry): (app: Elysia) => Elysia {
  // Elysia 1.4: `app.get/post(...)` memutasi instance dan mengembalikan `this`.
  return (app: Elysia): Elysia => {
    app.get("/v1/metrics", (context) => {
      const ctx = makeApiContext({ headers: context.headers });
      try {
        return metrics.snapshot();
      } catch (error) {
        return status(httpStatusOf(error), errorBody(error, ctx.requestId));
      }
    });
    app.post("/v1/metrics/reset", (context) => {
      const ctx = makeApiContext({ headers: context.headers });
      try {
        metrics.reset();
        return { ok: true };
      } catch (error) {
        return status(httpStatusOf(error), errorBody(error, ctx.requestId));
      }
    });
    return app;
  };
}
