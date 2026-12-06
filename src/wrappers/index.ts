// =============================================================================
// dv-middleware — Registry empat wrapper sumber (kontrak §4.3)
//
// Merakit wrapper PostgreSQL & MySQL (agen 1A: `./postgres.ts`, `./mysql.ts`)
// dengan wrapper MongoDB & Redis (modul ini) menjadi `WrapperRegistry` yang
// dipakai mediator/coordinator dan write service. Factory TIDAK membuka
// koneksi saat dipanggil: pool/klien dibuat lazy oleh masing-masing wrapper
// sehingga import modul ini bebas efek samping.
// =============================================================================

import type { AppConfig } from "../config.ts";
import type { CatalogLoader, MetricsRegistry, WrapperRegistry } from "../contracts/modules.ts";
import { createMongoWrapper } from "./mongodb.ts";
import { createMySqlWrapper } from "./mysql.ts";
import { createPostgresWrapper } from "./postgres.ts";
import { createRedisWrapper } from "./redis.ts";

/** Rakit registry 4 wrapper sumber (urutan sumber deterministik). */
export function createWrapperRegistry(
  config: AppConfig,
  catalog: CatalogLoader,
  metrics: MetricsRegistry,
): WrapperRegistry {
  return {
    postgres: createPostgresWrapper(config, catalog, metrics),
    mysql: createMySqlWrapper(config, catalog, metrics),
    mongodb: createMongoWrapper(config, catalog, metrics),
    redis: createRedisWrapper(config, catalog, metrics),
  };
}

/**
 * Tutup keempat wrapper tanpa menggagalkan shutdown bila salah satu sumber
 * sudah tidak tersedia (Promise.allSettled; galat ditelan dengan sengaja).
 */
export async function closeWrapperRegistry(registry: WrapperRegistry): Promise<void> {
  await Promise.allSettled([
    registry.postgres.close(),
    registry.mysql.close(),
    registry.mongodb.close(),
    registry.redis.close(),
  ]);
}

export { createMongoWrapper, createMySqlWrapper, createPostgresWrapper, createRedisWrapper };
