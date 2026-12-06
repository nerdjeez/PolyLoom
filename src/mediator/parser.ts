// =============================================================================
// dv-middleware — Parser payload HTTP -> AST internal (zod 4)
//
// `parseQueryRequest` / `parseMutationRequest` memvalidasi BENTUK DASAR payload
// (strategi, bentuk unified, operasi mutasi) dan melempar DvError INVALID_REQUEST
// 400 dengan pesan jelas. Validasi semantik (katalog, join, aggregate) ada di
// `validator.ts` dan dipanggil oleh `QueryParser.validate` / service.
// =============================================================================

import { z } from "zod";
import type { CatalogLoader, Parser } from "../contracts/modules.ts";
import { invalidRequest } from "../contracts/modules.ts";
import type {
  AggregateFn, Direction, JoinType, JsonValue, MutationRequest, Predicate, QueryRequest,
  Strategy, UnifiedQuery,
} from "../contracts/types.ts";
import {
  AGGREGATE_FNS, STRATEGIES,
} from "../contracts/types.ts";
import { toPredicates, validateUnifiedQuery } from "./validator.ts";

// ------------------------------------------------------------------ schemas

const strategySchema = z.enum(STRATEGIES as unknown as [Strategy, ...Strategy[]]);
const joinTypeSchema = z.enum(["inner", "left"] satisfies JoinType[]);
const directionSchema = z.enum(["asc", "desc"] satisfies Direction[]);
const aggregateFnSchema = z.enum(AGGREGATE_FNS as unknown as [AggregateFn, ...AggregateFn[]]);

/** JSON value rekursif (dipakai values/key/where mutasi). */
const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

const joinSchema = z.object({
  entity: z.string().min(1),
  on: z.string().min(1),
  type: joinTypeSchema.optional(),
});

const orderBySchema = z.object({
  field: z.string().min(1),
  direction: directionSchema,
});

const aggregateSchema = z.object({
  fn: aggregateFnSchema,
  field: z.string().min(1).optional(),
  as: z.string().min(1),
});

const unifiedQuerySchema = z.object({
  from: z.string().min(1),
  join: z.array(joinSchema).optional(),
  // `where` sengaja longgar: dukungan sugar op & and/or/not divalidasi di validator.
  where: z.record(z.string(), z.unknown()).optional(),
  select: z.array(z.string().min(1)),
  aggregate: z.array(aggregateSchema).optional(),
  groupBy: z.array(z.string().min(1)).optional(),
  orderBy: z.array(orderBySchema).optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
});

const queryRequestSchema = z.object({
  strategy: strategySchema.optional(),
  scenario: z.string().min(1).optional(),
  unified: unifiedQuerySchema.optional(),
});

const mutationOperationSchema = z.object({
  entity: z.string().min(1),
  op: z.enum(["insert", "update", "delete"]),
  values: z.record(z.string(), jsonValueSchema).optional(),
  key: z.record(z.string(), jsonValueSchema).optional(),
  where: z.record(z.string(), jsonValueSchema).optional(),
});

const mutationRequestSchema = z.object({
  idempotencyKey: z.string().trim().min(1),
  actor: z.string().optional(),
  operations: z.array(mutationOperationSchema).min(1),
});

type RawUnifiedQuery = z.infer<typeof unifiedQuerySchema>;

// ------------------------------------------------------------------- mapper

function toUnifiedQuery(raw: RawUnifiedQuery): UnifiedQuery {
  const query: UnifiedQuery = {
    from: raw.from,
    select: [...raw.select],
  };
  if (raw.join) {
    query.join = raw.join.map((join) => ({
      entity: join.entity,
      on: join.on,
      ...(join.type !== undefined ? { type: join.type } : {}),
    }));
  }
  if (raw.where !== undefined) query.where = raw.where as unknown as UnifiedQuery["where"];
  if (raw.aggregate) {
    query.aggregate = raw.aggregate.map((aggregate) => ({
      fn: aggregate.fn,
      ...(aggregate.field !== undefined ? { field: aggregate.field } : {}),
      as: aggregate.as,
    }));
  }
  if (raw.groupBy !== undefined) query.groupBy = [...raw.groupBy];
  if (raw.orderBy !== undefined) {
    query.orderBy = raw.orderBy.map((order) => ({ field: order.field, direction: order.direction }));
  }
  if (raw.limit !== undefined) query.limit = raw.limit;
  if (raw.offset !== undefined) query.offset = raw.offset;
  return query;
}

function zodDetails(error: z.ZodError): JsonValue {
  return error.issues.map((issue) => ({
    path: issue.path.map((part) => String(part)).join("."),
    code: issue.code,
    message: issue.message,
  }));
}

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const first = result.error.issues[0];
    const where = first && first.path.length > 0 ? ` pada "${first.path.map((p) => String(p)).join(".")}"` : "";
    throw invalidRequest(
      `${label} tidak valid${where}: ${first?.message ?? "bentuk payload salah"}`,
      zodDetails(result.error),
    );
  }
  return result.data;
}

// --------------------------------------------------------------- public API

/** Validasi + normalisasi payload `QueryRequest`. Melempar DvError 400 bila bentuk salah. */
export function parseQueryRequest(input: unknown): QueryRequest {
  const parsed = parseOrThrow(queryRequestSchema, input, "QueryRequest");
  const request: QueryRequest = {};
  if (parsed.strategy !== undefined) request.strategy = parsed.strategy;
  if (parsed.scenario !== undefined) request.scenario = parsed.scenario;
  if (parsed.unified !== undefined) request.unified = toUnifiedQuery(parsed.unified);
  return request;
}

/** Validasi + normalisasi payload `MutationRequest`. Melempar DvError 400 bila bentuk salah. */
export function parseMutationRequest(input: unknown): MutationRequest {
  const parsed = parseOrThrow(mutationRequestSchema, input, "MutationRequest");
  const request: MutationRequest = {
    idempotencyKey: parsed.idempotencyKey,
    operations: parsed.operations.map((operation) => ({
      entity: operation.entity,
      op: operation.op,
      ...(operation.values !== undefined ? { values: operation.values } : {}),
      ...(operation.key !== undefined ? { key: operation.key } : {}),
      ...(operation.where !== undefined ? { where: operation.where } : {}),
    })),
  };
  if (parsed.actor !== undefined) request.actor = parsed.actor;
  return request;
}

/** Parse AST `UnifiedQuery` (bentuk dasar). */
export function parseUnifiedQuery(input: unknown): UnifiedQuery {
  return toUnifiedQuery(parseOrThrow(unifiedQuerySchema, input, "UnifiedQuery"));
}

/** Parser AST sesuai kontrak `Parser` (dipakai mediator/service). */
export class QueryParser implements Parser {
  private readonly catalog?: CatalogLoader;

  constructor(catalog?: CatalogLoader) {
    this.catalog = catalog;
  }

  parse(input: unknown): UnifiedQuery {
    const candidate =
      typeof input === "object" && input !== null && !Array.isArray(input)
        && !("from" in input) && "unified" in input
        ? (input as { unified: unknown }).unified
        : input;
    return parseUnifiedQuery(candidate);
  }

  validate(query: UnifiedQuery): void {
    if (this.catalog) {
      validateUnifiedQuery(query, this.catalog);
      return;
    }
    // Tanpa katalog: cukup validasi bentuk dasar (tipe & struktur).
    parseUnifiedQuery(query);
  }

  toPredicates(where: UnifiedQuery["where"]): Predicate[] {
    return toPredicates(where);
  }
}
