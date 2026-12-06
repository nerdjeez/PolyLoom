// =============================================================================
// dv-middleware — Test hermetic untuk SqliteLocalStore (bun:test)
//
// Hanya memakai ":memory:" dan temp file di os.tmpdir() (dibersihkan afterEach):
// tanpa jaringan / DBMS / server. Mencakup skema §8, lifecycle idempotensi,
// transisi outbox + retry counter, audit, stats, WAL, close/reopen persistence.
// =============================================================================

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { IdempotencyStatus, JsonValue } from "../contracts/types.ts";
import { hashJson } from "../util/canonical.ts";
import { SqliteLocalStore } from "./sqlite.ts";

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

interface StoreStats {
  idempotency: { total: number; committed: number; compensated: number; failed: number };
  outbox: { pending: number; committed: number; compensated: number; failed: number };
  audit: { total: number };
}

function asStats(value: JsonValue): StoreStats {
  return value as unknown as StoreStats;
}

const openStores: SqliteLocalStore[] = [];
const tempDirs: string[] = [];

function memoryStore(): SqliteLocalStore {
  const store = new SqliteLocalStore(":memory:");
  openStores.push(store);
  return store;
}

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "dv-sqlite-store-"));
  tempDirs.push(dir);
  return join(dir, "mediator.db");
}

function openTempStore(path: string): SqliteLocalStore {
  const store = new SqliteLocalStore(path);
  openStores.push(store);
  return store;
}

afterEach(() => {
  while (openStores.length > 0) {
    const store = openStores.pop();
    try {
      store?.close();
    } catch {
      // sudah ditutup eksplisit oleh test
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("SqliteLocalStore (:memory:)", () => {
  test("init() idempoten; store langsung siap dipakai", () => {
    const store = memoryStore();
    expect(() => store.init()).not.toThrow();
    expect(() => store.init()).not.toThrow();
    expect(store.getIdempotency("belum-ada")).toBeNull();
    expect(store.listOutbox()).toEqual([]);
    expect(store.listAudit()).toEqual([]);
    expect(asStats(store.stats())).toEqual({
      idempotency: { total: 0, committed: 0, compensated: 0, failed: 0 },
      outbox: { pending: 0, committed: 0, compensated: 0, failed: 0 },
      audit: { total: 0 },
    });
    // ":memory:" — SQLite mengabaikan WAL (tetap "memory"); tidak boleh error,
    // synchronous tetap diset NORMAL (1).
    const pragmas = store.pragmaSnapshot();
    expect(pragmas.journalMode).toBe("memory");
    expect(pragmas.synchronous).toBe(1);
  });

  test("idempotency: baru → replay → hash berubah → COMMITTED → compensated/retry", () => {
    const store = memoryStore();
    const hashA = hashJson({ idempotencyKey: "mut-lifecycle", operations: [{ op: "insert" }] });
    const hashB = hashJson({ idempotencyKey: "mut-lifecycle", operations: [{ op: "update" }] });
    expect(hashA).not.toBe(hashB);
    expect(store.getIdempotency("mut-lifecycle")).toBeNull();

    const begin = store.beginIdempotency("mut-lifecycle", hashA);
    expect(begin.created).toBe(true);
    expect(begin.record.key).toBe("mut-lifecycle");
    expect(begin.record.requestHash).toBe(hashA);
    expect(begin.record.status).toBe("IN_PROGRESS");
    expect(begin.record.attempts).toBe(1);
    expect(begin.record.responseJson).toBeNull();
    expect(begin.record.lastError).toBeNull();
    expect(begin.record.createdAt).toMatch(ISO_UTC_RE);
    expect(begin.record.createdAt).toBe(begin.record.updatedAt);

    // Replay payload sama: bukan created baru; attempts tidak berubah.
    const replay = store.beginIdempotency("mut-lifecycle", hashA);
    expect(replay.created).toBe(false);
    expect(replay.record.status).toBe("IN_PROGRESS");
    expect(replay.record.attempts).toBe(1);
    expect(replay.record.createdAt).toBe(begin.record.createdAt);

    // Hash berubah terdeteksi lewat record.requestHash (saga → 409 CONFLICT).
    const changed = store.beginIdempotency("mut-lifecycle", hashB);
    expect(changed.created).toBe(false);
    expect(changed.record.requestHash).toBe(hashA);
    expect(changed.record.requestHash).not.toBe(hashB);

    // Sukses: simpan status + respons tersimpan untuk replay.
    const responseJson = JSON.stringify({ data: { status: "committed", idempotencyKey: "mut-lifecycle" } });
    store.updateIdempotency("mut-lifecycle", { status: "COMMITTED", responseJson });
    const committed = store.getIdempotency("mut-lifecycle");
    expect(committed?.status).toBe("COMMITTED");
    expect(committed?.responseJson).toBe(responseJson);
    expect(Date.parse(committed?.updatedAt ?? "")).toBeGreaterThanOrEqual(
      Date.parse(committed?.createdAt ?? ""),
    );

    // Replay setelah COMMITTED: record + cached response dikembalikan apa adanya.
    const committedReplay = store.beginIdempotency("mut-lifecycle", hashA);
    expect(committedReplay.created).toBe(false);
    expect(committedReplay.record.status).toBe("COMMITTED");
    expect(committedReplay.record.responseJson).toBe(responseJson);

    // Gagal → kompensasi: status COMPENSATED membuka attempt baru bagi saga.
    store.updateIdempotency("mut-lifecycle", {
      status: "COMPENSATED",
      attempts: 2,
      lastError: "mongodb.write failed",
      responseJson: null,
    });
    const compensated = store.getIdempotency("mut-lifecycle");
    expect(compensated?.status).toBe("COMPENSATED");
    expect(compensated?.attempts).toBe(2);
    expect(compensated?.lastError).toBe("mongodb.write failed");
    expect(compensated?.responseJson).toBeNull();

    const afterCompensated = store.beginIdempotency("mut-lifecycle", hashB);
    expect(afterCompensated.created).toBe(false);
    expect(afterCompensated.record.status).toBe("COMPENSATED");
    // Saga (bukan store) memutuskan boleh attempt baru untuk COMPENSATED/FAILED.
    expect(afterCompensated.record.attempts).toBe(2);

    store.updateIdempotency("mut-lifecycle", { status: "FAILED", lastError: "validation" });
    expect(store.getIdempotency("mut-lifecycle")?.status).toBe("FAILED");
  });

  test("idempotency: patch parsial hanya menyentuh field yang diberikan", () => {
    const store = memoryStore();
    store.beginIdempotency("mut-patch", "hash-1");

    store.updateIdempotency("mut-patch", { attempts: 2, lastError: "timeout" });
    let record = store.getIdempotency("mut-patch");
    expect(record?.status).toBe("IN_PROGRESS");
    expect(record?.attempts).toBe(2);
    expect(record?.lastError).toBe("timeout");
    expect(record?.responseJson).toBeNull();

    store.updateIdempotency("mut-patch", { responseJson: '{"ok":true}' });
    expect(store.getIdempotency("mut-patch")?.responseJson).toBe('{"ok":true}');
    // null eksplisit harus menghapus nilai lama (bukan diabaikan).
    store.updateIdempotency("mut-patch", { responseJson: null });
    expect(store.getIdempotency("mut-patch")?.responseJson).toBeNull();

    // Key tak dikenal: update no-op (tidak melempar) — aman dipanggil saga.
    expect(() => store.updateIdempotency("tidak-ada", { status: "FAILED" })).not.toThrow();

    // CHECK constraint skema §8 menolak status liar.
    store.beginIdempotency("mut-bogus", "hash-2");
    expect(() =>
      store.updateIdempotency("mut-bogus", { status: "BOGUS" as IdempotencyStatus }),
    ).toThrow();
  });

  test("outbox: append PENDING, filter status, urutan append, limit", () => {
    const store = memoryStore();
    const payload = JSON.stringify({
      idempotencyKey: "mut-1",
      operations: [{ op: "insert", entity: "customer", values: { "customer.customer_id": 900001 } }],
    });
    const first = store.appendOutbox({ aggregate: "mut-1", payload, status: "PENDING" });
    expect(first.eventId).toMatch(/^outbox-\d+$/);
    expect(first.status).toBe("PENDING");
    expect(first.retryCount).toBe(0);
    expect(first.payload).toBe(payload);
    expect(first.createdAt).toMatch(ISO_UTC_RE);
    expect(first.createdAt).toBe(first.updatedAt);

    const second = store.appendOutbox({ aggregate: "mut-2", payload: "{}", status: "PENDING" });
    const third = store.appendOutbox({ aggregate: "mut-3", payload: "{}", status: "COMMITTED" });
    expect(new Set([first.eventId, second.eventId, third.eventId]).size).toBe(3);

    expect(store.listOutbox().map((event) => event.eventId)).toEqual([
      first.eventId,
      second.eventId,
      third.eventId,
    ]);
    expect(store.listOutbox("PENDING").map((event) => event.eventId)).toEqual([
      first.eventId,
      second.eventId,
    ]);
    expect(store.listOutbox("COMMITTED").map((event) => event.eventId)).toEqual([third.eventId]);
    expect(store.listOutbox("COMPENSATED")).toEqual([]);
    expect(store.listOutbox(undefined, 2).map((event) => event.eventId)).toEqual([
      first.eventId,
      second.eventId,
    ]);
    expect(store.listOutbox(undefined, 0)).toEqual([]);
  });

  test("outbox: PENDING → COMMITTED/COMPENSATED/FAILED + retry counter", () => {
    const store = memoryStore();
    const event = store.appendOutbox({ aggregate: "saga-w1", payload: "{}", status: "PENDING" });

    store.updateOutbox(event.eventId, { status: "COMMITTED" });
    const committed = store.listOutbox("COMMITTED");
    expect(committed).toHaveLength(1);
    expect(committed[0]?.eventId).toBe(event.eventId);
    expect(committed[0]?.createdAt).toBe(event.createdAt);
    expect(Date.parse(committed[0]?.updatedAt ?? "")).toBeGreaterThanOrEqual(
      Date.parse(event.updatedAt),
    );
    expect(store.listOutbox("PENDING")).toEqual([]);

    // Retry: counter naik, tetap PENDING, lalu COMPENSATED (W2 fault path).
    const retryable = store.appendOutbox({
      aggregate: "saga-w2",
      payload: '{"idempotencyKey":"mut-w2"}',
      status: "PENDING",
    });
    store.updateOutbox(retryable.eventId, { retryCount: 1 });
    store.updateOutbox(retryable.eventId, { retryCount: 2, status: "PENDING" });
    const pending = store.listOutbox("PENDING");
    expect(pending).toHaveLength(1);
    expect(pending[0]?.retryCount).toBe(2);
    store.updateOutbox(retryable.eventId, {
      status: "COMPENSATED",
      payload: '{"idempotencyKey":"mut-w2","compensated":true}',
    });
    const compensated = store.listOutbox("COMPENSATED");
    expect(compensated).toHaveLength(1);
    expect(compensated[0]?.retryCount).toBe(2);
    expect(compensated[0]?.payload).toBe('{"idempotencyKey":"mut-w2","compensated":true}');

    const failed = store.appendOutbox({ aggregate: "saga-w2", payload: "{}", status: "PENDING" });
    store.updateOutbox(failed.eventId, { status: "FAILED" });
    expect(store.listOutbox("FAILED")).toHaveLength(1);

    // eventId & retryCount dari pemanggil dihormati.
    const custom = store.appendOutbox({
      aggregate: "aggregate-custom",
      payload: "{}",
      status: "PENDING",
      eventId: "outbox-custom-42",
      retryCount: 3,
    });
    expect(custom.eventId).toBe("outbox-custom-42");
    expect(custom.retryCount).toBe(3);
    expect(store.listOutbox("PENDING").map((item) => item.eventId)).toContain("outbox-custom-42");

    // Update event tak dikenal: no-op.
    expect(() => store.updateOutbox("outbox-tidak-ada", { status: "FAILED" })).not.toThrow();
  });

  test("audit: append + urutan append + before/after JSON", () => {
    const store = memoryStore();
    const first = store.appendAudit({
      actor: "alice",
      operation: "mutate:insert",
      source: "postgres",
      beforeValue: null,
      afterValue: JSON.stringify({ "customer.customer_id": 900001 }),
    });
    const second = store.appendAudit({
      actor: "bob",
      operation: "mutate:update",
      source: "mongodb",
      beforeValue: JSON.stringify({ status: "paid" }),
      afterValue: JSON.stringify({ status: "shipped" }),
    });
    const third = store.appendAudit({
      actor: "system",
      operation: "compensate",
      source: "postgres",
      beforeValue: "null",
      afterValue: null,
      logId: "audit-custom-7",
    });

    expect(first.logId).toMatch(/^audit-\d+$/);
    expect(third.logId).toBe("audit-custom-7");
    expect(first.createdAt).toMatch(ISO_UTC_RE);
    expect(store.listAudit().map((entry) => entry.logId)).toEqual([
      first.logId,
      second.logId,
      "audit-custom-7",
    ]);
    expect(store.listAudit(2).map((entry) => entry.logId)).toEqual([first.logId, second.logId]);
    expect(store.listAudit(0)).toEqual([]);
    expect(second.beforeValue).toBe(JSON.stringify({ status: "paid" }));
    expect(second.afterValue).toBe(JSON.stringify({ status: "shipped" }));
    expect(first.beforeValue).toBeNull();
    expect(third.afterValue).toBeNull();
    expect(asStats(store.stats()).audit.total).toBe(3);
  });

  test("stats(): hitungan idempotency/outbox/audit per status", () => {
    const store = memoryStore();
    store.beginIdempotency("k-committed", "h");
    store.updateIdempotency("k-committed", { status: "COMMITTED" });
    store.beginIdempotency("k-compensated", "h");
    store.updateIdempotency("k-compensated", { status: "COMPENSATED" });
    store.beginIdempotency("k-failed", "h");
    store.updateIdempotency("k-failed", { status: "FAILED" });
    store.beginIdempotency("k-in-progress", "h");

    store.appendOutbox({ aggregate: "a", payload: "{}", status: "PENDING" });
    store.appendOutbox({ aggregate: "b", payload: "{}", status: "COMMITTED" });
    store.appendOutbox({ aggregate: "c", payload: "{}", status: "COMMITTED" });
    store.appendOutbox({ aggregate: "d", payload: "{}", status: "COMPENSATED" });
    store.appendOutbox({ aggregate: "e", payload: "{}", status: "FAILED" });

    store.appendAudit({
      actor: "alice",
      operation: "query",
      source: "postgres",
      beforeValue: null,
      afterValue: "{}",
    });
    store.appendAudit({
      actor: "bob",
      operation: "mutate",
      source: "mongodb",
      beforeValue: "{}",
      afterValue: "{}",
    });

    expect(asStats(store.stats())).toEqual({
      idempotency: { total: 4, committed: 1, compensated: 1, failed: 1 },
      outbox: { pending: 1, committed: 2, compensated: 1, failed: 1 },
      audit: { total: 2 },
    });
  });

  test("close() idempoten; operasi setelah close melempar error jelas", () => {
    const store = new SqliteLocalStore(":memory:");
    store.init();
    store.beginIdempotency("k", "h");
    store.close();
    expect(() => store.close()).not.toThrow();
    expect(() => store.getIdempotency("k")).toThrow(/sudah ditutup/);
    expect(() => store.stats()).toThrow(/sudah ditutup/);
    expect(() => store.init()).toThrow(/sudah ditutup/);
  });
});

describe("SqliteLocalStore (file temp & WAL)", () => {
  test("WAL aktif untuk DB file; -wal/-shm dibersihkan saat close", () => {
    const path = tempDbPath();
    const store = openTempStore(path);
    expect(store.pragmaSnapshot()).toEqual({ journalMode: "wal", synchronous: 1 });

    // Tulis satu baris agar file WAL/SHM benar-benar terbentuk.
    store.beginIdempotency("wal-key", "hash");
    expect(existsSync(`${path}-wal`)).toBe(true);
    expect(existsSync(`${path}-shm`)).toBe(true);

    store.close();
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(existsSync(`${path}-shm`)).toBe(false);

    // journal_mode=wal persisten di header file: koneksi baru tanpa PRAGMA.
    const raw = new Database(path);
    try {
      const journal = raw.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
      expect(journal?.journal_mode).toBe("wal");
    } finally {
      raw.close();
    }
  });

  test("skema §8 persis: tabel, kolom, dan CHECK status", () => {
    const path = tempDbPath();
    const store = openTempStore(path);
    store.close();

    const raw = new Database(path);
    try {
      const tables = raw
        .query<{ name: string }, []>(
          `SELECT name FROM sqlite_master
             WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
        )
        .all()
        .map((row) => row.name);
      expect(tables).toEqual(["audit_logs", "idempotency_keys", "outbox_events"]);

      const columns = (table: string): string[] =>
        raw.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name);
      expect(columns("idempotency_keys")).toEqual([
        "key",
        "request_hash",
        "status",
        "attempts",
        "response_json",
        "last_error",
        "created_at",
        "updated_at",
      ]);
      expect(columns("outbox_events")).toEqual([
        "event_id",
        "aggregate",
        "payload",
        "status",
        "retry_count",
        "created_at",
        "updated_at",
      ]);
      expect(columns("audit_logs")).toEqual([
        "log_id",
        "actor",
        "operation",
        "source",
        "before_value",
        "after_value",
        "created_at",
      ]);

      // CHECK constraint status ditolak di level skema.
      expect(() =>
        raw
          .query(
            `INSERT INTO outbox_events
               (event_id, aggregate, payload, status, retry_count, created_at, updated_at)
             VALUES ('x', 'a', '{}', 'BOGUS', 0, 't', 't')`,
          )
          .run(),
      ).toThrow();
    } finally {
      raw.close();
    }
  });

  test("close/reopen DB file: semua data persist & sequence lanjut", () => {
    const path = tempDbPath();
    const first = openTempStore(path);
    const requestHash = hashJson({ idempotencyKey: "mut-persist", operations: [{ op: "insert" }] });
    const begin = first.beginIdempotency("mut-persist", requestHash);
    expect(begin.created).toBe(true);
    const responseJson = JSON.stringify({ data: { status: "committed" } });
    first.updateIdempotency("mut-persist", { status: "COMMITTED", responseJson });

    const event = first.appendOutbox({
      aggregate: "mut-persist",
      payload: JSON.stringify({ idempotencyKey: "mut-persist" }),
      status: "PENDING",
    });
    first.updateOutbox(event.eventId, { status: "COMMITTED" });
    const audit = first.appendAudit({
      actor: "tester",
      operation: "mutate",
      source: "postgres",
      beforeValue: null,
      afterValue: JSON.stringify({ eventId: event.eventId }),
    });
    first.close();

    const second = openTempStore(path);
    const record = second.getIdempotency("mut-persist");
    expect(record?.status).toBe("COMMITTED");
    expect(record?.requestHash).toBe(requestHash);
    expect(record?.responseJson).toBe(responseJson);
    expect(record?.attempts).toBe(1);
    expect(second.listOutbox("COMMITTED").map((item) => item.eventId)).toEqual([event.eventId]);
    expect(second.listAudit().map((entry) => entry.logId)).toEqual([audit.logId]);
    expect(asStats(second.stats())).toEqual({
      idempotency: { total: 1, committed: 1, compensated: 0, failed: 0 },
      outbox: { pending: 0, committed: 1, compensated: 0, failed: 0 },
      audit: { total: 1 },
    });

    // Replay dari DB hasil reopen (saga setelah restart mediator).
    const replay = second.beginIdempotency("mut-persist", requestHash);
    expect(replay.created).toBe(false);
    expect(replay.record.responseJson).toBe(responseJson);

    // ID baru setelah reopen melanjutkan urutan dan tidak bentrok.
    const nextEvent = second.appendOutbox({
      aggregate: "mut-persist-2",
      payload: "{}",
      status: "PENDING",
    });
    expect(nextEvent.eventId).not.toBe(event.eventId);
    expect(second.listOutbox()).toHaveLength(2);
    expect(second.pragmaSnapshot().journalMode).toBe("wal");
  });

  test("constructor membuat direktori induk DB (mis. .data/) jika belum ada", () => {
    const dir = mkdtempSync(join(tmpdir(), "dv-sqlite-nested-"));
    tempDirs.push(dir);
    const nestedPath = join(dir, "nested", "deep", "mediator.db");

    const store = openTempStore(nestedPath);
    expect(existsSync(nestedPath)).toBe(true);
    expect(store.pragmaSnapshot().journalMode).toBe("wal");
    store.appendOutbox({ aggregate: "a", payload: "{}", status: "PENDING" });
    expect(store.listOutbox("PENDING")).toHaveLength(1);
  });
});
