// =============================================================================
// dv-middleware — Entrypoint mediator (lead/orchestrator, Tahap B)
// Jalankan: taskset -c 8-11 bun run src/index.ts
// Port/host dari config (default 127.0.0.1:8787). Graceful shutdown SIGINT/SIGTERM.
// =============================================================================

import { createApp } from "./app.ts";

async function main(): Promise<void> {
  const bundle = await createApp();
  const { app, config } = bundle;

  app.listen({ hostname: config.host, port: config.port });
  console.log(
    `[dv-middleware] mediator listen http://${config.host}:${config.port} ` +
    `(profile=${config.profile}, catalog=${bundle.catalog.catalog.catalogVersion}, ` +
    `scenarios=${bundle.scenarios.size}, auth=${config.authDisabled ? "disabled" : "bearer"})`,
  );

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[dv-middleware] ${signal} diterima — graceful shutdown…`);
    try { app.stop(); } catch { /* noop */ }
    await bundle.close();
    console.log("[dv-middleware] shutdown selesai");
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[dv-middleware] fatal:", err);
  process.exit(1);
});
