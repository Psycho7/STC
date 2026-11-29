import { describe, expect, it } from "vitest";
import { solveLp, type LpPassReport } from "./lp";
import { assertOptimal } from "./optimality";
import { netSelfConsumption } from "./net-self";
import { pack } from "../data/load";
import type { ItemTarget } from "../data/targets";

// The optimality screen forces one inactive recipe to cost 0 and re-solves.
// For a formation item that makes a lower tier free while the top tier still
// costs 1, so pass 1 costs only the feed (1/2 at 1/2 per second). In the
// frozen boundary pass a deficit the engine leaves at -5e-10 (inside its 1e-8
// row tolerance) carries the 1e9 deficit weight in the cost_cap row, buys 0.5
// cost units and swaps the free tier for the top one. The cost check rejects
// that vertex, and the retry with the idle big-M transfers back in trips the
// engine's ratio test: the top tier comes back basic at -666.

const netted = netSelfConsumption(pack);

function target(itemId: string, num: string, denom: string): ItemTarget[] {
  return [{ itemId, ratePerSec: { num, denom } }];
}

describe("forced-candidate re-solve on formation tiers", () => {
  // Both tie-break passes are rejected: the boundary retry for its -666 primal
  // (and its cost), the lex retry because the engine reports it infeasible. So
  // pass 1 is kept, which already runs only the free tier.
  it("falls back to pass 1 when a lower xiranite_ming tier is free", () => {
    const passes: LpPassReport[] = [];
    const r = solveLp({
      targets: target("xiranite_ming", "1", "2"),
      pack: netted,
      recipeCosts: new Map([["formation_magic_ming_item_xiranite_ming_3", 0]]),
      onPass: (p) => passes.push(p),
    });

    expect(r.softFeasible).toBe(true);
    expect(
      r.rates.get("formation_magic_ming_item_xiranite_ming_3")?.toFraction(),
    ).toBe("5/6");
    expect(r.rates.has("formation_magic_ming_item_xiranite_ming_4")).toBe(
      false,
    );
    expect(passes.find((p) => p.acceptedFinal)?.pass).toBe("primary");
  });

  it.each([
    ["xiranite_ming", "1", "2"],
    ["xiranite_ming", "1", "1"],
    ["xiranite_hui", "1", "2"],
    ["xiranite_hui", "1", "1"],
    ["xiranite_enr_heng", "1", "2"],
    ["xiranite_enr_heng", "1", "1"],
  ])("screens %s at %s/%s without a negative primal", (item, num, denom) => {
    const result = assertOptimal({
      targets: target(item, num, denom),
      pack: netted,
    });

    expect(result).toEqual({ ok: true, violations: [] });
  });
});
