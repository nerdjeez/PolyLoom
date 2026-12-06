// =============================================================================
// dv-middleware — Wrapper sumber Redis (db0)
//
// Peran (kontrak §4.3/§6 katalog): Redis BUKAN sumber scan, melainkan
// *bind lookup*: mediator mengumpulkan kunci unik (mis. `customer.customer_id`)
// lalu wrapper menyusun key pola katalog (`customer:{customer_id}:profile`,
// `product:{part_id}:stock`), menjalankan pipelined `HMGET`, dan mengembalikan
// baris `{ keyField: nilai, [attrGlobal]: cast(...) }`.
//
// Nilai hash Redis selalu string → cast ke tipe kanonik katalog (int/decimal/
// string/timestamp/boolean/json) lewat `canonicalizeValue` (tidak diimplementasi
// ulang). `scan`/`filter` tidak didukung → DvError UNPROCESSABLE (422).
//
// Tidak ada koneksi/efek samping saat import: klien Redis dibuat lazy.
// =============================================================================

import Redis from "ioredis";
import { splitAttribute } from "../catalog/loader.ts";
import type { AppConfig } from "../config.ts";
import type {
  CatalogLoader,
  Compensation,
  ExecContext,
  NativeStep,
  SourceExecution,
  SourceResult,
  WriteResult,
  WriteStep,
  Wrapper,
  WrapperHealth,
} from "../contracts/modules.ts";
import { DvError, invalidRequest, unprocessable, unavailable } from "../contracts/modules.ts";
import type { DataType, JsonValue, RedisSourceRef, RowRecord, SourceCapabilities } from "../contracts/types.ts";
import { canonicalizeValue, rowBytes } from "../util/canonical.ts";

// ------------------------------------------------------------------ tipe ekspor

/** Hasil konstruksi lookup Redis (kontrak §4.3) — murni, tanpa I/O. */
export interface RedisLookupBuild {
  keyPattern: string;
  keyField: string;
  fields: { attr: string; field: string }[];
  keys: string[];
}

interface RedisAttributeRef {
  /** Atribut global, mis. `customer.tier`. */
  attr: string;
  /** Nama atribut pendek di katalog, mis. `tier`. */
  attribute: string;
  /** Field hash Redis (katalog), mis. `tier`. */
  field: string;
  keyPattern: string;
  type: DataType;
  kind: RedisSourceRef["kind"];
  /** Atribut global yang nilainya mengisi slot pola kunci, mis. `customer.customer_id`. */
  bindKey: string;
}

interface RedisLookupInternal extends RedisLookupBuild {
  attrs: RedisAttributeRef[];
  entries: { key: string; value: JsonValue }[];
}

const DEFAULT_REDIS_CAPABILITIES: SourceCapabilities = {
  kind: "redis",
  canScan: false,
  canFilter: false,
  filterOperators: [],
  canProject: true,
  canSort: false,
  canLimit: false,
  canAggregate: [],
  canSameSourceJoin: false,
  canReturning: false,
  canBatchLookup: true,
};

// --------------------------------------------------------------- helper katalog

function normalizeGlobal(entity: string, field: string): string {
  return field.includes(".") ? field : `${entity}.${field}`;
}

function attributeNameOf(entity: string, field: string): { entity: string; attribute: string } {
  return field.includes(".") ? splitAttribute(field) : { entity, attribute: field };
}

/** Semua atribut entitas yang bersumber Redis (bind lookup). */
function redisAttributesOf(catalog: CatalogLoader, entity: string): RedisAttributeRef[] {
  const entityDef = catalog.catalog.entities[entity];
  if (!entityDef) return [];
  const out: RedisAttributeRef[] = [];
  for (const [attribute, def] of Object.entries(entityDef.attributes)) {
    const ref = def.sources.find((source): source is RedisSourceRef => source.source === "redis");
    if (!ref) continue;
    const bindAttribute = def.bindKey ?? entityDef.key[0] ?? attribute;
    out.push({
      attr: `${entity}.${attribute}`,
      attribute,
      field: ref.field ?? attribute,
      keyPattern: ref.keyPattern,
      type: def.type,
      kind: ref.kind,
      bindKey: `${entity}.${bindAttribute}`,
    });
  }
  return out;
}

/** Isi seluruh slot pola kunci (`{customer_id}`) dengan nilai kunci lookup. */
function renderRedisKey(keyPattern: string, keyValue: JsonValue): string {
  let replaced = false;
  const rendered = keyPattern.replace(/\{[^}]*\}/g, () => {
    replaced = true;
    return String(keyValue);
  });
  if (!replaced) throw unprocessable(`Pola kunci Redis "${keyPattern}" tidak memiliki slot atribut`);
  return rendered;
}

function redisStringOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value);
}

// ------------------------------------------------- membuat rencana bind lookup

function buildRedisLookupInternal(plan: SourceExecution, catalog: CatalogLoader): RedisLookupInternal {
  const lookup = plan.lookup;
  if (!lookup) throw unprocessable(`Rencana lookup Redis "${plan.id}" tidak memuat plan.lookup`);
  const entity = lookup.entity;
  if (!catalog.catalog.entities[entity]) throw invalidRequest(`Entitas "${entity}" tidak ada di katalog`);

  const keyField = normalizeGlobal(entity, lookup.keyField);
  const keyFieldName = attributeNameOf(entity, keyField).attribute;
  if (!catalog.catalog.entities[attributeNameOf(entity, keyField).entity]?.attributes[keyFieldName]) {
    throw invalidRequest(`Atribut kunci lookup ${keyField} tidak ada di katalog`);
  }

  const attrs: RedisAttributeRef[] = [];
  for (const rawAttribute of lookup.attrs) {
    const global = normalizeGlobal(entity, rawAttribute);
    const { entity: owner, attribute } = splitAttribute(global);
    const definition = catalog.catalog.entities[owner]?.attributes[attribute];
    if (!definition) throw invalidRequest(`Atribut ${global} tidak ada di katalog`);
    const ref = definition.sources.find((source): source is RedisSourceRef => source.source === "redis");
    if (!ref) throw unprocessable(`Atribut ${global} tidak bersumber Redis`);
    attrs.push({
      attr: global,
      attribute,
      field: ref.field ?? attribute,
      keyPattern: ref.keyPattern,
      type: definition.type,
      kind: ref.kind,
      bindKey: `${owner}.${definition.bindKey ?? attribute}`,
    });
  }
  if (attrs.length === 0) throw unprocessable(`Lookup Redis "${plan.id}" tidak meminta atribut apa pun`);

  const keyPattern = attrs[0]!.keyPattern;
  for (const attr of attrs) {
    if (attr.keyPattern !== keyPattern) {
      throw unprocessable(
        `Lookup Redis "${plan.id}" mencampur beberapa pola kunci (${attr.keyPattern} vs ${keyPattern})`,
      );
    }
  }

  const entries: { key: string; value: JsonValue }[] = [];
  const seen = new Set<string>();
  for (const rawKey of lookup.keys) {
    if (rawKey === null || rawKey === undefined) continue;
    const key = renderRedisKey(keyPattern, rawKey);
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ key, value: rawKey });
  }

  return {
    keyPattern,
    keyField,
    fields: attrs.map((attr) => ({ attr: attr.attr, field: attr.field })),
    keys: entries.map((entry) => entry.key),
    attrs,
    entries,
  };
}

/** Rencana bind lookup Redis untuk SourceExecution (dipakai unit test). */
export function buildRedisLookup(plan: SourceExecution, catalog: CatalogLoader): RedisLookupBuild {
  const build = buildRedisLookupInternal(plan, catalog);
  return { keyPattern: build.keyPattern, keyField: build.keyField, fields: build.fields, keys: build.keys };
}

/** Cast nilai hash Redis (string) ke tipe kanonik katalog; null tetap null. */
export function castRedisValue(raw: string | null | undefined, type: DataType): JsonValue {
  if (raw === null || raw === undefined) return null;
  return canonicalizeValue(raw, type);
}

/**
 * Susun satu baris hasil dari hasil `HMGET` (array sejajar `fields`).
 * Mengembalikan `null` bila kunci tidak ditemukan (semua field null).
 */
export function hashValuesToRow(
  build: RedisLookupBuild,
  keyValue: JsonValue,
  hashValues: (string | null)[] | null | undefined,
  catalog: CatalogLoader,
): RowRecord | null {
  const values = hashValues ?? [];
  if (values.every((value) => value === null || value === undefined)) return null;
  const row: RowRecord = {
    [build.keyField]: canonicalizeValue(keyValue, catalog.typeOf(build.keyField)),
  };
  build.fields.forEach((field, index) => {
    row[field.attr] = castRedisValue(values[index] ?? null, catalog.typeOf(field.attr));
  });
  return row;
}

// ------------------------------------------------------------- error & deadline

function remainingBudgetMs(ctx: ExecContext | null): number {
  const raw: unknown = ctx?.deadlineMs;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0; // 0 = tanpa batas
  return raw > 1e12 ? Math.max(0, raw - Date.now()) : raw;
}

async function withDeadline<T>(work: Promise<T>, ctx: ExecContext | null, label: string): Promise<T> {
  const budget = remainingBudgetMs(ctx);
  if (budget === 0) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(unavailable(`${label}: melewati batas waktu ${budget}ms`)), budget);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function asDvError(err: unknown, label: string): DvError {
  if (err instanceof DvError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/timed?\s*out|timeout|deadline/i.test(message)) return unavailable(`${label}: timeout (${message})`);
  return unavailable(`${label}: ${message}`);
}

// ---------------------------------------------------------------- wrapper factory

export function createRedisWrapper(
  config: AppConfig,
  catalog: CatalogLoader,
  metrics: {
    recordSource(source: "redis", rows: number, bytes: number, latencyMs: number): void;
    recordRedisLookup(keys: number, hits: number, latencyMs: number): void;
  },
): Wrapper {
  const endpoint = config.endpoints.redis;
  const capabilities = catalog.catalog.capabilities.redis ?? DEFAULT_REDIS_CAPABILITIES;
  const databaseIndex = Number.parseInt(endpoint.database, 10);
  const redisDatabase = Number.isFinite(databaseIndex) && databaseIndex >= 0 ? databaseIndex : 0;

  let clientPromise: Promise<Redis> | null = null;

  function getClient(): Promise<Redis> {
    if (!clientPromise) {
      const client = new Redis({
        host: endpoint.host,
        port: endpoint.port,
        db: redisDatabase,
        password: config.redisPassword === "" ? undefined : config.redisPassword,
        lazyConnect: true,
        maxRetriesPerRequest: 2,
        connectTimeout: 3_000,
        enableOfflineQueue: false,
        retryStrategy: (times: number) => (times > 4 ? null : Math.min(200 * times, 1_000)),
      });
      client.on("error", () => undefined); // cegah crash event 'error' tanpa listener
      clientPromise = client
        .connect()
        .then(() => client)
        .catch(async (error: unknown) => {
          clientPromise = null;
          client.disconnect();
          throw asDvError(error, "Koneksi Redis gagal");
        });
    }
    return clientPromise;
  }

  /** Ambil nilai kunci entitas dari RowRecord (menerima nama global maupun pendek). */
  function resolveKeyValue(attrs: RedisAttributeRef[], ...records: (RowRecord | undefined)[]): JsonValue | undefined {
    const bindKey = attrs[0]?.bindKey;
    if (!bindKey) return undefined;
    const { attribute } = attributeNameOf("", bindKey);
    const candidates = [bindKey, attribute];
    for (const record of records) {
      if (!record) continue;
      for (const candidate of candidates) {
        if (Object.prototype.hasOwnProperty.call(record, candidate)) {
          return record[candidate] as JsonValue;
        }
      }
    }
    return undefined;
  }

  /** Hash Redis mentah → baris ber-key atribut global. */
  function hashRecordToRow(
    attrs: RedisAttributeRef[],
    keyValue: JsonValue,
    hash: Record<string, string>,
  ): RowRecord {
    const row: RowRecord = {
      [attrs[0]!.bindKey]: canonicalizeValue(keyValue, catalog.typeOf(attrs[0]!.bindKey)),
    };
    for (const attr of attrs) {
      if (Object.prototype.hasOwnProperty.call(hash, attr.field)) {
        row[attr.attr] = castRedisValue(hash[attr.field], attr.type);
      }
    }
    return row;
  }

  async function runLookup(plan: SourceExecution, ctx: ExecContext): Promise<SourceResult> {
    const build = buildRedisLookupInternal(plan, catalog);
    const startedAt = performance.now();
    const rows: RowRecord[] = [];
    if (build.entries.length > 0) {
      try {
        const client = await getClient();
        const pipeline = client.pipeline();
        const requestFields = build.fields.map((field) => field.field);
        for (const entry of build.entries) pipeline.hmget(entry.key, ...requestFields);
        const replies = await withDeadline(pipeline.exec(), ctx, `redis.execute[${plan.id}]`);
        for (let index = 0; index < build.entries.length; index += 1) {
          const reply = replies?.[index];
          if (!reply) continue;
          const [error, hashValues] = reply;
          if (error) throw asDvError(error, `redis.execute[${plan.id}]`);
          const entry = build.entries[index]!;
          const row = hashValuesToRow(build, entry.value, hashValues as (string | null)[] | null, catalog);
          if (row) rows.push(row);
        }
      } catch (error) {
        throw asDvError(error, `redis.execute[${plan.id}]`);
      }
    }
    const latencyMs = performance.now() - startedAt;
    const bytesReturned = rows.reduce((sum, row) => sum + rowBytes(row), 0);
    metrics.recordRedisLookup(build.entries.length, rows.length, latencyMs);
    metrics.recordSource("redis", rows.length, bytesReturned, latencyMs);
    return {
      id: plan.id,
      source: "redis",
      rows,
      stats: {
        source: "redis",
        rowsReturned: rows.length,
        bytesReturned,
        rowsScanned: build.entries.length,
        latencyMs,
        native: JSON.stringify({
          keyPattern: build.keyPattern,
          keys: build.entries.length,
          hmget: build.fields.map((field) => field.field),
        }),
      },
    };
  }

  const wrapper: Wrapper = {
    kind: "redis",
    capabilities,

    async execute(plan: SourceExecution, ctx: ExecContext): Promise<SourceResult> {
      if (plan.kind !== "lookup") {
        throw unprocessable(
          `Redis hanya mendukung bind lookup (kind=lookup); kind="${plan.kind}" tidak didukung`,
        );
      }
      return runLookup(plan, ctx);
    },

    async executeNative(step: NativeStep, ctx: ExecContext): Promise<SourceResult> {
      if (step.kind !== "redis") {
        throw unprocessable(`Langkah native ${step.kind} tidak didukung wrapper Redis`);
      }
      const attrs = step.attrs ?? [];
      if (attrs.length === 0) throw invalidRequest("Langkah native Redis wajib memuat attrs");
      let entity = step.entity ?? "";
      if (!entity) {
        const dotted = attrs.find((attr) => attr.includes("."));
        if (!dotted) throw invalidRequest("Langkah native Redis butuh entity atau attrs global (entity.attribute)");
        entity = splitAttribute(dotted).entity;
      }
      const redisAttrs = redisAttributesOf(catalog, entity);
      const keyField = redisAttrs[0]?.bindKey ?? catalog.entityKey(entity)[0] ?? "";
      const plan: SourceExecution = {
        id: `native-redis-${entity}`,
        source: "redis",
        entity,
        kind: "lookup",
        select: [],
        filters: [],
        joins: [],
        aggregate: [],
        groupBy: [],
        orderBy: [],
        lookup: { entity, keyField, keys: step.keys ?? [], attrs },
      };
      return runLookup(plan, ctx);
    },

    async write(step: WriteStep, ctx: ExecContext): Promise<WriteResult> {
      const startedAt = performance.now();
      const entity = step.entity;
      const attrs = redisAttributesOf(catalog, entity);
      if (attrs.length === 0) throw unprocessable(`Entitas "${entity}" tidak punya atribut Redis`);
      const keyValue = resolveKeyValue(attrs, step.key, step.values);
      if (keyValue === undefined) throw invalidRequest(`Langkah ${step.op} ${entity} butuh nilai kunci Redis`);
      const key = renderRedisKey(attrs[0]!.keyPattern, keyValue);
      try {
        const client = await getClient();
        let before: RowRecord[] = [];
        let rowsAffected = 0;
        if (step.op === "delete") {
          const existing = await withDeadline(client.hgetall(key), ctx, "redis.delete");
          if (existing && Object.keys(existing).length > 0) before = [hashRecordToRow(attrs, keyValue, existing)];
          rowsAffected = await withDeadline(client.del(key), ctx, "redis.delete");
        } else {
          const fields: Record<string, string> = {};
          for (const [name, rawValue] of Object.entries(step.values ?? {})) {
            const global = normalizeGlobal(entity, name);
            const attr = attrs.find((candidate) => candidate.attr === global);
            if (!attr) continue;
            const encoded = redisStringOf(rawValue);
            if (encoded !== null) fields[attr.field] = encoded;
          }
          if (Object.keys(fields).length === 0) {
            throw unprocessable(`Langkah ${step.op} ${entity} tidak memuat atribut Redis`);
          }
          if (step.op === "update") {
            const existing = await withDeadline(client.hgetall(key), ctx, "redis.update");
            if (existing && Object.keys(existing).length > 0) before = [hashRecordToRow(attrs, keyValue, existing)];
          }
          rowsAffected = await withDeadline(client.hset(key, fields), ctx, "redis.update");
        }
        const latencyMs = performance.now() - startedAt;
        metrics.recordSource("redis", rowsAffected, 0, latencyMs);
        return {
          stepId: step.stepId,
          source: "redis",
          entity,
          op: step.op,
          rowsAffected,
          before,
          latencyMs,
          native: `${step.op} ${key}`,
        };
      } catch (error) {
        throw asDvError(error, `redis.write[${step.op} ${entity}]`);
      }
    },

    async compensate(comp: Compensation, ctx: ExecContext): Promise<void> {
      const entity = comp.entity;
      const attrs = redisAttributesOf(catalog, entity);
      if (attrs.length === 0) throw unprocessable(`Entitas "${entity}" tidak punya atribut Redis`);
      const beforeRecord = comp.type === "restore" ? comp.before : undefined;
      const keyValue = resolveKeyValue(attrs, comp.key, beforeRecord);
      if (keyValue === undefined) throw invalidRequest(`Kompensasi ${comp.type} ${entity} butuh nilai kunci Redis`);
      const key = renderRedisKey(attrs[0]!.keyPattern, keyValue);
      try {
        const client = await getClient();
        if (comp.type === "delete") {
          await withDeadline(client.del(key), ctx, "redis.compensate.delete");
          return;
        }
        const fields: Record<string, string> = {};
        for (const attr of attrs) {
          if (!beforeRecord || !Object.prototype.hasOwnProperty.call(beforeRecord, attr.attr)) continue;
          const encoded = redisStringOf(beforeRecord[attr.attr]);
          if (encoded !== null) fields[attr.field] = encoded;
        }
        if (Object.keys(fields).length === 0) return;
        await withDeadline(client.hset(key, fields), ctx, "redis.compensate.restore");
      } catch (error) {
        throw asDvError(error, `redis.compensate[${comp.type} ${entity}]`);
      }
    },

    async probe(
      entity: string,
      key: RowRecord,
    ): Promise<{ source: "redis"; found: number; rows: RowRecord[]; latencyMs: number }> {
      const startedAt = performance.now();
      const attrs = redisAttributesOf(catalog, entity);
      if (attrs.length === 0) return { source: "redis", found: 0, rows: [], latencyMs: performance.now() - startedAt };
      const keyValue = resolveKeyValue(attrs, key);
      if (keyValue === undefined) {
        return { source: "redis", found: 0, rows: [], latencyMs: performance.now() - startedAt };
      }
      const redisKey = renderRedisKey(attrs[0]!.keyPattern, keyValue);
      try {
        const client = await getClient();
        const hash = await withDeadline(client.hgetall(redisKey), null, "redis.probe");
        const found = hash && Object.keys(hash).length > 0 ? 1 : 0;
        const rows = found ? [hashRecordToRow(attrs, keyValue, hash)] : [];
        return { source: "redis", found, rows, latencyMs: performance.now() - startedAt };
      } catch {
        return { source: "redis", found: 0, rows: [], latencyMs: performance.now() - startedAt };
      }
    },

    async health(): Promise<WrapperHealth> {
      const startedAt = performance.now();
      try {
        const client = await getClient();
        const pong = await client.ping();
        return { ok: pong === "PONG", latencyMs: performance.now() - startedAt };
      } catch (error) {
        return {
          ok: false,
          latencyMs: performance.now() - startedAt,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async close(): Promise<void> {
      const pending = clientPromise;
      clientPromise = null;
      if (!pending) return;
      try {
        const client = await pending;
        await client.quit();
      } catch {
        // klien yang gagal tersambung tidak perlu di-quit
      }
    },
  };

  return wrapper;
}
