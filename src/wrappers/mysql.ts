// =============================================================================
// dv-middleware — Wrapper MySQL (Wave 1A)
//
// Sumber fisik: database `dv_mysql` (6 tabel TPC-H). Translasi atribut global
// -> kolom, filter parameterized (?), quoting backtick, dan normalisasi
// DECIMAL/DATE/BIGINT ada di sql-common.ts; file ini hanya menyediakan Pool
// `mysql2/promise` + adaptor driver.
//
// Konfigurasi driver sesuai kontrak §5.1: decimalNumbers=true (DECIMAL -> number),
// dateStrings=false (DATE/DATETIME -> Date; sql-common memulihkan "YYYY-MM-DD").
// Tidak ada koneksi saat import: Pool dibuat malas (lazy) di dalam factory.
// =============================================================================

import { createPool } from "mysql2/promise";
import type { AppConfig } from "../config.ts";
import type { CatalogLoader, MetricsRegistry, Wrapper } from "../contracts/modules.ts";
import type { RowRecord } from "../contracts/types.ts";
import type { SqlDriver } from "./sql-common.ts";
import { createSqlWrapper } from "./sql-common.ts";

/** Tipe nilai parameter yang diterima mysql2 prepared statement. */
type MySqlParam = string | number | bigint | boolean | Date | null | Buffer | Uint8Array;

/** Buat wrapper MySQL penuh (Wrapper: execute/executeNative/write/…). */
export function createMySqlWrapper(
  config: AppConfig,
  catalog: CatalogLoader,
  metrics: MetricsRegistry,
): Wrapper {
  const endpoint = config.endpoints.mysql;
  const pool = createPool({
    host: endpoint.host,
    port: endpoint.port,
    user: config.mysqlUser,
    password: config.mysqlPassword,
    database: endpoint.database,
    waitForConnections: true,
    connectionLimit: 8,
    maxIdle: 8,
    idleTimeout: 60_000,
    connectTimeout: 5_000,
    charset: "utf8mb4",
    decimalNumbers: true,
    dateStrings: false,
    enableKeepAlive: true,
  });
  const driver: SqlDriver = {
    flavor: "mysql",
    async query(sql, params) {
      const [raw] = await pool.execute(sql, params as MySqlParam[]);
      if (Array.isArray(raw)) {
        const rows = raw as RowRecord[];
        return { rows, affectedRows: rows.length };
      }
      const header = raw as { affectedRows?: number };
      return { rows: [], affectedRows: Number(header.affectedRows ?? 0) };
    },
    async close() {
      await pool.end();
    },
  };
  return createSqlWrapper("mysql", catalog, metrics, driver);
}
