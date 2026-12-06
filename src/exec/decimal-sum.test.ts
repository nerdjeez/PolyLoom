// Regression test (Tahap D scale-up): SUM/AVG decimal mediator harus EKSAK
// (integer scaling 1e5) agar checksum kanonik 5 desimal deterministik terhadap
// urutan baris pada volume besar (bug SF1 q4 proposed: revenue ~2,6e9, 7.773 suku).
import { describe, expect, test } from "bun:test";
import { groupAggregate } from "./aggregate.ts";
import { canonicalizeValue } from "../util/canonical.ts";

const sumAgg = [{ fn: "sum" as const, field: "total", as: "revenue" }];
const types = { total: "decimal" as const };

function rowsFrom(values: number[]) {
  return values.map((total) => ({ total }));
}
/** Nilai 2dp yang jika dijumlahkan sebagai float dapat meleset di digit ke-5. */
const VALUES = Array.from({ length: 7773 }, (_, i) => 300_000.0 + (i % 97) + ((i * 37) % 100) / 100);

describe("SUM decimal eksak pada volume besar (regresi SF1 q4)", () => {
  test("hasil sama untuk 12 permutasi urutan baris", () => {
    const expected = (() => {
      let units = 0n;
      for (const v of VALUES) units += BigInt(Math.round(v * 100_000));
      return Number(units) / 100_000;
    })();
    const expectedCanonical = canonicalizeValue(expected, "decimal");
    expect(String(expectedCanonical)).toBe(String(canonicalizeValue(expected, "decimal")));
    for (let seed = 0; seed < 12; seed++) {
      const shuffled = [...VALUES].sort((a, b) => {
        const ha = (a * 2654435761 + seed * 40503) % 4294967296;
        const hb = (b * 2654435761 + seed * 40503) % 4294967296;
        return ha - hb;
      });
      const out = groupAggregate(rowsFrom(shuffled), [], sumAgg, types);
      expect(out.length).toBe(1);
      expect(String(canonicalizeValue(out[0]!.revenue, "decimal"))).toBe(String(expectedCanonical));
    }
  });

  test("AVG decimal juga deterministik (urutan tidak berpengaruh)", () => {
    const agg = [{ fn: "avg" as const, field: "total", as: "avg_total" }];
    const a = groupAggregate(rowsFrom(VALUES), [], agg, types)[0]!;
    const b = groupAggregate(rowsFrom([...VALUES].reverse()), [], agg, types)[0]!;
    expect(String(canonicalizeValue(a.avg_total, "decimal"))).toBe(String(canonicalizeValue(b.avg_total, "decimal")));
  });
});
