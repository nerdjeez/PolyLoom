// =============================================================================
// dv-middleware — Wrapper PostgreSQL (Wave 1A)
//
// Sumber fisik: database `dv_rel` (public.customer/orders + skema materialisasi
// `dv_etl.*` untuk strategi ETL). Translasi atribut global -> kolom, filter
// parameterized ($1..), normalisasi NUMERIC/DATE/BIGINT semuanya berada di
// sql-common.ts; file ini hanya menyediakan Pool `pg` + adaptor driver.
//
// Tidak ada koneksi saat import: Pool dibuat malas (lazy) di dalam factory.
// =============================================================================

import { Pool } from "pg";
import type { AppConfig } from "../config.ts";
import { postgresUrl } from "../config.ts";
import type { CatalogLoader, MetricsRegistry, Wrapper } from "../contracts/modules.ts";
import type { RowRecord } from "../contracts/types.ts";
import type { SqlDriver } from "./sql-common.ts";
import { createSqlWrapper } from "./sql-common.ts";

/** Buat wrapper PostgreSQL penuh (Wrapper: execute/executeNative/write/…). */
export function createPostgresWrapper(
  config: AppConfig,
  catalog: CatalogLoader,
  metrics: MetricsRegistry,
): Wrapper {
  const pool = new Pool({
    connectionString: postgresUrl(config),
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    application_name: "dv-middleware",
  });
  const driver: SqlDriver = {
    flavor: "postgres",
    async query(sql, params) {
      const result = await pool.query({ text: sql, values: params as unknown[] });
      return {
        rows: result.rows as RowRecord[],
        affectedRows: result.rowCount ?? 0,
      };
    },
    async close() {
      await pool.end();
    },
  };
  return createSqlWrapper("postgres", catalog, metrics, driver);
}
