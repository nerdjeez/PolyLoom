// =============================================================================
// dv-middleware — Plugin mutasi (POST /v1/mutate) (Wave 2B)
//
// Body `MutationRequest` divalidasi bentuknya oleh `parseMutationRequest`
// (zod); `idempotencyKey` boleh berasal dari body ATAU header `idempotency-key`
// (header hanya dipakai bila body tidak memuatnya). Hasil `WriteService.mutate`
// dipetakan ke HTTP sesuai kontrak P1 §3:
//   committed   -> 201 (body MutationResponse)
//   replayed    -> 409 (body MutationResponse, data.status="replayed")
//   compensated -> 503 (body MutationResponse, data.status="compensated")
//   failed      -> 503 (body MutationResponse)
// `DvError` (mis. 409 CONFLICT idempotensi / 400 payload) -> status(err.httpStatus,
// errorBody(err, requestId)).
//
// Tidak ada `listen`/koneksi: plugin hanya mendaftarkan route pada instance
// Elysia yang diberikan (dipasang lead di app.ts).
// =============================================================================

import type { Elysia } from "elysia";
import { status } from "elysia";
import type { WriteService } from "../contracts/modules.ts";
import type { MutationResponse } from "../contracts/types.ts";
import { parseMutationRequest } from "../mediator/parser.ts";
import { errorBody, httpStatusOf, makeApiContext } from "./errors.ts";

type HeaderMap = Record<string, string | undefined>;

/** Status HTTP untuk tiap status saga (kontrak §3/§4.8). */
function httpStatusForSaga(statusValue: MutationResponse["data"]["status"]): 201 | 409 | 503 {
  if (statusValue === "committed") return 201;
  if (statusValue === "replayed") return 409;
  return 503;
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

/**
 * Plugin Elysia: mendaftarkan `POST /v1/mutate`. Mengembalikan instance app
 * yang sama (pola `app.use((app) => app)` kontrak P1 §3).
 */
export function createMutationPlugin(service: WriteService): (app: Elysia) => Elysia {
  return (app: Elysia): Elysia => {
    app.post("/v1/mutate", async (context) => {
      const headers = headerMapOf(context.headers as HeaderMap | undefined);
      const ctx = makeApiContext({ headers });
      try {
        const body = bodyObjectOf(context.body);
        const headerKey = headers["idempotency-key"];
        const bodyKey = body["idempotencyKey"];
        const merged = {
          ...body,
          ...(typeof bodyKey === "string" && bodyKey.trim() !== ""
            ? {}
            : headerKey !== undefined
              ? { idempotencyKey: headerKey }
              : {}),
        };
        const request = parseMutationRequest(merged);
        const response = await service.mutate(request, ctx);
        const code = httpStatusForSaga(response.data.status);
        context.set.status = code;
        return status(code, response);
      } catch (error) {
        const code = httpStatusOf(error);
        context.set.status = code;
        return status(code, errorBody(error, ctx.requestId));
      }
    });
    return app;
  };
}
