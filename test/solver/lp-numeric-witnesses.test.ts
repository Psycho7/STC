import { afterEach, describe, expect, it } from "vitest";
import Fraction from "fraction.js";
import {
  latestArea,
  unavailableCauses,
  unavailableRecipeIds,
} from "../../src/data/availability";
import { pack } from "../../src/data/load";
import { loadPlan, type ItemOverride } from "../../src/data/plan";
import type { ItemTarget } from "../../src/data/targets";
import {
  extractionTuning,
  solveLp,
  type LpPassReport,
  type LpResult,
} from "../../src/solver/lp";
import { netSelfConsumption } from "../../src/solver/net-self";
import { SCENARIOS } from "../e2e/scenarios";

// Plans whose extracted result used to carry a deficit the LP never left: a
// phantom SHORTFALL built by float noise, not by a real lack of supply.
//  - Rounded primals: the engine rounds every primal to 1e-8, and a
//    __domain_transfer column moves hundreds of units per execution, so its
//    balance rows came out a few 1e-6 off and read as a deficit.
//  - Snap: each rate was snapped on its own within a 1e-6 window onto a nearby
//    small-denominator rational, and a row whose rates legitimately carry large
//    denominators no longer closed.

const netted = netSelfConsumption(pack);

function targetsOf(id: string): ItemTarget[] {
  const scenario = SCENARIOS.find((s) => s.id === id);
  if (scenario === undefined) throw new Error(`no scenario ${id}`);
  return scenario.targets;
}

function capped(itemId: string, num: string, denom: string): ItemOverride[] {
  return [{ itemId, ratePerSec: { num, denom } }];
}

function deficitIds(r: LpResult): string[] {
  return [...r.deficit.keys()].sort();
}

describe("exact tableau primals: no phantom deficit", () => {
  it("battery5 with iron_ore capped at 48/min", () => {
    const r = solveLp({
      targets: targetsOf("battery5"),
      pack: netted,
      itemOverrides: capped("iron_ore", "48", "60"),
    });
    expect(deficitIds(r)).toEqual([]);
    expect(r.softFeasible).toBe(true);
  });

  it("multi6 with iron_ore capped at 270/min", () => {
    const r = solveLp({
      targets: targetsOf("multi6"),
      pack: netted,
      itemOverrides: capped("iron_ore", "270", "60"),
    });
    expect(deficitIds(r)).toEqual([]);
    expect(r.softFeasible).toBe(true);
  });
});

describe("exact dyadic snap: no phantom deficit", () => {
  // The same cap as the window-0 witness below, read at the default snap
  // window. The draw must sit on the cap, or the rates carry no large
  // denominators and nothing is tested.
  it("copper-script43 with copper_ore capped at 500019/10000 per second", () => {
    const r = solveLp({
      targets: targetsOf("copper-script43"),
      pack: netted,
      itemOverrides: capped("copper_ore", "500019", "10000"),
    });
    expect(r.draws.get("copper_ore")?.equals(new Fraction(500019, 10000))).toBe(
      true,
    );
    expect(deficitIds(r)).toEqual([]);
    expect(r.softFeasible).toBe(true);
  });

  it("copper-script43 with copper_ore capped at 2323/min names only the real shortfall", () => {
    const r = solveLp({
      targets: targetsOf("copper-script43"),
      pack: netted,
      itemOverrides: capped("copper_ore", "2323", "60"),
    });
    expect(deficitIds(r)).toEqual(["equip_script_4_3"]);
    expect(r.softFeasible).toBe(false);
  });

  // The share link of the n60 plan less its 11 v1.5 event targets, which left
  // the pack with game 1.7.
  it("many-n60 with every target at 1/7 of its rate", async () => {
    const n60 =
      "#v1.H4sIAAAAAAAAA6WVy2rDMBBF_2XWSRs_Gif-g-4KXYYgxtLYUatIiqyQlpB_LyZ9kEUpndkYYThH0tWMdIaI-hXaDZA3vSVn5hqdvu9R55BscNjBDBZ35fTFquuaFRGuqmpdNE1fdFWHhSmW_XKhNfXNar0oNWxnkDENlEdoN2ewmfaPBlroQs6OjOpDMKqAGSTM9ETpmTS0Z_DHPbQw_Tfkw3V8ucx-E5RSQSUV1FLBg0CQSKtdFMX4qSjlikquqOUKTpwaUxe8Ip9EsIrhZEjg2GfHh_mThxgpqWuOUn7u7OFojYoOfVZDwnFkleef0pIv1fuY-TSzSr7hUkbLVy8-6ckhW8ULCjL0x2EgweQhCfbO77L0PmZ03PL5oeVLEAvGHTnOTUWHo41q1MnGzLoVbgSlVFBJBbVYIE-hludQs5LorcvTZcprpwFHhdoaJnrtRhHM7MRbQck0WE8pM9kTZvbW32xCbzP3xL5wbnZuernZz88V_8fLs718APJHCALbDAAA";
    const outcome = await loadPlan(n60, pack);
    if (outcome.kind === "error") throw new Error("n60 plan did not load");
    const targets = outcome.plan.targets.map((t) => {
      const rate = new Fraction(t.ratePerSec.num)
        .div(t.ratePerSec.denom)
        .div(7);
      return {
        ...t,
        ratePerSec: { num: rate.n.toString(), denom: rate.d.toString() },
      };
    });
    const r = solveLp({ targets, pack: netted });
    expect(deficitIds(r)).toEqual([]);
    expect(r.softFeasible).toBe(true);
  });
});

describe("window-0 re-snap: a mis-snapped row closes", () => {
  // At a 1e-6 snap window the cs43 copper_ore 500019/10000 witness mis-snaps
  // a rate on the copper_nugget row. The repair loop must re-read the row's
  // live producers and consumers exactly before it reports a deficit. (The
  // game 1.7 copper route cut the plan's ore demand to 101/2, so the cap sits
  // just under that now; 604395/10000 no longer binds.)
  const defaults = { ...extractionTuning };
  afterEach(() => {
    Object.assign(extractionTuning, defaults);
  });

  function solveWitness(): LpResult {
    extractionTuning.plainSnapRel = 1e-6;
    return solveLp({
      targets: targetsOf("copper-script43"),
      pack: netted,
      itemOverrides: capped("copper_ore", "500019", "10000"),
    });
  }

  it("leaves no copper_nugget deficit with the re-snap", () => {
    expect(deficitIds(solveWitness())).not.toContain("copper_nugget");
  });

  it("reports the copper_nugget deficit without the re-snap", () => {
    extractionTuning.exactResnap = false;
    expect(deficitIds(solveWitness())).toContain("copper_nugget");
  });
});

describe("tie-break passes: no pass-1 fallback", () => {
  // Without pass 1's idle big-M columns, the engine's boundary and lex vertices
  // for these plans leave a deficit at about -1e-9 that buys one cost unit
  // (crystal_enr_powder rerouted from cost 4 to cost 5). Clamped to 0 it costs
  // pass 1's optimum + 1, so both tie-breaks failed the cost check and the
  // result fell back to pass 1. solveLp must keep a tie-break pass.
  it.each([
    ["crystal", "boundary"],
    ["equip4", "lex"],
  ] as const)("%s keeps the %s pass", (id, kept) => {
    const reports: LpPassReport[] = [];
    solveLp({
      targets: targetsOf(id),
      pack: netted,
      unavailableRecipeIds: unavailableRecipeIds(
        unavailableCauses(pack, { eventOverrides: {}, area: latestArea(pack) }),
      ),
      onPass: (r) => reports.push(r),
    });
    const final = reports.filter((r) => r.acceptedFinal);
    expect(
      final.map((r) => r.pass),
      JSON.stringify(reports),
    ).toEqual([kept]);
  });
});
