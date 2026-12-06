// =============================================================================
// dv-middleware — Registry fault injection W2
// Endpoint admin memanggil set(); wrapper tulis memanggil consume(target)
// sebelum operasi tulis. mode=fail melempar DvError UNAVAILABLE (503) sehingga
// saga di mediator menjalankan kompensasi balik.
// =============================================================================

import { DvError } from "../contracts/modules.ts";
import type { FaultRegistry } from "../contracts/modules.ts";
import type { FaultSpec, FaultTarget } from "../contracts/types.ts";

const OFF: FaultSpec = { target: "mongodb.write", mode: "off", count: 0 };

export class InProcessFaultRegistry implements FaultRegistry {
  private spec: FaultSpec = { ...OFF };

  get(): FaultSpec {
    return { ...this.spec };
  }

  set(spec: FaultSpec): FaultSpec {
    if (spec.mode === "off") {
      this.spec = { ...OFF, target: spec.target };
      return this.get();
    }
    this.spec = { ...spec };
    return this.get();
  }

  async consume(target: FaultTarget): Promise<void> {
    const spec = this.spec;
    if (spec.mode === "off" || spec.target !== target || spec.count === 0) return;
    if (spec.count > 0) this.spec = { ...spec, count: spec.count - 1 };
    if (spec.mode === "slow") {
      await Bun.sleep(spec.latencyMs ?? 100);
      return;
    }
    throw new DvError(
      "UNAVAILABLE",
      `Fault injection aktif untuk ${target}: operasi tulis digagalkan (W2)`,
      503,
      { target, mode: spec.mode },
    );
  }
}
