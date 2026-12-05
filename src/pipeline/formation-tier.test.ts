// Formation tiers ship side by side with no tier setting: the LP takes the top
// tier on its own, and a player on a lower tier switches the higher ones off
// with the manual recipe toggle. This pins that fallback through the same
// availability derivation and Plan-driven solve the app runs.
import { describe, expect, it } from "vitest";
import { pack } from "../data/load";
import { defaultPlan, type Plan } from "../data/plan";
import {
  deriveAvailability,
  freshAvailabilitySettings,
} from "../data/availability";
import { solveFromPlan } from "./solveForRender";

const TIER = (n: number): string =>
  `formation_magic_hui_item_copper_hui_${String(n)}`;

const PLAN: Plan = {
  ...defaultPlan(pack),
  targets: [{ itemId: "copper_hui", ratePerSec: { num: "1", denom: "1" } }],
};

// The copper_hui producers that run at a positive rate in a fresh browser's
// solve with the given recipes toggled off.
function activeProducers(disabled: readonly string[]): string[] {
  const { ids } = deriveAvailability(pack, {
    ...freshAvailabilitySettings(pack),
    disabledRecipeIds: new Set(disabled),
  });
  const solved = solveFromPlan(PLAN, undefined, ids);
  expect(solved.underDelivered).toEqual([]);
  return [...solved.full.rates]
    .filter(([id, rate]) => {
      const recipe = pack.recipes.find((r) => r.id === id);
      return (
        rate.compare(0) > 0 &&
        recipe?.out.some((o) => o.item === "copper_hui") === true
      );
    })
    .map(([id]) => id)
    .sort();
}

describe("formation tier fallback via the manual recipe toggle", () => {
  it("solves copper_hui through tier 4 by default", () => {
    expect(activeProducers([])).toEqual([TIER(4)]);
  });

  it("falls to tier 3 when tier 4 is switched off", () => {
    expect(activeProducers([TIER(4)])).toEqual([TIER(3)]);
  });

  it("falls to tier 2 when tiers 4 and 3 are switched off", () => {
    expect(activeProducers([TIER(4), TIER(3)])).toEqual([TIER(2)]);
  });
});
