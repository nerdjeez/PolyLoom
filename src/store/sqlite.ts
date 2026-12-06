// =============================================================================
// dv-middleware — LocalStore SQLite (WAL): idempotensi, outbox, audit
//
// Implementasi `LocalStore` (src/contracts/modules.ts) di atas `bun:sqlite`.
// Skema tabel PERSIS docs/P1_CONTRACT.md §8; PRAGMA journal_mode=WAL dan
// synchronous=NORMAL. Untuk database ":memory:" SQLite mengabaikan WAL
// (journal_mode tetap "memory") — init() tidak boleh gagal karena itu.
//
// Semua transisi dipakai saga tulis (Wave 2B):
//   idempotency: IN_PROGRESS → COMMITTED | COMPENSATED | FAILED
//   outbox    : PENDING → COMMITTED | COMPENSATED | FAILED (retry_count)
// Timestamp selalu ISO-8601 UTC (`new Date().toISOString()`), JSON disimpan
// sebagai TEXT hasil `JSON.stringify` dari pemanggil.
//
// Tidak ada side effect saat import: koneksi SQLite dibuka di constructor,
// tabel dibuat di init() (idempoten; constructor memanggilnya sekali).
// =============================================================================

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type {
  AuditLogEntry,
  IdempotencyRecord,
  LocalStore,
  OutboxEvent,
} from "../contracts/modules.ts";
import type { IdempotencyStatus, JsonValue, OutboxStatus } from "../contracts/types.ts";

/** Skema tabel persis docs/P1_CONTRACT.md §8 (sumber kebenaran). */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY, request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('IN_PROGRESS','COMMITTED','COMPENSATED','FAILED')),
  attempts INTEGER NOT NULL DEFAULT 1, response_json TEXT, last_error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS outbox_events (
  event_id TEXT PRIMARY KEY, aggregate TEXT NOT NULL, payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('PENDING','COMMITTED','COMPENSATED','FAILED')),
  retry_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_logs (
  log_id TEXT PRIMARY KEY, actor TEXT NOT NULL, operation TEXT NOT NULL, source TEXT NOT NULL,
  before_value TEXT, after_value TEXT, created_at TEXT NOT NULL);
`;

/** Nilai yang boleh dibinding ke prepared statement SQLite. */
type ScalarBinding = string | number | boolean | null;
type BindingMap = Record<string, ScalarBinding>;

interface IdempotencyRow {
  key: string;
  request_hash: string;
  status: IdempotencyStatus;
  attempts: number;
  response_json: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

interface OutboxRow {
  event_id: string;
  aggregate: string;
  payload: string;
  status: OutboxStatus;
  retry_count: number;
  created_at: string;
  updated_at: string;
}

interface AuditRow {
  log_id: string;
  actor: string;
  operation: string;
  source: string;
  before_value: string | null;
  after_value: string | null;
  created_at: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function isMemoryPath(dbPath: string): boolean {
  return dbPath === "" || dbPath === ":memory:";
}

function toIdempotencyRecord(row: IdempotencyRow): IdempotencyRecord {
  return {
    key: row.key,
    requestHash: row.request_hash,
    status: row.status,
    attempts: row.attempts,
    responseJson: row.response_json,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toOutboxEvent(row: OutboxRow): OutboxEvent {
  return {
    eventId: row.event_id,
    aggregate: row.aggregate,
    payload: row.payload,
    status: row.status,
    retryCount: row.retry_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toAuditLogEntry(row: AuditRow): AuditLogEntry {
  return {
    logId: row.log_id,
    actor: row.actor,
    operation: row.operation,
    source: row.source,
    beforeValue: row.before_value,
    afterValue: row.after_value,
    createdAt: row.created_at,
  };
}

function statusCounts(rows: Array<{ status: string; n: number }>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.status, row.n);
  return counts;
}

function sumCounts(counts: Map<string, number>): number {
  let total = 0;
  for (const n of counts.values()) total += n;
  return total;
}

export class SqliteLocalStore implements LocalStore {
  private readonly dbPath: string;
  private database: Database | null = null;
  private initialized = false;
  private closed = false;
  /** Urutan event/audit dipulihkan dari jumlah baris saat init/reopen. */
  private outboxSequence = 0;
  private auditSequence = 0;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.openDatabase();
    try {
      this.init();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  // ------------------------------------------------------------- lifecycle

  /** Idempoten: membuat PRAGMA + 3 tabel §8 bila belum ada. */
  init(): void {
    if (this.initialized) return;
    const db = this.requireDatabase();
    // File DB: persist ke header ("wal"). ":memory:": SQLite mengabaikan dan
    // tetap "memory" (tidak melempar) — jangan perlakukan sebagai error.
    db.exec("PRAGMA journal_mode=WAL;");
    db.exec("PRAGMA synchronous=NORMAL;");
    db.exec(SCHEMA_SQL);
    this.outboxSequence = this.countRows(db, "outbox_events");
    this.auditSequence = this.countRows(db, "audit_logs");
    this.initialized = true;
  }

  /** Menutup koneksi; aman dipanggil berulang. WAL di-checkpoint otomatis SQLite. */
  close(): void {
    const db = this.database;
    this.database = null;
    this.initialized = false;
    this.closed = true;
    if (db !== null) db.close();
  }

  // ------------------------------------------------------------ idempotensi

  getIdempotency(key: string): IdempotencyRecord | null {
    const db = this.readyDatabase();
    const row = db
      .query<IdempotencyRow, { $key: string }>(
        `SELECT key, request_hash, status, attempts, response_json, last_error, created_at, updated_at
           FROM idempotency_keys WHERE key = $key`,
      )
      .get({ $key: key });
    return row === null ? null : toIdempotencyRecord(row);
  }

  /**
   * Atomik: insert baris baru IN_PROGRESS (attempts=1) atau kembalikan baris
   * yang sudah ada (`created=false`). Pemanggil (saga) yang memutuskan replay
   * vs CONFLICT dengan membandingkan `record.requestHash` + `status`.
   */
  beginIdempotency(key: string, requestHash: string): { created: boolean; record: IdempotencyRecord } {
    const db = this.readyDatabase();
    const now = nowIso();
    const insert = db.query<unknown, { $key: string; $hash: string; $now: string }>(
      `INSERT INTO idempotency_keys
         (key, request_hash, status, attempts, response_json, last_error, created_at, updated_at)
       VALUES ($key, $hash, 'IN_PROGRESS', 1, NULL, NULL, $now, $now)
       ON CONFLICT(key) DO NOTHING`,
    );
    const select = db.query<IdempotencyRow, { $key: string }>(
      `SELECT key, request_hash, status, attempts, response_json, last_error, created_at, updated_at
         FROM idempotency_keys WHERE key = $key`,
    );
    return db
      .transaction(() => {
        const inserted = insert.run({ $key: key, $hash: requestHash, $now: now });
        const row = select.get({ $key: key });
        if (row === null) {
          throw new Error(`SqliteLocalStore: idempotency key tidak terbaca setelah begin: ${key}`);
        }
        return { created: inserted.changes === 1, record: toIdempotencyRecord(row) };
      })
      .immediate();
  }

  updateIdempotency(
    key: string,
    patch: Partial<Pick<IdempotencyRecord, "status" | "attempts" | "responseJson" | "lastError">>,
  ): void {
    const db = this.readyDatabase();
    const sets: string[] = [];
    const params: BindingMap = { $key: key, $now: nowIso() };
    if (patch.status !== undefined) {
      sets.push("status = $status");
      params["$status"] = patch.status;
    }
    if (patch.attempts !== undefined) {
      sets.push("attempts = $attempts");
      params["$attempts"] = patch.attempts;
    }
    if (patch.responseJson !== undefined) {
      sets.push("response_json = $responseJson");
      params["$responseJson"] = patch.responseJson;
    }
    if (patch.lastError !== undefined) {
      sets.push("last_error = $lastError");
      params["$lastError"] = patch.lastError;
    }
    sets.push("updated_at = $now");
    db.query<unknown, BindingMap>(
      `UPDATE idempotency_keys SET ${sets.join(", ")} WHERE key = $key`,
    ).run(params);
  }

  // ------------------------------------------------------------------ outbox

  appendOutbox(
    event: Pick<OutboxEvent, "aggregate" | "payload" | "status"> & {
      eventId?: string;
      retryCount?: number;
    },
  ): OutboxEvent {
    const db = this.readyDatabase();
    const now = nowIso();
    const retryCount = event.retryCount ?? 0;
    return db
      .transaction(() => {
        const eventId =
          event.eventId === undefined || event.eventId === ""
            ? this.nextOutboxId(db)
            : event.eventId;
        db.query<unknown, BindingMap>(
          `INSERT INTO outbox_events
             (event_id, aggregate, payload, status, retry_count, created_at, updated_at)
           VALUES ($eventId, $aggregate, $payload, $status, $retryCount, $now, $now)`,
        ).run({
          $eventId: eventId,
          $aggregate: event.aggregate,
          $payload: event.payload,
          $status: event.status,
          $retryCount: retryCount,
          $now: now,
        });
        return {
          eventId,
          aggregate: event.aggregate,
          payload: event.payload,
          status: event.status,
          retryCount,
          createdAt: now,
          updatedAt: now,
        };
      })
      .immediate();
  }

  updateOutbox(
    eventId: string,
    patch: Partial<Pick<OutboxEvent, "status" | "retryCount" | "payload">>,
  ): void {
    const db = this.readyDatabase();
    const sets: string[] = [];
    const params: BindingMap = { $eventId: eventId, $now: nowIso() };
    if (patch.status !== undefined) {
      sets.push("status = $status");
      params["$status"] = patch.status;
    }
    if (patch.retryCount !== undefined) {
      sets.push("retry_count = $retryCount");
      params["$retryCount"] = patch.retryCount;
    }
    if (patch.payload !== undefined) {
      sets.push("payload = $payload");
      params["$payload"] = patch.payload;
    }
    sets.push("updated_at = $now");
    db.query<unknown, BindingMap>(
      `UPDATE outbox_events SET ${sets.join(", ")} WHERE event_id = $eventId`,
    ).run(params);
  }

  /** Urut append (rowid) supaya proses outbox FIFO deterministik. */
  listOutbox(status?: OutboxStatus, limit?: number): OutboxEvent[] {
    const db = this.readyDatabase();
    let sql = `SELECT event_id, aggregate, payload, status, retry_count, created_at, updated_at
                 FROM outbox_events`;
    const params: BindingMap = {};
    if (status !== undefined) {
      sql += ` WHERE status = $status`;
      params["$status"] = status;
    }
    sql += ` ORDER BY rowid ASC`;
    if (limit !== undefined && Number.isFinite(limit)) {
      sql += ` LIMIT $limit`;
      params["$limit"] = Math.max(0, Math.trunc(limit));
    }
    return db
      .query<OutboxRow, BindingMap>(sql)
      .all(params)
      .map(toOutboxEvent);
  }

  // ------------------------------------------------------------------- audit

  appendAudit(
    entry: Omit<AuditLogEntry, "logId" | "createdAt"> & { logId?: string },
  ): AuditLogEntry {
    const db = this.readyDatabase();
    const now = nowIso();
    return db
      .transaction(() => {
        const logId =
          entry.logId === undefined || entry.logId === ""
            ? this.nextAuditId(db)
            : entry.logId;
        db.query<unknown, BindingMap>(
          `INSERT INTO audit_logs
             (log_id, actor, operation, source, before_value, after_value, created_at)
           VALUES ($logId, $actor, $operation, $source, $beforeValue, $afterValue, $now)`,
        ).run({
          $logId: logId,
          $actor: entry.actor,
          $operation: entry.operation,
          $source: entry.source,
          $beforeValue: entry.beforeValue,
          $afterValue: entry.afterValue,
          $now: now,
        });
        return {
          logId,
          actor: entry.actor,
          operation: entry.operation,
          source: entry.source,
          beforeValue: entry.beforeValue,
          afterValue: entry.afterValue,
          createdAt: now,
        };
      })
      .immediate();
  }

  /** Ekstensi di luar interface (debug/test): audit terbaru, urut append. */
  listAudit(limit?: number): AuditLogEntry[] {
    const db = this.readyDatabase();
    let sql = `SELECT log_id, actor, operation, source, before_value, after_value, created_at
                 FROM audit_logs ORDER BY rowid ASC`;
    const params: BindingMap = {};
    if (limit !== undefined && Number.isFinite(limit)) {
      sql += ` LIMIT $limit`;
      params["$limit"] = Math.max(0, Math.trunc(limit));
    }
    return db
      .query<AuditRow, BindingMap>(sql)
      .all(params)
      .map(toAuditLogEntry);
  }

  // ------------------------------------------------------------------- stats

  stats(): JsonValue {
    const db = this.readyDatabase();
    const idempotency = statusCounts(
      db.query<{ status: string; n: number }, []>(
        `SELECT status, COUNT(*) AS n FROM idempotency_keys GROUP BY status`,
      ).all(),
    );
    const outbox = statusCounts(
      db.query<{ status: string; n: number }, []>(
        `SELECT status, COUNT(*) AS n FROM outbox_events GROUP BY status`,
      ).all(),
    );
    const audit = db
      .query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM audit_logs`)
      .get();
    return {
      idempotency: {
        total: sumCounts(idempotency),
        committed: idempotency.get("COMMITTED") ?? 0,
        compensated: idempotency.get("COMPENSATED") ?? 0,
        failed: idempotency.get("FAILED") ?? 0,
      },
      outbox: {
        pending: outbox.get("PENDING") ?? 0,
        committed: outbox.get("COMMITTED") ?? 0,
        compensated: outbox.get("COMPENSATED") ?? 0,
        failed: outbox.get("FAILED") ?? 0,
      },
      audit: { total: audit === null ? 0 : audit.n },
    };
  }

  // ---------------------------------------------------------- diagnostik

  /** Ekstensi (test/health): mode jurnal & level sinkronisasi efektif koneksi. */
  pragmaSnapshot(): { journalMode: string; synchronous: number } {
    const db = this.readyDatabase();
    const journal = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
    const synchronous = db.query<{ synchronous: number }, []>("PRAGMA synchronous").get();
    return {
      journalMode: journal === null ? "unknown" : journal.journal_mode,
      synchronous: synchronous === null ? -1 : synchronous.synchronous,
    };
  }

  // --------------------------------------------------------------- internal

  private openDatabase(): void {
    if (this.database !== null) return;
    if (!isMemoryPath(this.dbPath)) {
      // Pastikan direktori induk (mis. .data/) ada sebelum SQLite membuat file.
      mkdirSync(dirname(resolve(this.dbPath)), { recursive: true });
    }
    this.database = new Database(isMemoryPath(this.dbPath) ? ":memory:" : this.dbPath, {
      create: true,
    });
  }

  private requireDatabase(): Database {
    if (this.closed) {
      throw new Error("SqliteLocalStore: database sudah ditutup (buat instance baru)");
    }
    this.openDatabase();
    const db = this.database;
    if (db === null) throw new Error("SqliteLocalStore: gagal membuka database");
    return db;
  }

  private readyDatabase(): Database {
    const db = this.requireDatabase();
    this.init();
    return db;
  }

  private countRows(db: Database, table: "outbox_events" | "audit_logs"): number {
    const row = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get();
    return row === null ? 0 : row.n;
  }

  private nextOutboxId(db: Database): string {
    let candidate = "";
    do {
      this.outboxSequence += 1;
      candidate = `outbox-${this.outboxSequence}`;
    } while (
      db
        .query<{ one: number }, { $id: string }>(
          `SELECT 1 AS one FROM outbox_events WHERE event_id = $id`,
        )
        .get({ $id: candidate }) !== null
    );
    return candidate;
  }

  private nextAuditId(db: Database): string {
    let candidate = "";
    do {
      this.auditSequence += 1;
      candidate = `audit-${this.auditSequence}`;
    } while (
      db
        .query<{ one: number }, { $id: string }>(
          `SELECT 1 AS one FROM audit_logs WHERE log_id = $id`,
        )
        .get({ $id: candidate }) !== null
    );
    return candidate;
  }
}
