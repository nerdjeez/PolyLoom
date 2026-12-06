// =============================================================================
// dv-middleware — Aturan pushdown predikat (pure, unit-testable)
//
// Dipakai `decomposer.ts` untuk memutuskan predikat mana yang aman didorong ke
// subkueri sumber. Aturan (docs/P1_CONTRACT.md §5):
//   - predikat didorong hanya bila SEMUA field-nya milik satu entitas yang sama;
//   - atribut field tsb harus benar-benar dimiliki sumber tujuan (katalog);
//   - predikat komposit (and/or/not) hanya didorong bila seluruh leaf-nya
//     dapat ditujukan ke entitas+sumber yang sama.
// Predikat yang tidak memenuhi aturan tetap dievaluasi mediator (postFilters).
// =============================================================================

import type { CatalogLoader } from "../contracts/modules.ts";
import type { Predicate, SourceKind } from "../contracts/types.ts";

export type EntityId = string;

/** Semua field global yang dirujuk predikat (rekursif untuk and/or/not). */
export function predicateFields(predicate: Predicate): string[] {
  switch (predicate.op) {
    case "and":
    case "or":
      return predicate.args.flatMap((arg) => predicateFields(arg));
    case "not":
      return predicateFields(predicate.arg);
    default:
      return [predicate.field];
  }
}

/** True bila predikat adalah leaf (operator perbandingan, bukan and/or/not). */
export function isLeafPredicate(predicate: Predicate): boolean {
  switch (predicate.op) {
    case "and":
    case "or":
    case "not":
      return false;
    default:
      return true;
  }
}

function entityOfField(catalog: CatalogLoader, field: string): EntityId | null {
  try {
    return catalog.entityOf(field);
  } catch {
    return null;
  }
}

function sourcesOfField(catalog: CatalogLoader, field: string): SourceKind[] {
  try {
    return catalog.sourcesOf(field);
  } catch {
    return [];
  }
}

/**
 * Entitas pemilik predikat: semua leaf harus merujuk atribut milik entitas yang
 * sama. Mengembalikan null bila atribut tidak dikenal atau lintas entitas.
 */
export function predicateEntity(predicate: Predicate, catalog: CatalogLoader): EntityId | null {
  const fields = predicateFields(predicate);
  if (fields.length === 0) return null;
  let entity: EntityId | null = null;
  for (const field of fields) {
    const current = entityOfField(catalog, field);
    if (current === null) return null;
    if (entity === null) entity = current;
    else if (entity !== current) return null;
  }
  return entity;
}

/**
 * Apakah `predicate` boleh didorong ke `source` untuk `entity`?
 * Syarat: seluruh field milik `entity` dan atribut field tersedia di `source`.
 */
export function canPushPredicate(
  predicate: Predicate,
  entity: EntityId,
  source: SourceKind,
  catalog: CatalogLoader,
): boolean {
  const owner = predicateEntity(predicate, catalog);
  if (owner === null || owner !== entity) return false;
  for (const field of predicateFields(predicate)) {
    if (!sourcesOfField(catalog, field).includes(source)) return false;
  }
  return true;
}

/**
 * Source pertama (sesuai urutan `sources` milik entitas) yang dapat menerima
 * seluruh leaf predikat, atau null bila tidak ada.
 */
export function resolvePredicateTarget(
  predicate: Predicate,
  entity: EntityId,
  sources: SourceKind[],
  catalog: CatalogLoader,
): SourceKind | null {
  for (const source of sources) {
    if (canPushPredicate(predicate, entity, source, catalog)) return source;
  }
  return null;
}

export interface SplitPredicatesResult {
  /** Predikat yang aman didorong (satu keputusan tujuan per predikat). */
  pushed: Predicate[];
  /** Predikat yang harus dievaluasi mediator (postFilters). */
  post: Predicate[];
}

/**
 * Pisahkan predikat menjadi yang dapat didorong vs yang harus di-post-filter.
 *
 * `entitySourceMap` = { entity: [source yang akan dipindai untuk entitas itu] }.
 * `catalog` dipakai untuk memastikan atribut benar-benar dimiliki sumber.
 */
export function splitPredicates(
  predicates: Predicate[],
  entitySourceMap: Record<EntityId, SourceKind[]>,
  catalog: CatalogLoader,
): SplitPredicatesResult {
  const pushed: Predicate[] = [];
  const post: Predicate[] = [];
  for (const predicate of predicates) {
    const entity = predicateEntity(predicate, catalog);
    const sources = entity === null ? [] : (entitySourceMap[entity] ?? []);
    if (entity !== null && resolvePredicateTarget(predicate, entity, sources, catalog) !== null) {
      pushed.push(predicate);
    } else {
      post.push(predicate);
    }
  }
  return { pushed, post };
}

/** Alias nama kontrak §4.6 (`splitPushdown`). */
export const splitPushdown = splitPredicates;
