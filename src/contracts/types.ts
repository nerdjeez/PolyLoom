// =============================================================================
// dv-middleware — Kontrak tipe bersama (P1)
// Semua modul (katalog, mediator, wrapper, store, bench, harness) mengimpor tipe
// dari file ini. JANGAN menduplikasi definisi tipe di modul lain.
// Referensi metodologi: Bab 3 §3.2–§3.6 (AST, dekomposisi, pushdown, hash join,
// saga/outbox) dan §3.9 (Tabel 3.2, Tabel 3.4–3.7).
// =============================================================================

// ---------------------------------------------------------------- JSON dasar
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type RowRecord = Record<string, unknown>;

// -------------------------------------------------------------------- domain
export type SourceKind = "postgres" | "mysql" | "mongodb" | "redis";
export const SOURCE_KINDS: readonly SourceKind[] = ["postgres", "mysql", "mongodb", "redis"] as const;

export type DataType =
  | "int"
  | "bigint"
  | "decimal"
  | "string"
  | "date"
  | "timestamp"
  | "boolean"
  | "json";

export type PredicateOp =
  | "eq"
  | "ne"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in"
  | "not_in"
  | "like"
  | "is_null"
  | "is_not_null";

export const PREDICATE_OPS: readonly PredicateOp[] = [
  "eq", "ne", "gt", "gte", "lt", "lte", "in", "not_in", "like", "is_null", "is_not_null",
] as const;

export type AggregateFn = "count" | "sum" | "avg" | "min" | "max";
export const AGGREGATE_FNS: readonly AggregateFn[] = ["count", "sum", "avg", "min", "max"] as const;

export type Direction = "asc" | "desc";
export type JoinType = "inner" | "left";

/** Lima tingkat strategi eksekusi (Tabel 3.2/3.3 metodologi). */
export type Strategy = "native" | "etl" | "no_pushdown" | "nested_loop" | "proposed";
export const STRATEGIES: readonly Strategy[] = [
  "native", "etl", "no_pushdown", "nested_loop", "proposed",
] as const;

// ---------------------------------------------------------------------- katalog
export interface SqlSourceRef {
  source: "postgres" | "mysql";
  schema?: string;
  table: string;
  column: string;
}

export interface MongoSourceRef {
  source: "mongodb";
  database: string;
  collection: string;
  /** JSON path relatif terhadap dokumen, contoh: "email" atau "meta.segment". */
  path: string;
}

export interface RedisSourceRef {
  source: "redis";
  /** Pola kunci dengan slot atribut, contoh: "customer:{customer_id}:profile". */
  keyPattern: string;
  kind: "hash" | "string" | "json";
  /** Field hash / nama field JSON; wajib untuk kind != string. */
  field?: string;
}

export type AttributeSource = SqlSourceRef | MongoSourceRef | RedisSourceRef;

export interface CatalogAttribute {
  type: DataType;
  sources: AttributeSource[];
  description?: string;
  nullable?: boolean;
  /** "key" = kunci entitas; "join_key" = kunci asing; "measure"/"dimension"/"payload". */
  role?: "key" | "join_key" | "measure" | "dimension" | "payload";
  /**
   * Untuk atribut ber-sumber Redis (bind lookup): nama atribut entitas yang
   * nilainya menjadi slot pola kunci. Wajib ada bila salah satu source adalah Redis.
   */
  bindKey?: string;
}

export interface CatalogEntity {
  key: string[];
  description?: string;
  attributes: Record<string, CatalogAttribute>;
}

export type RelationshipType = "many-to-one" | "one-to-many" | "one-to-one";

export interface CatalogRelationship {
  from: string; // "order.customer_id"
  to: string;   // "customer.customer_id"
  type: RelationshipType;
}

export interface SourceCapabilities {
  kind: SourceKind;
  canScan: boolean;
  canFilter: boolean;
  filterOperators: PredicateOp[];
  canProject: boolean;
  canSort: boolean;
  canLimit: boolean;
  canAggregate: AggregateFn[];
  canSameSourceJoin: boolean;
  canReturning: boolean;
  canBatchLookup: boolean;
  maxLimit?: number;
}

export interface Catalog {
  catalogVersion: string;
  gavVersion: string;
  physical: Record<SourceKind, { database: string; description?: string }>;
  entities: Record<string, CatalogEntity>;
  relationships: CatalogRelationship[];
  capabilities: Record<SourceKind, SourceCapabilities>;
}

// ------------------------------------------------------------------ unified AST
export type Predicate =
  | { op: PredicateOp; field: string; value?: JsonValue }
  | { op: "and" | "or"; args: Predicate[] }
  | { op: "not"; arg: Predicate };

export interface UnifiedJoin {
  entity: string;
  /** "customer.customer_id = order.customer_id" (satu pasangan ekuivalensi). */
  on: string;
  type?: JoinType;
}

export interface UnifiedOrderBy {
  field: string;
  direction: Direction;
}

export interface UnifiedAggregate {
  fn: AggregateFn;
  /** Atribut global; boleh kosong hanya untuk count(*). */
  field?: string;
  as: string;
}

/**
 * Format kueri terunifikasi (Bab 3 Listing 3.3) + ekstensi agregasi untuk Q4.
 * Atribut selalu ditulis "entity.attribute".
 */
export interface UnifiedQuery {
  from: string;
  join?: UnifiedJoin[];
  where?: Record<string, JsonValue | Partial<Record<PredicateOp, JsonValue>>>;
  select: string[];
  aggregate?: UnifiedAggregate[];
  groupBy?: string[];
  orderBy?: UnifiedOrderBy[];
  limit?: number;
  offset?: number;
}

// ----------------------------------------------------------------- permintaan API
export interface QueryRequest {
  /** native|etl wajib memakai `scenario`; 3 strategi mediator boleh unified. */
  strategy?: Strategy;
  scenario?: string;
  unified?: UnifiedQuery;
}

export interface MutationOperation {
  entity: string;
  op: "insert" | "update" | "delete";
  /** Nilai atribut global (untuk insert/update). */
  values?: Record<string, JsonValue>;
  /** Predikat ekuivalensi atribut global untuk update/delete. */
  key?: Record<string, JsonValue>;
  /** Filter tambahan (opsional) untuk update/delete. */
  where?: Record<string, JsonValue>;
}

export interface MutationRequest {
  idempotencyKey: string;
  actor?: string;
  operations: MutationOperation[];
}

export interface ProbeRequest {
  entity: string;
  key: Record<string, JsonValue>;
  /** true = harap tidak ada di semua sumber (dipakai verifikasi kompensasi W2). */
  expect?: "any" | "present" | "absent";
}

// -------------------------------------------------------------------- respons API
export interface PushdownSummary {
  predicates: number;
  projections: number;
  limits: number;
  sameSourceJoins: number;
  redisLookups: number;
}

export interface JoinSummary {
  algorithm: "hash" | "nested_loop" | "none" | "source_pushdown";
  buildSide?: "left" | "right" | "smaller";
  steps: number;
}

export interface DecomposedSource {
  source: SourceKind;
  entity: string;
  rowsReturned: number;
  bytesReturned: number;
  latencyMs: number;
  native: string;
}

export interface PlanSummary {
  strategy: Strategy;
  mode: "native" | "etl" | "federated";
  sources: SourceKind[];
  pushdown: PushdownSummary;
  join: JoinSummary;
  decomposed: DecomposedSource[];
  executionMs: number;
}

export interface QueryMetrics {
  rowsScanned: number;
  rowsTransferred: number;
  bytesTransferred: number;
  sourceLatencyMs: Partial<Record<SourceKind, number>>;
  joinMs: number;
  assembleMs: number;
  totalMs: number;
  rssMb: number;
}

export interface QueryMeta {
  requestId: string;
  auditId: string;
  strategy: Strategy;
  plan: PlanSummary;
  metrics: QueryMetrics;
  rowCount: number;
  /** "sha256:<hex>" atas baris terkanonikalisasi (kanonik = urut global field). */
  checksum: string;
  /** Tipe field yang dipakai untuk kanonikalisasi checksum. */
  fieldTypes: Record<string, DataType>;
  scenario?: string;
}

export interface QueryResponse {
  data: RowRecord[];
  meta: QueryMeta;
}

export interface SagaStepResult {
  stepId: string;
  source: SourceKind;
  entity: string;
  op: string;
  status: "ok" | "failed" | "compensated";
  rowsAffected: number;
  latencyMs: number;
  error?: string;
}

export interface OutboxEventRef {
  eventId: string;
  aggregate: string;
  status: OutboxStatus;
}

export type OutboxStatus = "PENDING" | "COMMITTED" | "COMPENSATED" | "FAILED";
export type IdempotencyStatus = "IN_PROGRESS" | "COMMITTED" | "COMPENSATED" | "FAILED";

export interface MutationResponse {
  data: {
    status: "committed" | "replayed" | "compensated" | "failed";
    idempotencyKey: string;
    sagaId: string;
    steps: SagaStepResult[];
    outboxEvents: OutboxEventRef[];
    /** ISO timestamp saat seluruh langkah COMMITTED (untuk staleness). */
    finishedAt: string;
  };
  meta: {
    requestId: string;
    auditId: string;
    totalMs: number;
    rssMb: number;
  };
}

export interface ProbeSourceResult {
  source: SourceKind;
  found: number;
  rows: RowRecord[];
  latencyMs: number;
}

export interface ProbeResult {
  entity: string;
  key: Record<string, JsonValue>;
  sources: ProbeSourceResult[];
  allPresent: boolean;
  anyPresent: boolean;
  totalFound: number;
}

export interface DvErrorBody {
  error: {
    code: string;
    message: string;
    httpStatus: number;
    details?: JsonValue;
  };
  requestId: string;
}

// ------------------------------------------------------------ fault injection W2
export type FaultTarget = "mongodb.write" | "postgres.write" | "mysql.write" | "redis.write";

export interface FaultSpec {
  target: FaultTarget;
  /** "fail" = lempar galat; "slow" = tunda latencyMs; "off" = matikan. */
  mode: "off" | "fail" | "slow";
  /** Berapa kali berlaku; -1 = sampai dimatikan. */
  count: number;
  latencyMs?: number;
}

// -------------------------------------------------- skenario benchmark (JSON)
export interface ScenarioNativeStep {
  id: string;
  source: SourceKind;
  kind: "sql" | "mongo" | "redis";
  sql?: string;
  collection?: string;
  pipeline?: JsonValue[];
  /** native output field -> atribut global, contoh {"o_orderkey":"order.order_id"}. */
  outputMap?: Record<string, string>;
  /** Untuk langkah redis: ambil kunci dari hasil merge (step id + field global). */
  entity?: string;
  attrs?: string[];
  keysFrom?: { step: string; field: string };
}

export type NativeMergeOp =
  | { op: "hashJoin"; left: string; right: string; on: { left: string; right: string }[]; how?: JoinType }
  | { op: "nestedLoopJoin"; left: string; right: string; on: { left: string; right: string }[]; how?: JoinType }
  | { op: "filter"; predicate: Predicate }
  | { op: "project"; fields: string[] }
  | { op: "sort"; by: UnifiedOrderBy[] }
  | { op: "limit"; n: number }
  | { op: "aggregate"; groupBy: string[]; aggs: { fn: AggregateFn; field?: string; as: string }[] }
  | { op: "redisLookup"; entity: string; keysFrom: { step: string; field: string }; attrs: string[] }
  | { op: "distinct" };

export interface ScenarioExpected {
  /** Tipe atribut hasil (dipakai kanonikalisasi checksum). */
  fields: Record<string, DataType>;
  orderBy?: UnifiedOrderBy[];
  numericTolerance?: number;
}

export interface ReadScenario {
  id: string;
  title: string;
  type: "read";
  sources: SourceKind[];
  unified: UnifiedQuery;
  nativePlan: { steps: ScenarioNativeStep[]; merge: NativeMergeOp[] };
  etl: { sql: string; outputMap: Record<string, string> };
  expected: ScenarioExpected;
}

export interface WriteScenario {
  id: string;
  title: string;
  type: "write";
  sources: SourceKind[];
  iterations: { warmup: number; measuredMin: number; measuredMax: number };
  faultFlow: boolean;
  mutationTemplate: {
    operations: MutationOperation[];
  };
  probe: {
    entity: string;
    keyFields: string[];
    expectAfterCommit: Partial<Record<SourceKind, number>>;
    expectAfterCompensation: Partial<Record<SourceKind, number>>;
  };
}

export type Scenario = ReadScenario | WriteScenario;
