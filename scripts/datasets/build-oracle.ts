// =============================================================================
// scripts/datasets/build-oracle.ts — ground-truth oracle builder (DuckDB).
//
// Wave-2 tool (written in Wave 1, executed by the lead):
//   bun run scripts/datasets/build-oracle.ts --sf 0.01
//   bun run scripts/datasets/build-oracle.ts --sf 0.1
//
// Pipeline per sf (see .run/TAHAP_A_WAVE1_CONTRACT.md §1 & §4):
//   1. Validate the 12 input CSVs (8 TPC-H + 4 synthetic) exist and their headers
//      match the contract EXACTLY. DuckDB `read_csv(..., columns={...})` maps CSV
//      columns BY POSITION (header names are ignored!), so the header check is a
//      correctness gate, not just cosmetics.
//   2. Generate a DuckDB SQL load script under `.run/` that creates the tables
//      `customer, orders, lineitem, part, partsupp, supplier, nation, region,
//      customer_ext, order_ext, profiles, stocks` from those CSVs with explicit
//      column types (integers BIGINT, prices DECIMAL(15,2), dates DATE, text
//      VARCHAR, synthetic history/updated_at VARCHAR).
//   3. Execute the script with the duckdb CLI (v2.0.1) into a temporary DuckDB
//      database under `.run/`, then run each frozen `benchmarks/scenarios/q*.oracle.sql`
//      via `duckdb -readonly -json`, capturing rows as JSON.
//   4. Canonicalize rows with `rowsChecksum()` / `canonicalizeValue()` from
//      `src/util/canonical.ts` (the ONLY canonicalization implementation), using
//      `benchmarks/scenarios/<id>.json -> expected.fields` as fieldTypes.
//   5. Write `datasets/oracles/sf<key>/q<1..4>.json` and
//      `benchmarks/oracles/<sf>.json`, then delete the temporary DuckDB db/script.
//
// CLI: --sf 0.01|0.1|0.5|1   (required)     --keep-temp   (debug: keep .run/ artifacts)
// Env: DUCKDB_BIN (optional CLI path; default `$HOME/.duckdb/cli/latest/duckdb` if it
//      exists, else `duckdb` from PATH). DV_WORKSPACE_ROOT (test hook: alternate
//      workspace root containing benchmarks/ and datasets/; default = repo root).
//
// Only Bun/Node builtins + the duckdb CLI are used. No npm deps, no DBMS access.
// =============================================================================

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { canonicalizeValue, rowsChecksum } from "../../src/util/canonical.ts";
import type { DataType, RowRecord } from "../../src/contracts/types.ts";

// ------------------------------------------------------------------ constants

const SF_VALUES = ["0.01", "0.1", "0.5", "1"] as const;
type Sf = (typeof SF_VALUES)[number];

/** sf -> directory key used by the data-layout contract §1. */
const SF_KEYS: Readonly<Record<Sf, string>> = {
  "0.01": "001",
  "0.1": "01",
  "0.5": "05",
  "1": "1",
};

const SCENARIO_IDS = ["q1", "q2", "q3", "q4"] as const;
type ScenarioId = (typeof SCENARIO_IDS)[number];

const DATA_TYPES: ReadonlySet<string> = new Set<DataType>([
  "int",
  "bigint",
  "decimal",
  "string",
  "date",
  "timestamp",
  "boolean",
  "json",
]);

const SAMPLE_ROW_LIMIT = 5;
const HEADER_SNIFF_BYTES = 64 * 1024;

type CsvKind = "tpch" | "synthetic";

interface CsvTableSpec {
  /** DuckDB table name expected by the frozen oracle SQL files. */
  readonly table: string;
  readonly kind: CsvKind;
  readonly file: string;
  /** [column name, DuckDB type] pairs — also the exact expected CSV header order. */
  readonly columns: ReadonlyArray<readonly [string, string]>;
}

/**
 * Contract §1: 8 TPC-H CSVs + 4 synthetic overlay CSVs. Explicit DuckDB types per
 * contract §4 (integers BIGINT, prices DECIMAL(15,2), dates DATE, text VARCHAR;
 * synthetic `history`/`updated_at` stay VARCHAR, profiles/stocks ids/ints BIGINT).
 */
const CSV_TABLES: readonly CsvTableSpec[] = [
  {
    table: "customer",
    kind: "tpch",
    file: "customer.csv",
    columns: [
      ["c_custkey", "BIGINT"],
      ["c_name", "VARCHAR"],
      ["c_address", "VARCHAR"],
      ["c_nationkey", "BIGINT"],
      ["c_phone", "VARCHAR"],
      ["c_acctbal", "DECIMAL(15,2)"],
      ["c_mktsegment", "VARCHAR"],
      ["c_comment", "VARCHAR"],
    ],
  },
  {
    table: "orders",
    kind: "tpch",
    file: "orders.csv",
    columns: [
      ["o_orderkey", "BIGINT"],
      ["o_custkey", "BIGINT"],
      ["o_orderstatus", "VARCHAR"],
      ["o_totalprice", "DECIMAL(15,2)"],
      ["o_orderdate", "DATE"],
      ["o_orderpriority", "VARCHAR"],
      ["o_clerk", "VARCHAR"],
      ["o_shippriority", "BIGINT"],
      ["o_comment", "VARCHAR"],
    ],
  },
  {
    table: "lineitem",
    kind: "tpch",
    file: "lineitem.csv",
    columns: [
      ["l_orderkey", "BIGINT"],
      ["l_partkey", "BIGINT"],
      ["l_suppkey", "BIGINT"],
      ["l_linenumber", "BIGINT"],
      ["l_quantity", "DECIMAL(15,2)"],
      ["l_extendedprice", "DECIMAL(15,2)"],
      ["l_discount", "DECIMAL(15,2)"],
      ["l_tax", "DECIMAL(15,2)"],
      ["l_returnflag", "VARCHAR"],
      ["l_linestatus", "VARCHAR"],
      ["l_shipdate", "DATE"],
      ["l_commitdate", "DATE"],
      ["l_receiptdate", "DATE"],
      ["l_shipinstruct", "VARCHAR"],
      ["l_shipmode", "VARCHAR"],
      ["l_comment", "VARCHAR"],
    ],
  },
  {
    table: "part",
    kind: "tpch",
    file: "part.csv",
    columns: [
      ["p_partkey", "BIGINT"],
      ["p_name", "VARCHAR"],
      ["p_mfgr", "VARCHAR"],
      ["p_brand", "VARCHAR"],
      ["p_type", "VARCHAR"],
      ["p_size", "BIGINT"],
      ["p_container", "VARCHAR"],
      ["p_retailprice", "DECIMAL(15,2)"],
      ["p_comment", "VARCHAR"],
    ],
  },
  {
    table: "partsupp",
    kind: "tpch",
    file: "partsupp.csv",
    columns: [
      ["ps_partkey", "BIGINT"],
      ["ps_suppkey", "BIGINT"],
      ["ps_availqty", "BIGINT"],
      ["ps_supplycost", "DECIMAL(15,2)"],
      ["ps_comment", "VARCHAR"],
    ],
  },
  {
    table: "supplier",
    kind: "tpch",
    file: "supplier.csv",
    columns: [
      ["s_suppkey", "BIGINT"],
      ["s_name", "VARCHAR"],
      ["s_address", "VARCHAR"],
      ["s_nationkey", "BIGINT"],
      ["s_phone", "VARCHAR"],
      ["s_acctbal", "DECIMAL(15,2)"],
      ["s_comment", "VARCHAR"],
    ],
  },
  {
    table: "nation",
    kind: "tpch",
    file: "nation.csv",
    columns: [
      ["n_nationkey", "BIGINT"],
      ["n_name", "VARCHAR"],
      ["n_regionkey", "BIGINT"],
      ["n_comment", "VARCHAR"],
    ],
  },
  {
    table: "region",
    kind: "tpch",
    file: "region.csv",
    columns: [
      ["r_regionkey", "BIGINT"],
      ["r_name", "VARCHAR"],
      ["r_comment", "VARCHAR"],
    ],
  },
  {
    table: "customer_ext",
    kind: "synthetic",
    file: "customer_ext.csv",
    columns: [
      ["customer_id", "BIGINT"],
      ["email", "VARCHAR"],
      ["segment", "VARCHAR"],
    ],
  },
  {
    table: "order_ext",
    kind: "synthetic",
    file: "order_ext.csv",
    columns: [
      ["order_id", "BIGINT"],
      ["customer_id", "BIGINT"],
      ["status", "VARCHAR"],
      ["history", "VARCHAR"],
      ["updated_at", "VARCHAR"],
    ],
  },
  {
    table: "profiles",
    kind: "synthetic",
    file: "profiles.csv",
    columns: [
      ["customer_id", "BIGINT"],
      ["tier", "VARCHAR"],
      ["channel", "VARCHAR"],
      ["loyalty_score", "BIGINT"],
    ],
  },
  {
    table: "stocks",
    kind: "synthetic",
    file: "stocks.csv",
    columns: [
      ["part_id", "BIGINT"],
      ["stock", "BIGINT"],
      ["warehouse", "VARCHAR"],
    ],
  },
];

/** Contract §1a/§1b sanity counts (warnings only; the hard gates are rowCount>0). */
const KNOWN_COUNTS: Partial<Record<Sf, Readonly<Record<string, number>>>> = {
  "0.01": {
    region: 5,
    nation: 25,
    supplier: 100,
    customer: 1500,
    part: 2000,
    partsupp: 8000,
    orders: 15000,
    lineitem: 60175,
    customer_ext: 1500,
    order_ext: 15000,
    profiles: 1500,
    stocks: 2000,
  },
  "0.1": {
    region: 5,
    nation: 25,
    supplier: 1000,
    customer: 15000,
    part: 20000,
    partsupp: 80000,
    orders: 150000,
    lineitem: 600572,
    customer_ext: 15000,
    order_ext: 150000,
    profiles: 15000,
    stocks: 20000,
  },
};

const COVERAGE_KEYS = [
  "missing_order_ext",
  "missing_customer_ext",
  "missing_profiles",
  "missing_stocks",
  "orphan_order_ext",
  "orphan_customer_ext",
  "orphan_profiles",
  "orphan_stocks",
] as const;
type CoverageKey = (typeof COVERAGE_KEYS)[number];

const COVERAGE_WARNINGS: Readonly<Record<CoverageKey, string>> = {
  missing_order_ext: "orders have no matching order_ext row; synthetic order_ext is incomplete (Q2/Q3/Q4 ground truth may be wrong)",
  missing_customer_ext: "customers have no matching customer_ext row; synthetic customer_ext is incomplete (Q2/Q3/Q4 ground truth may be wrong)",
  missing_profiles: "customers have no matching profiles row; synthetic profiles is incomplete (Q3 ground truth may be wrong)",
  missing_stocks: "parts have no matching stocks row; synthetic stocks is incomplete (Q3 ground truth may be wrong)",
  orphan_order_ext: "order_ext rows do not match any orders row; synthetic order_ext key mapping is wrong (Q2/Q3/Q4 ground truth may be wrong)",
  orphan_customer_ext: "customer_ext rows do not match any customer row; synthetic customer_ext key mapping is wrong",
  orphan_profiles: "profiles rows do not match any customer row; synthetic profiles key mapping is wrong (Q3 ground truth may be wrong)",
  orphan_stocks: "stocks rows do not match any part row; synthetic stocks key mapping is wrong (Q3 ground truth may be wrong)",
};

// -------------------------------------------------------------------- errors

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

class BuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuildError";
  }
}

// ------------------------------------------------------------------ CLI / paths

interface CliOptions {
  readonly help: boolean;
  readonly keepTemp: boolean;
  readonly sfRaw?: string;
}

interface Paths {
  readonly root: string;
  readonly sf: Sf;
  readonly sfKey: string;
  readonly tpchDir: string;
  readonly syntheticDir: string;
  readonly scenarioDir: string;
  readonly oracleDir: string;
  readonly benchOracleFile: string;
  readonly runDir: string;
  readonly tempDbPath: string;
  readonly tempSqlPath: string;
}

function usage(): string {
  return [
    "Usage: bun run scripts/datasets/build-oracle.ts --sf <0.01|0.1|0.5|1> [options]",
    "",
    "Builds the DuckDB ground-truth oracle for one TPC-H scale factor.",
    "Outputs: datasets/oracles/sf<key>/q1..q4.json and benchmarks/oracles/<sf>.json",
    "",
    "Options:",
    "  --sf <value>     required; one of 0.01, 0.1, 0.5, 1",
    "  --keep-temp      keep the temporary DuckDB db + load script under .run/",
    "  -h, --help       show this help",
    "",
    "Environment:",
    "  DUCKDB_BIN          duckdb CLI path (default: $HOME/.duckdb/cli/latest/duckdb or PATH)",
    "  DV_WORKSPACE_ROOT   alternate workspace root (testing hook; default: repo root)",
  ].join("\n");
}

function parseCli(argv: readonly string[]): CliOptions {
  // Bun passes script args after the script path; drop a bare `--` separator.
  const args = argv.slice(2).filter((arg) => arg !== "--");
  let help = false;
  let keepTemp = false;
  let sfRaw: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--keep-temp") {
      keepTemp = true;
      continue;
    }
    if (arg === "--sf") {
      const value = args[index + 1];
      if (value === undefined) throw new UsageError("--sf requires a value (one of: 0.01, 0.1, 0.5, 1)");
      sfRaw = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--sf=")) {
      sfRaw = arg.slice("--sf=".length);
      continue;
    }
    if (arg.startsWith("-")) throw new UsageError(`unknown option "${arg}"`);
    if (sfRaw === undefined) {
      sfRaw = arg; // tolerate `... build-oracle.ts 0.01` as well
      continue;
    }
    throw new UsageError(`unexpected extra argument "${arg}"`);
  }

  return { help, keepTemp, sfRaw };
}

function resolveSf(raw: string | undefined): Sf {
  if (raw === undefined || raw.trim() === "") {
    throw new UsageError("missing required --sf <value>");
  }
  const sf = raw.trim();
  if (!(SF_VALUES as readonly string[]).includes(sf)) {
    throw new UsageError(`invalid --sf "${sf}" (allowed: ${SF_VALUES.join(" | ")})`);
  }
  return sf as Sf;
}

function resolveWorkspaceRoot(): string {
  const explicit = process.env.DV_WORKSPACE_ROOT?.trim();
  const root = explicit !== undefined && explicit !== "" ? resolve(explicit) : resolve(import.meta.dir, "../..");
  if (!existsSync(root)) throw new BuildError(`workspace root does not exist: ${root}`);
  return root;
}

function resolvePaths(root: string, sf: Sf): Paths {
  const sfKey = SF_KEYS[sf];
  const runDir = join(root, ".run");
  return {
    root,
    sf,
    sfKey,
    tpchDir: join(root, "datasets", `tpch_sf${sfKey}`),
    syntheticDir: join(root, "datasets", "synthetic", `sf${sfKey}`),
    scenarioDir: join(root, "benchmarks", "scenarios"),
    oracleDir: join(root, "datasets", "oracles", `sf${sfKey}`),
    benchOracleFile: join(root, "benchmarks", "oracles", `${sf}.json`),
    runDir,
    tempDbPath: join(runDir, `oracle-builder-${sfKey}.duckdb`),
    tempSqlPath: join(runDir, `oracle-builder-${sfKey}.load.sql`),
  };
}

function requireDirectory(directoryPath: string, label: string, hint: string): void {
  if (!existsSync(directoryPath) || !statSync(directoryPath).isDirectory()) {
    throw new BuildError(`${label} directory not found: ${directoryPath}\n${hint}`);
  }
}

// ------------------------------------------------------------- scenario loading

interface ScenarioSpec {
  readonly id: ScenarioId;
  readonly fields: Record<string, DataType>;
  readonly sql: string;
  readonly jsonPath: string;
  readonly sqlPath: string;
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new BuildError(`${context}: expected a JSON object`);
  }
  return value as Record<string, unknown>;
}

function parseFieldTypes(raw: unknown, context: string): Record<string, DataType> {
  const record = asRecord(raw, `${context}: "expected.fields"`);
  const fieldTypes: Record<string, DataType> = {};
  for (const [field, type] of Object.entries(record)) {
    if (typeof type !== "string" || !DATA_TYPES.has(type)) {
      throw new BuildError(
        `${context}: field "${field}" has unsupported type ${JSON.stringify(type)}; allowed: ${[...DATA_TYPES].join(", ")}`,
      );
    }
    fieldTypes[field] = type as DataType;
  }
  if (Object.keys(fieldTypes).length === 0) {
    throw new BuildError(`${context}: "expected.fields" must not be empty`);
  }
  return fieldTypes;
}

function loadScenario(scenarioDir: string, id: ScenarioId): ScenarioSpec {
  const jsonPath = join(scenarioDir, `${id}.json`);
  const sqlPath = join(scenarioDir, `${id}.oracle.sql`);
  if (!existsSync(jsonPath)) throw new BuildError(`missing scenario contract: ${jsonPath}`);
  if (!existsSync(sqlPath)) throw new BuildError(`missing frozen oracle SQL: ${sqlPath}`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(jsonPath, "utf8"));
  } catch (error) {
    throw new BuildError(`invalid JSON in ${jsonPath}: ${formatError(error)}`);
  }
  const scenario = asRecord(parsed, jsonPath);
  if (typeof scenario.id === "string" && scenario.id !== id) {
    console.warn(`[build-oracle] WARNING: ${jsonPath} has id "${scenario.id}" but file is ${id}.json (using ${id})`);
  }
  const expectedRaw = scenario["expected"];
  if (expectedRaw === undefined) throw new BuildError(`${jsonPath}: missing "expected" object`);
  const expected = asRecord(expectedRaw, `${jsonPath}: "expected"`);
  if (expected["fields"] === undefined) throw new BuildError(`${jsonPath}: missing "expected.fields" object`);
  const fields = parseFieldTypes(expected["fields"], `${jsonPath}: expected.fields`);

  let sql = "";
  try {
    sql = readFileSync(sqlPath, "utf8").trim();
  } catch (error) {
    throw new BuildError(`cannot read ${sqlPath}: ${formatError(error)}`);
  }
  if (sql === "") throw new BuildError(`${sqlPath}: oracle SQL is empty`);

  return { id, fields, sql, jsonPath, sqlPath };
}

// ------------------------------------------------------------------ validation

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n... [truncated ${trimmed.length - maxChars} chars]`;
}

function inputPath(paths: Paths, spec: CsvTableSpec): string {
  const baseDir = spec.kind === "tpch" ? paths.tpchDir : paths.syntheticDir;
  return join(baseDir, spec.file);
}

function readFirstLine(filePath: string): string {
  const fileDescriptor = openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(HEADER_SNIFF_BYTES);
    const bytesRead = readSync(fileDescriptor, buffer, 0, HEADER_SNIFF_BYTES, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const newlineIndex = text.indexOf("\n");
    if (newlineIndex === -1) {
      throw new Error(`no newline found in the first ${HEADER_SNIFF_BYTES} bytes (CSV without header?)`);
    }
    const line = text.slice(0, newlineIndex);
    return line.endsWith("\r") ? line.slice(0, -1) : line;
  } finally {
    closeSync(fileDescriptor);
  }
}

/**
 * Checks every input CSV exists, is non-empty, and its header names/order match
 * contract §1 EXACTLY. The header check is load-bearing: `read_csv` with an
 * explicit `columns={...}` map reads columns positionally (observed on duckdb
 * v2.0.1), so a reordered header would silently load wrong data into wrong types.
 */
function validateInputFiles(paths: Paths): void {
  const missing: string[] = [];
  const present: Array<{ spec: CsvTableSpec; filePath: string }> = [];

  for (const spec of CSV_TABLES) {
    const filePath = inputPath(paths, spec);
    if (!existsSync(filePath)) {
      missing.push(filePath);
      continue;
    }
    let size = 0;
    try {
      size = statSync(filePath).size;
    } catch (error) {
      throw new BuildError(`cannot stat ${filePath}: ${formatError(error)}`);
    }
    if (size === 0) {
      missing.push(`${filePath} (empty file)`);
      continue;
    }
    present.push({ spec, filePath });
  }

  if (missing.length > 0) {
    const syntheticMissing = missing.some((filePath) => filePath.includes(`${join("datasets", "synthetic")}`));
    const lines = [
      `missing or empty input CSV file(s) for sf=${paths.sf}:`,
      ...missing.map((filePath) => `  - ${filePath}`),
    ];
    lines.push(`Hint: the 8 TPC-H CSVs live in datasets/tpch_sf<key>/ (sf 0.01 = foundation dir; other sf come from scripts/datasets/generate.ts).`);
    if (syntheticMissing) {
      lines.push(`Hint: the 4 synthetic overlay CSVs are produced by scripts/datasets/generate.ts (agent 1A); run it first.`);
    }
    throw new BuildError(lines.join("\n"));
  }

  const headerErrors: string[] = [];
  for (const { spec, filePath } of present) {
    let actualHeader = "";
    try {
      actualHeader = readFirstLine(filePath);
    } catch (error) {
      throw new BuildError(`cannot read header of ${filePath}: ${formatError(error)}`);
    }
    const expectedHeader = spec.columns.map(([name]) => name).join(",");
    if (actualHeader !== expectedHeader) {
      const bomHint = actualHeader.startsWith("\uFEFF") ? ` (file starts with a UTF-8 BOM — strip it)` : "";
      headerErrors.push(
        `  - ${filePath}${bomHint}\n      expected: ${expectedHeader}\n      actual:   ${actualHeader.slice(0, 300)}`,
      );
    }
  }

  if (headerErrors.length > 0) {
    throw new BuildError(
      [
        "CSV header mismatch against contract §1 (names and order must match exactly).",
        "The oracle loader uses read_csv(..., columns={...}), which maps columns BY POSITION,",
        "so a wrong header order would load values into the wrong columns:",
        ...headerErrors,
      ].join("\n"),
    );
  }
}

// --------------------------------------------------------------- duckdb runner

interface DuckResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

function resolveDuckdbBin(): string {
  const fromEnv = process.env.DUCKDB_BIN?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    if (!existsSync(fromEnv)) throw new BuildError(`DUCKDB_BIN points to a missing file: ${fromEnv}`);
    return fromEnv;
  }
  const homeBin = join(homedir(), ".duckdb", "cli", "latest", "duckdb");
  if (existsSync(homeBin)) return homeBin;
  return "duckdb"; // rely on PATH; failure is reported with an actionable hint
}

/** duckdb CLI invocations always: no stdin, piped stdout/stderr. */
type PipedProcess = Bun.Subprocess<"ignore", "pipe", "pipe">;

async function runDuckdb(command: readonly string[], label: string): Promise<DuckResult> {
  let proc: PipedProcess;
  try {
    proc = Bun.spawn([...command], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (error) {
    throw new BuildError(
      `failed to start the duckdb CLI for ${label}: ${formatError(error)}\n` +
        `Hint: add $HOME/.duckdb/cli/latest to PATH or set DUCKDB_BIN=/path/to/duckdb.`,
    );
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function readDuckdbVersion(bin: string): Promise<string> {
  const result = await runDuckdb([bin, "--version"], "duckdb --version");
  const version = (result.stdout.trim().split("\n")[0] ?? "").trim();
  if (result.exitCode !== 0 || version === "") {
    throw new BuildError(
      `could not determine the duckdb version (exit ${result.exitCode}): ${truncate(result.stderr, 1000) || "<no stderr>"}`,
    );
  }
  return version;
}

// ------------------------------------------------------------------- load phase

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function tempArtifactPaths(paths: Paths): readonly string[] {
  return [paths.tempDbPath, `${paths.tempDbPath}.wal`, `${paths.tempDbPath}.tmp`, paths.tempSqlPath];
}

function removeTempArtifacts(paths: Paths): void {
  for (const artifact of tempArtifactPaths(paths)) {
    try {
      rmSync(artifact, { recursive: true, force: true });
    } catch {
      // Best effort: a stale artifact must not stop a fresh build.
    }
  }
}

function buildLoadSql(paths: Paths): string {
  const lines: string[] = [
    "-- AUTO-GENERATED by scripts/datasets/build-oracle.ts — TEMPORARY (deleted after a successful run).",
    "-- Table names must match the frozen benchmarks/scenarios/q*.oracle.sql files.",
    "-- Columns/types come from TAHAP_A_WAVE1_CONTRACT.md §1/§4; synthetic history + updated_at stay VARCHAR.",
  ];
  for (const spec of CSV_TABLES) {
    const csvPath = inputPath(paths, spec);
    const columnList = spec.columns.map(([name, type]) => `'${name}': '${type}'`).join(", ");
    lines.push(
      `CREATE TABLE ${spec.table} AS SELECT * FROM read_csv(${sqlStringLiteral(csvPath)}, header = true, columns = {${columnList}});`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function quoteDotCommandArgument(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

async function executeLoad(bin: string, paths: Paths): Promise<void> {
  const sqlPath = paths.tempSqlPath;
  if (!existsSync(sqlPath)) throw new BuildError(`internal error: generated load script not found: ${sqlPath}`);
  const result = await runDuckdb(
    [bin, paths.tempDbPath, "-c", `.read ${quoteDotCommandArgument(sqlPath)}`],
    `load into ${paths.tempDbPath}`,
  );
  if (result.exitCode !== 0) {
    throw new BuildError(
      [
        `failed to load the input CSVs into the temporary DuckDB database (exit ${result.exitCode}).`,
        `db:     ${paths.tempDbPath}`,
        `script: ${sqlPath} (kept for debugging)`,
        `stderr:`,
        truncate(result.stderr, 3000) || "<empty>",
      ].join("\n"),
    );
  }
}

interface LoadStats {
  readonly counts: Record<string, number>;
  readonly coverage: Record<CoverageKey, number>;
}

function buildVerificationSql(): string {
  const countSelects = CSV_TABLES.map((spec) => `(SELECT COUNT(*) FROM ${spec.table}) AS ${spec.table}`);
  const coverageSelects = [
    "(SELECT COUNT(*) FROM orders o LEFT JOIN order_ext oe ON oe.order_id = o.o_orderkey WHERE oe.order_id IS NULL) AS missing_order_ext",
    "(SELECT COUNT(*) FROM customer c LEFT JOIN customer_ext ce ON ce.customer_id = c.c_custkey WHERE ce.customer_id IS NULL) AS missing_customer_ext",
    "(SELECT COUNT(*) FROM customer c LEFT JOIN profiles pr ON pr.customer_id = c.c_custkey WHERE pr.customer_id IS NULL) AS missing_profiles",
    "(SELECT COUNT(*) FROM part p LEFT JOIN stocks st ON st.part_id = p.p_partkey WHERE st.part_id IS NULL) AS missing_stocks",
    "(SELECT COUNT(*) FROM order_ext oe LEFT JOIN orders o ON o.o_orderkey = oe.order_id WHERE o.o_orderkey IS NULL) AS orphan_order_ext",
    "(SELECT COUNT(*) FROM customer_ext ce LEFT JOIN customer c ON c.c_custkey = ce.customer_id WHERE c.c_custkey IS NULL) AS orphan_customer_ext",
    "(SELECT COUNT(*) FROM profiles pr LEFT JOIN customer c ON c.c_custkey = pr.customer_id WHERE c.c_custkey IS NULL) AS orphan_profiles",
    "(SELECT COUNT(*) FROM stocks st LEFT JOIN part p ON p.p_partkey = st.part_id WHERE p.p_partkey IS NULL) AS orphan_stocks",
  ];
  return `SELECT\n  ${[...countSelects, ...coverageSelects].join(",\n  ")}\n;`;
}

function asNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new BuildError(`load verification: ${label} is not a non-negative integer (got ${JSON.stringify(value)})`);
  }
  return value;
}

async function verifyLoad(bin: string, paths: Paths): Promise<LoadStats> {
  const result = await runDuckdb(
    [bin, "-readonly", "-json", paths.tempDbPath, "-c", buildVerificationSql()],
    "load verification",
  );
  if (result.exitCode !== 0) {
    throw new BuildError(
      `load verification query failed (exit ${result.exitCode}): ${truncate(result.stderr, 3000) || "<empty stderr>"}`,
    );
  }
  const rows = parseRowsJson(result.stdout, "load verification");
  if (rows.length !== 1) {
    throw new BuildError(`load verification: expected exactly 1 result row, got ${rows.length}`);
  }
  const row = rows[0];
  if (row === undefined) throw new BuildError("load verification: missing result row");

  const counts: Record<string, number> = {};
  for (const spec of CSV_TABLES) {
    counts[spec.table] = asNonNegativeInteger(row[spec.table], `COUNT(${spec.table})`);
  }
  const coverage = {} as Record<CoverageKey, number>;
  for (const key of COVERAGE_KEYS) {
    coverage[key] = asNonNegativeInteger(row[key], key);
  }

  const zeroTables = CSV_TABLES.filter((spec) => (counts[spec.table] ?? 0) === 0);
  if (zeroTables.length > 0) {
    throw new BuildError(
      [
        "input CSV(s) loaded 0 data rows (header-only/truncated file?):",
        ...zeroTables.map((spec) => `  - table ${spec.table} <- ${inputPath(paths, spec)}`),
      ].join("\n"),
    );
  }

  return { counts, coverage };
}

function warnLoadAnomalies(paths: Paths, stats: LoadStats): void {
  const expected = KNOWN_COUNTS[paths.sf];
  if (expected !== undefined) {
    for (const [table, expectedCount] of Object.entries(expected)) {
      const actual = stats.counts[table];
      if (actual !== undefined && actual !== expectedCount) {
        console.warn(
          `[build-oracle] WARNING: ${table} rowCount=${actual}, contract §1 expects ${expectedCount} for sf=${paths.sf}`,
        );
      }
    }
  }
  for (const key of COVERAGE_KEYS) {
    const count = stats.coverage[key];
    if (count > 0) {
      console.warn(`[build-oracle] WARNING: ${count} ${COVERAGE_WARNINGS[key]}`);
    }
  }
}

// ------------------------------------------------------------------ query phase

interface ScenarioResult {
  readonly id: ScenarioId;
  readonly rowCount: number;
  readonly sha256: string;
  readonly checksum: string;
  readonly fieldTypes: Record<string, DataType>;
  readonly sampleRows: RowRecord[];
  readonly durationMs: number;
}

function parseRowsJson(stdout: string, label: string): RowRecord[] {
  const text = stdout.trim();
  if (text === "") {
    throw new BuildError(`${label}: duckdb -json produced no output (expected a JSON array)`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new BuildError(
      `${label}: duckdb -json output is not valid JSON (${formatError(error)}).\nOutput head:\n${truncate(text, 500)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new BuildError(`${label}: duckdb -json output is not a JSON array (got ${typeof parsed}).\nHead:\n${truncate(text, 500)}`);
  }
  const rows: RowRecord[] = [];
  for (let index = 0; index < parsed.length; index += 1) {
    const item: unknown = parsed[index];
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new BuildError(`${label}: duckdb -json row ${index} is not a JSON object`);
    }
    rows.push(item as RowRecord);
  }
  return rows;
}

/** Result column keys must equal expected.fields exactly (quoted SQL aliases with dots). */
function assertRowShape(rows: readonly RowRecord[], fieldTypes: Record<string, DataType>, label: string): void {
  const expectedKeys = Object.keys(fieldTypes);
  const expectedSorted = [...expectedKeys].sort();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row === undefined) continue;
    const actualSorted = Object.keys(row).sort();
    const same =
      actualSorted.length === expectedSorted.length &&
      actualSorted.every((key, keyIndex) => key === expectedSorted[keyIndex]);
    if (!same) {
      const missing = expectedKeys.filter((key) => !(key in row));
      const extra = Object.keys(row).filter((key) => !(key in fieldTypes));
      throw new BuildError(
        [
          `${label}: oracle SQL result columns do not match benchmarks/scenarios/${label}.json -> expected.fields.`,
          `  missing:  [${missing.join(", ")}]`,
          `  extra:    [${extra.join(", ")}]`,
          `  expected: [${expectedSorted.join(", ")}]`,
          `  actual:   [${actualSorted.join(", ")}]`,
        ].join("\n"),
      );
    }
  }
}

function emptyResultHint(id: ScenarioId): string {
  switch (id) {
    case "q2":
      return "Q2 must return rows: check orders.o_totalprice > 300000, synthetic customer_ext.segment='retail', order_ext.status IN ('paid','shipped').";
    case "q4":
      return "Q4 must return rows (expected 8 for sf 0.01): check orders priorities + synthetic customer_ext.segment coverage.";
    case "q3":
      return "Q3 must return rows: check orders/lineitem/part joins and synthetic customer_ext/order_ext/profiles/stocks coverage.";
    case "q1":
      return "Q1 must return rows: check customer.c_mktsegment='BUILDING' AND c_acctbal > 1000 in the TPC-H CSVs.";
  }
}

function countNullCanonicalValues(rows: readonly RowRecord[], fieldTypes: Record<string, DataType>): number {
  let nullCount = 0;
  const fields = Object.keys(fieldTypes);
  for (const row of rows) {
    for (const field of fields) {
      const type = fieldTypes[field];
      if (type !== undefined && canonicalizeValue(row[field], type) === null) nullCount += 1;
    }
  }
  return nullCount;
}

function canonicalSampleRows(
  rows: readonly RowRecord[],
  fieldTypes: Record<string, DataType>,
  limit: number,
): RowRecord[] {
  const fields = Object.keys(fieldTypes);
  const samples: RowRecord[] = [];
  for (const row of rows.slice(0, limit)) {
    const sample: RowRecord = {};
    for (const field of fields) {
      const type = fieldTypes[field];
      if (type === undefined) continue;
      sample[field] = canonicalizeValue(row[field], type);
    }
    samples.push(sample);
  }
  return samples;
}

async function runScenarioQuery(bin: string, paths: Paths, scenario: ScenarioSpec): Promise<RowRecord[]> {
  const result = await runDuckdb(
    [bin, "-readonly", "-json", paths.tempDbPath, "-c", scenario.sql],
    `oracle ${scenario.id}`,
  );
  if (result.exitCode !== 0) {
    throw new BuildError(
      [
        `${scenario.id}: duckdb failed to execute ${scenario.sqlPath} (exit ${result.exitCode}).`,
        truncate(result.stderr, 3000) || "<empty stderr>",
      ].join("\n"),
    );
  }
  return parseRowsJson(result.stdout, scenario.id);
}

async function buildScenarioResult(
  bin: string,
  paths: Paths,
  scenario: ScenarioSpec,
): Promise<ScenarioResult> {
  const startedAt = performance.now();
  const rows = await runScenarioQuery(bin, paths, scenario);
  const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;

  if (rows.length === 0) {
    throw new BuildError(`${scenario.id}: oracle query returned 0 rows. ${emptyResultHint(scenario.id)}`);
  }
  assertRowShape(rows, scenario.fields, scenario.id);

  const fieldTypes: Record<string, DataType> = { ...scenario.fields };
  const checksum = rowsChecksum(rows, fieldTypes);
  const match = /^sha256:([0-9a-f]{64})$/.exec(checksum);
  if (match === null) {
    throw new BuildError(`${scenario.id}: rowsChecksum returned an unexpected format: ${checksum}`);
  }
  const sha256 = match[1];
  if (sha256 === undefined) throw new BuildError(`${scenario.id}: could not extract the sha256 digest from ${checksum}`);

  const nullCount = countNullCanonicalValues(rows, fieldTypes);
  if (nullCount > 0) {
    console.warn(
      `[build-oracle] WARNING: ${scenario.id}: ${nullCount} canonical value(s) are NULL; TPC-H oracle rows should not contain NULLs (check CSV completeness).`,
    );
  }

  return {
    id: scenario.id,
    rowCount: rows.length,
    sha256,
    checksum,
    fieldTypes,
    sampleRows: canonicalSampleRows(rows, fieldTypes, SAMPLE_ROW_LIMIT),
    durationMs,
  };
}

// -------------------------------------------------------------------- outputs

function writeJsonFile(filePath: string, value: unknown): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  } catch (error) {
    throw new BuildError(`cannot write ${filePath}: ${formatError(error)}`);
  }
}

interface OracleFile {
  readonly scenario: ScenarioId;
  readonly sf: Sf;
  readonly rowCount: number;
  readonly sha256: string;
  readonly checksum: string;
  readonly fieldTypes: Record<string, DataType>;
  readonly sampleRows: RowRecord[];
}

interface BenchScenarioEntry {
  readonly checksum: string;
  readonly rowCount: number;
  readonly fields: Record<string, DataType>;
  readonly durationMs: number;
}

interface BenchOracleFile {
  readonly sf: Sf;
  readonly generatedAt: string;
  readonly duckdbVersion: string;
  readonly scenarios: Record<string, BenchScenarioEntry>;
}

function writeOutputs(paths: Paths, results: readonly ScenarioResult[], duckdbVersion: string): void {
  for (const result of results) {
    const oracleFile: OracleFile = {
      scenario: result.id,
      sf: paths.sf,
      rowCount: result.rowCount,
      sha256: result.sha256,
      checksum: result.checksum,
      fieldTypes: result.fieldTypes,
      sampleRows: result.sampleRows,
    };
    writeJsonFile(join(paths.oracleDir, `${result.id}.json`), oracleFile);
  }

  const scenarios: Record<string, BenchScenarioEntry> = {};
  for (const result of results) {
    scenarios[result.id] = {
      checksum: result.checksum,
      rowCount: result.rowCount,
      fields: result.fieldTypes,
      durationMs: result.durationMs,
    };
  }
  const benchOracleFile: BenchOracleFile = {
    sf: paths.sf,
    generatedAt: new Date().toISOString(),
    duckdbVersion,
    scenarios,
  };
  writeJsonFile(paths.benchOracleFile, benchOracleFile);
}

function printSummary(paths: Paths, results: readonly ScenarioResult[], duckdbVersion: string): void {
  console.log("");
  console.log(
    `[build-oracle] sf=${paths.sf} (sfKey=${paths.sfKey})  duckdb=${duckdbVersion}  tpch=${paths.tpchDir}  synthetic=${paths.syntheticDir}`,
  );
  console.log(`  scenario  rowCount  sha256[0..11]  durationMs`);
  for (const result of results) {
    console.log(
      `  ${result.id.padEnd(8)}  ${String(result.rowCount).padEnd(8)}  ${result.sha256.slice(0, 12)}    ${result.durationMs.toFixed(1)}`,
    );
  }
  console.log("");
  for (const result of results) {
    console.log(`[build-oracle] wrote ${join(paths.oracleDir, `${result.id}.json`)}`);
  }
  console.log(`[build-oracle] wrote ${paths.benchOracleFile}`);
}

// ----------------------------------------------------------------------- main

/** Temp artifacts left behind by the run (only populated on failure or --keep-temp). */
let keptArtifacts: readonly string[] = [];

function cleanupTempArtifacts(paths: Paths, keepTemp: boolean, succeeded: boolean): void {
  if (succeeded && !keepTemp) {
    removeTempArtifacts(paths);
    keptArtifacts = [];
    return;
  }
  keptArtifacts = tempArtifactPaths(paths).filter((artifact) => existsSync(artifact));
  if (succeeded) {
    console.log(`[build-oracle] temp artifacts kept (--keep-temp):`);
    for (const artifact of keptArtifacts) console.log(`  - ${artifact}`);
  }
}

/** Printed by the top-level catch after the error message (artifacts help debugging). */
function reportKeptArtifacts(): void {
  if (keptArtifacts.length === 0) return;
  console.error(`[build-oracle] temp artifacts kept for debugging:`);
  for (const artifact of keptArtifacts) console.error(`  - ${artifact}`);
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseCli(argv);
  if (options.help) {
    console.log(usage());
    return 0;
  }

  const sf = resolveSf(options.sfRaw);
  const root = resolveWorkspaceRoot();
  const paths = resolvePaths(root, sf);

  requireDirectory(
    paths.scenarioDir,
    "scenario contract",
    "Hint: run from the workspace root of dv-middleware (benchmarks/scenarios must exist).",
  );

  const scenarios = SCENARIO_IDS.map((id) => loadScenario(paths.scenarioDir, id));
  validateInputFiles(paths);

  const bin = resolveDuckdbBin();
  const duckdbVersion = await readDuckdbVersion(bin);

  try {
    mkdirSync(paths.runDir, { recursive: true });
  } catch (error) {
    throw new BuildError(`cannot create temp dir ${paths.runDir}: ${formatError(error)}`);
  }
  removeTempArtifacts(paths); // idempotent re-runs: drop any stale temp db/script

  const loadSql = buildLoadSql(paths);
  try {
    writeFileSync(paths.tempSqlPath, loadSql, "utf8");
  } catch (error) {
    throw new BuildError(`cannot write temp DuckDB load script ${paths.tempSqlPath}: ${formatError(error)}`);
  }

  let succeeded = false;
  try {
    await executeLoad(bin, paths);
    const loadStats = await verifyLoad(bin, paths);
    warnLoadAnomalies(paths, loadStats);

    const results: ScenarioResult[] = [];
    for (const scenario of scenarios) {
      results.push(await buildScenarioResult(bin, paths, scenario));
    }

    writeOutputs(paths, results, duckdbVersion);
    printSummary(paths, results, duckdbVersion);
    succeeded = true;
    return 0;
  } finally {
    cleanupTempArtifacts(paths, options.keepTemp, succeeded);
  }
}

main(process.argv)
  .then((exitCode) => {
    process.exitCode = exitCode;
  })
  .catch((error: unknown) => {
    if (error instanceof UsageError) {
      console.error(`[build-oracle] ${error.message}`);
      console.error(usage());
      process.exitCode = 2;
      return;
    }
    if (error instanceof BuildError) {
      console.error(`[build-oracle] ERROR: ${error.message}`);
      reportKeptArtifacts();
      process.exitCode = 1;
      return;
    }
    console.error("[build-oracle] UNEXPECTED ERROR:", error);
    reportKeptArtifacts();
    process.exitCode = 1;
  });
