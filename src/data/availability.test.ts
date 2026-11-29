// @vitest-environment jsdom
//
// The availability model: the cohort effective-state rule (override wins in
// both directions; absent one, on iff the cohort matches the pack's own
// version and its event has not ended), the cause map the three predicates compose into, the unavailable-id
// derivation that feeds the solver seam, pack-cohort truncation from
// provenance, and the localStorage read/write pair - whose read side must
// survive any malformed stored value, since the key is attacker-controllable
// browser state.
import { afterEach, describe, expect, it } from "vitest";
import type { Item, Machine, Recipe, RecipePack, Stoich } from "@aef/schema";
import {
  availabilityKey,
  deriveAvailability,
  effectiveCohortEnabled,
  eventCohortsOf,
  freshAvailabilitySettings,
  packCohortOf,
  latestArea,
  readStoredArea,
  readStoredDisabledRecipes,
  readStoredEventOverrides,
  unavailableCauses,
  unavailableEventItems,
  unavailableItems,
  unavailableRecipeIds,
  writeStoredArea,
  writeStoredDisabledRecipes,
  writeStoredEventOverrides,
  type AvailabilitySettings,
} from "./availability";
import { pack as shippedPack } from "./load";
import {
  EVENT_COHORT,
  EVENT_LUNG,
  EVENT_POLY,
  withEventCohort,
} from "./event-cohort.testkit";
import { solvePlanWithIntermediates } from "../solver";
import type { ItemTarget } from "./targets";
import {
  AREA_STORAGE_KEY,
  DISABLED_RECIPES_STORAGE_KEY,
  EVENT_COHORT_OVERRIDES_STORAGE_KEY,
} from "./storage-keys";

// The settings the app hands the core, with only the cohort overrides set: the
// area and manual fields are absent, so their predicates pass.
function eventsOnly(
  eventOverrides: AvailabilitySettings["eventOverrides"] = {},
): AvailabilitySettings {
  return { eventOverrides };
}

afterEach(() => {
  window.localStorage.clear();
});

// A pack small enough to reason about: one plain recipe, one recipe per event
// cohort (v1.2 off by default, v9.9 on because it matches the pack version),
// plus one item tagged with a cohort no recipe carries, to pin that cohorts
// are collected from items and recipes alike. The pack cohort is a synthetic
// v9.9 so no hand-kept ended event can switch it off.
function fixturePack(gameVersion = "v9.9.3"): RecipePack {
  const stoich = (item: string, qty: number): Stoich => ({ item, qty });
  const item = (id: string, event?: string): Item => ({
    id,
    name: id,
    category: "cat",
    icon: id,
    row: 0,
    raw: id === "ore",
    transportKind: "belt",
    ...(event !== undefined ? { event } : {}),
  });
  const recipe = (id: string, out: string, event?: string): Recipe => ({
    id,
    name: id,
    category: "cat",
    icon: id,
    row: 0,
    time: 1,
    in: [stoich("ore", 1)],
    out: [stoich(out, 1)],
    producers: ["machine"],
    ...(event !== undefined ? { event } : {}),
  });
  return {
    schemaVersion: "0.2",
    source: {
      name: "micro",
      sourceRepo: "",
      sourceCommit: "",
      gameVersion,
      extractedAt: "",
    },
    categories: [{ id: "cat", name: "cat", icon: "cat" }],
    locations: [],
    items: [
      item("ore"),
      item("bar"),
      item("coin", "v1.2"),
      item("lung", "v9.9"),
      item("token_orphan", "v1.1"),
    ],
    machines: [
      {
        id: "machine",
        name: "machine",
        icon: "machine",
        speed: 1,
        powerType: "electric",
        powerKw: 1,
        hideRate: false,
      },
    ],
    transports: [],
    recipes: [
      recipe("smelt", "bar"),
      recipe("mint_coin", "coin", "v1.2"),
      recipe("grow_lung", "lung", "v9.9"),
    ],
  };
}

describe("packCohortOf", () => {
  it("truncates the patch off the pack's game version", () => {
    expect(packCohortOf(fixturePack("v1.5.3"))).toBe("v1.5");
    expect(packCohortOf(fixturePack("v1.5"))).toBe("v1.5");
    expect(packCohortOf(fixturePack("v2.10.1"))).toBe("v2.10");
  });

  it("throws on a malformed version - it is our own build artifact", () => {
    for (const bad of ["1.5", "v1", "v1.5.3.4", "v1.5-beta", ""]) {
      expect(() => packCohortOf(fixturePack(bad))).toThrow(/game version/);
    }
  });
});

describe("eventCohortsOf", () => {
  it("collects distinct cohorts from items and recipes, sorted", () => {
    // v1.1 appears on an item only, v1.2 on both, v9.9 on both.
    expect(eventCohortsOf(fixturePack())).toEqual(["v1.1", "v1.2", "v9.9"]);
  });

  it("is empty for a pack with no event content", () => {
    const pack = fixturePack();
    pack.items = pack.items.filter((i) => i.event === undefined);
    pack.recipes = pack.recipes.filter((r) => r.event === undefined);
    expect(eventCohortsOf(pack)).toEqual([]);
  });
});

describe("effectiveCohortEnabled", () => {
  it("lets an explicit override win in both directions", () => {
    // On-cohort forced off, off-cohort forced on: the override decides.
    expect(effectiveCohortEnabled("v9.9", "v9.9", { "v9.9": false })).toBe(
      false,
    );
    expect(effectiveCohortEnabled("v1.2", "v9.9", { "v1.2": true })).toBe(true);
    // An ended pack cohort, forced on and forced off.
    expect(effectiveCohortEnabled("v1.5", "v1.5", { "v1.5": true })).toBe(true);
    expect(effectiveCohortEnabled("v1.5", "v1.5", { "v1.5": false })).toBe(
      false,
    );
  });

  it("falls back to a current pack cohort when no override is stored", () => {
    expect(effectiveCohortEnabled("v9.9", "v9.9", {})).toBe(true);
    expect(effectiveCohortEnabled("v1.2", "v9.9", {})).toBe(false);
  });

  it("defaults an ended event off even when it is the pack cohort", () => {
    // v1.5 is the shipped pack's own cohort, but its event is over.
    expect(effectiveCohortEnabled("v1.5", "v1.5", {})).toBe(false);
  });

  it("ignores overrides for other cohorts", () => {
    expect(effectiveCohortEnabled("v9.9", "v9.9", { "v1.2": true })).toBe(true);
    expect(effectiveCohortEnabled("v1.2", "v9.9", { "v9.9": true })).toBe(
      false,
    );
  });
});

// A pack whose location carriers are both exercised: `smelt` is tagged for
// the tundra alone, and `mint_coin` runs on a machine that only exists in
// jinlong. Everything else is untagged, which means everywhere.
function locatedPack(): RecipePack {
  const pack = fixturePack();
  const jinlongMachine: Machine = {
    ...pack.machines[0]!,
    id: "machine_jinlong",
    locations: ["jinlong"],
  };
  pack.machines = [...pack.machines, jinlongMachine];
  pack.recipes = pack.recipes.map((r) =>
    r.id === "smelt"
      ? { ...r, locations: ["tundra"] }
      : r.id === "mint_coin"
        ? { ...r, producers: ["machine_jinlong"] }
        : r,
  );
  return pack;
}

describe("unavailableCauses", () => {
  it("passes every predicate whose settings field is absent", () => {
    // Cohorts all on, no area, no manual set: the location carriers in the
    // pack are inert and nothing is unavailable.
    expect(
      unavailableCauses(locatedPack(), eventsOnly({ "v1.2": true })),
    ).toEqual(new Map());
  });

  it("reports an area cause for both location carriers", () => {
    const causes = unavailableCauses(locatedPack(), {
      eventOverrides: { "v1.2": true },
      area: "jinlong",
    });
    // smelt is tundra-tagged on an untagged machine; grow_lung is untagged but
    // runs on the untagged machine, so it survives.
    expect(causes.get("smelt")).toEqual({ kind: "area", area: "jinlong" });
    expect(causes.has("grow_lung")).toBe(false);

    const tundra = unavailableCauses(locatedPack(), {
      eventOverrides: { "v1.2": true },
      area: "tundra",
    });
    // mint_coin is untagged on a jinlong-only machine: the machine carrier
    // excludes it.
    expect(tundra.get("mint_coin")).toEqual({ kind: "area", area: "tundra" });
    expect(tundra.has("smelt")).toBe(false);
  });

  it("keeps a recipe whose producers disagree about a location", () => {
    const pack = locatedPack();
    pack.recipes = pack.recipes.map((r) =>
      r.id === "mint_coin"
        ? { ...r, producers: ["machine_jinlong", "machine"] }
        : r,
    );
    // One producer is jinlong-only, the other is everywhere: some producer
    // stands in the tundra, so the recipe stays available.
    expect(
      unavailableCauses(pack, {
        eventOverrides: { "v1.2": true },
        area: "tundra",
      }).has("mint_coin"),
    ).toBe(false);
  });

  it("reports a manual cause naming the recipe", () => {
    expect(
      unavailableCauses(fixturePack(), {
        eventOverrides: { "v1.2": true },
        disabledRecipeIds: new Set(["smelt"]),
      }),
    ).toEqual(new Map([["smelt", { kind: "manual", recipeId: "smelt" }]]));
  });

  it("keeps a manual disable across an area that is switched back on", () => {
    // The three predicates are independent (decision 4): while the area hides
    // a recipe the area cause wins by precedence, but the hand toggle is still
    // what remains once the area is back to all of them.
    const disabledRecipeIds = new Set(["smelt"]);
    const underArea = unavailableCauses(locatedPack(), {
      eventOverrides: { "v1.2": true },
      area: "jinlong",
      disabledRecipeIds,
    });
    expect(underArea.get("smelt")).toEqual({ kind: "area", area: "jinlong" });

    const allAreas = unavailableCauses(locatedPack(), {
      eventOverrides: { "v1.2": true },
      disabledRecipeIds,
    });
    expect(allAreas.get("smelt")).toEqual({
      kind: "manual",
      recipeId: "smelt",
    });
  });

  it("prefers the area cause when area and event both fail", () => {
    // mint_coin is off-cohort by default AND out of area under tundra.
    expect(
      unavailableCauses(locatedPack(), {
        eventOverrides: {},
        area: "tundra",
      }).get("mint_coin"),
    ).toEqual({ kind: "area", area: "tundra" });
  });

  it("prefers the event cause when event and manual both fail", () => {
    expect(
      unavailableCauses(fixturePack(), {
        eventOverrides: {},
        disabledRecipeIds: new Set(["mint_coin"]),
      }).get("mint_coin"),
    ).toEqual({ kind: "event", cohort: "v1.2" });
  });
});

// The area rule against the pack we actually ship (#124). The counts are the
// measured fallout of decision 3 and are meant to move only when the pack does:
// a bump that changes them is a fact about the game, to be re-measured and
// re-stated here rather than loosened into an inequality.
describe("unavailableCauses - area over the shipped pack", () => {
  const TOTAL_RECIPES = 290;

  // The shipped pack carries no event content, so with no hand toggle the area
  // is the only predicate that can cut a recipe.
  function survivingIds(area?: string): string[] {
    const causes = unavailableCauses(shippedPack, {
      eventOverrides: {},
      ...(area !== undefined ? { area } : {}),
    });
    return shippedPack.recipes.map((r) => r.id).filter((id) => !causes.has(id));
  }

  it("keeps 121 of 290 recipes in the tundra and 276 in jinlong", () => {
    expect(shippedPack.recipes).toHaveLength(TOTAL_RECIPES);
    expect(survivingIds("tundra")).toHaveLength(121);
    expect(survivingIds("jinlong")).toHaveLength(276);
    // No area filter at all (the core's unrestricted input, which the app
    // never passes) is not the union of the two.
    expect(survivingIds()).toHaveLength(TOTAL_RECIPES);
  });

  it("lets no settlement's coupon exchanges survive the other settlement", () => {
    // The acceptance line, asserted as both prefixes rather than inferred from
    // the counts: a count can hold while the wrong recipes are the ones cut.
    expect(
      survivingIds("tundra").filter((id) => id.startsWith("jinlong_coupon-")),
    ).toEqual([]);
    expect(
      survivingIds("jinlong").filter((id) => id.startsWith("tundra_coupon-")),
    ).toEqual([]);
    // Control: each settlement does keep its own, so the emptiness above is
    // the rule biting and not both families vanishing everywhere.
    expect(
      survivingIds("tundra").filter((id) => id.startsWith("tundra_coupon-")),
    ).toHaveLength(14);
    expect(
      survivingIds("jinlong").filter((id) => id.startsWith("jinlong_coupon-")),
    ).toHaveLength(12);
  });

  it("excludes a jinlong-tagged recipe sitting on an untagged machine", () => {
    // copper_nugget is tagged for jinlong; its furnace exists everywhere. Only
    // the recipe carrier can cut it.
    expect(survivingIds("tundra")).not.toContain("copper_nugget");
    expect(survivingIds("jinlong")).toContain("copper_nugget");
  });

  it("excludes an untagged recipe whose machines are all jinlong-only", () => {
    // liquid_plant_grass_1 carries no locations; both mix pools are jinlong.
    // Only the machine carrier can cut it.
    expect(survivingIds("tundra")).not.toContain("liquid_plant_grass_1");
    expect(survivingIds("jinlong")).toContain("liquid_plant_grass_1");
  });

  // A transfer exports from the domain whose key it spends, so only the other
  // settlement may run it. The extractor's location stamp is the whole rule;
  // the pack ships only the tundra direction.
  it("cuts every transfer_tundra_* recipe in the tundra and keeps it in jinlong", () => {
    const transfers = shippedPack.recipes.filter((r) =>
      r.producers.includes("__domain_transfer"),
    );
    expect(transfers.length).toBeGreaterThan(0);
    const tundra = unavailableCauses(shippedPack, {
      eventOverrides: {},
      area: "tundra",
    });
    const jinlong = unavailableCauses(shippedPack, {
      eventOverrides: {},
      area: "jinlong",
    });
    for (const r of transfers) {
      expect(r.id.startsWith("transfer_tundra_"), r.id).toBe(true);
      expect(tundra.get(r.id)).toEqual({ kind: "area", area: "tundra" });
      expect(jinlong.has(r.id)).toBe(false);
    }
  });
});

describe("unavailableRecipeIds", () => {
  const idsFor = (
    pack: RecipePack,
    settings: AvailabilitySettings,
  ): ReadonlySet<string> =>
    unavailableRecipeIds(unavailableCauses(pack, settings));

  it("defaults to the off-cohort recipes only (fresh browser)", () => {
    // Pack cohort is v9.9: the v1.2 recipe is off, the v9.9 recipe and the
    // non-event recipe are on.
    expect(idsFor(fixturePack(), eventsOnly())).toEqual(new Set(["mint_coin"]));
  });

  it("includes the pack cohort's recipes when it is forced off", () => {
    expect(idsFor(fixturePack(), eventsOnly({ "v9.9": false }))).toEqual(
      new Set(["mint_coin", "grow_lung"]),
    );
  });

  it("excludes everything non-event and honors a forced-on off-cohort", () => {
    expect(
      idsFor(fixturePack(), eventsOnly({ "v1.2": true, "v9.9": true })),
    ).toEqual(new Set());
    // The non-event recipe never appears under any override map.
    expect(idsFor(fixturePack(), eventsOnly({ "v9.9": false }))).not.toContain(
      "smelt",
    );
  });
});

describe("availabilityKey", () => {
  it("changes when only a cause's kind changes", () => {
    const events = availabilityKey(
      unavailableCauses(fixturePack(), eventsOnly()),
    );
    const manual = availabilityKey(
      unavailableCauses(fixturePack(), {
        eventOverrides: { "v1.2": true },
        disabledRecipeIds: new Set(["mint_coin"]),
      }),
    );
    // Same single id under both, different reason.
    expect(events).not.toBe(manual);
  });

  it("is stable across two derivations of the same settings", () => {
    expect(
      availabilityKey(unavailableCauses(fixturePack(), eventsOnly())),
    ).toBe(availabilityKey(unavailableCauses(fixturePack(), eventsOnly())));
  });
});

describe("deriveAvailability", () => {
  it("changes its key when only an item-level cohort flips", () => {
    // relic carries cohort v7.7 but its recipe is untagged, so flipping v7.7
    // leaves every recipe cause alone and moves only the item-level cause the
    // blocked-target banner reads.
    const pack = fixturePack();
    const smelt = pack.recipes.find((r) => r.id === "smelt")!;
    pack.items = [
      ...pack.items,
      {
        ...pack.items.find((i) => i.id === "bar")!,
        id: "relic",
        event: "v7.7",
      },
    ];
    pack.recipes = [
      ...pack.recipes,
      { ...smelt, id: "forge_relic", out: [{ item: "relic", qty: 1 }] },
    ];
    const off = deriveAvailability(pack, eventsOnly());
    const on = deriveAvailability(pack, eventsOnly({ "v7.7": true }));
    expect(availabilityKey(on.causes)).toBe(availabilityKey(off.causes));
    expect(off.items.get("relic")).toEqual({ kind: "event", cohort: "v7.7" });
    expect(on.items.has("relic")).toBe(false);
    expect(on.key).not.toBe(off.key);
  });

  it("is stable across two derivations of the same settings", () => {
    expect(deriveAvailability(fixturePack(), eventsOnly()).key).toBe(
      deriveAvailability(fixturePack(), eventsOnly()).key,
    );
  });
});

describe("unavailableItems", () => {
  it("defaults to the off-cohort items only, each mapped to its cause", () => {
    // Pack cohort is v9.9: coin (v1.2) is off, and so is token_orphan (v1.1)
    // - the derivation is item-driven, so an item whose cohort carries no
    // recipe still surfaces with the cohort its tiles must name.
    expect(unavailableItems(fixturePack(), eventsOnly())).toEqual(
      new Map([
        ["coin", { kind: "event", cohort: "v1.2" }],
        ["token_orphan", { kind: "event", cohort: "v1.1" }],
      ]),
    );
  });

  it("follows overrides in both directions", () => {
    // v1.2 forced on drops its item; v9.9 forced off adds the pack cohort's;
    // untouched v1.1 keeps its default-off item.
    expect(
      unavailableItems(
        fixturePack(),
        eventsOnly({ "v1.2": true, "v9.9": false }),
      ),
    ).toEqual(
      new Map([
        ["lung", { kind: "event", cohort: "v9.9" }],
        ["token_orphan", { kind: "event", cohort: "v1.1" }],
      ]),
    );
  });

  it("maps an item whose every producer is out of area to that area", () => {
    // Under the tundra only mint_coin is out of area, and it is coin's single
    // producer; bar's producer (smelt) is tundra-tagged, so bar stays clear.
    const tundra = unavailableItems(locatedPack(), {
      eventOverrides: { "v1.2": true },
      area: "tundra",
    });
    expect(tundra.get("coin")).toEqual({ kind: "area", area: "tundra" });
    expect(tundra.has("bar")).toBe(false);

    // The mirror: under jinlong smelt is the recipe carrier that fails, so bar
    // is the item that goes dark.
    const jinlong = unavailableItems(locatedPack(), {
      eventOverrides: { "v1.2": true },
      area: "jinlong",
    });
    expect(jinlong.get("bar")).toEqual({ kind: "area", area: "jinlong" });
    expect(jinlong.has("coin")).toBe(false);
  });

  it("keeps an item whose producers disagree about the area", () => {
    const pack = locatedPack();
    const minter = pack.recipes.find((r) => r.id === "mint_coin")!;
    pack.recipes = [
      ...pack.recipes,
      { ...minter, id: "mint_coin_anywhere", producers: ["machine"] },
    ];
    // The second recipe runs on the untagged machine, so coin can still be
    // made in the tundra.
    expect(
      unavailableItems(pack, {
        eventOverrides: { "v1.2": true },
        area: "tundra",
      }).has("coin"),
    ).toBe(false);
  });

  it("maps a manually disabled sole producer onto its item", () => {
    expect(
      unavailableItems(fixturePack(), {
        eventOverrides: { "v1.2": true },
        disabledRecipeIds: new Set(["smelt"]),
      }).get("bar"),
    ).toEqual({ kind: "manual", recipeId: "smelt" });
  });

  it("lets an item's own cohort win over its producers' cause", () => {
    // coin is v1.2-tagged and off by default; under the tundra its only
    // producer is also out of area. The tile speaks of the item's cohort.
    expect(
      unavailableItems(locatedPack(), { eventOverrides: {}, area: "tundra" }),
    ).toEqual(
      new Map([
        ["coin", { kind: "event", cohort: "v1.2" }],
        ["token_orphan", { kind: "event", cohort: "v1.1" }],
      ]),
    );
  });

  it("never contains non-event items, under any override map", () => {
    const map = unavailableItems(fixturePack(), eventsOnly({ "v9.9": false }));
    expect(map.has("ore")).toBe(false);
    expect(map.has("bar")).toBe(false);
    // And every cohort on empties it entirely.
    expect(
      unavailableItems(
        fixturePack(),
        eventsOnly({ "v1.1": true, "v1.2": true }),
      ),
    ).toEqual(new Map());
  });
});

// The inputs seam: the same settings, the cohort pass alone. The target picker
// asks what can be MADE here, the inputs picker what can be BROUGHT IN, and an
// area or a hand toggle only answers the first question.
describe("unavailableEventItems", () => {
  const TUNDRA: AvailabilitySettings = {
    eventOverrides: { "v1.2": true },
    area: "tundra",
  };

  it("keeps the item's own cohort and drops the producer causes", () => {
    // coin's only tundra-legal producer is missing and smelt is off by hand:
    // both causes land in the target map and neither in this one.
    const settings: AvailabilitySettings = {
      ...TUNDRA,
      disabledRecipeIds: new Set(["smelt"]),
    };
    expect(unavailableItems(locatedPack(), settings)).toEqual(
      new Map([
        ["coin", { kind: "area", area: "tundra" }],
        ["bar", { kind: "manual", recipeId: "smelt" }],
        ["token_orphan", { kind: "event", cohort: "v1.1" }],
      ]),
    );
    expect(unavailableEventItems(locatedPack(), settings)).toEqual(
      new Map([["token_orphan", { kind: "event", cohort: "v1.1" }]]),
    );
  });

  it("leaves an area-blocked shipped item importable", () => {
    // The tundra with the synthetic v1.5 cohort forced off over the shipped
    // pack, so both passes have something to say.
    const pack = withEventCohort(shippedPack);
    const settings: AvailabilitySettings = {
      eventOverrides: { [EVENT_COHORT]: false },
      area: "tundra",
    };
    // copper_nugget is jinlong-tagged, so the tundra has no producer for it -
    // which is a reason to stop offering it as a target, not as an import.
    expect(unavailableItems(pack, settings).get("copper_nugget")).toEqual({
      kind: "area",
      area: "tundra",
    });
    const inputs = unavailableEventItems(pack, settings);
    expect(inputs.has("copper_nugget")).toBe(false);
    // Nothing but a cohort can dim an input tile, whatever else is switched off.
    expect(inputs.has(EVENT_LUNG)).toBe(true);
    expect(inputs.has(EVENT_POLY)).toBe(true);
    expect(new Set([...inputs.values()].map((c) => c.kind))).toEqual(
      new Set(["event"]),
    );
  });

  it("dims nothing on the shipped pack, which carries no cohort", () => {
    // Even a stored override for the cohort that left the pack finds no item.
    expect(eventCohortsOf(shippedPack)).toEqual([]);
    for (const value of [true, false]) {
      expect(
        unavailableEventItems(shippedPack, {
          eventOverrides: { [EVENT_COHORT]: value },
          area: "tundra",
        }).size,
      ).toBe(0);
    }
  });
});

describe("stored overrides", () => {
  it("round-trips a written map", () => {
    writeStoredEventOverrides({ "v1.5": false, "v1.2": true });
    expect(readStoredEventOverrides()).toEqual({ "v1.5": false, "v1.2": true });
  });

  it("returns {} when nothing is stored", () => {
    expect(readStoredEventOverrides()).toEqual({});
  });

  it("survives malformed JSON", () => {
    window.localStorage.setItem(
      EVENT_COHORT_OVERRIDES_STORAGE_KEY,
      '{"v1.5": fal',
    );
    expect(readStoredEventOverrides()).toEqual({});
  });

  it("survives a non-object stored value", () => {
    for (const bad of ["null", "5", '"v1.5"', '["v1.5"]', "true"]) {
      window.localStorage.setItem(EVENT_COHORT_OVERRIDES_STORAGE_KEY, bad);
      expect(readStoredEventOverrides()).toEqual({});
    }
  });

  it("drops non-boolean values and keeps the booleans", () => {
    window.localStorage.setItem(
      EVENT_COHORT_OVERRIDES_STORAGE_KEY,
      '{"v1.5": false, "v1.2": "yes", "v1.1": 1, "v1.0": null}',
    );
    expect(readStoredEventOverrides()).toEqual({ "v1.5": false });
  });
});

describe("stored area", () => {
  it("round-trips an area the pack lists", () => {
    writeStoredArea("tundra");
    expect(window.localStorage.getItem(AREA_STORAGE_KEY)).toBe("tundra");
    expect(readStoredArea(shippedPack)).toBe("tundra");
  });

  it("reads an absent key as the latest settlement without writing it", () => {
    expect(readStoredArea(shippedPack)).toBe("jinlong");
    expect(window.localStorage.getItem(AREA_STORAGE_KEY)).toBeNull();
  });

  it("falls back to the latest settlement for a value the pack does not list", () => {
    // Hand-edited storage, or an area a pack bump retired: filtering against
    // an area no machine names would hide every recipe behind an empty canvas.
    for (const bad of ["", "atlantis", "TUNDRA", "[]"]) {
      window.localStorage.setItem(AREA_STORAGE_KEY, bad);
      expect(readStoredArea(shippedPack)).toBe("jinlong");
    }
  });
});

describe("latestArea", () => {
  it("is the last settlement the pack lists", () => {
    expect(latestArea(shippedPack)).toBe("jinlong");
    const newer = {
      ...shippedPack,
      locations: [
        ...shippedPack.locations,
        { id: "newer", name: "newer", icon: "newer" },
      ],
    };
    expect(latestArea(newer)).toBe("newer");
  });
});

describe("freshAvailabilitySettings", () => {
  it("matches what the stored reads return on an empty localStorage", () => {
    expect(freshAvailabilitySettings(shippedPack)).toEqual({
      eventOverrides: readStoredEventOverrides(),
      area: readStoredArea(shippedPack),
      disabledRecipeIds: readStoredDisabledRecipes(shippedPack),
    });
  });

  it("ignores choices held in localStorage", () => {
    writeStoredArea("tundra");
    writeStoredEventOverrides({ "v1.5": true });
    writeStoredDisabledRecipes(new Set(["liquid_copper"]));
    expect(freshAvailabilitySettings(shippedPack)).toEqual({
      eventOverrides: {},
      area: "jinlong",
      disabledRecipeIds: new Set(),
    });
  });
});

describe("stored disabled recipes", () => {
  it("round-trips a written set as a JSON array", () => {
    writeStoredDisabledRecipes(new Set(["liquid_copper", "copper_bottle"]));
    expect(window.localStorage.getItem(DISABLED_RECIPES_STORAGE_KEY)).toBe(
      '["copper_bottle","liquid_copper"]',
    );
    expect(readStoredDisabledRecipes(shippedPack)).toEqual(
      new Set(["copper_bottle", "liquid_copper"]),
    );
  });

  it("reads an absent key as nothing disabled", () => {
    expect(readStoredDisabledRecipes(shippedPack)).toEqual(new Set());
  });

  it("drops a stored id the pack does not carry", () => {
    // A renamed or retired recipe comes back enabled rather than switching off
    // whatever id the pack reuses (decision 4's accepted trade).
    window.localStorage.setItem(
      DISABLED_RECIPES_STORAGE_KEY,
      '["liquid_copper","recipe_that_left_the_pack"]',
    );
    expect(readStoredDisabledRecipes(shippedPack)).toEqual(
      new Set(["liquid_copper"]),
    );
  });

  it("survives malformed, non-array and non-string stored values", () => {
    for (const bad of [
      '["liquid_copper"',
      "null",
      "5",
      '"liquid_copper"',
      "{}",
    ]) {
      window.localStorage.setItem(DISABLED_RECIPES_STORAGE_KEY, bad);
      expect(readStoredDisabledRecipes(shippedPack)).toEqual(new Set());
    }
    window.localStorage.setItem(
      DISABLED_RECIPES_STORAGE_KEY,
      '["liquid_copper", 7, null, {"id":"copper_bottle"}]',
    );
    expect(readStoredDisabledRecipes(shippedPack)).toEqual(
      new Set(["liquid_copper"]),
    );
  });
});

// The acceptance line for #125 at solve level: a disabled recipe never enters a
// solution, and re-enabling reproduces the untouched solve exactly. Asserted
// over an item with three producers, so each disable leaves the plan feasible
// through the survivors instead of merely breaking it.
describe("a manual disable at solve level", () => {
  const TARGETS: ItemTarget[] = [
    { itemId: "carbon_enr_powder", ratePerSec: { num: "1", denom: "1" } },
  ];
  const ALTERNATIVES = [
    "carbon_enr_powder-carbon_powder",
    "carbon_enr_powder-plant_moss_enr_powder_1",
    "carbon_enr_powder-plant_moss_enr_powder_2",
  ];

  // Every recipe the solve actually funds, as id=rate strings: an exact,
  // order-free reading of "which recipes entered this solution and at what
  // rate", so the re-enabled run can be compared to the untouched one.
  function runningRecipes(disabled: string[]): string[] {
    const causes = unavailableCauses(shippedPack, {
      eventOverrides: {},
      disabledRecipeIds: new Set(disabled),
    });
    const full = solvePlanWithIntermediates(
      TARGETS,
      shippedPack,
      undefined,
      undefined,
      unavailableRecipeIds(causes),
    );
    return [...full.rates]
      .filter(([, rate]) => !rate.equals(0))
      .map(([id, rate]) => `${id}=${rate.toFraction()}`)
      .sort();
  }

  const untouched = runningRecipes([]);

  it("solves through exactly one of the three producers untouched", () => {
    expect(ALTERNATIVES.filter((id) => idsOf(untouched).includes(id))).toEqual([
      "carbon_enr_powder-carbon_powder",
    ]);
  });

  it("drops each producer in turn and solves through the survivors", () => {
    for (const disabled of ALTERNATIVES) {
      const ids = idsOf(runningRecipes([disabled]));
      expect(ids).not.toContain(disabled);
      // The plan still resolves through one of the other two, so the disable
      // rerouted the solve rather than emptying it.
      const used = ALTERNATIVES.filter((id) => ids.includes(id));
      expect(used).toHaveLength(1);
      expect(used[0]).not.toBe(disabled);
    }
  });

  it("reproduces the untouched solution once the recipe is re-enabled", () => {
    const disabled = runningRecipes(["carbon_enr_powder-carbon_powder"]);
    expect(disabled).not.toEqual(untouched);
    expect(runningRecipes([])).toEqual(untouched);
  });
});

function idsOf(running: string[]): string[] {
  return running.map((entry) => entry.slice(0, entry.lastIndexOf("=")));
}
