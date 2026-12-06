// =============================================================================
// dv-middleware — Barrel modul eksekusi (1C)
// Diekspor untuk coordinator (2A), service (2A), dan bench/native+etl:
// operator join/filter/agregasi/sort/limit, bind lookup, serta runner
// strategi native & etl beserta tipe `ExecResult`.
// =============================================================================

export {
  applyFilters,
  groupAggregate,
  limitRows,
  normalizeKey,
  roundDecimal,
  sortRows,
} from "./aggregate.ts";
export { hashJoin, joinKeyOf, rightNullTemplate } from "./hash-join.ts";
export type { JoinPair, JoinResult, JoinSide } from "./hash-join.ts";
export { nestedLoopJoin } from "./nested-loop.ts";
export { bindLookup } from "./bind-lookup.ts";
export type { BindLookupOptions, BindLookupResult } from "./bind-lookup.ts";
export { executeNativePlan, mapRowsByOutputMap } from "../bench/native.ts";
export type { BenchDeps, ExecResult } from "../bench/native.ts";
export { executeEtlScenario } from "../bench/etl.ts";
export type { EtlBenchDeps } from "../bench/etl.ts";
