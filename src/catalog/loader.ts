// =============================================================================
// dv-middleware — Loader & validator katalog GAV berversi (JSON)
// Katalog divalidasi saat mediator dimuat; inkonsistensi = proses gagal cepat
// (fail-fast) agar evolusi skema hanya lewat migrasi konfigurasi (Bab 3 §3.3).
// =============================================================================

import { readFileSync } from "node:fs";
import type { CatalogLoader } from "../contracts/modules.ts";
import { DvError } from "../contracts/modules.ts";
import type {
  Catalog, CatalogAttribute, CatalogEntity, DataType, SourceKind,
} from "../contracts/types.ts";
import { PREDICATE_OPS, SOURCE_KINDS, AGGREGATE_FNS } from "../contracts/types.ts";

const DATA_TYPES: readonly DataType[] = [
  "int", "bigint", "decimal", "string", "date", "timestamp", "boolean", "json",
];

export function splitAttribute(field: string): { entity: string; attribute: string } {
  const idx = field.indexOf(".");
  if (idx <= 0 || idx === field.length - 1) {
    throw new DvError("INVALID_REQUEST", `Atribut global tidak valid: "${field}" (harus entity.attribute)`, 400);
  }
  return { entity: field.slice(0, idx), attribute: field.slice(idx + 1) };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`[catalog] ${message}`);
}

function validateAttribute(entity: string, name: string, raw: unknown): CatalogAttribute {
  assert(isObject(raw), `atribut ${entity}.${name} harus object`);
  const a = raw as Record<string, unknown>;
  assert(typeof a.type === "string" && DATA_TYPES.includes(a.type as DataType), `tipe ${entity}.${name} tidak valid: ${String(a.type)}`);
  assert(Array.isArray(a.sources) && a.sources.length > 0, `sources ${entity}.${name} kosong`);
  const sources = (a.sources as unknown[]).map((s, i) => {
    assert(isObject(s), `source[${i}] ${entity}.${name} harus object`);
    const src = s as Record<string, unknown>;
    const kind = src.source;
    assert(typeof kind === "string" && SOURCE_KINDS.includes(kind as SourceKind), `source kind ${entity}.${name}[${i}] tidak valid`);
    if (kind === "postgres" || kind === "mysql") {
      assert(typeof src.table === "string" && typeof src.column === "string", `ref SQL ${entity}.${name} butuh table+column`);
    } else if (kind === "mongodb") {
      assert(typeof src.database === "string" && typeof src.collection === "string" && typeof src.path === "string",
        `ref Mongo ${entity}.${name} butuh database+collection+path`);
    } else {
      assert(typeof src.keyPattern === "string" && src.keyPattern.length > 0, `ref Redis ${entity}.${name} butuh keyPattern`);
      assert(src.kind === "hash" || src.kind === "string" || src.kind === "json", `ref Redis ${entity}.${name} kind tidak valid`);
      if (src.kind !== "string") assert(typeof src.field === "string", `ref Redis ${entity}.${name} butuh field`);
    }
    return src;
  });
  const redisSource = sources.find((s) => s.source === "redis");
  const bindKey = a.bindKey;
  if (redisSource) {
    assert(typeof bindKey === "string" && bindKey.length > 0, `atribut Redis ${entity}.${name} wajib bindKey`);
  }
  return {
    type: a.type as DataType,
    sources: sources as unknown as CatalogAttribute["sources"],
    description: typeof a.description === "string" ? a.description : undefined,
    nullable: a.nullable === true,
    role: typeof a.role === "string" ? (a.role as CatalogAttribute["role"]) : undefined,
    bindKey: typeof bindKey === "string" ? bindKey : undefined,
  };
}

function validateEntity(name: string, raw: unknown): CatalogEntity {
  assert(isObject(raw), `entity ${name} harus object`);
  const e = raw as Record<string, unknown>;
  assert(Array.isArray(e.key) && e.key.length > 0, `entity ${name} butuh key[]`);
  assert(isObject(e.attributes) && Object.keys(e.attributes as object).length > 0, `entity ${name} butuh attributes`);
  const attributes: Record<string, CatalogAttribute> = {};
  for (const [attrName, attrRaw] of Object.entries(e.attributes as Record<string, unknown>)) {
    attributes[attrName] = validateAttribute(name, attrName, attrRaw);
  }
  for (const k of e.key as string[]) {
    assert(attributes[k], `key ${name}.${k} tidak ada di attributes`);
  }
  for (const [attrName, attr] of Object.entries(attributes)) {
    if (attr.bindKey) {
      assert(attributes[attr.bindKey], `${name}.${attrName}.bindKey "${attr.bindKey}" tidak ada di entity`);
    }
  }
  return {
    key: e.key as string[],
    description: typeof e.description === "string" ? e.description : undefined,
    attributes,
  };
}

export function loadCatalogFromFile(path: string): Catalog {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (err) {
    throw new Error(`[catalog] gagal membaca ${path}: ${(err as Error).message}`);
  }
  return validateCatalog(raw);
}

export function validateCatalog(raw: unknown): Catalog {
  assert(isObject(raw), "katalog harus object JSON");
  const c = raw as Record<string, unknown>;
  assert(typeof c.catalogVersion === "string", "catalogVersion wajib");
  assert(typeof c.gavVersion === "string", "gavVersion wajib");
  assert(isObject(c.physical), "physical wajib");
  for (const src of SOURCE_KINDS) {
    const p = (c.physical as Record<string, unknown>)[src];
    assert(isObject(p) && typeof (p as Record<string, unknown>).database === "string", `physical.${src}.database wajib`);
  }
  assert(isObject(c.entities), "entities wajib");
  const entities: Record<string, CatalogEntity> = {};
  for (const [name, entityRaw] of Object.entries(c.entities as Record<string, unknown>)) {
    entities[name] = validateEntity(name, entityRaw);
  }
  assert(Object.keys(entities).length > 0, "entities kosong");
  assert(Array.isArray(c.relationships), "relationships wajib array");
  const relationships = (c.relationships as unknown[]).map((r, i) => {
    assert(isObject(r), `relationship[${i}] object`);
    const rel = r as Record<string, unknown>;
    assert(typeof rel.from === "string" && typeof rel.to === "string", `relationship[${i}] butuh from/to`);
    assert(rel.type === "many-to-one" || rel.type === "one-to-many" || rel.type === "one-to-one", `relationship[${i}].type`);
    const from = splitAttribute(rel.from as string);
    const to = splitAttribute(rel.to as string);
    assert(entities[from.entity]?.attributes[from.attribute], `relationship.from ${String(rel.from)} tidak valid`);
    assert(entities[to.entity]?.attributes[to.attribute], `relationship.to ${String(rel.to)} tidak valid`);
    return { from: rel.from as string, to: rel.to as string, type: rel.type as "many-to-one" | "one-to-many" | "one-to-one" };
  });
  assert(isObject(c.capabilities), "capabilities wajib");
  const capabilities = {} as Catalog["capabilities"];
  for (const src of SOURCE_KINDS) {
    const capRaw = (c.capabilities as Record<string, unknown>)[src];
    assert(isObject(capRaw), `capabilities.${src} wajib`);
    const cap = capRaw as Record<string, unknown>;
    assert(cap.kind === src, `capabilities.${src}.kind harus "${src}"`);
    for (const flag of ["canScan", "canFilter", "canProject", "canSort", "canLimit", "canSameSourceJoin", "canReturning", "canBatchLookup"]) {
      assert(typeof cap[flag] === "boolean", `capabilities.${src}.${flag} wajib boolean`);
    }
    assert(Array.isArray(cap.filterOperators) && (cap.filterOperators as string[]).every((op) => PREDICATE_OPS.includes(op as never)),
      `capabilities.${src}.filterOperators tidak valid`);
    assert(Array.isArray(cap.canAggregate) && (cap.canAggregate as string[]).every((fn) => AGGREGATE_FNS.includes(fn as never)),
      `capabilities.${src}.canAggregate tidak valid`);
    capabilities[src] = {
      kind: src,
      canScan: cap.canScan as boolean,
      canFilter: cap.canFilter as boolean,
      filterOperators: cap.filterOperators as never,
      canProject: cap.canProject as boolean,
      canSort: cap.canSort as boolean,
      canLimit: cap.canLimit as boolean,
      canAggregate: cap.canAggregate as never,
      canSameSourceJoin: cap.canSameSourceJoin as boolean,
      canReturning: cap.canReturning as boolean,
      canBatchLookup: cap.canBatchLookup as boolean,
      maxLimit: typeof cap.maxLimit === "number" ? cap.maxLimit : undefined,
    };
  }
  return {
    catalogVersion: c.catalogVersion,
    gavVersion: c.gavVersion,
    physical: c.physical as Catalog["physical"],
    entities,
    relationships,
    capabilities,
  };
}

export class GavCatalog implements CatalogLoader {
  readonly catalog: Catalog;

  constructor(catalog: Catalog) {
    this.catalog = catalog;
  }

  static fromFile(path: string): GavCatalog {
    return new GavCatalog(loadCatalogFromFile(path));
  }

  typeOf(attribute: string): DataType {
    const { entity, attribute: name } = splitAttribute(attribute);
    const attr = this.catalog.entities[entity]?.attributes[name];
    if (!attr) throw new DvError("INVALID_REQUEST", `Atribut ${attribute} tidak ada di katalog`, 400);
    return attr.type;
  }

  entityOf(attribute: string): string {
    const { entity, attribute: name } = splitAttribute(attribute);
    if (!this.catalog.entities[entity]?.attributes[name]) {
      throw new DvError("INVALID_REQUEST", `Atribut ${attribute} tidak ada di katalog`, 400);
    }
    return entity;
  }

  sourcesOf(attribute: string): SourceKind[] {
    const { entity, attribute: name } = splitAttribute(attribute);
    const attr = this.catalog.entities[entity]?.attributes[name];
    if (!attr) throw new DvError("INVALID_REQUEST", `Atribut ${attribute} tidak ada di katalog`, 400);
    return [...new Set(attr.sources.map((s) => s.source))];
  }

  attributeDef(attribute: string): CatalogAttribute {
    const { entity, attribute: name } = splitAttribute(attribute);
    const attr = this.catalog.entities[entity]?.attributes[name];
    if (!attr) throw new DvError("INVALID_REQUEST", `Atribut ${attribute} tidak ada di katalog`, 400);
    return attr;
  }

  entityKey(entity: string): string[] {
    const e = this.catalog.entities[entity];
    if (!e) throw new DvError("INVALID_REQUEST", `Entitas ${entity} tidak ada di katalog`, 400);
    return e.key.map((k) => `${entity}.${k}`);
  }

  redisBindOf(attribute: string): { bindKey: string; attrs: string[] } | null {
    const attr = this.attributeDef(attribute);
    const redis = attr.sources.find((s) => s.source === "redis");
    if (!redis) return null;
    const entity = this.entityOf(attribute);
    return { bindKey: `${entity}.${attr.bindKey}`, attrs: [attribute] };
  }

  /** Semua atribut (global) pada entity. */
  attributesOf(entity: string): string[] {
    const e = this.catalog.entities[entity];
    if (!e) throw new DvError("INVALID_REQUEST", `Entitas ${entity} tidak ada di katalog`, 400);
    return Object.keys(e.attributes).map((a) => `${entity}.${a}`);
  }

  /** Semua atribut global yang hanya disimpan di satu sumber tertentu. */
  attributesOnSource(entity: string, source: SourceKind): string[] {
    const e = this.catalog.entities[entity];
    if (!e) return [];
    return Object.entries(e.attributes)
      .filter(([, attr]) => attr.sources.some((s) => s.source === source))
      .map(([a]) => `${entity}.${a}`);
  }

  hasEntity(entity: string): boolean {
    return Boolean(this.catalog.entities[entity]);
  }
}
