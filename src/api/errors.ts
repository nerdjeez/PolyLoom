// =============================================================================
// dv-middleware — Helper HTTP bersama (lead)
// Dipakai semua plugin API: pembuatan ApiContext, pemetaan DvError -> body galat.
// =============================================================================

import type { ApiContext } from "../contracts/modules.ts";
import { DvError } from "../contracts/modules.ts";
import type { DvErrorBody } from "../contracts/types.ts";

let counter = 0;

function newId(prefix: string): string {
  counter = (counter + 1) % 1_000_000;
  return `${prefix}-${Date.now().toString(36)}-${counter.toString(36)}`;
}

/** ApiContext dari request Elysia (header x-actor opsional, audit id baru). */
export function makeApiContext(request: {
  headers: Record<string, string | undefined>;
}): ApiContext {
  const actor = request.headers["x-actor"] ?? "anonymous";
  const requestId = request.headers["x-request-id"] ?? newId("req");
  return { requestId, auditId: newId("audit"), actor, startedAt: Date.now() };
}

export function errorBody(err: unknown, requestId: string): DvErrorBody {
  if (err instanceof DvError) {
    return {
      error: { code: err.code, message: err.message, httpStatus: err.httpStatus, details: err.details },
      requestId,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { error: { code: "INTERNAL", message, httpStatus: 500 }, requestId };
}

export function httpStatusOf(err: unknown): number {
  return err instanceof DvError ? err.httpStatus : 500;
}

/** Ambil token Bearer dari header Authorization. */
export function bearerToken(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const match = /^\s*Bearer\s+(.+)\s*$/i.exec(authorization);
  return match ? match[1]!.trim() : null;
}
