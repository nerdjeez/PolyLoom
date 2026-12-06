// =============================================================================
// dv-middleware — Konfigurasi runtime (env)
// Profil jaringan:
//   localhost : wrapper konek ke port published 127.0.0.1 (tanpa netem)
//   netem     : wrapper konek ke IP container (172.19.0.x) yang melewati br-dvnet
//               sehingga qdisc `tc netem` pada bridge berlaku (lihat §8 SETUP_STATUS)
// Port mediator 8787; k6 selalu memanggil mediator via 127.0.0.1.
// =============================================================================

import type { SourceKind } from "./contracts/types.ts";

export type NetworkProfile = "localhost" | "netem";

export interface SourceEndpoint {
  host: string;
  port: number;
  database: string;
}

export interface AppConfig {
  host: string;
  port: number;
  apiToken: string;
  authDisabled: boolean;
  profile: NetworkProfile;
  catalogPath: string;
  scenariosDir: string;
  sqlitePath: string;
  queryTimeoutMs: number;
  maxLimit: number;
  numericTolerance: number;
  endpoints: Record<SourceKind, SourceEndpoint>;
  pgUser: string;
  pgPassword: string;
  mysqlUser: string;
  mysqlPassword: string;
  mongoUser: string;
  mongoPassword: string;
  redisPassword?: string;
}

function env(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) throw new Error(`Env ${name} bukan integer: ${raw}`);
  return n;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const profile = (env("DV_PROFILE", "localhost") as NetworkProfile);
  if (profile !== "localhost" && profile !== "netem") {
    throw new Error(`DV_PROFILE harus localhost|netem, dapat: ${profile}`);
  }
  const endpoints = {
    postgres: {
      host: env("DV_PG_HOST", "127.0.0.1"),
      port: envInt("DV_PG_PORT", 5432),
      database: env("DV_PG_DB", "dv_rel"),
    },
    mysql: {
      host: env("DV_MYSQL_HOST", "127.0.0.1"),
      port: envInt("DV_MYSQL_PORT", 3306),
      database: env("DV_MYSQL_DB", "dv_mysql"),
    },
    mongodb: {
      host: env("DV_MONGO_HOST", "127.0.0.1"),
      port: envInt("DV_MONGO_PORT", 27017),
      database: env("DV_MONGO_DB", "dv"),
    },
    redis: {
      host: env("DV_REDIS_HOST", "127.0.0.1"),
      port: envInt("DV_REDIS_PORT", 6379),
      database: env("DV_REDIS_DB", "0"),
    },
  } satisfies Record<SourceKind, SourceEndpoint>;

  const config: AppConfig = {
    host: env("DV_HOST", "127.0.0.1"),
    port: envInt("DV_PORT", 8787),
    apiToken: env("DV_API_TOKEN", "dv-bench-token"),
    authDisabled: envBool("DV_AUTH_DISABLED", false),
    profile,
    catalogPath: env("DV_CATALOG_PATH", "catalog/gav.catalog.json"),
    scenariosDir: env("DV_SCENARIOS_DIR", "benchmarks/scenarios"),
    sqlitePath: env("DV_SQLITE_PATH", ".data/mediator.db"),
    queryTimeoutMs: envInt("DV_QUERY_TIMEOUT_MS", 60_000),
    maxLimit: envInt("DV_MAX_LIMIT", 100_000),
    numericTolerance: Number(env("DV_NUMERIC_TOLERANCE", "1e-5")),
    endpoints,
    pgUser: env("DV_PG_USER", "admin"),
    pgPassword: env("DV_PG_PASSWORD", "password123"),
    mysqlUser: env("DV_MYSQL_USER", "root"),
    mysqlPassword: env("DV_MYSQL_PASSWORD", "password123"),
    mongoUser: env("DV_MONGO_USER", "admin"),
    mongoPassword: env("DV_MONGO_PASSWORD", "password123"),
    redisPassword: process.env.DV_REDIS_PASSWORD,
    ...overrides,
  };
  return config;
}

/** URI Mongo lengkap dari config (profil netem memakai IP container). */
export function mongoUri(cfg: AppConfig): string {
  const { host, port, database } = cfg.endpoints.mongodb;
  const auth = `${encodeURIComponent(cfg.mongoUser)}:${encodeURIComponent(cfg.mongoPassword)}`;
  return `mongodb://${auth}@${host}:${port}/${database}?authSource=admin&directConnection=true`;
}

export function postgresUrl(cfg: AppConfig): string {
  const { host, port, database } = cfg.endpoints.postgres;
  return `postgresql://${cfg.pgUser}:${encodeURIComponent(cfg.pgPassword)}@${host}:${port}/${database}`;
}
