// =============================================================================
// dv-middleware — MediatorQueryService (Wave 2A): layanan baca 5 strategi
//
// Alur `query()` (kontrak §4.7 / docs/P1_CONTRACT.md §3-§4):
//   1. strategi default "proposed"; validasi request (native/etl wajib skenario
//      baca -> 400, skenario tak dikenal -> 404) lewat 1E `validateQueryRequest`;
//   2. fieldTypes = `scenario.expected.fields` (urutan dipertahankan untuk
//      checksum) atau `deriveFieldTypes` untuk kueri unified langsung;
//   3. dispatch: native -> executeNativePlan, etl -> executeEtlScenario,
//      mediator -> decomposeQuery + executeFederatedPlan;
//   4. `assembleResponse` 1E (proyeksi select, kanonikalisasi, checksum);
//   5. audit baca opsional ke LocalStore (kegagalan audit TIDAK menggagalkan
//      request) + `metrics.recordRequest` (sukses maupun gagal).
//
// `catalogInfo()`, `metricsSnapshot()`, dan `health()` dipakai plugin
// catalog/metrics/health. Tidak ada koneksi/side effect saat import.
// =============================================================================

import type { AppConfig } from "../config.ts";
import type {
  ApiContext, ExecContext, MetricsSnapshot, QueryDeps, QueryService,
} from "../contracts/modules.ts";
import { invalidRequest } from "../contracts/modules.ts";
import type {
  JsonValue, QueryRequest, QueryResponse, ReadScenario, Strategy,
} from "../contracts/types.ts";
import { SOURCE_KINDS, STRATEGIES } from "../contracts/types.ts";
import { executeEtlScenario, executeNativePlan } from "../exec/index.ts";
import type { BenchDeps, ExecResult } from "../exec/index.ts";
import { assembleResponse } from "./assembler.ts";
import { executeFederatedPlan, type FederatedDeps } from "./coordinator.ts";
import { decomposeQuery } from "./decomposer.ts";
import { deriveFieldTypes, validateQueryRequest } from "./validator.ts";

/** Timeout default bila `QueryDeps["config"]` tidak menyertakan `queryTimeoutMs`. */
const DEFAULT_QUERY_TIMEOUT_MS = 60_000;

/** QueryDeps.config adalah subset baca-saja dari AppConfig (kontrak §4.7). */
type ConfigWithTimeout = QueryDeps["config"] & Partial<Pick<AppConfig, "queryTimeoutMs" | "profile">>;

function resolveTimeoutMs(deps: QueryDeps): number {
  const raw = (deps.config as ConfigWithTimeout).queryTimeoutMs;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  // app.ts boleh mengoper subset config; fallback selaras loadConfig().
  const fromEnv = Number(process.env.DV_QUERY_TIMEOUT_MS);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return DEFAULT_QUERY_TIMEOUT_MS;
}

/** Profil jaringan untuk health (subset config / env / default localhost). */
function resolveProfile(deps: QueryDeps): string {
  const raw = (deps.config as ConfigWithTimeout).profile;
  if (typeof raw === "string" && raw.length > 0) return raw;
  const fromEnv = process.env.DV_PROFILE;
  return fromEnv !== undefined && fromEnv !== "" ? fromEnv : "localhost";
}

function currentRssMb(): number {
  return Math.round(process.memoryUsage().rss / 1024 / 1024);
}

/** Strategi efektif dari request (default "proposed", kontrak §4.7). */
function strategyOf(req: QueryRequest): Strategy {
  const raw = (req as { strategy?: unknown } | null | undefined)?.strategy;
  if (typeof raw === "string" && (STRATEGIES as readonly string[]).includes(raw)) {
    return raw as Strategy;
  }
  return "proposed";
}

export class MediatorQueryService implements QueryService {
  private readonly deps: QueryDeps;
  private readonly startedAt: number;

  constructor(deps: QueryDeps) {
    this.deps = deps;
    this.startedAt = Date.now();
  }

  // ------------------------------------------------------------------ query

  async query(req: QueryRequest, ctx: ApiContext): Promise<QueryResponse> {
    const startedAt = Date.now();
    const strategy = strategyOf(req);
    let ok = false;
    try {
      const { query, scenario } = validateQueryRequest(req, this.deps.catalog, this.deps.scenarios);
      const readScenario: ReadScenario | undefined =
        scenario !== undefined && scenario.type === "read" ? scenario : undefined;
      if ((strategy === "native" || strategy === "etl") && !readScenario) {
        throw invalidRequest(`Strategi "${strategy}" wajib menyertakan "scenario" baca`);
      }

      const fieldTypes = readScenario
        ? { ...readScenario.expected.fields }
        : deriveFieldTypes(query, this.deps.catalog);
      const execCtx = this.execContext(ctx, strategy);

      let result: ExecResult;
      if (strategy === "native") {
        result = await executeNativePlan(readScenario!, this.benchDeps(), execCtx);
      } else if (strategy === "etl") {
        result = await executeEtlScenario(readScenario!, this.benchDeps(), execCtx);
      } else {
        const plan = decomposeQuery({
          query,
          strategy,
          catalog: this.deps.catalog,
          ...(readScenario ? { fieldTypes: { ...readScenario.expected.fields } } : {}),
          maxLimit: this.deps.config.maxLimit,
        });
        result = await executeFederatedPlan(plan, this.federatedDeps(), execCtx);
      }

      // Output skenario memakai urutan `expected.fields` (checksum oracle).
      const select = readScenario ? Object.keys(readScenario.expected.fields) : query.select;
      const response = assembleResponse({
        rows: result.rows,
        select,
        fieldTypes,
        strategy,
        ...(req.scenario !== undefined ? { scenario: req.scenario } : {}),
        plan: result.plan,
        metrics: result.metrics,
        ctx,
      });
      ok = true;
      this.appendAudit(ctx, req, strategy, response);
      return response;
    } finally {
      this.deps.metrics.recordRequest("query", strategy, Date.now() - startedAt, ok);
    }
  }

  // ----------------------------------------------------------- katalog & metrik

  catalogInfo(): JsonValue {
    const catalog = this.deps.catalog.catalog;
    const entities = Object.entries(catalog.entities).map(([name, entity]) => ({
      name,
      key: entity.key.map((attribute) => `${name}.${attribute}`),
      attributes: Object.entries(entity.attributes).map(([attribute, definition]) => ({
        name: `${name}.${attribute}`,
        type: definition.type,
        sources: definition.sources.map((source) => source.source),
      })),
    }));
    const capabilities = SOURCE_KINDS.map((kind) => ({ ...catalog.capabilities[kind] }));
    const relationships = catalog.relationships.map((relationship) => ({ ...relationship }));
    return jsonValueOf({
      catalogVersion: catalog.catalogVersion,
      gavVersion: catalog.gavVersion,
      physical: catalog.physical,
      entities,
      capabilities,
      relationships,
    });
  }

  metricsSnapshot(): MetricsSnapshot {
    return this.deps.metrics.snapshot();
  }

  /**
   * Kesehatan mediator: 4 DBMS via `wrappers.health()` (allSettled) + SQLite via
   * `store.stats()`. Bentuk respons dipakai `GET /v1/health` (duck-typing).
   */
  async health(): Promise<JsonValue> {
    const results = await Promise.allSettled(SOURCE_KINDS.map((kind) => this.deps.wrappers[kind].health()));
    const sources: Record<string, JsonValue> = {};
    let databasesOk = true;
    SOURCE_KINDS.forEach((kind, index) => {
      const result = results[index]!;
      const healthy = result.status === "fulfilled" && result.value.ok === true;
      sources[kind] = healthy ? "ok" : "error";
      if (!healthy) databasesOk = false;
    });

    let sqliteOk = false;
    try {
      this.deps.store.stats();
      sqliteOk = true;
    } catch {
      sqliteOk = false;
    }
    sources["sqlite"] = sqliteOk ? "ok" : "error";

    const status = databasesOk && sqliteOk ? "ok" : "degraded";
    return {
      status,
      catalogVersion: this.deps.catalog.catalog.catalogVersion,
      gavVersion: this.deps.catalog.catalog.gavVersion,
      profile: resolveProfile(this.deps),
      uptimeMs: Date.now() - this.startedAt,
      rssMb: currentRssMb(),
      sources,
    };
  }

  // ---------------------------------------------------------------- internal

  private benchDeps(): BenchDeps {
    return {
      wrappers: this.deps.wrappers,
      metrics: this.deps.metrics,
      catalog: this.deps.catalog,
    };
  }

  private federatedDeps(): FederatedDeps {
    return {
      wrappers: this.deps.wrappers,
      metrics: this.deps.metrics,
      catalog: this.deps.catalog,
      // QueryDeps hanya membawa subset config; koordinator membaca
      // `queryTimeoutMs` (fallback 60 dtk) — lihat `resolveTimeoutMs`.
      config: this.deps.config as unknown as AppConfig,
    };
  }

  private execContext(ctx: ApiContext, strategy: Strategy): ExecContext {
    return {
      requestId: ctx.requestId,
      auditId: ctx.auditId,
      strategy,
      deadlineMs: Date.now() + resolveTimeoutMs(this.deps),
      metrics: this.deps.metrics,
    };
  }

  /** Audit baca best-effort: kegagalan store tidak boleh menggagalkan request. */
  private appendAudit(
    ctx: ApiContext,
    req: QueryRequest,
    strategy: Strategy,
    response: QueryResponse,
  ): void {
    try {
      this.deps.store.appendAudit({
        logId: ctx.auditId,
        actor: ctx.actor,
        operation: `query:${strategy}`,
        source: response.meta.plan.sources.join(","),
        beforeValue: null,
        afterValue: JSON.stringify({
          requestId: ctx.requestId,
          scenario: req.scenario ?? null,
          rowCount: response.meta.rowCount,
          checksum: response.meta.checksum,
          totalMs: response.meta.metrics.totalMs,
        }),
      });
    } catch {
      // Audit lokal bersifat opsional (kontrak §4.7) — jangan gagalkan request.
    }
  }
}

/** Buat instance `MediatorQueryService` dari dependensi (kontrak §4.7). */
export function createQueryService(deps: QueryDeps): MediatorQueryService {
  return new MediatorQueryService(deps);
}

/** JSON-aman untuk katalog (menghapus undefined; tipe JsonValue ketat). */
function jsonValueOf(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}
