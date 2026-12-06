import { Client as PgClient } from "pg";
import mysql from "mysql2/promise";
import { MongoClient } from "mongodb";
import Redis from "ioredis";

type Check = { name: string; fn: () => Promise<void> };

const checks: Check[] = [
  {
    name: "PostgreSQL",
    fn: async () => {
      const c = new PgClient({
        connectionString: "postgresql://admin:password123@127.0.0.1:5432/dv_rel",
        connectionTimeoutMillis: 5000,
      });
      await c.connect();
      try { await c.query("SELECT 1"); } finally { await c.end(); }
    },
  },
  {
    name: "MySQL",
    fn: async () => {
      const c = await mysql.createConnection({
        host: "127.0.0.1", port: 3306, user: "root",
        password: "password123", database: "dv_mysql", connectTimeout: 5000,
      });
      try { await c.query("SELECT 1"); } finally { await c.end(); }
    },
  },
  {
    name: "MongoDB",
    fn: async () => {
      const c = new MongoClient(
        "mongodb://admin:password123@127.0.0.1:27017/?authSource=admin",
        { serverSelectionTimeoutMS: 5000 }
      );
      await c.connect();
      try { await c.db("admin").command({ ping: 1 }); } finally { await c.close(); }
    },
  },
  {
    name: "Redis",
    fn: async () => {
      const r = new Redis({ host: "127.0.0.1", port: 6379, connectTimeout: 5000, maxRetriesPerRequest: 1 });
      try {
        const res = await r.ping();
        if (res !== "PONG") throw new Error(`Unexpected: ${res}`);
      } finally { r.disconnect(); }
    },
  },
];

let failed = 0;
for (const { name, fn } of checks) {
  const t0 = performance.now();
  try {
    await fn();
    console.log(`[OK]   ${name.padEnd(11)} ${(performance.now() - t0).toFixed(1)} ms`);
  } catch (err) {
    failed++;
    console.error(`[FAIL] ${name.padEnd(11)} ${(err as Error).message}`);
  }
}
process.exit(failed > 0 ? 1 : 0);
