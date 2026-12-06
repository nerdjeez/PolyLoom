// =============================================================================
// dv-middleware — Dekomposer kueri terunifikasi -> rencana federasi per sumber
//
// Algoritma (TAHAP_B_WAVE12_CONTRACT §4.6 / docs/P1_CONTRACT.md §5):
//   1. Kumpulkan entitas (from + join[]) dan pair join ternormalisasi.
//   2. requiredAttrs per entitas = select + where + join keys + groupBy +
//      aggregate[].field + orderBy (kecuali alias agregat).
//   3. Tiap atribut non-Redis dimiliki SUMBER PERTAMA pada katalog; atribut
//      Redis menjadi `redisLookups` (keyField = atribut bindKey global).
//   4. Scan per (entitas, sumber): select = atribut milik sumber + seluruh
//      entity key yang tersedia di sumber itu (dibutuhkan merge antar-scan).
//   5. Pushdown predikat hanya untuk strategi `proposed`/`nested_loop`;
//      `no_pushdown` menaruh semua predikat di `postFilters`.
//   6. orderBy/limit didorong ke scan HANYA untuk kueri single-entity,
//      tanpa join, tanpa agregasi, dengan pushdown aktif (mis. Q1).
//   7. Join lintas entitas tetap di mediator (`joins`, left = hasil kiri).
// =============================================================================

import type { CatalogLoader, SourceExecution } from "../contracts/modules.ts";
import { invalidRequest } from "../contracts/modules.ts";
import type {
  DataType, JoinType, Predicate, PushdownSummary, SourceKind, Strategy,
  UnifiedAggregate, UnifiedOrderBy, UnifiedQuery,
} from "../contracts/types.ts";
import { deriveFieldTypes, parseJoinOn, toPredicates } from "./validator.ts";
import {
  predicateEntity, predicateFields, resolvePredicateTarget, splitPredicates,
  type EntityId,
} from "./pushdown.ts";

export type { EntityId };

// --------------------------------------------------------------- tipe publik

export interface RedisLookupPlan {
  entity: EntityId;
  /** Atribut global yang nilainya menjadi slot kunci (mis. `customer.customer_id`). */
  keyField: string;
  /** Atribut global Redis yang diambil (mis. `customer.tier`). */
  attrs: string[];
}

export interface EntityPlan {
  id: EntityId;
  /** Entity key dari katalog sebagai atribut global. */
  key: string[];
  scans: SourceExecution[];
  redisLookups: RedisLookupPlan[];
  /** Seluruh atribut global yang dibutuhkan entitas ini. */
  requiredAttrs: string[];
}

export interface JoinStep {
  left: EntityId | "result";
  right: EntityId;
  on: { left: string; right: string }[];
  type: JoinType;
}

export interface DecomposedPlan {
  strategy: Strategy;
  mode: "federated";
  entities: EntityPlan[];
  joins: JoinStep[];
  postFilters: Predicate[];
  aggregate?: { groupBy: string[]; aggs: UnifiedAggregate[] };
  orderBy: UnifiedOrderBy[];
  limit?: number;
  offset?: number;
  select: string[];
  fieldTypes: Record<string, DataType>;
  pushdown: PushdownSummary;
}

export interface DecomposeQueryArgs {
  query: UnifiedQuery;
  strategy: Strategy;
  catalog: CatalogLoader;
  fieldTypes?: Record<string, DataType>;
  maxLimit: number;
}

// ------------------------------------------------------------------ helpers

interface ParsedJoin {
  entity: EntityId;
  /** Atribut sisi baris kiri (entitas yang sudah tersedia). */
  onLeft: string;
  /** Atribut sisi entitas yang baru di-join. */
  onRight: string;
  type: JoinType;
}

function pushdownEnabledFor(strategy: Strategy): boolean {
  return strategy === "proposed" || strategy === "nested_loop";
}

function attributeEntity(catalog: CatalogLoader, field: string): EntityId {
  return catalog.entityOf(field);
}

/** Atribut Redis + bindKey global, atau null bila atribut bukan Redis. */
function redisBindOf(
  catalog: CatalogLoader,
  attribute: string,
): { bindKey: string; attrs: string[] } | null {
  const entity = attributeEntity(catalog, attribute);
  const definition = catalog.catalog.entities[entity]?.attributes;
  const name = attribute.slice(attribute.indexOf(".") + 1);
  const def = definition?.[name];
  if (!def) return null;
  if (!def.sources.some((source) => source.source === "redis")) return null;
  if (!def.bindKey) return null;
  return { bindKey: `${entity}.${def.bindKey}`, attrs: [attribute] };
}

function nonRedisSources(catalog: CatalogLoader, attribute: string): SourceKind[] {
  return catalog.sourcesOf(attribute).filter((source) => source !== "redis");
}

// --------------------------------------------------------------- dekomposisi

export function decomposeQuery(args: DecomposeQueryArgs): DecomposedPlan {
  const { query, strategy, catalog, maxLimit } = args;
  const pushdownEnabled = pushdownEnabledFor(strategy);

  const select: string[] = [...(query.select ?? [])];
  const orderBy: UnifiedOrderBy[] = (query.orderBy ?? []).map((order) => ({
    field: order.field,
    direction: order.direction,
  }));
  const aggregates: UnifiedAggregate[] = (query.aggregate ?? []).map((aggregate) => ({
    fn: aggregate.fn,
    ...(aggregate.field !== undefined ? { field: aggregate.field } : {}),
    as: aggregate.as,
  }));
  const groupBy: string[] = [...(query.groupBy ?? [])];
  const aggregateAliases = new Set(aggregates.map((aggregate) => aggregate.as));
  const predicates = toPredicates(query.where);

  // ---- 1. entitas + pair join ternormalisasi (urut from -> join[])
  const fromEntity = query.from;
  if (typeof fromEntity !== "string" || fromEntity.length === 0) {
    throw invalidRequest("UnifiedQuery.from wajib string tidak kosong");
  }
  const entityNames: EntityId[] = [fromEntity];
  const known = new Set<EntityId>([fromEntity]);
  const parsedJoins: ParsedJoin[] = [];

  for (const join of query.join ?? []) {
    const joinEntity = join.entity;
    if (known.has(joinEntity)) throw invalidRequest(`Entitas join ganda: "${joinEntity}"`);
    const pair = parseJoinOn(join.on);
    const leftEntity = attributeEntity(catalog, pair.left);
    const rightEntity = attributeEntity(catalog, pair.right);
    let onLeft: string;
    let onRight: string;
    let existingEntity: EntityId;
    if (rightEntity === joinEntity) {
      onLeft = pair.left;
      onRight = pair.right;
      existingEntity = leftEntity;
    } else if (leftEntity === joinEntity) {
      onLeft = pair.right;
      onRight = pair.left;
      existingEntity = rightEntity;
    } else {
      throw invalidRequest(`Join pada "${join.on}" tidak merujuk entitas "${joinEntity}"`);
    }
    if (!known.has(existingEntity)) {
      throw invalidRequest(`Join pada "${join.on}" merujuk entitas "${existingEntity}" yang belum tersedia`);
    }
    known.add(joinEntity);
    entityNames.push(joinEntity);
    parsedJoins.push({ entity: joinEntity, onLeft, onRight, type: join.type ?? "inner" });
  }

  // ---- 2. requiredAttrs per entitas (urutan deterministik)
  const requiredByEntity = new Map<EntityId, string[]>();
  const addRequired = (attribute: string): void => {
    const entity = attributeEntity(catalog, attribute);
    if (!known.has(entity)) {
      throw invalidRequest(`Atribut "${attribute}" bukan milik entitas pada kueri`);
    }
    const list = requiredByEntity.get(entity);
    if (!list) {
      requiredByEntity.set(entity, [attribute]);
      return;
    }
    if (!list.includes(attribute)) list.push(attribute);
  };

  for (const attribute of select) {
    if (aggregateAliases.has(attribute)) continue;
    addRequired(attribute);
  }
  for (const predicate of predicates) {
    for (const field of predicateFields(predicate)) addRequired(field);
  }
  for (const join of parsedJoins) {
    addRequired(join.onLeft);
    addRequired(join.onRight);
  }
  for (const attribute of groupBy) addRequired(attribute);
  for (const aggregate of aggregates) {
    if (aggregate.field !== undefined) addRequired(aggregate.field);
  }
  for (const order of orderBy) {
    if (aggregateAliases.has(order.field)) continue;
    addRequired(order.field);
  }

  // ---- 3/4. scan per sumber + redis lookup per entitas
  const entityPlans: EntityPlan[] = [];
  const entityScanSources: Record<EntityId, SourceKind[]> = {};

  for (const entity of entityNames) {
    const entityAttrs = [...(requiredByEntity.get(entity) ?? [])];
    const keyAttrs = catalog.entityKey(entity);

    // 3a. Redis: kelompokkan per bindKey (keyField) & lengkapi bindKey ke required.
    const redisLookups: RedisLookupPlan[] = [];
    for (const attribute of [...entityAttrs]) {
      const bind = redisBindOf(catalog, attribute);
      if (!bind) continue;
      if (attributeEntity(catalog, bind.bindKey) !== entity) {
        throw invalidRequest(`Redis atribut "${attribute}" memiliki bindKey lintas entitas: "${bind.bindKey}"`);
      }
      let lookup = redisLookups.find((candidate) => candidate.keyField === bind.bindKey);
      if (!lookup) {
        lookup = { entity, keyField: bind.bindKey, attrs: [] };
        redisLookups.push(lookup);
      }
      if (!lookup.attrs.includes(attribute)) lookup.attrs.push(attribute);
      if (!entityAttrs.includes(bind.bindKey)) entityAttrs.push(bind.bindKey);
    }

    // 3b. Atribut non-Redis -> source pertama (urutan katalog).
    const sourceOrder: SourceKind[] = [];
    const attributesBySource = new Map<SourceKind, string[]>();
    for (const attribute of entityAttrs) {
      if (redisBindOf(catalog, attribute)) continue;
      const sources = nonRedisSources(catalog, attribute);
      const first = sources[0];
      if (!first) throw invalidRequest(`Atribut "${attribute}" tidak memiliki sumber yang dapat dipindai`);
      let list = attributesBySource.get(first);
      if (!list) {
        list = [];
        attributesBySource.set(first, list);
        sourceOrder.push(first);
      }
      if (!list.includes(attribute)) list.push(attribute);
    }
    if (sourceOrder.length === 0) {
      throw invalidRequest(`Entitas "${entity}" tidak memiliki sumber scan untuk atribut yang diminta`);
    }

    // 4. SourceExecution: proyeksi + entity key yang tersedia di sumber tsb.
    const scans: SourceExecution[] = [];
    for (const source of sourceOrder) {
      const projected = [...(attributesBySource.get(source) ?? [])];
      for (const keyAttr of keyAttrs) {
        if (projected.includes(keyAttr)) continue;
        if (catalog.sourcesOf(keyAttr).includes(source)) projected.push(keyAttr);
      }
      scans.push({
        id: `src:${source}:${entity}:${scans.length}`,
        source,
        entity,
        kind: "scan",
        select: projected,
        filters: [],
        joins: [],
        aggregate: [],
        groupBy: [],
        orderBy: [],
      });
    }

    entityScanSources[entity] = [...sourceOrder];
    entityPlans.push({
      id: entity,
      key: [...keyAttrs],
      scans,
      redisLookups,
      requiredAttrs: [...entityAttrs],
    });
  }

  // ---- 5. pushdown predikat (hanya proposed / nested_loop)
  const split = pushdownEnabled
    ? splitPredicates(predicates, entityScanSources, catalog)
    : { pushed: [] as Predicate[], post: predicates };
  const pushed = split.pushed;
  const targetOf = new Map<Predicate, { entity: EntityId; source: SourceKind }>();
  for (const predicate of pushed) {
    const entity = predicateEntity(predicate, catalog);
    const sources = entity === null ? [] : (entityScanSources[entity] ?? []);
    const source = entity === null ? null : resolvePredicateTarget(predicate, entity, sources, catalog);
    if (entity !== null && source !== null) targetOf.set(predicate, { entity, source });
  }
  if (pushdownEnabled) {
    for (const entityPlan of entityPlans) {
      for (const scan of entityPlan.scans) {
        scan.filters = pushed.filter((predicate) => {
          const target = targetOf.get(predicate);
          return target !== undefined && target.entity === scan.entity && target.source === scan.source;
        });
      }
    }
  }

  // ---- 6. orderBy/limit pushdown (single-entity, tanpa join/agregasi)
  const hasJoins = parsedJoins.length > 0;
  const hasAggregate = aggregates.length > 0;
  let limitsPushed = 0;
  if (pushdownEnabled && entityPlans.length === 1 && !hasJoins && !hasAggregate && orderBy.length > 0) {
    const entityPlan = entityPlans[0]!;
    if (entityPlan.scans.length === 1) {
      const scan = entityPlan.scans[0]!;
      const allOrderableOnScan = orderBy.every((order) => {
        if (aggregateAliases.has(order.field)) return false;
        if (attributeEntity(catalog, order.field) !== scan.entity) return false;
        return catalog.sourcesOf(order.field).includes(scan.source);
      });
      if (allOrderableOnScan) {
        scan.orderBy = orderBy.map((order) => ({ field: order.field, direction: order.direction }));
        if (query.offset !== undefined) scan.offset = query.offset;
        if (query.limit !== undefined && query.limit <= maxLimit) {
          scan.limit = query.limit;
          limitsPushed = 1;
        }
      }
    }
  }

  // ---- 7. joins lintas entitas (kiri = entitas pertama / "result")
  const joins: JoinStep[] = parsedJoins.map((join, index) => ({
    left: index === 0 ? fromEntity : "result",
    right: join.entity,
    on: [{ left: join.onLeft, right: join.onRight }],
    type: join.type,
  }));

  // ---- 8. ringkasan pushdown
  const projections = entityPlans.reduce(
    (total, entityPlan) => total + entityPlan.scans.filter((scan) => scan.select.length > 0).length,
    0,
  );
  const redisLookupCount = entityPlans.reduce((total, entityPlan) => total + entityPlan.redisLookups.length, 0);
  const pushdown: PushdownSummary = {
    predicates: pushed.length,
    projections,
    limits: limitsPushed,
    sameSourceJoins: 0,
    redisLookups: redisLookupCount,
  };

  // ---- 9. fieldTypes (argumen dari scenario.expected.fields urutan dipertahankan)
  const providedFieldTypes = args.fieldTypes;
  const fieldTypes: Record<string, DataType> = providedFieldTypes
    ? { ...providedFieldTypes }
    : deriveFieldTypes(query, catalog);

  return {
    strategy,
    mode: "federated",
    entities: entityPlans,
    joins,
    postFilters: split.post,
    ...(hasAggregate ? { aggregate: { groupBy, aggs: aggregates } } : {}),
    orderBy,
    ...(query.limit !== undefined ? { limit: query.limit } : {}),
    ...(query.offset !== undefined ? { offset: query.offset } : {}),
    select,
    fieldTypes,
    pushdown,
  };
}
