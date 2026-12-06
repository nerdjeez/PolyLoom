// =============================================================================
// dv-middleware — Plugin Elysia `POST /v1/query` (Wave 2A)
//
// Signature dibekukan (docs/P1_CONTRACT.md §3):
//   createQueryPlugin(service: QueryService, metrics: MetricsRegistry): (app: Elysia) => Elysia
//
// Auth/otorisasi ditangani plugin 2B (`src/api/auth.ts`) yang dipasang lebih
// awal; plugin ini hanya mem-parse body `QueryRequest`, memanggil service, dan
// memetakan `DvError` -> `errorBody()` (kontrak §3). `metrics` dipakai service
// untuk `recordRequest` (global), jadi tidak dicatat ulang di sini.
// =============================================================================

import type { Elysia } from "elysia";
import { status } from "elysia";

import type { MetricsRegistry, QueryService } from "../contracts/modules.ts";
import { parseQueryRequest } from "../mediator/parser.ts";
import { errorBody, httpStatusOf, makeApiContext } from "./errors.ts";

export function createQueryPlugin(
  service: QueryService,
  metrics: MetricsRegistry,
): (app: Elysia) => Elysia {
  // `metrics` dicatat oleh service (`recordRequest`); referensi eksplisit agar
  // kontrak signature tetap terpakai tanpa pencatatan ganda.
  void metrics;
  // Elysia 1.4: `app.post(...)` memutasi instance dan mengembalikan `this`
  // (plugin function `(app) => app`), sehingga tipe generik route tidak bocor.
  return (app: Elysia): Elysia => {
    app.post("/v1/query", async (context) => {
      const ctx = makeApiContext({ headers: context.headers });
      try {
        const request = parseQueryRequest(context.body);
        return await service.query(request, ctx);
      } catch (error) {
        return status(httpStatusOf(error), errorBody(error, ctx.requestId));
      }
    });
    return app;
  };
}
