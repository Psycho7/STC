import { describe, expect, test } from "vitest";
import type { Recipe, RecipePack } from "@aef/schema";
import { pack } from "../data/load";
import { netSelfConsumption } from "./net-self";
import { solveLp } from "./lp";
import { isExtractionRecipe } from "../data/recipe-category";
import type { ItemTarget } from "../data/targets";

// The extraction ban keys on an empty `in` OR a mining / world-node flag, and
// the solver applies it to the NETTED pack. Both censuses below spell their
// clause out by hand instead of calling isExtractionRecipe: they have to keep
// asking the concrete question even if the predicate is later re-keyed, which
// is the drift they exist to catch.
//
// The input-less census guards the clause that has no flag behind it.
// netSelfConsumption drops an item from `in` entirely when the recipe's output
// of it exceeds its input, so a recipe whose only input is its own output would
// net to zero inputs and be banned silently. The transmuter catalysts used to
// be the near-miss here; they now sit in `catalyst`, which netting never reads,
// so no shipped recipe overlaps `in` with `out` at all and netting is the
// identity on the shipped pack. The netted assertions stay because a data
// refresh can reintroduce an overlap. If this census fails, the new id is
// either a real extractor (add it here) or a recipe the ban would wrongly
// swallow (key the predicate on something other than the netted input count).
describe("extraction-recipe pack census", () => {
  const KNOWN_EXTRACTORS = [
    "gas_inert",
    "gas_xiranite",
    "iron_ore",
    "liquid_acid",
    "liquid_water",
    "originium_ore",
    "quartz_sand",
  ];

  test("netting introduces no input-less recipe beyond the known extractors", () => {
    const inputless = (p: RecipePack): string[] =>
      p.recipes
        .filter((r) => r.in.length === 0)
        .map((r) => r.id)
        .sort();
    expect(inputless(pack)).toEqual(KNOWN_EXTRACTORS);
    expect(inputless(netSelfConsumption(pack))).toEqual(KNOWN_EXTRACTORS);
  });

  test("every known extractor produces a raw item", () => {
    const rawIds = new Set(pack.items.filter((i) => i.raw).map((i) => i.id));
    for (const id of KNOWN_EXTRACTORS) {
      const r = pack.recipes.find((x) => x.id === id)!;
      expect(r.out.every((o) => rawIds.has(o.item))).toBe(true);
    }
  });
});

// The full banned set, flags included. The two flags come from the pack, not
// from code: "mining" is upstream's own marker and "world-node" is stamped by
// the extractor onto every recipe whose producers all sit in its
// WORLD_NODE_MACHINES hand table, unioned with any upstream machine still
// carrying cost === -1 (upstream 1.5.3 dropped that sentinel).
// A pack update that adds or drops either flag changes what plans may build, so
// the whole set is pinned by id here rather than left to a count.
describe("banned-recipe pack census", () => {
  const BANNED = [
    "copper_ore-liquid_water",
    "gas_inert",
    "gas_xiranite",
    "iron_ore",
    "liquid_acid",
    "liquid_water",
    "originium_ore",
    "quartz_sand",
    "sewage-treat",
    "sewage-treat-export",
  ];

  const banned = (p: RecipePack): string[] =>
    p.recipes
      .filter(
        (r) =>
          r.in.length === 0 ||
          (r.flags ?? []).some((f) => f === "mining" || f === "world-node"),
      )
      .map((r) => r.id)
      .sort();

  test("the banned set is the same 10 recipes raw and netted", () => {
    expect(banned(pack)).toEqual(BANNED);
    expect(banned(netSelfConsumption(pack))).toEqual(BANNED);
  });

  test("the flagged extractors are exactly the ones an input count misses", () => {
    const flagged = BANNED.filter(
      (id) => pack.recipes.find((r) => r.id === id)!.in.length > 0,
    );
    expect(flagged).toEqual([
      "copper_ore-liquid_water",
      "sewage-treat",
      "sewage-treat-export",
    ]);
  });

  test("isExtractionRecipe agrees with the hand-spelled rule", () => {
    expect(
      pack.recipes
        .filter(isExtractionRecipe)
        .map((r) => r.id)
        .sort(),
    ).toEqual(BANNED);
  });
});

// The id-derived strings on the replica/render path join on `#`, `~`, `|`, `:`
// or NUL, and none of the five is escaped on the way in:
//   - replicate.ts mints a replica id as `r:<recipeId>#<n>`, and
//     logicalNodeIdForReplica swaps that `#` for `~`;
//   - outgoingEdgeKey (solver/types.ts) is `<item>|<target>`, materialize's
//     shared bucket key is `<source>|<item>`, and busRouting's flow key is
//     `<item>|<source>`;
//   - supplyShareKey and the edge-rate group key join on NUL;
//   - the render unit-id grammar under pipeline/render is `:`-separated.
// A separator character inside a recipe or item id would let two distinct
// entities mint the same string. The pipeline maps ids through the same
// constructors at every stage, so a collision does not silently drop edge
// rates - it merges two entities, which is worse and quieter.
//
// Not exhaustive over the whole codebase: tear.ts joins on spaces, assemble
// and graph on `->`, and the bisim passes on \x1F / \x1D. Those keys are
// internal to one pass and are not pinned here; extend the class if one of
// them ever leaks into an id the render layer reconstructs.
//
// Nothing validates the pack against this, so the census is the guard. The
// netted pack is checked as well because netSelfConsumption is the pack the
// solver actually runs on. If this fails, escape or reject the offending id at
// the extractor rather than loosening the assertion.
describe("id grammar pack census", () => {
  const SEPARATORS = /[#~|:\0]/;

  const offenders = (p: RecipePack): string[] =>
    [...p.recipes.map((r) => r.id), ...p.items.map((i) => i.id)]
      .filter((id) => SEPARATORS.test(id))
      .sort();

  test("no recipe or item id carries an id-grammar separator", () => {
    expect(offenders(pack)).toEqual([]);
    expect(offenders(netSelfConsumption(pack))).toEqual([]);
  });
});

// out[0] is the PRIMARY output (see the comment on Recipe.out in the extractor
// schema): shared-vs-per-consumer replica dispatch, the recipe node's title and
// the recipe-category predicates all read it, and it rests on nothing stronger
// than upstream JSON key order. Pin the pair for every multi-output recipe so a
// vendor refresh that reorders one shows up here instead of quietly moving a
// plan's topology.
//
// The netted pack is pinned too: netSelfConsumption rewrites `in` and `out`, so
// it is the second place an output could change position, and it is the pack
// the solver runs on.
describe("primary-output pack census", () => {
  const PRIMARY_OUT: Array<[string, string]> = [
    ["copper_enr", "copper_enr"],
    ["copper_nugget", "copper_nugget"],
    ["gas_copper_bright_clear", "gas_copper_bright_clear"],
    ["liquid_copper_enr", "liquid_copper_enr"],
    ["liquid_xiranite_poly", "liquid_xiranite_poly"],
    ["liquid_xiranite_poly-purifier", "liquid_xiranite_poly"],
    ["xiranite_poly", "xiranite_poly"],
  ];

  const primaryOuts = (p: RecipePack): Array<[string, string]> =>
    p.recipes
      .filter((r) => r.out.length > 1)
      .map((r): [string, string] => [r.id, r.out[0]!.item])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  test("multi-output recipes keep their primary output", () => {
    expect(primaryOuts(pack)).toEqual(PRIMARY_OUT);
    expect(primaryOuts(netSelfConsumption(pack))).toEqual(PRIMARY_OUT);
  });
});

// Catalysts and environments are extractor-authored: upstream ships no field
// for either, so both come from hand tables the extractor applies. Nothing
// downstream validates them against the pack, which makes them exactly the kind
// of data a vendor refresh can silently widen or drop. These censuses pin what
// the tables produced.
//
// The catalyst split matters to the solver: a catalyst is recycled in full, so
// it must NOT be funded as an input. Task 1 moved it out of `in`, which is why
// the self-consuming set is now empty (see net-self.test.ts) and why the graph
// walk no longer pulls a catalyst's whole production chain into every plan that
// runs a transmuter (see graph.test.ts).
describe("catalyst pack census", () => {
  const withCatalyst = pack.recipes.filter((r) => r.catalyst !== undefined);

  test("exactly the 28 transmuter recipes carry a catalyst", () => {
    expect(withCatalyst).toHaveLength(28);
    const transmuters = pack.recipes.filter((r) =>
      r.producers.some((m) => m === "phase_trans_1" || m === "phase_trans_2"),
    );
    expect(withCatalyst.map((r) => r.id).sort()).toEqual(
      transmuters.map((r) => r.id).sort(),
    );
  });

  // The catalyst is the transmuter's own working fluid, so it is a function of
  // the machine, not of the recipe. A pack where the two disagree means the
  // hand table drifted from the machine roster.
  test("the catalyst item is fixed by the producing transmuter", () => {
    const EXPECTED_BY_MACHINE = new Map([
      ["phase_trans_1", "liquid_xiranite"],
      ["phase_trans_2", "gas_xiranite"],
    ]);
    for (const r of withCatalyst) {
      expect(r.producers).toHaveLength(1);
      expect(r.catalyst).toHaveLength(1);
      expect(r.catalyst![0]!.item).toBe(
        EXPECTED_BY_MACHINE.get(r.producers[0]!),
      );
    }
  });

  // The catalyst never reappears on the input side under its own item id: that
  // is the whole point of the split, and it is what keeps the LP from funding a
  // recycled fluid. `in` may still carry the SAME item as a genuine feedstock
  // (phase_trans_1-gas_xiranite consumes liquid_xiranite 1 and recycles 0.2),
  // so the pin below is on the quantities the split produced, not on absence.
  test("the two former self-consumers keep the catalyst off both sides", () => {
    const selfCatalysing = withCatalyst
      .filter((r) => r.out.some((o) => o.item === r.catalyst![0]!.item))
      .map((r) => r.id)
      .sort();
    expect(selfCatalysing).toEqual([
      "phase_trans_1-liquid_xiranite",
      "phase_trans_2-gas_xiranite",
    ]);
    for (const id of selfCatalysing) {
      const r = pack.recipes.find((x) => x.id === id)!;
      expect(r.in.some((i) => i.item === r.catalyst![0]!.item)).toBe(false);
    }

    // The folded 1.2 entries split into a whole feedstock unit plus the
    // recycled fraction; a refresh that re-folds them shows up here.
    const folded: Array<[string, string, number, number]> = [
      ["phase_trans_1-gas_xiranite", "liquid_xiranite", 1, 0.2],
      ["phase_trans_2-xiranite_powder", "gas_xiranite", 1, 0.2],
    ];
    for (const [id, item, inQty, catQty] of folded) {
      const r = pack.recipes.find((x) => x.id === id)!;
      expect(r.in).toEqual([{ item, qty: inQty }]);
      expect(r.catalyst).toEqual([{ item, qty: catQty }]);
    }
  });
});

describe("environment pack census", () => {
  const ENVIRONMENTS: Array<[string, string]> = [
    ["gas_copper_enr-gas_inert", "stable"],
    ["gas_copper_enr2", "acidic"],
    ["gas_xiranite_enr-gas_inert", "stable"],
    ["xiranite_powder-carbon_mtl", "stable"],
  ];

  test("exactly four recipes are environment-stamped", () => {
    const stamped = pack.recipes
      .filter((r) => r.environment !== undefined)
      .map((r): [string, string] => [r.id, r.environment!])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    expect(stamped).toEqual(ENVIRONMENTS);
  });
});

// Ruling 1: `environment` is display-only. The solver must never read it - an
// environment is a placement constraint the player satisfies by siting the
// machine, not a resource the LP funds - so stripping the field from every
// recipe has to leave every solve bit-identical.
//
// The census covers solveLp specifically - the LP build and solve, not the
// wrappers above it - over the whole corpus rather than a sample: every recipe
// in the pack is driven as a single item target at rate 1 (the same enumeration
// the render corpus sweeps), solved twice, and the two results are compared on
// status, soft-feasibility and the EXACT rational rate of every active recipe.
// Recipes with no output are skipped because they cannot be a target at all.
//
// If this ever fails, some layer under solveLp started branching on the field.
// Do not relax it: move the branch out of the solver.
describe("ruling 1: the solver never reads `environment`", () => {
  function stripEnvironment(p: RecipePack): RecipePack {
    return {
      ...p,
      recipes: p.recipes.map((r) => {
        if (r.environment === undefined) return r;
        const bare: Recipe = { ...r };
        delete bare.environment;
        return bare;
      }),
    };
  }

  function signature(result: ReturnType<typeof solveLp>): string {
    return JSON.stringify({
      status: result.status,
      softFeasible: result.softFeasible,
      rates: [...result.rates]
        .map(([id, rate]) => [id, rate.toFraction()])
        .sort(),
    });
  }

  test("stripping it changes no rate in any corpus plan", () => {
    const stripped = stripEnvironment(pack);
    expect(stripped.recipes.filter((r) => r.environment !== undefined)).toEqual(
      [],
    );

    const drifted: string[] = [];
    let planned = 0;
    for (const r of pack.recipes) {
      const itemId = r.out[0]?.item;
      if (itemId === undefined) continue;
      planned++;
      const targets: ItemTarget[] = [
        { itemId, ratePerSec: { num: "1", denom: "1" } },
      ];
      const live = signature(solveLp({ targets, pack }));
      const bare = signature(solveLp({ targets, pack: stripped }));
      if (live !== bare) drifted.push(r.id);
    }

    // Guard the guard: an enumeration that silently stopped covering the pack
    // would make the comparison above pass for the wrong reason.
    expect(planned).toBe(278);
    expect(drifted).toEqual([]);
  }, 120_000);
});
