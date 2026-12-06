// =============================================================================
// benchmarks/k6/q4.js — Q4: cross-source aggregation GROUP BY segment×priority,
// ORDER BY revenue DESC, LIMIT 10 (PostgreSQL × MongoDB).
//
// Kontrak Tahap C §3.1/§3.2 (READ): vus=1, total iterasi = WARMUP_ITERS +
// MEASURED_ITERS; satu `POST /v1/query {strategy, scenario}` per iterasi;
// validasi k6 `check()` (status 200, meta.checksum == EXPECTED_CHECKSUM,
// meta.rowCount == EXPECTED_ROWCOUNT); DV_ITER hanya untuk iterasi terukur.
// Strategi (native|etl|no_pushdown|nested_loop|proposed) dibaca dari env.
// =============================================================================

import { makeOptions, runReadIteration, summary } from './common.js';

/** Scenario baca di-hardcode per file (env SCENARIO hanya untuk runner). */
const SCENARIO = 'q4';

export const options = makeOptions();

export default function () {
  runReadIteration(SCENARIO);
}

export function handleSummary(data) {
  return summary(data, { kind: 'read', scenario: SCENARIO });
}
