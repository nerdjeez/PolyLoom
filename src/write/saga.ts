// =============================================================================
// dv-middleware — Saga WriteService (Wave 2B)
//
// Implementasi `WriteService` (src/contracts/modules.ts) untuk mutasi lintas
// sumber (PostgreSQL + MongoDB, generik untuk MySQL/Redis) dengan:
//   1. Idempotensi kuat di `LocalStore`: replay payload sama setelah COMMITTED
//      -> `data.status="replayed"` tanpa eksekusi ulang; hash berbeda atau
//      status IN_PROGRESS -> `DvError CONFLICT` 409; status COMPENSATED/FAILED
//      -> attempt baru (store tidak otomatis menambah `attempts`).
//   2. Dekomposisi `MutationOperation` -> `WriteStep` per sumber memakai katalog
//      GAV (nilai global dipetakan ke sumber pemilik atribut; urutan sumber
//      deterministik postgres,mysql,mongodb,redis). Langkah insert selalu
//      membawa `key` kunci entitas (dibutuhkan kompensasi delete).
//   3. Eksekusi berurutan + `faults.consume("<source>.write")` sebelum tiap
//      langkah (fault injection W2) + akumulasi before-image.
//   4. Sukses  -> outbox COMMITTED per langkah + audit per langkah + idempotensi
//      COMMITTED (response tersimpan untuk replay), `data.status="committed"`.
//   5. Gagal   -> kompensasi LIFO (delete untuk insert, restore before-image
//      untuk update/delete) + outbox COMPENSATED + audit + idempotensi
//      COMPENSATED, response `data.status="compensated"` (BUKAN throw; plugin
//      memetakan ke HTTP 503). Hanya galat request/idempotensi/katalog yang
//      dilempar sebagai DvError.
//   6. `processOutbox` memproses event PENDING secara idempoten (payload =
//      MutationRequest, tanpa duplikasi), `probe` lintas sumber, delegasi fault.
//
// Tidak ada koneksi/efek samping saat import: semua dependensi disuntikkan
// lewat `WriteDeps` (store/wrapper/fault dibuat oleh bootstrap `src/app.ts`).
// =============================================================================

import { makeApiContext } from "../api/errors.ts";
import { splitAttribute } from "../catalog/loader.ts";
import type {
  ApiContext, CatalogLoader, Compensation, ExecContext, IdempotencyRecord, LocalStore,
  MetricsRegistry, OutboxEvent, WrapperRegistry, WriteDeps, WriteResult, WriteService, WriteStep,
} from "../contracts/modules.ts";
import { conflict, internal, invalidRequest, unprocessable } from "../contracts/modules.ts";
import type {
  DataType, FaultSpec, FaultTarget, JsonValue, MutationRequest, MutationResponse,
  OutboxEventRef, ProbeRequest, ProbeResult, ProbeSourceResult, RowRecord, SagaStepResult,
  SourceKind,
} from "../contracts/types.ts";
import { parseMutationRequest } from "../mediator/parser.ts";
import { hashJson } from "../util/canonical.ts";

// ------------------------------------------------------------------ konstanta

/** Urutan eksekusi sumber deterministik (dipakai dekomposisi & probe). */
const SOURCE_ORDER: readonly SourceKind[] = ["postgres", "mysql", "mongodb", "redis"];

const NUMERIC_TYPES: ReadonlySet<DataType> = new Set(["int", "bigint", "decimal"]);

const DEFAULT_OUTBOX_LIMIT = 100;

/** Satu langkah tulis beserta indeks operasi asalnya (untuk stepId/audit). */
interface PlannedStep {
  step: WriteStep;
  operationIndex: number;
}

/** Nilai atribut global hasil normalisasi nama pendek/global. */
interface AttributeValue {
  /** Nama global "entity.attribute". */
  global: string;
  /** Nama atribut pendek di katalog. */
  attribute: string;
  type: DataType;
  value: unknown;
}

interface MutationOptions {
  /** false = jalur processOutbox (jangan append event outbox baru). */
  emitOutbox: boolean;
}

/** Langkah yang sukses dieksekusi beserta hasilnya (before-image). */
interface ExecutedStep {
  planned: PlannedStep;
  result: WriteResult;
}

// ------------------------------------------------------------------- helper

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nowIso(): string {
  return new Date().toISOString();
}

function rssMb(): number {
  return Math.round(process.memoryUsage().rss / 1024 / 1024);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasEntries(record: RowRecord): boolean {
  return Object.keys(record).length > 0;
}

function requireEntity(catalog: CatalogLoader, entity: string): { key: string[] } {
  const def = catalog.catalog.entities[entity];
  if (!def) throw invalidRequest(`Entitas "${entity}" tidak ada di katalog`, { entity });
  return { key: def.key };
}

/** Nama atribut pendek dari nama pendek maupun global ("order.status"). */
function attributeNameOf(entity: string, name: string): string {
  if (!name.includes(".")) return name;
  const parts = splitAttribute(name);
  if (parts.entity !== entity) {
    throw invalidRequest(`Atribut "${name}" bukan milik entitas "${entity}"`, { entity, attribute: name });
  }
  return parts.attribute;
}

/** Normalisasi record values/key/where menjadi daftar atribut global + tipe. */
function normalizeRecord(
  catalog: CatalogLoader,
  entity: string,
  record: Record<string, JsonValue> | undefined,
  label: string,
): AttributeValue[] {
  if (record === undefined) return [];
  if (!isPlainObject(record)) {
    throw invalidRequest(`${label} ${entity} harus berupa object attribute->value`, { entity });
  }
  const entityDef = catalog.catalog.entities[entity];
  if (!entityDef) throw invalidRequest(`Entitas "${entity}" tidak ada di katalog`, { entity });
  const byGlobal = new Map<string, AttributeValue>();
  for (const [name, value] of Object.entries(record)) {
    const attribute = attributeNameOf(entity, name);
    const attributeDef = entityDef.attributes[attribute];
    if (!attributeDef) {
      throw invalidRequest(`Atribut "${entity}.${attribute}" tidak ada di katalog`, { entity, attribute });
    }
    const global = `${entity}.${attribute}`;
    byGlobal.set(global, { global, attribute, type: attributeDef.type, value });
  }
  return [...byGlobal.values()];
}

/**
 * Cast defensif nilai untuk sumber tujuan. Mongo wrapper melakukan cast sendiri
 * (writeLiteral), tetapi E2E bisa mengirim id numerik sebagai string JSON —
 * normalkan tipe numerik/boolean agar dokumen & filter Mongo konsisten.
 */
function castForSource(value: unknown, type: DataType, source: SourceKind): unknown {
  if (source !== "mongodb" || value === null || value === undefined) return value;
  if (NUMERIC_TYPES.has(type)) {
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    return value;
  }
  if (type === "boolean" && typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "t", "1", "yes", "y", "on"].includes(normalized)) return true;
    if (["false", "f", "0", "no", "n", "off"].includes(normalized)) return false;
  }
  return value;
}

/** Sumber yang menyimpan satu atribut global. */
function sourcesOf(catalog: CatalogLoader, global: string): SourceKind[] {
  return catalog.sourcesOf(global);
}

/** Record global-attribute -> nilai tervalidasi untuk subset sumber tertentu. */
function recordForSource(
  catalog: CatalogLoader,
  entries: AttributeValue[],
  source: SourceKind,
): RowRecord {
  const record: RowRecord = {};
  for (const entry of entries) {
    if (!sourcesOf(catalog, entry.global).includes(source)) continue;
    record[entry.global] = castForSource(entry.value, entry.type, source);
  }
  return record;
}

/** Atribut bindKey Redis yang nilainya tersedia pada values (mis. customer_id). */
function redisBindValues(catalog: CatalogLoader, entity: string, values: AttributeValue[]): AttributeValue[] {
  const entityDef = catalog.catalog.entities[entity];
  if (!entityDef) return [];
  const out: AttributeValue[] = [];
  const seen = new Set<string>();
  for (const definition of Object.values(entityDef.attributes)) {
    if (!definition.bindKey) continue;
    const global = `${entity}.${definition.bindKey}`;
    if (seen.has(global)) continue;
    const found = values.find((entry) => entry.global === global);
    if (!found) continue;
    seen.add(global);
    out.push(found);
  }
  return out;
}

/** Isi kunci lookup Redis dari bindKey pada values (bila key belum ada). */
function addRedisBindKeys(
  catalog: CatalogLoader,
  entity: string,
  keyEntries: AttributeValue[],
  values: AttributeValue[],
  stepKey: RowRecord,
): void {
  if (hasEntries(stepKey)) return;
  const candidates = [...redisBindValues(catalog, entity, values), ...keyEntries, ...values];
  for (const entry of candidates) {
    if (stepKey[entry.global] !== undefined) continue;
    stepKey[entry.global] = castForSource(entry.value, entry.type, "redis");
    return;
  }
}

/**
 * Dekomposisi seluruh operasi mutasi menjadi langkah tulis per sumber.
 *
 * - insert: nilai dipecah ke sumber pemilik atribut (kunci entitas selalu ikut
 *   pada langkah sumber yang menyimpannya); `key` diisi dari values agar
 *   kompensasi delete bisa dilakukan.
 * - update: hanya sumber yang memiliki minimal satu atribut values; `key`
 *   (plus `where` ekuivalensi) difilter ke atribut yang tersedia di sumber itu.
 * - delete: semua sumber yang menyimpan kunci entitas (kunci entitas wajib ada).
 */
function decomposeMutation(catalog: CatalogLoader, request: MutationRequest): PlannedStep[] {
  if (!isPlainObject(request)) throw invalidRequest("MutationRequest tidak valid (bukan object)");
  if (typeof request.idempotencyKey !== "string" || request.idempotencyKey.trim() === "") {
    throw invalidRequest("MutationRequest.idempotencyKey wajib string tidak kosong");
  }
  if (!Array.isArray(request.operations) || request.operations.length === 0) {
    throw invalidRequest("MutationRequest.operations wajib array tidak kosong");
  }
  const steps: PlannedStep[] = [];
  request.operations.forEach((operation, index) => {
    if (!isPlainObject(operation)) throw invalidRequest(`Operasi mutasi #${index + 1} tidak valid`);
    const entity = operation.entity;
    if (typeof entity !== "string" || entity === "") {
      throw invalidRequest(`Operasi mutasi #${index + 1}: entity wajib string tidak kosong`);
    }
    const { key: entityKey } = requireEntity(catalog, entity);
    const entityKeyGlobals = entityKey.map((attribute) => `${entity}.${attribute}`);
    const fail = (message: string): never => {
      throw invalidRequest(message, { entity, operation: index });
    };

    if (operation.op === "insert") {
      const values = normalizeRecord(catalog, entity, operation.values, "values");
      if (values.length === 0) fail(`Insert ${entity}: values wajib berisi minimal satu atribut`);
      const keyValues = entityKeyGlobals
        .map((global) => values.find((entry) => entry.global === global))
        .filter((entry): entry is AttributeValue => entry !== undefined);
      for (const source of SOURCE_ORDER) {
        const stepValues = recordForSource(catalog, values, source);
        if (!hasEntries(stepValues)) continue;
        const stepKey = recordForSource(catalog, keyValues, source);
        if (source === "redis") addRedisBindKeys(catalog, entity, keyValues, values, stepKey);
        steps.push({
          operationIndex: index,
          step: {
            stepId: `op${index + 1}-${source}-${entity}-insert`,
            source,
            entity,
            op: "insert",
            values: stepValues,
            key: stepKey,
          },
        });
      }
      return;
    }

    if (operation.op === "update") {
      const values = normalizeRecord(catalog, entity, operation.values, "values");
      if (values.length === 0) fail(`Update ${entity}: values wajib berisi minimal satu atribut`);
      const keyEntries = normalizeRecord(catalog, entity, operation.key, "key");
      if (keyEntries.length === 0) fail(`Update ${entity}: key wajib berisi minimal satu atribut`);
      const whereEntries = normalizeRecord(catalog, entity, operation.where, "where");
      for (const source of SOURCE_ORDER) {
        const stepValues = recordForSource(catalog, values, source);
        if (!hasEntries(stepValues)) continue;
        const stepKey = recordForSource(catalog, keyEntries, source);
        for (const whereEntry of whereEntries) {
          if (!sourcesOf(catalog, whereEntry.global).includes(source)) continue;
          if (stepKey[whereEntry.global] !== undefined) continue;
          stepKey[whereEntry.global] = castForSource(whereEntry.value, whereEntry.type, source);
        }
        if (source === "redis") addRedisBindKeys(catalog, entity, keyEntries, values, stepKey);
        if (!hasEntries(stepKey)) {
          throw unprocessable(
            `Update ${entity}: tidak ada atribut kunci yang tersedia di sumber ${source}`,
            { entity, source },
          );
        }
        steps.push({
          operationIndex: index,
          step: {
            stepId: `op${index + 1}-${source}-${entity}-update`,
            source,
            entity,
            op: "update",
            values: stepValues,
            key: stepKey,
          },
        });
      }
      return;
    }

    if (operation.op === "delete") {
      const keyEntries = normalizeRecord(catalog, entity, operation.key, "key");
      const whereEntries = normalizeRecord(catalog, entity, operation.where, "where");
      if (keyEntries.length === 0 && whereEntries.length === 0) {
        fail(`Delete ${entity}: key wajib berisi minimal satu atribut`);
      }
      for (const source of SOURCE_ORDER) {
        const stepKey = recordForSource(catalog, keyEntries, source);
        for (const whereEntry of whereEntries) {
          if (!sourcesOf(catalog, whereEntry.global).includes(source)) continue;
          if (stepKey[whereEntry.global] !== undefined) continue;
          stepKey[whereEntry.global] = castForSource(whereEntry.value, whereEntry.type, source);
        }
        if (!hasEntries(stepKey)) continue;
        const hasEntityKey = entityKeyGlobals.some((global) => stepKey[global] !== undefined);
        if (!hasEntityKey) {
          throw unprocessable(
            `Delete ${entity}: kunci entitas (${entityKeyGlobals.join(", ")}) wajib tersedia di sumber ${source}`,
            { entity, source },
          );
        }
        steps.push({
          operationIndex: index,
          step: {
            stepId: `op${index + 1}-${source}-${entity}-delete`,
            source,
            entity,
            op: "delete",
            key: stepKey,
          },
        });
      }
      return;
    }

    throw invalidRequest(`Operasi tulis tidak didukung: "${String(operation.op)}"`, { entity, operation: index });
  });
  if (steps.length === 0) {
    throw unprocessable("Mutasi tidak menghasilkan langkah tulis pada sumber mana pun");
  }
  return steps;
}

/** Kompensasi untuk satu langkah yang sudah sukses. */
function compensationFor(executed: ExecutedStep): Compensation[] {
  const { step } = executed.planned;
  if (step.op === "insert") {
    return [{ type: "delete", source: step.source, entity: step.entity, key: step.key }];
  }
  const beforeRows = executed.result.before;
  if (beforeRows.length === 0) return [];
  return beforeRows.map((before) => ({
    type: "restore" as const,
    source: step.source,
    entity: step.entity,
    key: step.key,
    before,
  }));
}

/** Response idempotensi COMMITTED yang tersimpan -> data MutationResponse. */
function parseStoredResponse(record: IdempotencyRecord): MutationResponse["data"] {
  if (record.responseJson === null || record.responseJson === "") {
    throw internal(`Idempotency key "${record.key}" berstatus COMMITTED tanpa response tersimpan`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(record.responseJson);
  } catch (error) {
    throw internal(`Idempotency key "${record.key}": response tersimpan bukan JSON valid`, {
      message: errorMessage(error),
    });
  }
  if (!isPlainObject(parsed) || typeof parsed["status"] !== "string") {
    throw internal(`Idempotency key "${record.key}": bentuk response tersimpan tidak valid`);
  }
  return parsed as unknown as MutationResponse["data"];
}

/** Payload outbox (JSON MutationRequest) -> MutationRequest tervalidasi. */
function requestOfOutboxPayload(payload: string): MutationRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch (error) {
    throw invalidRequest("Payload outbox bukan JSON valid", { message: errorMessage(error) });
  }
  return parseMutationRequest(parsed);
}

function toOutboxRef(event: OutboxEvent): OutboxEventRef {
  return { eventId: event.eventId, aggregate: event.aggregate, status: event.status };
}

/** Record key attribute global yang tersedia di satu sumber (untuk probe). */
function filterKeyForSource(
  catalog: CatalogLoader,
  entity: string,
  key: Record<string, JsonValue>,
  source: SourceKind,
): RowRecord {
  const record: RowRecord = {};
  for (const [name, value] of Object.entries(key)) {
    const attribute = attributeNameOf(entity, name);
    const global = `${entity}.${attribute}`;
    if (!catalog.sourcesOf(global).includes(source)) continue;
    record[global] = value;
  }
  return record;
}

// -------------------------------------------------------------------- layanan

/**
 * Saga write service lintas sumber: idempotensi + outbox + kompensasi LIFO.
 * Semua dependensi disuntikkan (lihat `WriteDeps`); tidak membuka koneksi
 * sendiri dan tidak melakukan efek samping saat import.
 */
export class SagaWriteService implements WriteService {
  private readonly deps: WriteDeps;
  private sagaSequence = 0;

  constructor(deps: WriteDeps) {
    this.deps = deps;
  }

  // ------------------------------------------------------------------ mutate

  async mutate(request: MutationRequest, ctx: ApiContext): Promise<MutationResponse> {
    return this.runMutation(request, ctx, { emitOutbox: true });
  }

  // ------------------------------------------------------------------- probe

  async probe(request: ProbeRequest): Promise<ProbeResult> {
    if (!isPlainObject(request)) throw invalidRequest("ProbeRequest tidak valid (bukan object)");
    const entity = request.entity;
    if (typeof entity !== "string" || entity === "") {
      throw invalidRequest("ProbeRequest.entity wajib string tidak kosong");
    }
    const entityDef = this.deps.catalog.catalog.entities[entity];
    if (!entityDef) throw invalidRequest(`Entitas "${entity}" tidak ada di katalog`, { entity });
    if (!isPlainObject(request.key) || Object.keys(request.key).length === 0) {
      throw invalidRequest(`Probe ${entity}: key wajib berisi minimal satu atribut`, { entity });
    }
    const key = request.key as Record<string, JsonValue>;
    for (const name of Object.keys(key)) {
      const attribute = attributeNameOf(entity, name);
      if (!entityDef.attributes[attribute]) {
        throw invalidRequest(`Atribut key "${entity}.${attribute}" tidak ada di katalog`, { entity, attribute });
      }
    }
    for (const keyAttribute of entityDef.key) {
      const present = Object.keys(key).some((name) => attributeNameOf(entity, name) === keyAttribute);
      if (!present) {
        throw invalidRequest(`Probe ${entity}: kunci entitas "${entity}.${keyAttribute}" wajib diisi`, {
          entity,
          missing: `${entity}.${keyAttribute}`,
        });
      }
    }
    // Sumber keberadaan baris = sumber yang menyimpan kunci entitas (PG+Mongo
    // untuk customer/order). Redis bukan penyimpan identitas entitas.
    const sources = this.probeSources(entity);
    const results: ProbeSourceResult[] = await Promise.all(
      sources.map(async (source) => {
        const sourceKey = filterKeyForSource(this.deps.catalog, entity, key, source);
        const result = await this.deps.wrappers[source].probe(entity, sourceKey);
        return { source: result.source, found: result.found, rows: result.rows, latencyMs: result.latencyMs };
      }),
    );
    const totalFound = results.reduce((sum, item) => sum + item.found, 0);
    return {
      entity,
      key,
      sources: results,
      allPresent: results.length > 0 && results.every((item) => item.found > 0),
      anyPresent: results.some((item) => item.found > 0),
      totalFound,
    };
  }

  // ------------------------------------------------------------------- fault

  setFault(spec: FaultSpec): FaultSpec {
    return this.deps.faults.set(spec);
  }

  getFault(): FaultSpec {
    return this.deps.faults.get();
  }

  // ------------------------------------------------------------------ outbox

  /**
   * Proses event outbox PENDING secara idempoten. Payload = MutationRequest.
   * - idempotensi COMMITTED -> event ditandai COMMITTED tanpa eksekusi ulang;
   * - IN_PROGRESS (saga terputus) -> event FAILED (butuh intervensi manual);
   * - COMPENSATED/FAILED/tanpa record -> attempt baru lewat jalur mutate penuh;
   * - sukses -> COMMITTED, gagal -> FAILED + retryCount bertambah.
   */
  async processOutbox(limit?: number): Promise<{ processed: number; committed: number; failed: number }> {
    const max = limit === undefined ? DEFAULT_OUTBOX_LIMIT : Math.max(0, Math.trunc(limit));
    if (max === 0) return { processed: 0, committed: 0, failed: 0 };
    const pending = this.deps.store.listOutbox("PENDING", max);
    if (pending.length === 0) return { processed: 0, committed: 0, failed: 0 };

    interface Group {
      events: OutboxEvent[];
      request: MutationRequest | null;
    }
    const groups = new Map<string, Group>();
    for (const event of pending) {
      let groupKey = `invalid:${event.eventId}`;
      let request: MutationRequest | null = null;
      try {
        request = requestOfOutboxPayload(event.payload);
        groupKey = request.idempotencyKey;
      } catch {
        // payload rusak: kelompokkan sendiri agar ditandai FAILED.
      }
      const group = groups.get(groupKey) ?? { events: [], request };
      group.events.push(event);
      if (group.request === null) group.request = request;
      groups.set(groupKey, group);
    }

    let processed = 0;
    let committed = 0;
    let failed = 0;
    const mark = (group: Group, status: "COMMITTED" | "FAILED"): void => {
      for (const event of group.events) {
        const patch: { status: "COMMITTED" | "FAILED"; retryCount?: number } = { status };
        if (status === "FAILED") patch.retryCount = event.retryCount + 1;
        try {
          this.deps.store.updateOutbox(event.eventId, patch);
        } catch {
          // ledger outbox best-effort: jangan menggagalkan event lain
        }
      }
      processed += group.events.length;
      if (status === "COMMITTED") committed += group.events.length;
      else failed += group.events.length;
    };

    for (const group of groups.values()) {
      const request = group.request;
      if (request === null) {
        mark(group, "FAILED");
        continue;
      }
      let record: IdempotencyRecord | null;
      try {
        record = this.deps.store.getIdempotency(request.idempotencyKey);
      } catch {
        record = null;
      }
      if (record !== null && record.status === "COMMITTED") {
        // Saga sudah tuntas sebelumnya: cukup tandai event, jangan eksekusi ulang.
        mark(group, "COMMITTED");
        continue;
      }
      if (record !== null && record.status === "IN_PROGRESS") {
        // Saga terputus di tengah: tidak aman diulang otomatis (bisa duplikasi).
        mark(group, "FAILED");
        continue;
      }
      try {
        const base = makeApiContext({ headers: {} });
        const ctx: ApiContext = request.actor === undefined ? base : { ...base, actor: request.actor };
        const response = await this.runMutation(request, ctx, { emitOutbox: false });
        const ok = response.data.status === "committed" || response.data.status === "replayed";
        mark(group, ok ? "COMMITTED" : "FAILED");
      } catch {
        mark(group, "FAILED");
      }
    }
    return { processed, committed, failed };
  }

  outboxStats(): JsonValue {
    return this.deps.store.stats();
  }

  // ---------------------------------------------------------------- internal

  /** Jalur mutasi penuh: validasi -> dekomposisi -> idempotensi -> saga. */
  private async runMutation(
    request: MutationRequest,
    ctx: ApiContext,
    options: MutationOptions,
  ): Promise<MutationResponse> {
    const startedAt = Date.now();
    const requestHash = hashJson(request);
    // Dekomposisi murni SEBELUM menyentuh store: payload tidak valid tidak
    // boleh meninggalkan record idempotensi IN_PROGRESS yang menggantung.
    const steps = decomposeMutation(this.deps.catalog, request);
    const key = request.idempotencyKey;

    const begin = this.deps.store.beginIdempotency(key, requestHash);
    const record = begin.record;
    if (!begin.created) {
      if (record.status === "COMMITTED") {
        if (record.requestHash !== requestHash) {
          throw conflict(
            `Idempotency key "${key}" sudah COMMITTED dengan payload berbeda ` +
              `(hash ${record.requestHash} != ${requestHash})`,
          );
        }
        const stored = parseStoredResponse(record);
        this.recordMetrics(startedAt, true);
        return {
          data: { ...stored, status: "replayed" },
          meta: this.responseMeta(ctx, startedAt),
        };
      }
      if (record.status === "IN_PROGRESS") {
        throw conflict(`Idempotency key "${key}" sedang dieksekusi (status IN_PROGRESS)`);
      }
      // COMPENSATED / FAILED: boleh attempt baru (store tidak auto-bump attempts).
      this.deps.store.updateIdempotency(key, {
        status: "IN_PROGRESS",
        attempts: record.attempts + 1,
        responseJson: null,
        lastError: null,
      });
    }

    try {
      const response = await this.executeSaga(request, ctx, steps, options);
      this.recordMetrics(startedAt, response.data.status !== "failed");
      return response;
    } catch (error) {
      // Galat tak terduga setelah idempotensi IN_PROGRESS: tandai FAILED agar
      // request berikutnya dapat menjadi attempt baru (bukan menggantung).
      try {
        this.deps.store.updateIdempotency(key, { status: "FAILED", lastError: errorMessage(error) });
      } catch {
        // store rusak: galat asli lebih penting untuk dilaporkan
      }
      this.recordMetrics(startedAt, false);
      throw error;
    }
  }

  /** Eksekusi langkah saga + kompensasi LIFO + transisi outbox/audit/idempotensi. */
  private async executeSaga(
    request: MutationRequest,
    ctx: ApiContext,
    plannedSteps: PlannedStep[],
    options: MutationOptions,
  ): Promise<MutationResponse> {
    const execCtx = this.execContext(ctx);
    const sagaId = this.nextSagaId();
    const key = request.idempotencyKey;
    const actor = request.actor ?? ctx.actor;
    const payload = JSON.stringify(request);

    // Outbox write-ahead: satu event PENDING per langkah (payload = request).
    const outboxEvents: OutboxEvent[] = [];
    if (options.emitOutbox) {
      for (const planned of plannedSteps) {
        try {
          outboxEvents.push(
            this.deps.store.appendOutbox({ aggregate: planned.step.entity, payload, status: "PENDING" }),
          );
        } catch (error) {
          throw internal("Gagal menulis outbox event PENDING", { message: errorMessage(error) });
        }
      }
    }

    const stepResults: SagaStepResult[] = [];
    const executed: ExecutedStep[] = [];
    let failure: { planned: PlannedStep; error: unknown } | null = null;

    for (const planned of plannedSteps) {
      const { step } = planned;
      const stepStartedAt = performance.now();
      try {
        await this.deps.faults.consume(`${step.source}.write` as FaultTarget);
        const result = await this.deps.wrappers[step.source].write(step, execCtx);
        executed.push({ planned, result });
        stepResults.push({
          stepId: step.stepId,
          source: step.source,
          entity: step.entity,
          op: step.op,
          status: "ok",
          rowsAffected: result.rowsAffected,
          latencyMs: Math.round((performance.now() - stepStartedAt) * 1000) / 1000,
        });
      } catch (error) {
        failure = { planned, error };
        stepResults.push({
          stepId: step.stepId,
          source: step.source,
          entity: step.entity,
          op: step.op,
          status: "failed",
          rowsAffected: 0,
          latencyMs: Math.round((performance.now() - stepStartedAt) * 1000) / 1000,
          error: errorMessage(error),
        });
        break;
      }
    }

    if (failure === null) {
      return this.finishCommitted(ctx, execCtx, sagaId, actor, executed, stepResults, outboxEvents, key);
    }
    return this.finishCompensated(
      ctx, execCtx, sagaId, actor, failure, executed, stepResults, outboxEvents, key,
    );
  }

  /** Jalur sukses: outbox COMMITTED + audit per langkah + idempotensi COMMITTED. */
  private finishCommitted(
    ctx: ApiContext,
    execCtx: ExecContext,
    sagaId: string,
    actor: string,
    executed: ExecutedStep[],
    stepResults: SagaStepResult[],
    outboxEvents: OutboxEvent[],
    key: string,
  ): MutationResponse {
    void execCtx;
    for (const event of outboxEvents) {
      try {
        this.deps.store.updateOutbox(event.eventId, { status: "COMMITTED" });
        event.status = "COMMITTED";
      } catch {
        // ledger outbox best-effort: idempotensi tetap sumber kebenaran
      }
    }
    for (const executedStep of executed) {
      const { step } = executedStep.planned;
      this.safeAudit(actor, `${step.op} ${step.entity} ok`, step.source, executedStep.result.before, step.values ?? step.key);
    }
    const data: MutationResponse["data"] = {
      status: "committed",
      idempotencyKey: key,
      sagaId,
      steps: stepResults,
      outboxEvents: outboxEvents.map(toOutboxRef),
      finishedAt: nowIso(),
    };
    try {
      this.deps.store.updateIdempotency(key, {
        status: "COMMITTED",
        responseJson: JSON.stringify(data),
        lastError: null,
      });
    } catch (error) {
      throw internal("Gagal menandai idempotensi COMMITTED", { message: errorMessage(error) });
    }
    return { data, meta: this.responseMeta(ctx, ctx.startedAt) };
  }

  /** Jalur gagal: kompensasi LIFO + outbox COMPENSATED + audit + idempotensi. */
  private async finishCompensated(
    ctx: ApiContext,
    execCtx: ExecContext,
    sagaId: string,
    actor: string,
    failure: { planned: PlannedStep; error: unknown },
    executed: ExecutedStep[],
    stepResults: SagaStepResult[],
    outboxEvents: OutboxEvent[],
    key: string,
  ): Promise<MutationResponse> {
    const compensationErrors: string[] = [];
    const compensatedStepIds = new Set<string>();
    // LIFO: langkah terakhir yang sukses dikompensasi lebih dulu.
    for (const executedStep of [...executed].reverse()) {
      const { step } = executedStep.planned;
      let stepFailed = false;
      for (const compensation of compensationFor(executedStep)) {
        try {
          await this.deps.wrappers[compensation.source].compensate(compensation, execCtx);
        } catch (error) {
          stepFailed = true;
          compensationErrors.push(`${step.stepId} (${compensation.type}): ${errorMessage(error)}`);
        }
      }
      if (!stepFailed) compensatedStepIds.add(step.stepId);
      this.safeAudit(
        actor,
        `${step.op} ${step.entity} ${stepFailed ? "compensate-failed" : "compensated"}`,
        step.source,
        executedStep.result.before,
        step.key,
      );
    }
    for (const result of stepResults) {
      if (compensatedStepIds.has(result.stepId)) result.status = "compensated";
    }
    this.safeAudit(
      actor,
      `${failure.planned.step.op} ${failure.planned.step.entity} failed`,
      failure.planned.step.source,
      null,
      failure.planned.step.values ?? failure.planned.step.key,
    );

    for (const event of outboxEvents) {
      try {
        this.deps.store.updateOutbox(event.eventId, { status: "COMPENSATED" });
        event.status = "COMPENSATED";
      } catch {
        // best-effort
      }
    }

    const lastError = `${failure.planned.step.stepId}: ${errorMessage(failure.error)}`;
    const data: MutationResponse["data"] = {
      status: compensationErrors.length > 0 ? "failed" : "compensated",
      idempotencyKey: key,
      sagaId,
      steps: stepResults,
      outboxEvents: outboxEvents.map(toOutboxRef),
      finishedAt: nowIso(),
    };
    const detail = compensationErrors.length > 0
      ? `${lastError} | compensation errors: ${compensationErrors.join("; ")}`
      : lastError;
    try {
      this.deps.store.updateIdempotency(key, {
        status: compensationErrors.length > 0 ? "FAILED" : "COMPENSATED",
        lastError: detail,
        responseJson: null,
      });
    } catch {
      // status idempotensi gagal ditulis: response saga tetap dilaporkan
    }
    return { data, meta: this.responseMeta(ctx, ctx.startedAt) };
  }

  // ----------------------------------------------------------------- helpers

  private execContext(ctx: ApiContext): ExecContext {
    return {
      requestId: ctx.requestId,
      auditId: ctx.auditId,
      strategy: "proposed",
      // WriteDeps tidak membawa config timeout; 0 = tanpa deadline eksplisit
      // (wrapper SQL/Mongo/Redis memperlakukan <= 0 sebagai tanpa batas).
      deadlineMs: 0,
      metrics: this.deps.metrics,
    };
  }

  private responseMeta(ctx: ApiContext, startedAt: number): MutationResponse["meta"] {
    return {
      requestId: ctx.requestId,
      auditId: ctx.auditId,
      totalMs: Math.max(0, Date.now() - startedAt),
      rssMb: rssMb(),
    };
  }

  private nextSagaId(): string {
    this.sagaSequence = (this.sagaSequence + 1) % 1_000_000;
    return `saga-${Date.now().toString(36)}-${this.sagaSequence.toString(36)}`;
  }

  private recordMetrics(startedAt: number, ok: boolean): void {
    try {
      this.deps.metrics.recordRequest("mutate", "proposed", Math.max(0, Date.now() - startedAt), ok);
    } catch {
      // metrik tidak boleh menggagalkan mutasi
    }
  }

  private safeAudit(
    actor: string,
    operation: string,
    source: string,
    before: unknown,
    after: unknown,
  ): void {
    try {
      this.deps.store.appendAudit({
        actor,
        operation,
        source,
        beforeValue: before === null || before === undefined ? null : JSON.stringify(before),
        afterValue: after === null || after === undefined ? null : JSON.stringify(after),
      });
    } catch {
      // audit best-effort: kegagalan audit tidak boleh menggagalkan request
    }
  }

  /** Sumber yang menyimpan identitas entitas (kunci entitas ada di sumber itu). */
  private probeSources(entity: string): SourceKind[] {
    const keyGlobals = this.deps.catalog.entityKey(entity);
    const present = new Set<SourceKind>();
    for (const global of keyGlobals) {
      for (const source of this.deps.catalog.sourcesOf(global)) present.add(source);
    }
    if (present.size === 0) {
      const entityDef = this.deps.catalog.catalog.entities[entity];
      for (const definition of Object.values(entityDef?.attributes ?? {})) {
        for (const source of definition.sources) present.add(source.source);
      }
    }
    return SOURCE_ORDER.filter((source) => present.has(source));
  }
}

// ------------------------------------------------------------------ factory

/** Rakit saga write service dari dependensi yang disuntikkan bootstrap. */
export function createWriteService(deps: WriteDeps): SagaWriteService {
  return new SagaWriteService(deps);
}

/** Diagnostik: error konflik idempotensi (409) yang dilempar jalur tulis. */
export function isIdempotencyConflict(error: unknown): boolean {
  return error instanceof Error && error.name === "DvError"
    && (error as { code?: unknown }).code === "CONFLICT";
}

/** Urutan eksekusi sumber (diagnostik/unit test). */
export const SAGA_SOURCE_ORDER: readonly SourceKind[] = SOURCE_ORDER;
