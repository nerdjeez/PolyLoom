// =============================================================================
// dv-middleware — Plugin auth bearer token (Wave 2B)
//
// `createAuthPlugin({token,disabled})` memasang hook `onRequest` pada instance
// Elysia: `/v1/health` SELALU publik (kontrak P1 §3), bypass total ketika
// auth dinonaktifkan (dev), dan endpoint lain wajib `Authorization: Bearer
// <token>` yang cocok — bila tidak, balas 403 dengan body `DvErrorBody`
// memakai helper bersama `bearerToken`/`makeApiContext`/`errorBody`.
//
// Tidak ada `listen`/koneksi: plugin murni hook HTTP (dipasang lead di app.ts
// SEBELUM route lain, sesuai docs/P1_CONTRACT.md §3).
// =============================================================================

import type { Elysia } from "elysia";
import { status } from "elysia";
import { DvError } from "../contracts/modules.ts";
import { bearerToken, errorBody, makeApiContext } from "./errors.ts";

/** Path yang selalu publik (tanpa token) sesuai kontrak. */
const PUBLIC_PATHS: ReadonlySet<string> = new Set(["/v1/health"]);

type HeaderMap = Record<string, string | undefined>;

/** Ambil header request sebagai map lowercase (Elysia sudah lowercase). */
function headerMapOf(request: Request): HeaderMap {
  const headers: HeaderMap = {};
  request.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  return headers;
}

/**
 * Plugin auth Elysia: `(app) => app` dengan hook `onRequest` global.
 * Mengembalikan `undefined` (lolos) atau `status(403, DvErrorBody)`.
 */
export function createAuthPlugin(opts: { token: string; disabled: boolean }): (app: Elysia) => Elysia {
  return (app: Elysia): Elysia => {
    app.onRequest((context) => {
      if (opts.disabled) return;
      const url = new URL(context.request.url);
      if (PUBLIC_PATHS.has(url.pathname)) return;
      const headers = headerMapOf(context.request);
      const token = bearerToken(headers["authorization"]);
      if (token !== null && opts.token !== "" && token === opts.token) return;
      const ctx = makeApiContext({ headers });
      const error = new DvError(
        "FORBIDDEN",
        "Otorisasi ditolak: header Authorization Bearer tidak ada atau token salah",
        403,
        { path: url.pathname },
      );
      context.set.status = 403;
      return status(403, errorBody(error, ctx.requestId));
    });
    return app;
  };
}
