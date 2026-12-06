// =============================================================================
// dv-middleware — Bootstrap aplikasi mediator (lead/orchestrator, Tahap B)
// Merakit: config, katalog GAV, metrics, fault registry, SQLite store,
// registry 4 wrapper, QueryService, WriteService, dan 6 plugin ElysiaJS.
//
// File lead: JANGAN diedit oleh workstream lain.
// =============================================================================

import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Elysia } from "elysia";

import { loadConfig, type AppConfig } from "./config.ts";
import { GavCatalog } from "./catalog/loader.ts";
import { InMemoryMetrics } from "./runtime/metrics.ts";
import { InProcessFaultRegistry } from "./runtime/fault.ts";
import { SqliteLocalStore } from "./store/sqlite.ts";
import { createWrapperRegistry, closeWrapperRegistry } from "./wrappers/index.ts";
import { createQueryService } from "./mediator/service.ts";
import { createWriteService } from "./write/saga.ts";
import { createAuthPlugin } from "./api/auth.ts";
import { createQueryPlugin } from "./api/query.ts";
import { createCatalogPlugin } from "./api/catalog.ts";
import { createMetricsPlugin } from "./api/metrics.ts";
import { createMutationPlugin } from "./api/mutate.ts";
import { createAdminPlugin } from "./api/admin.ts";
import { errorBody, httpStatusOf, makeApiContext } from "./api/errors.ts";
import type { Scenario } from "./contracts/types.ts";
import type { WrapperRegistry } from "./contracts/modules.ts";

export const PROJECT_ROOT = resolve(import.meta.dir, "..");

export interface AppBundle {
  app: Elysia;
  config: AppConfig;
  catalog: GavCatalog;
  metrics: InMemoryMetrics;
  faults: InProcessFaultRegistry;
  store: SqliteLocalStore;
  wrappers: WrapperRegistry;
  scenarios: Map<string, Scenario>;
  /** Tutup seluruh resource (wrapper pools + SQLite) secara idempoten. */
  close: () => Promise<void>;
}

/** Muat seluruh skenario benchmark (q1..q4, w1, w2) dari disk. */
export function loadScenarios(config: AppConfig, root = PROJECT_ROOT): Map<string, Scenario> {
  const dir = resolve(root, config.scenariosDir);
  const map = new Map<string, Scenario>();
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".json")) continue;
    const sc = JSON.parse(readFileSync(resolve(dir, file), "utf8")) as Scenario;
    if (!sc || typeof sc !== "object" || typeof (sc as { id?: unknown }).id !== "string") {
      throw new Error(`[app] skenario tidak valid: ${file}`);
    }
    map.set(sc.id, sc);
  }
  return map;
}

/** Rakit aplikasi lengkap. `overrides` dipakai unit/E2E test bila perlu. */
export async function createApp(overrides: Partial<Pick<AppConfig, "sqlitePath" | "catalogPath" | "scenariosDir">> = {}): Promise<AppBundle> {
  const config = loadConfig(overrides);
  const catalog = GavCatalog.fromFile(resolve(PROJECT_ROOT, config.catalogPath));
  const scenarios = loadScenarios(config);
  const metrics = new InMemoryMetrics();
  const faults = new InProcessFaultRegistry();
  const store = new SqliteLocalStore(resolve(PROJECT_ROOT, config.sqlitePath));
  store.init();
  const wrappers = createWrapperRegistry(config, catalog, metrics);

  const queryService = createQueryService({
    catalog,
    wrappers,
    scenarios,
    metrics,
    store,
    faults,
    config: { numericTolerance: config.numericTolerance, maxLimit: config.maxLimit },
  });
  const writeService = createWriteService({ catalog, wrappers, metrics, store, faults });

  // Elysia: mutasi instance via .use tanpa menyimpan tipe hasil rantai menghindari
  // benturan identitas tipe generik plugin `(app: Elysia) => Elysia`.
  const app = new Elysia();
  // 1) auth paling awal (health publik ditangani plugin auth)
  app.use(createAuthPlugin({ token: config.apiToken, disabled: config.authDisabled }));
  // 2) READ path
  app.use(createCatalogPlugin(queryService));
  app.use(createQueryPlugin(queryService, metrics));
  app.use(createMetricsPlugin(metrics));
  // 3) WRITE path
  app.use(createMutationPlugin(writeService));
  app.use(createAdminPlugin({ writeService, faults, metrics }));
  // 4) error handler global -> DvErrorBody (kontrak §3)
  app.onError(({ error, set, request }) => {
    const ctx = makeApiContext({ headers: Object.fromEntries(request.headers.entries()) });
    set.status = httpStatusOf(error);
    return errorBody(error, ctx.requestId);
  });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await closeWrapperRegistry(wrappers); } catch { /* abaikan saat shutdown */ }
    try { store.close(); } catch { /* abaikan saat shutdown */ }
  };

  return { app, config, catalog, metrics, faults, store, wrappers, scenarios, close };
}
