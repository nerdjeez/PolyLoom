// =============================================================================
// scripts/harness/jsonl.ts — Writer JSONL append-only + metadata run
//
// Tanggung jawab:
//   - `createJsonlWriter(path)` : append satu record JSON per baris (single
//     syscall per baris; optional fsync). Dipakai runner untuk
//     `results/<run_id>/raw.jsonl`.
//   - `readJsonl(path)`         : pembaca toleran untuk summarizer / verifikasi.
//   - `writeMeta(runDir, meta)`: atomic write (`tmp` + `rename`) `meta.json`.
//   - `makeRunId(...)` + `createRunDir(...)`: format `run_id` kontrak §2
//     `run-<YYYYMMDD-HHMMSS>-<mode>-<network>-<cache>` dan direktori hasil
//     `results/<run_id>/`.
//
// Semua fungsi sinkron berbasis `node:fs` agar bisa dipakai Bun script biasa
// maupun unit test tanpa state global. JSON selalu satu baris (tanpa newline
// mentah di dalam payload) sehingga file append-only valid per baris.
// =============================================================================

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import {
  K6_DIRNAME,
  META_FILENAME,
  RAW_FILENAME,
  RESULTS_DIRNAME,
  SUMMARY_DIRNAME,
  type CacheMode,
  type IterationRecord,
  type NetworkProfile,
  type RunMetadata,
  type RunMode,
} from "./types.ts";

// ------------------------------------------------------------------ writer
export interface JsonlWriter {
  /** Path absolut file JSONL. */
  readonly path: string;
  /** Jumlah baris yang sudah ditulis proses ini. */
  readonly count: number;
  /** Append satu record sebagai satu baris JSON. Melempar bila bukan JSON. */
  append(record: unknown): void;
  /** Flush + tutup fd (idempoten). */
  close(): void;
}

/** Serialisasi satu nilai menjadi satu baris JSON valid (tanpa newline mentah). */
export function jsonLine(value: unknown): string {
  const line = JSON.stringify(value);
  if (typeof line !== "string") {
    throw new Error(`[jsonl] nilai tidak dapat diserialisasi JSON: ${typeof value}`);
  }
  // JSON.stringify tidak pernah menghasilkan newline mentah, tetapi jaga-jaga
  // bila ada polyfill/edge case: newline di dalam string akan memecah JSONL.
  if (/[\r\n]/.test(line)) {
    throw new Error("[jsonl] hasil JSON.stringify mengandung newline mentah");
  }
  return line;
}

/**
 * Buat writer append-only untuk `path` (direktori dibuat bila belum ada).
 * `durable=true` memanggil `fsyncSync` setiap baris (lebih lambat, aman crash).
 */
export function createJsonlWriter(
  path: string,
  opts: { durable?: boolean } = {},
): JsonlWriter {
  const abs = resolve(path);
  mkdirSync(dirname(abs), { recursive: true });
  const fd = openSync(abs, "a");
  let count = 0;
  let closed = false;

  return {
    path: abs,
    get count(): number {
      return count;
    },
    append(record: unknown): void {
      if (closed) throw new Error(`[jsonl] writer sudah ditutup: ${abs}`);
      const line = jsonLine(record);
      // Satu write() untuk satu baris penuh; append-only sehingga offset
      // selalu di akhir file (atomic-ish untuk baris kecil).
      writeSync(fd, line + "\n");
      count += 1;
      if (opts.durable) fsyncSync(fd);
    },
    close(): void {
      if (closed) return;
      closed = true;
      try {
        fsyncSync(fd);
      } catch {
        // fsync pada FS yang tidak mendukung tidak boleh menggagalkan run.
      }
      closeSync(fd);
    },
  };
}

// ------------------------------------------------------------------ reader
/**
 * Baca JSONL menjadi array objek. Baris kosong/whitespace dilewati.
 * Melempar error dengan nomor baris bila ada baris bukan JSON valid.
 */
export function readJsonl<T = Record<string, unknown>>(path: string): T[] {
  const abs = resolve(path);
  if (!existsSync(abs)) throw new Error(`[jsonl] file tidak ditemukan: ${abs}`);
  const text = readFileSync(abs, "utf8").replace(/^\uFEFF/, "");
  const out: T[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch (error) {
      throw new Error(
        `[jsonl] ${abs}:${i + 1} bukan JSON valid: ${(error as Error).message}`,
      );
    }
  }
  return out;
}

/** Baca `raw.jsonl` dengan tipe skema kontrak (tanpa validasi field per field). */
export function readIterationRecords(path: string): IterationRecord[] {
  return readJsonl<IterationRecord>(path);
}

/** Hitung baris tanpa mem-parse (untuk verifikasi cepat). */
export function countJsonlLines(path: string): number {
  const abs = resolve(path);
  if (!existsSync(abs)) return 0;
  return readJsonl(abs).length;
}

// ------------------------------------------------------------------ meta
/** Tulis JSON apa pun secara atomik (`<path>.tmp-<pid>-<rand>` → rename). */
export function writeJsonAtomic(path: string, value: unknown): void {
  const abs = resolve(path);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try {
    renameSync(tmp, abs);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* best-effort */
    }
    throw error;
  }
}

/** Tulis `meta.json` (RunMetadata) ke direktori run; mengembalikan path absolut. */
export function writeMeta(runDir: string, meta: RunMetadata): string {
  const path = join(resolve(runDir), META_FILENAME);
  writeJsonAtomic(path, meta);
  return path;
}

/** Baca `meta.json` bila ada (null bila belum/tidak valid). */
export function readMeta(runDir: string): RunMetadata | null {
  const path = join(resolve(runDir), META_FILENAME);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as RunMetadata;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ run_id
/** Dompet timestamp UTC `YYYYMMDD-HHMMSS` (format kontrak §2). */
export function formatRunTimestamp(date: Date = new Date()): string {
  const iso = date.toISOString(); // 2026-12-01T01:02:03.456Z
  return (
    iso.slice(0, 4) +
    iso.slice(5, 7) +
    iso.slice(8, 10) +
    "-" +
    iso.slice(11, 13) +
    iso.slice(14, 16) +
    iso.slice(17, 19)
  );
}

/**
 * `run-<YYYYMMDD-HHMMSS>-<mode>-<network>-<cache>` (kontrak §2, tanpa spasi).
 * `now` & `suffix` dapat diinjeksi untuk unit test/run ulang deterministik.
 */
export function makeRunId(opts: {
  mode: RunMode;
  network: NetworkProfile;
  cacheMode: CacheMode;
  now?: Date;
  suffix?: string;
}): string {
  const ts = formatRunTimestamp(opts.now ?? new Date());
  const base = `run-${ts}-${opts.mode}-${opts.network}-${opts.cacheMode}`;
  return opts.suffix ? `${base}-${opts.suffix}` : base;
}

/** Direktori hasil absolut: `<repoRoot>/results/<runId>`. */
export function runDirFor(repoRoot: string, runId: string): string {
  return resolve(repoRoot, RESULTS_DIRNAME, runId);
}

export interface RunArtifacts {
  runId: string;
  /** `<repoRoot>/results/<runId>`. */
  dir: string;
  rawPath: string;
  metaPath: string;
  k6Dir: string;
  summaryDir: string;
}

/**
 * Buat direktori artefak run; bila `runId` sudah ada di disk, tambahkan suffix
 * `-2`, `-3`, … (maks 100) agar tidak menimpa hasil run sebelumnya.
 * `raw.jsonl` dibuat kosong di awal supaya downstream selalu menemukan path.
 */
export function createRunDir(
  repoRoot: string,
  runId: string,
  opts: { overwrite?: boolean } = {},
): RunArtifacts {
  const resultsRoot = resolve(repoRoot, RESULTS_DIRNAME);
  mkdirSync(resultsRoot, { recursive: true });

  let finalId = runId;
  if (!opts.overwrite) {
    for (let i = 2; i <= 100; i += 1) {
      if (!existsSync(join(resultsRoot, finalId))) break;
      finalId = `${runId}-${i}`;
    }
  }

  const dir = join(resultsRoot, finalId);
  const k6Dir = join(dir, K6_DIRNAME);
  const summaryDir = join(dir, SUMMARY_DIRNAME);
  mkdirSync(dir, { recursive: true });
  mkdirSync(k6Dir, { recursive: true });

  const rawPath = join(dir, RAW_FILENAME);
  if (!existsSync(rawPath)) writeFileSync(rawPath, "", "utf8");

  return {
    runId: finalId,
    dir,
    rawPath,
    metaPath: join(dir, META_FILENAME),
    k6Dir,
    summaryDir,
  };
}

/** Resolve path relatif terhadap root repo (absolut dibiarkan). */
export function repoTarget(repoRoot: string, target: string): string {
  return isAbsolute(target) ? target : resolve(repoRoot, target);
}
