import { describe, expect, test, beforeAll } from "bun:test";
import { resolve } from "node:path";
import {
  akeItemId,
  akeMachineId,
  deriveEnvironments,
  joinAndAssert,
  loadAkeData,
  type AkeJoin,
  type AkeMiner,
  type AkeSnapshot,
} from "./akedata.ts";
import { WORLD_NODE_MACHINES, main as runExtractor } from "./extract.ts";
import type { Item, Machine, Recipe } from "./schema.ts";

// The rows the extract validated, before the omitted transfer direction left
// them: the join and its direction checks run on these.
let pack: { items: Item[]; machines: Machine[]; recipes: Recipe[] };
let ake: AkeSnapshot;
let join: AkeJoin;
let rows: { items: Item[]; machines: Machine[]; recipes: Recipe[] };
// Every item id the event-cohorts ledger names, whatever the cohort.
let eventItems: Set<string>;

const EVENT_COHORTS_PATH = resolve(
  import.meta.dir,
  "../../../data/aef/event-cohorts.json",
);

beforeAll(async () => {
  ({ validated: pack } = await runExtractor({ write: false }));
  ake = await loadAkeData();
  rows = { items: pack.items, machines: pack.machines, recipes: pack.recipes };
  join = joinAndAssert(rows, ake);
  const ledger = (await Bun.file(EVENT_COHORTS_PATH).json()) as {
    cohorts: Record<string, string[]>;
  };
  eventItems = new Set(Object.values(ledger.cohorts).flat());
});

// Replace one row of one table, leaving every other row shared. The flip tests
// below each break exactly one derivable field this way and expect the join to
// name the row it broke.
function flip<T>(
  table: Record<string, T>,
  id: string,
  patch: Partial<T>,
): Record<string, T> {
  const row = table[id];
  if (!row) throw new Error(`test fixture: no row ${id}`);
  return { ...table, [id]: { ...row, ...patch } };
}

// Remove one row of one table. Used to prove the join refuses to run with a
// shrunken snapshot instead of quietly skipping the rows it can no longer see.
function drop<T>(table: Record<string, T>, id: string): Record<string, T> {
  if (!table[id]) throw new Error(`test fixture: no row ${id}`);
  const rest = { ...table };
  delete rest[id];
  return rest;
}

function expectThrows(broken: AkeSnapshot, named: string): void {
  expect(() => joinAndAssert(rows, broken)).toThrow(new RegExp(named));
}

// The pack-side counterpart of flip, for the branches a snapshot edit cannot
// reach because the assertion above them fires first.
function packWithMachine(id: string, patch: Partial<Machine>) {
  return {
    ...rows,
    machines: rows.machines.map((m) => (m.id === id ? { ...m, ...patch } : m)),
  };
}

// The pack-side counterpart of flip, by recipe id. The side-table shape checks
// read the pack row against the table, so a shape only the pack can spell has
// to be broken here.
function packWithRecipe(id: string, patch: Partial<Recipe>) {
  if (!rows.recipes.some((r) => r.id === id)) {
    throw new Error(`test fixture: no recipe ${id}`);
  }
  return {
    ...rows,
    recipes: rows.recipes.map((r) => (r.id === id ? { ...r, ...patch } : r)),
  };
}

// The unmatched families, named by their producers: no game table carries a
// coupon exchange, a purification gate or a hub transfer.
function unmatchedFamily(r: Recipe): string | undefined {
  if (r.producers.some((p) => p.startsWith("settlement-"))) return "coupon";
  if (r.producers.includes("__domain_transfer")) return "domain-transfer";
  if (r.producers.some((p) => WORLD_NODE_MACHINES.includes(p))) return "gate";
  return undefined;
}

describe("join shape", () => {
  test("153 craft matches in pass 1, none ambiguous", () => {
    expect(join.crafts.size).toBe(153);
    expect(join.ambiguous).toEqual([]);
  });

  test("27 recipes resolve from the multi-producer and side tables", () => {
    expect(join.sideTable.size).toBe(27);
    const byTable: Record<string, number> = {};
    for (const table of join.sideTable.values()) {
      byTable[table] = (byTable[table] ?? 0) + 1;
    }
    expect(byTable).toEqual({
      FactoryMachineCraftTable: 8,
      FactoryMinerTable: 4,
      FactoryGasMinerTable: 2,
      FactoryFluidPumpInTable: 2,
      FactoryFluidConsumeTable: 4,
      FactoryFuelItemTable: 7,
    });
  });

  test("the unmatched recipes are exactly the transfer, coupon and gate rows", () => {
    const expected = pack.recipes.filter(
      (r) => unmatchedFamily(r) !== undefined,
    );
    const byFamily: Record<string, number> = {};
    for (const r of expected) {
      const family = unmatchedFamily(r)!;
      byFamily[family] = (byFamily[family] ?? 0) + 1;
    }
    expect(byFamily).toEqual({
      "domain-transfer": 153,
      coupon: 26,
      gate: 2,
    });
    expect(expected).toHaveLength(181);
    expect([...join.unmatchedRecipes].sort()).toEqual(
      expected.map((r) => r.id).sort(),
    );
  });

  test("every recipe lands in exactly one bucket", () => {
    expect(
      join.crafts.size +
        join.sideTable.size +
        join.formationCrafts.size +
        join.unmatchedRecipes.length,
    ).toBe(pack.recipes.length);
  });

  test("only the coupon and key items fail to join", () => {
    expect([...join.unmatchedItems].sort()).toEqual([
      "domain_key_jinlong",
      "domain_key_tundra",
      "jinlong_coupon",
      "tundra_coupon",
    ]);
  });

  test("only the transfer, gate, settlement and formation machines fail to join", () => {
    expect([...join.unmatchedMachines].sort()).toEqual([
      "__domain_transfer",
      "formation_magic_heng_1",
      "formation_magic_heng_2",
      "formation_magic_hui_1",
      "formation_magic_hui_2",
      "formation_magic_hui_3",
      "formation_magic_hui_4",
      "formation_magic_ming_1",
      "formation_magic_ming_2",
      "formation_magic_ming_3",
      "formation_magic_ming_4",
      "liquid_clean_gate",
      "liquid_recycle_gate",
      "settlement-jinlong_coupon",
      "settlement-tundra_coupon",
    ]);
  });

  test("an item the snapshot drops fails the join", () => {
    const item = pack.items.find((i) => ake.items[akeItemId(i.id)])!;
    expectThrows(
      { ...ake, items: drop(ake.items, akeItemId(item.id)) },
      item.id,
    );
  });

  test("a machine the snapshot drops fails the join", () => {
    const machine = pack.machines.find(
      (m) => ake.buildings[akeMachineId(m.id)],
    )!;
    expectThrows(
      { ...ake, buildings: drop(ake.buildings, akeMachineId(machine.id)) },
      machine.id,
    );
  });

  test("a craft the snapshot drops fails the join", () => {
    const [recipeId, craftId] = [...join.crafts.entries()][0]!;
    expectThrows({ ...ake, crafts: drop(ake.crafts, craftId) }, recipeId);
  });

  test("an ordinary craft whose ingredients drift fails the join", () => {
    // The stoichiometry is the join key, so a drifted ingredient count does not
    // report a disagreement - it stops the recipe matching at all. Only the
    // unmatched-set assertion catches that.
    const [recipeId, craftId] = [...join.crafts.entries()].find(
      ([, id]) => (ake.crafts[id]!.ingredients[0]?.group.length ?? 0) > 0,
    )!;
    const craft = ake.crafts[craftId]!;
    const [first, ...rest] = craft.ingredients[0]!.group;
    const ingredients = [
      { group: [{ ...first!, count: first!.count + 1 }, ...rest] },
      ...craft.ingredients.slice(1),
    ];
    expectThrows(
      { ...ake, crafts: flip(ake.crafts, craftId, { ingredients }) },
      recipeId,
    );
  });

  test("all 28 catalyst recipes match in pass 1", () => {
    // The extractor lifts the transmuter charge off `in` before the join runs,
    // which is the shape the craft table already has, so the catalyst rows need
    // no pass of their own.
    const catalyst = pack.recipes.filter((r) => r.catalyst);
    expect(catalyst).toHaveLength(28);
    expect(
      catalyst.filter((r) => r.producers.includes("phase_trans_1")),
    ).toHaveLength(12);
    expect(
      catalyst.filter((r) => r.producers.includes("phase_trans_2")),
    ).toHaveLength(16);
    for (const r of catalyst) {
      expect(join.crafts.has(r.id)).toBe(true);
    }
  });
});

describe("derivable fields disagree loudly", () => {
  test("craft time", () => {
    const [recipeId, craftId] = [...join.crafts.entries()][0]!;
    const craft = ake.crafts[craftId]!;
    expectThrows(
      {
        ...ake,
        crafts: flip(ake.crafts, craftId, {
          progressRound: craft.progressRound + 1,
        }),
      },
      recipeId,
    );
  });

  test("miner time", () => {
    expectThrows(
      { ...ake, miners: flip(ake.miners, "miner_2", { msPerRound: 4000 }) },
      "originium_ore",
    );
  });

  test("power-station fuel time", () => {
    expectThrows(
      {
        ...ake,
        fuelItems: flip(ake.fuelItems, "item_originium_ore", {
          progressRound: 9,
        }),
      },
      "power_originium_ore",
    );
  });

  test("power-generation usage", () => {
    expectThrows(
      {
        ...ake,
        fuelItems: flip(ake.fuelItems, "item_originium_ore", {
          powerProvide: 51,
        }),
      },
      "power_originium_ore",
    );
  });

  test("stack size", () => {
    const item = pack.items.find((i) => i.stack !== undefined)!;
    expectThrows(
      {
        ...ake,
        items: flip(ake.items, akeItemId(item.id), {
          maxBackpackStackCount: 7,
        }),
      },
      item.id,
    );
  });

  test("transport phase", () => {
    const item = pack.items.find((i) => i.transportKind === "belt")!;
    expectThrows(
      {
        ...ake,
        factoryItems: flip(ake.factoryItems, akeItemId(item.id), {
          phaseType: 2,
        }),
      },
      item.id,
    );
  });

  test("unknown transport phase", () => {
    const item = pack.items.find((i) => i.transportKind === "belt")!;
    expectThrows(
      {
        ...ake,
        factoryItems: flip(ake.factoryItems, akeItemId(item.id), {
          phaseType: 9,
        }),
      },
      item.id,
    );
  });

  test("power draw", () => {
    const machine = electricMachine();
    const row = ake.buildings[akeMachineId(machine.id)]!;
    expectThrows(
      {
        ...ake,
        buildings: flip(ake.buildings, akeMachineId(machine.id), {
          powerConsume: row.powerConsume + 1,
        }),
      },
      machine.id,
    );
  });

  test("power type", () => {
    const machine = electricMachine();
    expectThrows(
      {
        ...ake,
        buildings: flip(ake.buildings, akeMachineId(machine.id), {
          needPower: false,
        }),
      },
      machine.id,
    );
  });

  test("unexpected recommended domain", () => {
    const machine = pack.machines.find(
      (m) => m.locations && ake.buildings[akeMachineId(m.id)],
    )!;
    expectThrows(
      {
        ...ake,
        buildings: flip(ake.buildings, akeMachineId(machine.id), {
          recommendDomains: ["domain_1"],
        }),
      },
      machine.id,
    );
  });

  test("locations", () => {
    // Both domain values are ones the rule accepts, so the throw comes from the
    // locations comparison rather than the domain check above it.
    const machine = pack.machines.find(
      (m) => m.locations && ake.buildings[akeMachineId(m.id)],
    )!;
    expect(machine.locations).toEqual(["jinlong"]);
    expectThrows(
      {
        ...ake,
        buildings: flip(ake.buildings, akeMachineId(machine.id), {
          recommendDomains: [],
        }),
      },
      machine.id,
    );
  });

  test("burner power draw", () => {
    // A burner's expected draw is null whatever powerConsume says, so only a
    // pack-side value reaches that branch; needPower is left alone so the
    // powerType check above passes.
    const broken = packWithMachine("miner_4", { powerKw: 5 });
    expect(ake.buildings[akeMachineId("miner_4")]!.needPower).toBe(false);
    expect(() => joinAndAssert(broken, ake)).toThrow(/miner_4/);
  });

  test("missing footprint", () => {
    // No carve-out: a joined machine without a size disagrees with the table.
    const broken = {
      ...rows,
      machines: rows.machines.map((m) => {
        if (m.id !== "miner_2") return m;
        const stripped = { ...m };
        delete stripped.size;
        return stripped;
      }),
    };
    expect(() => joinAndAssert(broken, ake)).toThrow(/miner_2/);
  });

  test("footprint", () => {
    const machine = pack.machines.find(
      (m) => m.size && ake.buildings[akeMachineId(m.id)],
    )!;
    const row = ake.buildings[akeMachineId(machine.id)]!;
    expectThrows(
      {
        ...ake,
        buildings: flip(ake.buildings, akeMachineId(machine.id), {
          range: { ...row.range, width: row.range.width + 1 },
        }),
      },
      machine.id,
    );
  });

  test("domain-transfer hub value", () => {
    const transfer = pack.recipes.find((r) =>
      r.producers.includes("__domain_transfer"),
    )!;
    const itemId = akeItemId(transfer.out[0]!.item);
    expectThrows(
      {
        ...ake,
        factoryItems: flip(ake.factoryItems, itemId, {
          value: ake.factoryItems[itemId]!.value + 1,
        }),
      },
      transfer.id,
    );
  });

  test("domain-transfer member set", () => {
    const transfer = pack.recipes.find((r) =>
      r.producers.includes("__domain_transfer"),
    )!;
    const packItemId = transfer.out[0]!.item;
    expectThrows(
      {
        ...ake,
        factoryItems: flip(ake.factoryItems, akeItemId(packItemId), {
          losslessDomainIds: [],
        }),
      },
      packItemId,
    );
  });
});

describe("domain transfer directions", () => {
  // Each direction spends its own key, so the keys name the directions.
  const KEY_BY_PREFIX: Record<string, string> = {
    transfer_tundra_: "domain_key_tundra",
    transfer_jinlong_: "domain_key_jinlong",
  };
  const KEYS = Object.values(KEY_BY_PREFIX);

  function transfers(): Recipe[] {
    return pack.recipes.filter((r) =>
      r.producers.includes("__domain_transfer"),
    );
  }

  test("62 tundra and 91 jinlong transfers are validated", () => {
    const byPrefix: Record<string, number> = {};
    for (const r of transfers()) {
      const prefix = Object.keys(KEY_BY_PREFIX).find((p) => r.id.startsWith(p));
      expect(prefix, r.id).toBeDefined();
      byPrefix[prefix!] = (byPrefix[prefix!] ?? 0) + 1;
    }
    expect(byPrefix).toEqual({ transfer_tundra_: 62, transfer_jinlong_: 91 });
  });

  test("no transfer pair forms a free loop", () => {
    // Every transfer spends exactly one key, its own direction's, and nothing
    // in the pack makes a key, so no chain of transfers can fund itself.
    for (const r of transfers()) {
      const prefix = Object.keys(KEY_BY_PREFIX).find((p) =>
        r.id.startsWith(p),
      )!;
      expect(r.in, r.id).toEqual([{ item: KEY_BY_PREFIX[prefix]!, qty: 1 }]);
      expect(
        r.out.some((s) => KEYS.includes(s.item)),
        r.id,
      ).toBe(false);
    }
    const keyProducers = pack.recipes.filter((r) =>
      r.out.some((s) => KEYS.includes(s.item)),
    );
    expect(keyProducers).toEqual([]);
  });

  test("the three ores transfer in both directions", () => {
    for (const ore of ["originium_ore", "quartz_sand", "iron_ore"]) {
      for (const prefix of Object.keys(KEY_BY_PREFIX)) {
        expect(
          transfers().some((r) => r.id === `${prefix}${ore}`),
          `${prefix}${ore}`,
        ).toBe(true);
      }
    }
  });

  test("a transfer spending the other direction's key fails the join", () => {
    const broken = packWithRecipe("transfer_jinlong_iron_ore", {
      in: [{ item: "domain_key_tundra", qty: 1 }],
    });
    expect(() => joinAndAssert(broken, ake)).toThrow(
      /transfer_jinlong_iron_ore/,
    );
  });

  test("a recipe that produces a domain key fails the join", () => {
    // A coupon exchange joins nothing, so the throw has to come from the key
    // check rather than from a recipe that stopped matching its craft.
    const recipe = rows.recipes.find((r) =>
      r.producers.includes("settlement-jinlong_coupon"),
    )!;
    const broken = packWithRecipe(recipe.id, {
      out: [...recipe.out, { item: "domain_key_jinlong", qty: 1 }],
    });
    expect(() => joinAndAssert(broken, ake)).toThrow(/domain_key_jinlong/);
  });

  test("a jinlong-only item that loses its jinlong domain fails the join", () => {
    expectThrows(
      {
        ...ake,
        factoryItems: flip(ake.factoryItems, akeItemId("copper_nugget"), {
          losslessDomainIds: [],
        }),
      },
      "copper_nugget",
    );
  });

  test("an item that gains a tundra domain without a tundra transfer fails the join", () => {
    expectThrows(
      {
        ...ake,
        factoryItems: flip(ake.factoryItems, akeItemId("copper_nugget"), {
          losslessDomainIds: ["domain_1", "domain_2"],
        }),
      },
      "copper_nugget",
    );
  });
});

describe("byproduct crafts", () => {
  // The one craft with a byproduct: two clear outcomes, two turbid at 50%.
  const RECIPE = "gas_copper_bright_clear";
  const CRAFT = "gas_reactor_gas_copper_bright_clear_1";

  test("the expected-value row joins its craft in pass 1", () => {
    expect(join.crafts.get(RECIPE)).toBe(CRAFT);
    expect(rows.recipes.find((r) => r.id === RECIPE)!.out).toEqual([
      { item: "gas_copper_bright_clear", qty: 1 },
      { item: "gas_copper_bright_turbid", qty: 1 },
    ]);
  });

  test("a changed byproduct prob fails the join", () => {
    const craft = ake.crafts[CRAFT]!;
    expectThrows(
      {
        ...ake,
        crafts: flip(ake.crafts, CRAFT, {
          byproduct: { ...craft.byproduct, prob: 25 },
        }),
      },
      RECIPE,
    );
  });

  test("a changed byproduct count fails the join", () => {
    const craft = ake.crafts[CRAFT]!;
    expectThrows(
      {
        ...ake,
        crafts: flip(ake.crafts, CRAFT, {
          byproduct: { ...craft.byproduct, count: 4 },
        }),
      },
      RECIPE,
    );
  });

  test("a changed outcome count fails the join", () => {
    const craft = ake.crafts[CRAFT]!;
    const [outcome] = craft.outcomes[0]!.group;
    expectThrows(
      {
        ...ake,
        crafts: flip(ake.crafts, CRAFT, {
          outcomes: [{ group: [{ ...outcome!, count: 4 }] }],
        }),
      },
      RECIPE,
    );
  });

  // A byproduct beside two outcomes has no expected-value reading the pack
  // can carry. It only matters when a pack recipe would have to join it.
  function besideTwoOutcomes(craftId: string, ingredient?: string) {
    const craft = ake.crafts[craftId]!;
    const [outcome] = craft.outcomes[0]!.group;
    return {
      ...craft,
      gasEnv: 0,
      outcomes: [{ group: [outcome!, { ...outcome!, id: "item_iron_ore" }] }],
      ...(ingredient !== undefined
        ? { ingredients: [{ group: [{ id: ingredient, count: 1 }] }] }
        : {}),
    };
  }

  test("an unspellable craft no pack recipe would join is indexed, not thrown on", () => {
    const UNJOINED = "synthetic_byproduct_beside_two_outcomes";
    const broken = {
      ...ake,
      crafts: {
        ...ake.crafts,
        [UNJOINED]: besideTwoOutcomes(CRAFT, "item_no_such_ingredient"),
      },
    };
    const joined = joinAndAssert(rows, broken);
    expect(joined.crafts.get(RECIPE)).toBe(CRAFT);
    expect([...joined.crafts.values()]).not.toContain(UNJOINED);
  });

  test("an unspellable craft a pack recipe would have to join fails the join", () => {
    expect(() =>
      joinAndAssert(rows, {
        ...ake,
        crafts: { ...ake.crafts, [CRAFT]: besideTwoOutcomes(CRAFT) },
      }),
    ).toThrow(new RegExp(`recipe ${RECIPE} would have to join craft ${CRAFT}`));
  });
});

describe("formation join", () => {
  const RECIPE = "formation_magic_hui_item_copper_hui_4";

  function formationRecipes(): Recipe[] {
    return pack.recipes.filter((r) => r.flags?.includes("formation"));
  }

  test("all 20 formation recipes join the magic_balancer_1 craft of their id", () => {
    const formation = formationRecipes();
    expect(formation).toHaveLength(20);
    expect(join.formationCrafts.size).toBe(20);
    for (const r of formation) {
      expect(join.formationCrafts.get(r.id)).toBe(r.id);
      expect(ake.crafts[r.id]!.machineId).toBe("magic_balancer_1");
    }
  });

  test("no formation recipe falls into the unmatched set", () => {
    for (const r of formationRecipes()) {
      expect(join.unmatchedRecipes).not.toContain(r.id);
    }
  });

  test("a formation recipe with no craft of its id fails the join", () => {
    expectThrows({ ...ake, crafts: drop(ake.crafts, RECIPE) }, RECIPE);
  });

  test("a formation craft whose ingredient drifts fails the join", () => {
    const craft = ake.crafts[RECIPE]!;
    const [first] = craft.ingredients[0]!.group;
    expectThrows(
      {
        ...ake,
        crafts: flip(ake.crafts, RECIPE, {
          ingredients: [{ group: [{ ...first!, id: "item_xiranite_powder" }] }],
        }),
      },
      RECIPE,
    );
  });

  test("a formation craft whose outcome drifts fails the join", () => {
    const craft = ake.crafts[RECIPE]!;
    const [first] = craft.outcomes[0]!.group;
    expectThrows(
      {
        ...ake,
        crafts: flip(ake.crafts, RECIPE, {
          outcomes: [{ group: [{ ...first!, id: "item_copper_ming" }] }],
        }),
      },
      RECIPE,
    );
  });

  test("a formation craft on another machine fails the join", () => {
    expectThrows(
      { ...ake, crafts: flip(ake.crafts, RECIPE, { machineId: "furnance_1" }) },
      RECIPE,
    );
  });

  test("a formation craft time drift fails the join", () => {
    const craft = ake.crafts[RECIPE]!;
    expectThrows(
      {
        ...ake,
        crafts: flip(ake.crafts, RECIPE, {
          progressRound: craft.progressRound + 1,
        }),
      },
      RECIPE,
    );
  });

  test("a formation row whose in and out differ fails the join", () => {
    const broken = packWithRecipe(RECIPE, {
      in: [{ item: "copper_nugget", qty: 1 }],
      out: [{ item: "copper_hui", qty: 0.6 }],
    });
    expect(() => joinAndAssert(broken, ake)).toThrow(new RegExp(RECIPE));
  });

  test("a formation yield above one fails the join", () => {
    const broken = packWithRecipe(RECIPE, {
      in: [{ item: "copper_nugget", qty: 1.2 }],
      out: [{ item: "copper_hui", qty: 1.2 }],
    });
    expect(() => joinAndAssert(broken, ake)).toThrow(new RegExp(RECIPE));
  });
});

describe("side tables keep their shape", () => {
  // Every mutation below leaves the recipe matching its table, so the throw has
  // to come from the shape check rather than from the unmatched-set assertion.
  const WATER_MINER = "miner_4";
  const WET_COPPER_RECIPE = "copper_ore-liquid_water";

  // The mineable row a miner or gas miner carries for one pack item, patched in
  // place and the rest of the snapshot left shared.
  function withMineable(
    minerId: string,
    packItemId: string,
    patch: Partial<AkeMiner["mineable"][number]>,
  ): AkeSnapshot {
    const gas = ake.gasMiners[minerId] !== undefined;
    const table = gas ? ake.gasMiners : ake.miners;
    const row = table[minerId];
    if (!row) throw new Error(`test fixture: no miner ${minerId}`);

    const itemId = akeItemId(packItemId);
    const mineable = row.mineable.map((m) =>
      m.miningItemId === itemId ? { ...m, ...patch } : m,
    );
    const flipped = flip(table, minerId, { mineable });
    return gas ? { ...ake, gasMiners: flipped } : { ...ake, miners: flipped };
  }

  test("a miner recipe with two outputs fails the join", () => {
    // Arity is asserted before membership, so the message names the table
    // rather than the row the stoichiometry check would have looked for.
    const broken = packWithRecipe("iron_ore", {
      out: [
        { item: "iron_ore", qty: 1 },
        { item: "copper_ore", qty: 1 },
      ],
    });
    expect(() => joinAndAssert(broken, ake)).toThrow(
      /iron_ore .*FactoryMinerTable/,
    );
  });

  test("a gas-miner recipe with two outputs fails the join", () => {
    const broken = packWithRecipe("gas_xiranite", {
      out: [
        { item: "gas_xiranite", qty: 1 },
        { item: "gas_inert", qty: 1 },
      ],
    });
    expect(() => joinAndAssert(broken, ake)).toThrow(
      /gas_xiranite .*FactoryGasMinerTable/,
    );
  });

  test("a miner output quantity the table does not imply fails the join", () => {
    // produceRate is folded into the duration, so the quantity has to stay 1.
    const broken = packWithRecipe("iron_ore", {
      out: [{ item: "iron_ore", qty: 2 }],
    });
    expect(() => joinAndAssert(broken, ake)).toThrow(/iron_ore/);
  });

  test("an input on a free mining recipe fails the join", () => {
    const broken = packWithRecipe("iron_ore", {
      in: [{ item: "liquid_water", qty: 1 }],
    });
    expect(() => joinAndAssert(broken, ake)).toThrow(/iron_ore/);
  });

  test("a mining recipe that drops its consumeItem fails the join", () => {
    const broken = packWithRecipe(WET_COPPER_RECIPE, { in: [] });
    expect(() => joinAndAssert(broken, ake)).toThrow(
      new RegExp(WET_COPPER_RECIPE),
    );
  });

  test("a consumeItem count the pack disagrees with fails the join", () => {
    const row = ake.miners[WATER_MINER]!.mineable.find(
      (m) => m.miningItemId === akeItemId("copper_ore"),
    )!;
    expectThrows(
      withMineable(WATER_MINER, "copper_ore", {
        consumeItem: { ...row.consumeItem, count: row.consumeItem.count + 1 },
      }),
      WET_COPPER_RECIPE,
    );
  });

  test("a gas rate other than one fails the join", () => {
    // The gas table's round is the whole duration, so the pack has nowhere to
    // put a rate; the join refuses rather than dropping it.
    expectThrows(
      withMineable("gas_pump_1", "gas_xiranite", { produceRate: 2 }),
      "gas_xiranite",
    );
  });

  test("an output on a fuel recipe fails the join", () => {
    const broken = packWithRecipe("power_originium_ore", {
      out: [{ item: "originium_ore", qty: 1 }],
    });
    expect(() => joinAndAssert(broken, ake)).toThrow(/power_originium_ore/);
  });

  test("an input on a pump recipe fails the join", () => {
    const broken = packWithRecipe("liquid_water", {
      in: [{ item: "liquid_sewage", qty: 1 }],
    });
    expect(() => joinAndAssert(broken, ake)).toThrow(/liquid_water/);
  });

  test("an output on a fluid-consume recipe fails the join", () => {
    const broken = packWithRecipe("liquid_cleaner_1-sewage", {
      out: [{ item: "liquid_water", qty: 1 }],
    });
    expect(() => joinAndAssert(broken, ake)).toThrow(/liquid_cleaner_1-sewage/);
  });
});

describe("environment derivation", () => {
  // The one acidic craft today; the atmosphere it demands is read off its
  // gasEnv, so breaking that row is what the two throw paths below do.
  const ACIDIC_RECIPE = "gas_copper_enr2";

  function acidicCraftId(): string {
    const craftId = join.crafts.get(ACIDIC_RECIPE);
    if (!craftId)
      throw new Error(`test fixture: ${ACIDIC_RECIPE} did not join`);
    return craftId;
  }

  // One recipe of each join shape, both stamped with no atmosphere today: the
  // flip tests below give them one and expect it to reach the pack recipe.
  const SINGLE_PRODUCER_RECIPE = "plant_moss_powder_1";
  const MIX_POOL_RECIPE = "copper_enr";
  const STABLE_GAS_ENV = 1;

  function mixPoolCraftIds(): string[] {
    const craftIds = join.producerCrafts.get(MIX_POOL_RECIPE);
    if (!craftIds)
      throw new Error(`test fixture: ${MIX_POOL_RECIPE} is not multi-producer`);
    return craftIds;
  }

  test("an atmosphere on a single-producer craft reaches its recipe", () => {
    const craftId = join.crafts.get(SINGLE_PRODUCER_RECIPE);
    if (!craftId)
      throw new Error(`test fixture: ${SINGLE_PRODUCER_RECIPE} did not join`);

    const flipped = {
      ...ake,
      crafts: flip(ake.crafts, craftId, { gasEnv: STABLE_GAS_ENV }),
    };
    expect(
      deriveEnvironments(flipped, join, eventItems).get(SINGLE_PRODUCER_RECIPE),
    ).toBe("stable");
  });

  test("an atmosphere on every craft of a mix-pool recipe reaches its recipe", () => {
    let crafts = ake.crafts;
    for (const craftId of mixPoolCraftIds()) {
      crafts = flip(crafts, craftId, { gasEnv: STABLE_GAS_ENV });
    }

    expect(
      deriveEnvironments({ ...ake, crafts }, join, eventItems).get(
        MIX_POOL_RECIPE,
      ),
    ).toBe("stable");
  });

  test("mix-pool crafts that disagree on the atmosphere fail the derivation", () => {
    const craftIds = mixPoolCraftIds();
    const broken = {
      ...ake,
      crafts: flip(ake.crafts, craftIds[0]!, { gasEnv: STABLE_GAS_ENV }),
    };

    // The crafts are named in table order, which is not the join's order.
    let message = "";
    try {
      deriveEnvironments(broken, join, eventItems);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain(MIX_POOL_RECIPE);
    for (const craftId of craftIds) expect(message).toContain(craftId);
    // Both sides of the disagreement are spelled out, the absent one included.
    expect(message).toContain("stable atmosphere");
    expect(message).toContain("no atmosphere");
  });

  test("an unrecognised gasEnv value fails the derivation", () => {
    const craftId = acidicCraftId();
    const broken = { ...ake, crafts: flip(ake.crafts, craftId, { gasEnv: 2 }) };
    expect(() => deriveEnvironments(broken, join, eventItems)).toThrow(
      new RegExp(craftId),
    );
  });

  // The v1.5 event craft AKEData kept after the corpus vendor dropped its
  // recipe: it demands a stable atmosphere and makes a ledger event item.
  const EVENT_CRAFT = "gas_reactor_activity_copper_poly_gas_1";

  test("an atmosphere craft making only ledger event items needs no pack recipe", () => {
    expect(ake.crafts[EVENT_CRAFT]!.gasEnv).toBe(STABLE_GAS_ENV);
    expect(() => deriveEnvironments(ake, join, eventItems)).not.toThrow();
  });

  test("the same craft fails the derivation when the ledger does not name its outcome", () => {
    expect(() => deriveEnvironments(ake, join, new Set())).toThrow(
      new RegExp(EVENT_CRAFT),
    );
  });

  test("an event atmosphere craft with a non-event outcome fails the derivation", () => {
    const craft = ake.crafts[EVENT_CRAFT]!;
    const outcomes = [
      {
        group: [
          ...craft.outcomes[0]!.group,
          { id: akeItemId("copper_nugget"), count: 1 },
        ],
      },
    ];
    const broken = {
      ...ake,
      crafts: flip(ake.crafts, EVENT_CRAFT, { outcomes }),
    };
    expect(() => deriveEnvironments(broken, join, eventItems)).toThrow(
      new RegExp(EVENT_CRAFT),
    );
  });

  test("an atmosphere craft with no pack recipe fails the derivation", () => {
    const craftId = acidicCraftId();
    const recipes = rows.recipes.filter((r) => r.id !== ACIDIC_RECIPE);
    const partial = joinAndAssert({ ...rows, recipes }, ake);
    expect(() => deriveEnvironments(ake, partial, eventItems)).toThrow(
      new RegExp(craftId),
    );
  });
});

function electricMachine(): Machine {
  return pack.machines.find(
    (m) => m.powerType === "electric" && ake.buildings[akeMachineId(m.id)],
  )!;
}
