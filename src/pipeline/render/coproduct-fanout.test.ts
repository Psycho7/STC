import { describe, expect, it } from "vitest";
import Fraction from "fraction.js";
import { makePack } from "../../solver/closed-form-fixtures";
import type { SolvePlanFull } from "../../solver";
import type { ItemTarget } from "../../data/targets";
import { pack } from "../../data/load";
import { solveForRender } from "../solveForRender";
import { checkRenderPlan } from "./invariants";

// A producer whose two outputs are both drawn in-plan, by different consumers
// through different items, must run once at its LP rate. gas_copper_bright_clear
// makes clear and turbid gas: the clear gas feeds phase_trans_2-copper_bright,
// the turbid gas feeds the purifier, whose clear gas feeds the same
// transmuter. Minted once per consumer reach, each copy was sized to the full
// LP rate from its own item's demand, so the gas_copper_enr_heng feeder was
// billed twice its production and capProducerInputOutflow threw.

function target(itemId: string, num: string, denom: string): ItemTarget[] {
  return [{ itemId, ratePerSec: { num, denom } }];
}

// Summed execution rate of a recipe's surviving replicas.
function replicaRate(full: SolvePlanFull, recipeId: string): Fraction {
  return full.replicas
    .filter((r) => r.recipeId === recipeId && full.multipliers.has(r.id))
    .reduce((acc, r) => acc.add(r.executionRate), new Fraction(0));
}

describe("co-product fan-out outside an SCC", () => {
  it("renders copper_bright_cube clean with its gas splitter at the LP rate", () => {
    const targets = target("copper_bright_cube", "1", "2");
    const { plan, full } = solveForRender({ targets, pack });
    const violations = checkRenderPlan({
      plan,
      rates: full.rates,
      pack,
      targets,
      itemOverrides: [],
      catalystAccount: full.catalystAccount,
    }).flatMap((r) => r.violations);

    expect(violations).toEqual([]);
    expect(replicaRate(full, "gas_copper_bright_clear").toFraction()).toBe(
      full.rates.get("gas_copper_bright_clear")!.toFraction(),
    );
  });

  // Minimal shape of the same defect: P's two outputs reach C through A and B.
  // The cycle P-A-C-B-P leaves no articulation point to share P by.
  it("runs a diamond producer once at its LP rate", () => {
    const diamond = makePack(
      [
        { id: "P", time: 1, in: { raw: 1 }, out: { x: 1, y: 1 } },
        { id: "A", time: 1, in: { x: 1 }, out: { a: 1 } },
        { id: "B", time: 1, in: { y: 1 }, out: { b: 1 } },
        { id: "C", time: 1, in: { a: 1, b: 1 }, out: { c: 1 } },
      ],
      [
        { id: "raw", raw: true },
        { id: "x" },
        { id: "y" },
        { id: "a" },
        { id: "b" },
        { id: "c" },
      ],
    );
    const targets = target("c", "1", "1");
    const { plan, full } = solveForRender({ targets, pack: diamond });
    const violations = checkRenderPlan({
      plan,
      rates: full.rates,
      pack: diamond,
      targets,
      itemOverrides: [],
      catalystAccount: full.catalystAccount,
    }).flatMap((r) => r.violations);

    expect(violations).toEqual([]);
    expect(replicaRate(full, "P").toFraction()).toBe("1");
  });
});
