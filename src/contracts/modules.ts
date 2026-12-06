// =============================================================================
// dv-middleware — Kontrak antarmuka antar-modul (P1)
// File ini adalah "perjanjian integrasi" antara workstream:
//   mediator-core, wrappers, write-store-admin, bench/native, harness.
// Jangan mengubah signature tanpa memperbarui docs/P1_CONTRACT.md.
// =============================================================================

import type {
  AggregateFn, Catalog, DataType, Direction, FaultSpec, FaultTarget,
  IdempotencyStatus, JoinType, JsonValue, MutationRequest, MutationResponse, OutboxStatus,
  Predicate, ProbeRequest, ProbeResult, QueryRequest, QueryResponse, RowRecord, Scenario,
  SourceCapabilities, SourceKind, Strategy, UnifiedQuery,
} from "./types.ts";

// ------------------------------------------------------------------ konteks eksekusi
export interface ApiContext {
  requestId: string;
  auditId: string;
  actor: string;
  startedAt: number;
}

export interface ExecContext {
  requestId: string;
  auditId: string;
  strategy: Strategy;
  /** Batas waktu subkueri (ms) dihitung dari awal request. */
  deadlineMs: number;
  metrics: MetricsRegistry;
}

// ------------------------------------------------------- rencana subkueri per sumber
/** Subkueri ter-resolusi yang dieksekusi satu wrapper. Row hasil memakai nama atribut global. */
export interface SourceExecution {
  id: string;
  source: SourceKind;
  entity: string;
  kind: "scan" | "aggregate" | "lookup";
  /** Atribut global yang diambil (menjadi key row hasil). */
  select: string[];
  /** Filter yang sudah diputuskan pushdown oleh router (semua atribut satu sumber). */
  filters: Predicate[];
  /** Join yang dieksekusi di sumber yang sama (join pushdown). */
  joins: SourceJoinExecution[];
  aggregate: { fn: AggregateFn; field?: string; as: string }[];
  groupBy: string[];
  orderBy: { field: string; direction: Direction }[];
  limit?: number;
  offset?: number;
  /** Langkah bind lookup Redis: kunci dihitung mediator setelah join. */
  lookup?: { entity: string; keyField: string; keys: JsonValue[]; attrs: string[] };
}

export interface SourceJoinExecution {
  entity: string;
  type: JoinType;
  on: { left: string; right: string }[];
  select: string[];
  filters: Predicate[];
}

export interface NativeStep {
  kind: "sql" | "mongo" | "redis";
  sql?: string;
  collection?: string;
  pipeline?: JsonValue[];
  /** Redis: daftar kunci + atribut global yang diminta. */
  keys?: JsonValue[];
  attrs?: string[];
  entity?: string;
}

export interface SourceStats {
  source: SourceKind;
  rowsReturned: number;
  /** Estimasi byte payload hasil (panjang JSON kanonik per baris). */
  bytesReturned: number;
  /** Baris yang dipindai di sumber (bila dapat dilaporkan driver; opsional). */
  rowsScanned?: number;
  latencyMs: number;
  /** Teks native yang dieksekusi (SQL/pipeline) untuk plan/audit. */
  native: string;
}

export interface SourceResult {
  id: string;
  source: SourceKind;
  rows: RowRecord[];
  stats: SourceStats;
}

// --------------------------------------------------------------------- wrapper
export interface WriteStep {
  stepId: string;
  source: SourceKind;
  entity: string;
  op: "insert" | "update" | "delete";
  /** Nilai atribut global (insert/update). */
  values?: RowRecord;
  /** Predikat ekuivalensi kunci global (update/delete). */
  key: RowRecord;
}

export interface WriteResult {
  stepId: string;
  source: SourceKind;
  entity: string;
  op: "insert" | "update" | "delete";
  rowsAffected: number;
  /** Nilai baris sebelum perubahan (untuk kompensasi); kosong untuk insert. */
  before: RowRecord[];
  latencyMs: number;
  native: string;
}

export type Compensation =
  | { type: "delete"; source: SourceKind; entity: string; key: RowRecord }
  | { type: "restore"; source: SourceKind; entity: string; key: RowRecord; before: RowRecord };

export interface WrapperHealth {
  ok: boolean;
  latencyMs: number;
  detail?: string;
}

export interface Wrapper {
  readonly kind: SourceKind;
  readonly capabilities: SourceCapabilities;
  /** Eksekusi subkueri ter-resolusi; row memakai nama atribut global. */
  execute(plan: SourceExecution, ctx: ExecContext): Promise<SourceResult>;
  /** Eksekusi native mentah (strategi 1/native & ETL). */
  executeNative(step: NativeStep, ctx: ExecContext): Promise<SourceResult>;
  /** Terapkan satu langkah tulis; mengembalikan before-state untuk kompensasi. */
  write(step: WriteStep, ctx: ExecContext): Promise<WriteResult>;
  /** Kompensasi langkah tulis yang sudah sukses. */
  compensate(comp: Compensation, ctx: ExecContext): Promise<void>;
  /** Cek keberadaan baris/kunci di sumber ini secara native (staleness/kompensasi). */
  probe(entity: string, key: RowRecord): Promise<ProbeResult["sources"][number]>;
  health(): Promise<WrapperHealth>;
  close(): Promise<void>;
}

export type WrapperRegistry = Record<SourceKind, Wrapper>;

// ------------------------------------------------------------------ katalog & config
export interface CatalogLoader {
  readonly catalog: Catalog;
  /** Semua sumber yang menyimpan atribut (dari katalog). */
  sourcesOf(attribute: string): SourceKind[];
  typeOf(attribute: string): DataType;
  entityOf(attribute: string): string;
  entityKey(entity: string): string[];
  /** Atribut Redis (bind lookup) beserta bindKey-nya. */
  redisBindOf(attribute: string): { bindKey: string; attrs: string[] } | null;
}

// ------------------------------------------------------------------- metrics
export interface SourceMetric {
  queries: number;
  rowsReturned: number;
  bytesReturned: number;
  latencyMs: number;
}

export interface MetricsRegistry {
  recordSource(source: SourceKind, rows: number, bytes: number, latencyMs: number): void;
  recordJoin(algorithm: "hash" | "nested_loop", buildRows: number, probeRows: number, matches: number, latencyMs: number): void;
  recordRedisLookup(keys: number, hits: number, latencyMs: number): void;
  recordRequest(kind: "query" | "mutate", strategy: Strategy, latencyMs: number, ok: boolean): void;
  snapshot(): MetricsSnapshot;
  reset(): void;
}

export interface MetricsSnapshot {
  requests: { query: number; mutate: number; errors: number };
  byStrategy: Record<string, { count: number; latencyMs: number }>;
  sources: Record<string, SourceMetric>;
  joins: Record<string, { count: number; buildRows: number; probeRows: number; matches: number; latencyMs: number }>;
  redisLookups: { count: number; keys: number; hits: number; latencyMs: number };
  rssMb: number;
  uptimeMs: number;
}

// ---------------------------------------------------------------------- fault
export interface FaultRegistry {
  get(): FaultSpec;
  set(spec: FaultSpec): FaultSpec;
  /** Dipanggil wrapper sebelum operasi tulis; melempar DvError bila mode=fail. */
  consume(target: FaultTarget): Promise<void>;
}

// ---------------------------------------------------------------- local store
export interface IdempotencyRecord {
  key: string;
  requestHash: string;
  status: IdempotencyStatus;
  attempts: number;
  responseJson: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OutboxEvent {
  eventId: string;
  aggregate: string;
  payload: string;
  status: OutboxStatus;
  retryCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AuditLogEntry {
  logId: string;
  actor: string;
  operation: string;
  source: string;
  beforeValue: string | null;
  afterValue: string | null;
  createdAt: string;
}

export interface LocalStore {
  init(): void;
  getIdempotency(key: string): IdempotencyRecord | null;
  beginIdempotency(key: string, requestHash: string): { created: boolean; record: IdempotencyRecord };
  updateIdempotency(
    key: string,
    patch: Partial<Pick<IdempotencyRecord, "status" | "attempts" | "responseJson" | "lastError">>,
  ): void;
  appendOutbox(event: Pick<OutboxEvent, "aggregate" | "payload" | "status"> & { eventId?: string; retryCount?: number }): OutboxEvent;
  updateOutbox(eventId: string, patch: Partial<Pick<OutboxEvent, "status" | "retryCount" | "payload">>): void;
  listOutbox(status?: OutboxStatus, limit?: number): OutboxEvent[];
  appendAudit(entry: Omit<AuditLogEntry, "logId" | "createdAt"> & { logId?: string }): AuditLogEntry;
  stats(): JsonValue;
  close(): void;
}

// ------------------------------------------------------------------- layanan
export interface QueryDeps {
  catalog: CatalogLoader;
  wrappers: WrapperRegistry;
  scenarios: Map<string, Scenario>;
  metrics: MetricsRegistry;
  store: LocalStore;
  faults: FaultRegistry;
  config: { numericTolerance: number; maxLimit: number };
}

export interface QueryService {
  query(req: QueryRequest, ctx: ApiContext): Promise<QueryResponse>;
  catalogInfo(): JsonValue;
  metricsSnapshot(): MetricsSnapshot;
}

export interface WriteDeps {
  catalog: CatalogLoader;
  wrappers: WrapperRegistry;
  metrics: MetricsRegistry;
  store: LocalStore;
  faults: FaultRegistry;
}

export interface WriteService {
  mutate(req: MutationRequest, ctx: ApiContext): Promise<MutationResponse>;
  probe(req: ProbeRequest): Promise<ProbeResult>;
  setFault(spec: FaultSpec): FaultSpec;
  getFault(): FaultSpec;
  processOutbox(limit?: number): Promise<{ processed: number; committed: number; failed: number }>;
  outboxStats(): JsonValue;
}

// -------------------------------------------------------------------- errors
export type DvErrorCode =
  | "INVALID_REQUEST"
  | "FORBIDDEN"
  | "CONFLICT"
  | "UNPROCESSABLE"
  | "UNAVAILABLE"
  | "NOT_FOUND"
  | "INTERNAL";

export class DvError extends Error {
  readonly code: DvErrorCode;
  readonly httpStatus: number;
  readonly details?: JsonValue;

  constructor(code: DvErrorCode, message: string, httpStatus: number, details?: JsonValue) {
    super(message);
    this.name = "DvError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export function invalidRequest(message: string, details?: JsonValue): DvError {
  return new DvError("INVALID_REQUEST", message, 400, details);
}
export function forbidden(message = "Otorisasi ditolak"): DvError {
  return new DvError("FORBIDDEN", message, 403);
}
export function conflict(message: string): DvError {
  return new DvError("CONFLICT", message, 409);
}
export function unprocessable(message: string, details?: JsonValue): DvError {
  return new DvError("UNPROCESSABLE", message, 422, details);
}
export function unavailable(message: string, details?: JsonValue): DvError {
  return new DvError("UNAVAILABLE", message, 503, details);
}
export function notFound(message: string): DvError {
  return new DvError("NOT_FOUND", message, 404);
}
export function internal(message: string, details?: JsonValue): DvError {
  return new DvError("INTERNAL", message, 500, details);
}

/** Dipakai parser/validator untuk membentuk UnifiedQuery dari JSON skenario. */
export interface Parser {
  parse(input: unknown): UnifiedQuery;
  validate(query: UnifiedQuery): void;
  toPredicates(where: UnifiedQuery["where"]): Predicate[];
}
