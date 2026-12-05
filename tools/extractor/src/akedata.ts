// Second-vendor oracle: the game's own TableCfg files, vendored under
// vendor/akedata/. Nothing here writes to the pack. The extractor loads the
// snapshot, joins it to the rows it has already built, and throws on any field
// the two vendors both carry and disagree about.
//
// The join is two staged passes over the pack's recipes:
//   stage 1  single-producer craft rows, keyed on (producer, out, in)
//   stage 2  everything the craft table does not model that way: the
//            multi-producer crafts (one craft per producer) and the five
//            side tables (miner, gas miner, fluid pump, fluid consume, and
//            fuel x power station)
// Formation recipes skip both stages and join the craft of their own id (see
// joinFormation). What none of these reaches is unmatched by design: the
// domain-transfer, coupon and gate recipes have no table rows at all.

import { resolve } from "node:path";
import Fraction from "fraction.js";
import {
  RECIPE_FLAG,
  TRANSPORT_KIND,
  type EnvironmentId,
  type Item,
  type Machine,
  type Recipe,
  type TransportKindId,
} from "./schema.ts";

// AKEData entity tables carry bare int64 ids that exceed the JS safe-integer
// range, so they are quoted before JSON.parse. This is the regex the site's own
// loader uses.
const INT64_ID = /("id"\s*:\s*)(-?\d{16,})(?=\s*[,}])/g;

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const AKEDATA_DIR = resolve(REPO_ROOT, "vendor/akedata");

// Item ids correspond after this prefix is stripped from the AKEData side.
const ITEM_PREFIX = "item_";

// Pack item id -> AKEData id without the ITEM_PREFIX. Everything else matches
// by name.
const ITEM_ALIASES: Record<string, string> = {
  "iron_bottle-liquid_water": "fbottle_iron_water",
  "iron_bottle-liquid_plant_grass_1": "fbottle_iron_grass_1",
  "iron_bottle-liquid_plant_grass_2": "fbottle_iron_grass_2",
  "copper_bottle-liquid_plant_grass_1": "fbottle_copper_grass_1",
  "copper_bottle-liquid_plant_grass_2": "fbottle_copper_grass_2",
};

// Pack machine id -> AKEData id. The remaining machine ids are identical.
const MACHINE_ALIASES: Record<string, string> = {
  cmpt_mc_1: "component_mc_1",
  tools_asm_mc_1: "tools_assebling_mc_1",
  phase_trans_1: "transmuter_1",
  phase_trans_2: "transmuter_2",
  seedcol_1: "seedcollector_1",
  filling_pd_mc_1: "filling_powder_mc_1",
  power_sta_1: "power_station_1",
};

// The pack's transport phases, by FactoryItemTable.phaseType.
const TRANSPORT_KIND_BY_PHASE: Record<number, TransportKindId> = {
  1: TRANSPORT_KIND.BELT,
  2: TRANSPORT_KIND.PIPE,
  4: TRANSPORT_KIND.GAS,
};

// The atmosphere a craft demands, by FactoryMachineCraftTable.gasEnv; 0 means
// any. FactoryVaporizerTable spells the whole enum (1 inert, 2 water, 3 acid,
// 4 xiranite), but only these two carry a craft today and the pack has no
// spelling for the other two, so an unlisted value throws.
const ENVIRONMENT_BY_GAS_ENV: Record<number, EnvironmentId> = {
  1: "stable",
  3: "acidic",
};

// The domain that maps to the pack's jinlong location. domain_1 is tundra and
// is carried only by buildings the pack does not ship.
const JINLONG_DOMAIN = "domain_2";
const TUNDRA_DOMAIN = "domain_1";

// Every domain-transfer recipe hands back the same hub value, so the output
// quantity is a function of the item's FactoryItemTable value.
export const DOMAIN_TRANSFER_MACHINE = "__domain_transfer";
const DOMAIN_TRANSFER_VALUE = 1500;

// The two transfer directions. Each spends one key of its own domain and
// covers exactly the items FactoryItemTable.losslessDomainIds lists for that
// domain. showInHubDomainIds is wider on domain_2 (it adds the fluids, the
// gas jars, the scripts and a few products no transfer ships), so it cannot
// name the set.
const DOMAIN_TRANSFER_DIRECTIONS = [
  {
    prefix: "transfer_tundra_",
    key: "domain_key_tundra",
    domain: TUNDRA_DOMAIN,
  },
  {
    prefix: "transfer_jinlong_",
    key: "domain_key_jinlong",
    domain: JINLONG_DOMAIN,
  },
] as const;

// Formation recipes join the crafts of this building by id.
const FORMATION_CRAFT_MACHINE = "magic_balancer_1";

const MS_PER_SECOND = 1000;
const PERCENT = 100;

// The side tables stage 2 resolves, named once: the join hands the name back as
// its answer and the shape checks name it in their messages.
const MINER_TABLE = "FactoryMinerTable";
const GAS_MINER_TABLE = "FactoryGasMinerTable";
const FLUID_PUMP_TABLE = "FactoryFluidPumpInTable";
const FLUID_CONSUME_TABLE = "FactoryFluidConsumeTable";
const FUEL_ITEM_TABLE = "FactoryFuelItemTable";

// The only pack rows the snapshot has no counterpart for. Everything else must
// join: a snapshot row that disappears would otherwise quietly drop its row out
// of the stack, phase, power, location and size assertions while every count
// below stays green, so the sets are asserted rather than reported.
const UNJOINED_ITEMS: readonly string[] = [
  "domain_key_jinlong",
  "domain_key_tundra",
  "jinlong_coupon",
  "tundra_coupon",
];

// The formation_magic_* machines are the corpus vendor's stand-ins for a
// formation position at one tier. A position is not a building, so the
// building table has no row for any of them.
const UNJOINED_MACHINES: readonly string[] = [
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
];

export interface AkeSource {
  name: string;
  repo: string;
  version: string;
  gameVersion: string;
  hotfixVersion: string;
  tableCfgPath: string;
  publishedAt: string;
  snapshotDate: string;
}

interface AkeCraftGroupEntry {
  group: { id: string; count: number }[];
}

export interface AkeCraft {
  machineId: string;
  formulaGroupId: string;
  progressRound: number;
  gasEnv: number;
  ingredients: AkeCraftGroupEntry[];
  outcomes: AkeCraftGroupEntry[];
  // A second outcome made with probability prob (percent). Every craft carries
  // the field; an unused one has an empty id.
  byproduct: { id: string; count: number; prob: number };
}

export interface AkeCraftGroup {
  msPerRound: number;
}

export interface AkeItem {
  maxBackpackStackCount: number;
}

export interface AkeFactoryItem {
  phaseType: number;
  value: number;
  losslessDomainIds: string[];
}

export interface AkeBuilding {
  needPower: boolean;
  powerConsume: number;
  recommendDomains: string[];
  range: { width: number; depth: number };
}

interface AkeMineable {
  miningItemId: string;
  produceRate: number;
  // What one round of extraction costs, and the only input a mining recipe can
  // have. A free ore spells it as an empty id with a count of 0.
  consumeItem: { id: string; count: number };
}

export interface AkeMiner {
  msPerRound: number;
  mineable: AkeMineable[];
}

export interface AkeFluidPump {
  msPerRound: number;
  enableLiquidIds: string[];
}

export interface AkeFluidConsume {
  msPerRound: number;
  liquidable: string[];
}

export interface AkePowerStation {
  msPerRound: number;
}

export interface AkeFuelItem {
  progressRound: number;
  powerProvide: number;
}

export interface AkeSnapshot {
  source: AkeSource;
  items: Record<string, AkeItem>;
  factoryItems: Record<string, AkeFactoryItem>;
  buildings: Record<string, AkeBuilding>;
  crafts: Record<string, AkeCraft>;
  craftGroups: Record<string, AkeCraftGroup>;
  miners: Record<string, AkeMiner>;
  gasMiners: Record<string, AkeMiner>;
  fluidPumps: Record<string, AkeFluidPump>;
  fluidConsumers: Record<string, AkeFluidConsume>;
  powerStations: Record<string, AkePowerStation>;
  fuelItems: Record<string, AkeFuelItem>;
}

export interface AkeJoin {
  // pack recipe id -> craft id, matched on the exact (producer, out, in) key.
  crafts: Map<string, string>;
  // pack recipe id -> one craft id per producer, for the multi-producer rows
  // stage 2 resolves. Those ids are absent from `crafts`, which holds the
  // single-producer matches only.
  producerCrafts: Map<string, string[]>;
  // pack recipe id -> the table that resolved it, for the rows stage 1 leaves.
  sideTable: Map<string, string>;
  // formation recipe id -> the craft of the same id, absent from the maps above.
  formationCrafts: Map<string, string>;
  // Recipes no table models: domain transfer, coupon exchange, purification gate.
  unmatchedRecipes: string[];
  unmatchedItems: string[];
  unmatchedMachines: string[];
  // Always empty on a successful join: an ambiguous recipe throws.
  ambiguous: string[];
}

export async function loadAkeData(): Promise<AkeSnapshot> {
  const source = (await Bun.file(
    resolve(AKEDATA_DIR, "SOURCE.json"),
  ).json()) as AkeSource;
  const dir = resolve(
    AKEDATA_DIR,
    source.gameVersion,
    source.hotfixVersion,
    "TableCfg",
  );

  return {
    source,
    items: await readTable<AkeItem>(dir, "ItemTable"),
    factoryItems: await readTable<AkeFactoryItem>(dir, "FactoryItemTable"),
    buildings: await readTable<AkeBuilding>(dir, "FactoryBuildingTable"),
    crafts: await readTable<AkeCraft>(dir, "FactoryMachineCraftTable"),
    craftGroups: await readTable<AkeCraftGroup>(
      dir,
      "FactoryMachineCraftGroupTable",
    ),
    miners: await readTable<AkeMiner>(dir, "FactoryMinerTable"),
    gasMiners: await readTable<AkeMiner>(dir, "FactoryGasMinerTable"),
    fluidPumps: await readTable<AkeFluidPump>(dir, "FactoryFluidPumpInTable"),
    fluidConsumers: await readTable<AkeFluidConsume>(
      dir,
      "FactoryFluidConsumeTable",
    ),
    powerStations: await readTable<AkePowerStation>(
      dir,
      "FactoryPowerStationTable",
    ),
    fuelItems: await readTable<AkeFuelItem>(dir, "FactoryFuelItemTable"),
  };
}

async function readTable<T>(
  dir: string,
  name: string,
): Promise<Record<string, T>> {
  const raw = await Bun.file(resolve(dir, `${name}.json`)).text();
  return JSON.parse(raw.replace(INT64_ID, '$1"$2"')) as Record<string, T>;
}

export function akeItemId(packId: string): string {
  return ITEM_PREFIX + (ITEM_ALIASES[packId] ?? packId);
}

export function akeMachineId(packId: string): string {
  return MACHINE_ALIASES[packId] ?? packId;
}

// The transport phase the game gives one pack item, or undefined when the
// snapshot has no factory-item row for it. A phase the pack cannot spell throws:
// the item would otherwise ship on a carrier the game does not put it on.
export function akeTransportKind(
  packId: string,
  ake: AkeSnapshot,
): TransportKindId | undefined {
  const row = ake.factoryItems[akeItemId(packId)];
  if (!row) return undefined;

  const kind = TRANSPORT_KIND_BY_PHASE[row.phaseType];
  if (!kind) {
    throw new Error(
      `item ${packId} has unknown akedata phaseType ${row.phaseType}`,
    );
  }
  return kind;
}

// Join the built pack to the snapshot and assert every field both vendors
// carry. Throws on the first disagreement, naming the row and both values.
// Synthetic pack rows (the gas_pipe carrier, any __ id) have no AKEData
// counterpart and fall out as unmatched rather than needing a skip list.
export function joinAndAssert(
  pack: { items: Item[]; machines: Machine[]; recipes: Recipe[] },
  ake: AkeSnapshot,
): AkeJoin {
  const join = joinRecipes(pack.recipes, ake);
  assertItems(pack.items, ake, join);
  assertMachines(pack.machines, ake, join);
  assertUnjoined("items", join.unmatchedItems, UNJOINED_ITEMS);
  assertUnjoined("machines", join.unmatchedMachines, UNJOINED_MACHINES);
  assertUnjoined(
    "recipes",
    join.unmatchedRecipes,
    expectedUnjoinedRecipes(pack.recipes, ake),
  );
  assertDomainTransfer(pack.items, pack.recipes, ake);
  return join;
}

// The atmosphere requirement of every craft that declares one, keyed by pack
// recipe id. It reads the join rather than the craft table alone, so it runs
// after joinAndAssert; a craft demanding an atmosphere the pack cannot name, or
// which no pack recipe matched, fails the extract rather than losing the
// requirement silently. The one excuse is a craft that makes nothing but
// ledger event items (`eventItems`, pack ids): AKEData keeps an ended event's
// crafts after the corpus vendor drops its recipes.
export function deriveEnvironments(
  ake: AkeSnapshot,
  join: AkeJoin,
  eventItems: ReadonlySet<string>,
): Map<string, EnvironmentId> {
  const akeEventItems = new Set([...eventItems].map(akeItemId));
  const recipeByCraft = new Map<string, string>();
  for (const [recipeId, craftId] of join.crafts) {
    recipeByCraft.set(craftId, recipeId);
  }
  for (const [recipeId, craftId] of join.formationCrafts) {
    recipeByCraft.set(craftId, recipeId);
  }
  for (const [recipeId, craftIds] of join.producerCrafts) {
    for (const craftId of craftIds) recipeByCraft.set(craftId, recipeId);
  }

  const environments = new Map<string, EnvironmentId>();
  // The craft this recipe's atmosphere was read off, so a second craft that
  // disagrees can name it.
  const readFrom = new Map<string, string>();

  for (const [craftId, craft] of Object.entries(ake.crafts)) {
    const environment = craftEnvironment(craftId, craft);
    const recipeId = recipeByCraft.get(craftId);
    if (!recipeId) {
      if (!environment) continue;
      if (makesOnly(craft, akeEventItems)) continue;
      throw new Error(
        `craft ${craftId} demands a ${environment} atmosphere but matches no pack recipe`,
      );
    }

    // A multi-producer recipe matches one craft per producer, and the pack
    // carries a single environment per recipe, so the crafts have to agree.
    const first = readFrom.get(recipeId);
    if (first === undefined) {
      readFrom.set(recipeId, craftId);
      if (environment) environments.set(recipeId, environment);
      continue;
    }
    const firstEnvironment = environments.get(recipeId);
    if (firstEnvironment !== environment) {
      throw new Error(
        `recipe ${recipeId} joins crafts ${first} (${firstEnvironment ?? "no"} atmosphere) and ${craftId} (${environment ?? "no"} atmosphere)`,
      );
    }
  }
  return environments;
}

function makesOnly(craft: AkeCraft, ids: ReadonlySet<string>): boolean {
  const outcomes = craft.outcomes.flatMap((g) => g.group);
  return outcomes.length > 0 && outcomes.every((e) => ids.has(e.id));
}

function craftEnvironment(
  craftId: string,
  craft: AkeCraft,
): EnvironmentId | undefined {
  if (craft.gasEnv === 0) return undefined;

  const environment = ENVIRONMENT_BY_GAS_ENV[craft.gasEnv];
  if (!environment) {
    throw new Error(
      `craft ${craftId} has unknown akedata gasEnv ${craft.gasEnv}`,
    );
  }
  return environment;
}

// The recipes the join is allowed to leave, derived rather than listed: every
// table it reads is keyed on a producer the building table ships, so a recipe
// whose producers are all absent from that table (the hub transfer, the coupon
// exchanges, the purification gates) has nothing to match against. A recipe
// that mixes a shipped producer with an absent one is not excused - a stage-2
// match needs a craft for every producer, so the leftover deserves a look.
// Formation positions are not buildings either, but their recipes join by id
// or throw, so they are never excused here.
function expectedUnjoinedRecipes(
  recipes: Recipe[],
  ake: AkeSnapshot,
): string[] {
  return recipes
    .filter((r) => !r.flags?.includes(RECIPE_FLAG.FORMATION))
    .filter((r) => r.producers.every((p) => !ake.buildings[akeMachineId(p)]))
    .map((r) => r.id);
}

function assertUnjoined(
  kind: string,
  actual: string[],
  expected: readonly string[],
): void {
  const missing = actual.filter((id) => !expected.includes(id));
  const joined = expected.filter((id) => !actual.includes(id));
  if (missing.length === 0 && joined.length === 0) return;

  const parts: string[] = [];
  if (missing.length > 0) {
    parts.push(`no akedata row for ${missing.sort().join(", ")}`);
  }
  if (joined.length > 0) {
    parts.push(`unexpectedly joined ${joined.slice().sort().join(", ")}`);
  }
  throw new Error(`akedata ${kind} join: ${parts.join("; ")}`);
}

function joinRecipes(recipes: Recipe[], ake: AkeSnapshot): AkeJoin {
  const craftIndex = indexCrafts(ake);
  const join: AkeJoin = {
    crafts: new Map(),
    producerCrafts: new Map(),
    sideTable: new Map(),
    formationCrafts: new Map(),
    unmatchedRecipes: [],
    unmatchedItems: [],
    unmatchedMachines: [],
    ambiguous: [],
  };

  for (const r of recipes) {
    if (r.flags?.includes(RECIPE_FLAG.FORMATION)) {
      join.formationCrafts.set(r.id, joinFormation(r, ake));
      continue;
    }

    const key = stoichKey(r);
    const producers = r.producers.map(akeMachineId);

    if (producers.length === 1) {
      const hits = craftIndex.get(`${producers[0]}|${key}`) ?? [];
      if (hits.length > 1) join.ambiguous.push(r.id);
      if (hits.length === 1) {
        const craftId = hits[0]!;
        join.crafts.set(r.id, craftId);
        assertCraftTime(r, craftId, ake);
        continue;
      }
    }

    // Stage 2. A recipe with N producers claims one craft per producer, which
    // is how the mix-pool rows are modelled; the remaining leftovers live in
    // the side tables.
    const perProducer = producers.map(
      (p) => craftIndex.get(`${p}|${key}`) ?? [],
    );
    if (producers.length > 1 && perProducer.every((h) => h.length === 1)) {
      for (const hits of perProducer) assertCraftTime(r, hits[0]!, ake);
      join.producerCrafts.set(
        r.id,
        perProducer.map((hits) => hits[0]!),
      );
      join.sideTable.set(r.id, "FactoryMachineCraftTable");
      continue;
    }

    assertNoUnspellableCraft(r, producers, craftIndex);
    const table = matchSideTable(r, producers, ake);
    if (table) join.sideTable.set(r.id, table);
    else join.unmatchedRecipes.push(r.id);
  }

  // A recipe matching two crafts means the join key no longer identifies a
  // craft, so every assertion below it would silently stop running.
  if (join.ambiguous.length > 0) {
    throw new Error(
      `akedata join is ambiguous for ${join.ambiguous.join(", ")}`,
    );
  }
  return join;
}

// Stands in for the outcome half of the key of a craft whose outcome the pack
// cannot spell (see outcomeKey). A pack outcome half is empty or carries `*`,
// so no pack row can match it; assertNoUnspellableCraft looks such crafts up
// by it.
const UNSPELLABLE_OUTCOME = "!unspellable";

function indexCrafts(ake: AkeSnapshot): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const [craftId, craft] of Object.entries(ake.crafts)) {
    const outcome = outcomeKey(craft) ?? UNSPELLABLE_OUTCOME;
    const key = `${craft.machineId}|${outcome}|${flatKey(craft.ingredients)}`;
    const bucket = index.get(key);
    if (bucket) bucket.push(craftId);
    else index.set(key, [craftId]);
  }
  return index;
}

function flatKey(groups: AkeCraftGroupEntry[]): string {
  const entries: string[] = [];
  for (const g of groups ?? []) {
    for (const e of g.group) entries.push(`${e.id}*${e.count}`);
  }
  return entries.sort().join(",");
}

// The outcome half of the craft key. A craft with a byproduct is keyed on the
// expected yield the pack row must carry: outcome.count * (1 - prob) of the
// outcome and byproduct.count * prob of the byproduct, so a change to either
// count or to prob stops the row joining. This is the replace reading (a
// byproduct round makes the byproduct instead of the outcome), which is the
// corpus vendor's; whether the game replaces or adds is unverified from the
// tables. A byproduct beside other than one outcome has no such reading and
// gives undefined.
function outcomeKey(craft: AkeCraft): string | undefined {
  const byproduct = craft.byproduct;
  if (byproduct.id === "") return flatKey(craft.outcomes);

  const outcomes = craft.outcomes.flatMap((g) => g.group);
  const outcome = outcomes[0];
  if (!outcome || outcomes.length !== 1) return undefined;

  const share = new Fraction(byproduct.prob, PERCENT);
  const kept = new Fraction(1).sub(share).mul(outcome.count);
  const made = share.mul(byproduct.count);
  return [
    `${outcome.id}*${kept.valueOf()}`,
    `${byproduct.id}*${made.valueOf()}`,
  ]
    .sort()
    .join(",");
}

// Join one formation recipe to the magic_balancer_1 craft of the same id: same
// ingredient item, same outcome item, same duration, and in.qty and out.qty
// both p times the craft count. The yield p is a corpus-only field - no
// vendored table carries the per-tier probability - so it is held to
// 0 < p <= 1 and equal on both sides, not to a table value.
function joinFormation(r: Recipe, ake: AkeSnapshot): string {
  const craft = ake.crafts[r.id];
  if (!craft) {
    throw new Error(`formation recipe ${r.id} has no akedata craft of its id`);
  }
  if (craft.machineId !== FORMATION_CRAFT_MACHINE) {
    throw new Error(
      `formation recipe ${r.id} matches a craft on ${craft.machineId}, not ${FORMATION_CRAFT_MACHINE}`,
    );
  }

  const ingredients = craft.ingredients.flatMap((g) => g.group);
  const outcomes = craft.outcomes.flatMap((g) => g.group);
  const ingredient = ingredients[0];
  const outcome = outcomes[0];
  const input = r.in[0];
  const output = r.out[0];
  const hasByproduct = craft.byproduct.id !== "";
  if (
    !ingredient ||
    !outcome ||
    !input ||
    !output ||
    ingredients.length !== 1 ||
    outcomes.length !== 1 ||
    r.in.length !== 1 ||
    r.out.length !== 1 ||
    hasByproduct
  ) {
    throw new Error(
      `formation recipe ${r.id} and its craft are not both one item in, one item out`,
    );
  }

  if (
    akeItemId(input.item) !== ingredient.id ||
    akeItemId(output.item) !== outcome.id
  ) {
    throw new Error(
      `formation recipe ${r.id} converts ${input.item} to ${output.item}, akedata ${ingredient.id} to ${outcome.id}`,
    );
  }

  const p = new Fraction(input.qty).div(ingredient.count);
  const pOut = new Fraction(output.qty).div(outcome.count);
  if (!p.equals(pOut) || p.compare(0) <= 0 || p.compare(1) > 0) {
    throw new Error(
      `formation recipe ${r.id} in ${input.qty} / out ${output.qty} is not one yield 0 < p <= 1 of akedata ${ingredient.count} / ${outcome.count}`,
    );
  }

  assertCraftTime(r, r.id, ake);
  return r.id;
}

// The pack-side half of the craft key: the outputs and inputs as sorted
// multisets. The catalyst side is deliberately absent - the extractor lifts the
// transmuter charge off `in`, which is exactly the shape the craft table has.
function stoichKey(r: Recipe): string {
  return `${stoichSideKey(r.out)}|${stoichSideKey(r.in)}`;
}

function stoichSideKey(rows: { item: string; qty: number }[]): string {
  return rows
    .map((s) => `${akeItemId(s.item)}*${s.qty}`)
    .sort()
    .join(",");
}

// A recipe that joined no craft but shares a producer and its ingredients with
// a craft whose outcome the pack cannot spell would have had to join that
// craft: fail rather than let it fall to a side table or the unjoined list.
function assertNoUnspellableCraft(
  r: Recipe,
  producers: string[],
  craftIndex: Map<string, string[]>,
): void {
  const ingredients = stoichSideKey(r.in);
  for (const p of producers) {
    const craftId = craftIndex.get(
      `${p}|${UNSPELLABLE_OUTCOME}|${ingredients}`,
    )?.[0];
    if (craftId === undefined) continue;
    throw new Error(
      `recipe ${r.id} would have to join craft ${craftId}, whose byproduct sits beside other than one outcome, which the pack cannot spell`,
    );
  }
}

function assertCraftTime(r: Recipe, craftId: string, ake: AkeSnapshot): void {
  const craft = ake.crafts[craftId]!;
  const group = ake.craftGroups[craft.formulaGroupId];
  if (!group) {
    throw new Error(
      `recipe ${r.id} matches craft ${craftId} whose group ${craft.formulaGroupId} is missing`,
    );
  }
  assertTime(r, (craft.progressRound * group.msPerRound) / MS_PER_SECOND);
}

function assertTime(r: Recipe, expected: number): void {
  if (r.time !== expected) {
    throw new Error(
      `recipe ${r.id} time ${r.time} disagrees with akedata ${expected}`,
    );
  }
}

// The stoichiometry a side table implies, in the same shape stoichKey builds
// from the pack row. Only the tables that fix both sides get one: the pump and
// the fluid consumer list which items the machine handles and nothing else.
function assertStoich(r: Recipe, expected: string): void {
  const actual = stoichKey(r);
  if (actual !== expected) {
    throw new Error(
      `recipe ${r.id} stoichiometry ${actual} disagrees with akedata ${expected}`,
    );
  }
}

// How many rows each side of a recipe the table models may carry; an absent
// side is one the table leaves to the stoichiometry check. Arity belongs to the
// table rather than to the row an item selects, so it is asserted before
// membership: a recipe of the wrong shape is a disagreement even when the table
// carries no row for its item.
function assertArity(
  r: Recipe,
  table: string,
  arity: { out: number; in?: number },
): void {
  const outWrong = r.out.length !== arity.out;
  const inWrong = arity.in !== undefined && r.in.length !== arity.in;
  if (!outWrong && !inWrong) return;

  throw new Error(
    `recipe ${r.id} has out/in arity ${r.out.length}/${r.in.length}, which akedata ${table} cannot model`,
  );
}

// Resolve one stage-2 recipe against the side tables, asserting the shape, the
// duration (and, for the power station, the generated usage) each table
// implies. Returns the table name, or undefined when no table models the
// recipe.
//
// The producer set alone picks the branch: the five tables are keyed on
// disjoint machines. Once a branch is entered the pack row is asserted against
// the table rather than matched against it, because a row this machine's table
// has to explain and cannot is a disagreement between the vendors, and falling
// through would report it as a missing table row instead. Which items a machine
// handles is the exception - a recipe for an item the table does not list is
// simply not one of its rows.
function matchSideTable(
  r: Recipe,
  producers: string[],
  ake: AkeSnapshot,
): string | undefined {
  if (producers.every((p) => ake.miners[p])) {
    return matchMiner(
      r,
      producers.map((p) => ake.miners[p]!),
    );
  }

  if (producers.every((p) => ake.gasMiners[p])) {
    return matchGasMiner(
      r,
      producers.map((p) => ake.gasMiners[p]!),
    );
  }

  if (producers.every((p) => ake.fluidPumps[p])) {
    return matchFluidPump(
      r,
      producers.map((p) => ake.fluidPumps[p]!),
    );
  }

  if (producers.every((p) => ake.fluidConsumers[p])) {
    return matchFluidConsume(
      r,
      producers.map((p) => ake.fluidConsumers[p]!),
    );
  }

  if (producers.every((p) => ake.powerStations[p])) {
    return matchPowerStation(
      r,
      producers.map((p) => ake.powerStations[p]!),
      ake,
    );
  }

  return undefined;
}

function matchMiner(r: Recipe, rows: AkeMiner[]): string | undefined {
  assertArity(r, MINER_TABLE, { out: 1 });

  const mineable = findMineable(r, rows);
  if (!mineable) return undefined;

  for (const [i, m] of mineable.entries()) {
    // produceRate is items per round, which the pack folds into the duration of
    // a one-item recipe rather than into the output quantity.
    assertTime(r, rows[i]!.msPerRound / m.produceRate / MS_PER_SECOND);
    assertStoich(r, mineableStoich(m));
  }
  return MINER_TABLE;
}

function matchGasMiner(r: Recipe, rows: AkeMiner[]): string | undefined {
  assertArity(r, GAS_MINER_TABLE, { out: 1 });

  const mineable = findMineable(r, rows);
  if (!mineable) return undefined;

  for (const [i, m] of mineable.entries()) {
    // A gas round is the whole duration of one unit, so unlike the ore miner
    // there is nowhere in the pack row for a rate to go.
    if (m.produceRate !== 1) {
      throw new Error(
        `recipe ${r.id} extracts gas at akedata produceRate ${m.produceRate}, which the pack cannot spell`,
      );
    }
    assertTime(r, rows[i]!.msPerRound / MS_PER_SECOND);
    assertStoich(r, mineableStoich(m));
  }
  return GAS_MINER_TABLE;
}

// The mineable row every producer carries for this recipe's output, or
// undefined when any of them does not extract that item.
function findMineable(r: Recipe, rows: AkeMiner[]): AkeMineable[] | undefined {
  const outId = akeItemId(r.out[0]!.item);
  const found: AkeMineable[] = [];
  for (const row of rows) {
    const m = row.mineable.find((m) => m.miningItemId === outId);
    if (!m) return undefined;
    found.push(m);
  }
  return found;
}

function mineableStoich(m: AkeMineable): string {
  const consumed = m.consumeItem;
  const free = consumed.id === "" && consumed.count === 0;
  const input = free ? "" : `${consumed.id}*${consumed.count}`;
  return `${m.miningItemId}*1|${input}`;
}

function matchFluidPump(r: Recipe, rows: AkeFluidPump[]): string | undefined {
  assertArity(r, FLUID_PUMP_TABLE, { out: 1, in: 0 });

  // The table names the liquids a pump can draw and no amount for any of them,
  // so membership is the whole of the item check here.
  const outId = akeItemId(r.out[0]!.item);
  if (!rows.every((p) => p.enableLiquidIds.includes(outId))) return undefined;

  for (const p of rows) assertTime(r, p.msPerRound / MS_PER_SECOND);
  return FLUID_PUMP_TABLE;
}

function matchFluidConsume(
  r: Recipe,
  rows: AkeFluidConsume[],
): string | undefined {
  assertArity(r, FLUID_CONSUME_TABLE, { out: 0, in: 1 });

  const inputId = akeItemId(r.in[0]!.item);
  if (!rows.every((c) => c.liquidable.includes(inputId))) return undefined;

  for (const c of rows) assertTime(r, c.msPerRound / MS_PER_SECOND);
  // msPerRound is the time one unit takes, so the round takes exactly one.
  assertStoich(r, `|${inputId}*1`);
  return FLUID_CONSUME_TABLE;
}

function matchPowerStation(
  r: Recipe,
  rows: AkePowerStation[],
  ake: AkeSnapshot,
): string | undefined {
  assertArity(r, FUEL_ITEM_TABLE, { out: 0, in: 1 });

  const inputId = akeItemId(r.in[0]!.item);
  const fuel = ake.fuelItems[inputId];
  if (!fuel) return undefined;

  for (const row of rows) {
    assertTime(r, (fuel.progressRound * row.msPerRound) / MS_PER_SECOND);
  }
  // progressRound is how many rounds one unit of fuel burns for, so the recipe
  // that burns it takes exactly one.
  assertStoich(r, `|${inputId}*1`);

  const usage = -fuel.powerProvide;
  if (r.usage !== usage) {
    throw new Error(
      `recipe ${r.id} usage ${r.usage} disagrees with akedata ${usage}`,
    );
  }
  return FUEL_ITEM_TABLE;
}

function assertItems(items: Item[], ake: AkeSnapshot, join: AkeJoin): void {
  for (const item of items) {
    const id = akeItemId(item.id);
    const row = ake.items[id];
    const factoryRow = ake.factoryItems[id];
    if (!row || !factoryRow) {
      join.unmatchedItems.push(item.id);
      continue;
    }

    // A zero backpack stack is how the game spells "this item is a fluid", and
    // the pack spells the same thing by leaving stack absent.
    const stack =
      row.maxBackpackStackCount === 0 ? undefined : row.maxBackpackStackCount;
    if (item.stack !== stack) {
      throw new Error(
        `item ${item.id} stack ${item.stack} disagrees with akedata ${stack}`,
      );
    }

    const kind = akeTransportKind(item.id, ake);
    if (item.transportKind !== kind) {
      throw new Error(
        `item ${item.id} transportKind ${item.transportKind} disagrees with akedata ${kind}`,
      );
    }
  }
}

function assertMachines(
  machines: Machine[],
  ake: AkeSnapshot,
  join: AkeJoin,
): void {
  for (const machine of machines) {
    const row = ake.buildings[akeMachineId(machine.id)];
    if (!row) {
      join.unmatchedMachines.push(machine.id);
      continue;
    }

    const powerType = row.needPower ? "electric" : "burner";
    if (machine.powerType !== powerType) {
      throw new Error(
        `machine ${machine.id} powerType ${machine.powerType} disagrees with akedata ${powerType}`,
      );
    }

    // A burner draws no grid power at all, which the pack spells as null while
    // the table spells it as a powerConsume of 0.
    const powerKw = row.needPower ? row.powerConsume : null;
    if (machine.powerKw !== powerKw) {
      throw new Error(
        `machine ${machine.id} powerKw ${machine.powerKw} disagrees with akedata ${powerKw}`,
      );
    }

    assertLocations(machine, row);

    // Every building the table ships has a footprint, so a joined machine that
    // lacks one is a disagreement like any other.
    const size = [row.range.width, row.range.depth];
    if (
      machine.size === undefined ||
      machine.size[0] !== size[0] ||
      machine.size[1] !== size[1]
    ) {
      throw new Error(
        `machine ${machine.id} size ${machine.size?.join("x") ?? "absent"} disagrees with akedata ${size.join("x")}`,
      );
    }
  }
}

function assertLocations(machine: Machine, row: AkeBuilding): void {
  const domains = row.recommendDomains;
  const restricted = domains.length === 1 && domains[0] === JINLONG_DOMAIN;
  if (domains.length > 0 && !restricted) {
    throw new Error(
      `machine ${machine.id} has unexpected akedata recommendDomains ${domains.join(", ")}`,
    );
  }

  const locations = machine.locations ?? [];
  const expected = restricted ? ["jinlong"] : [];
  if (locations.join(",") !== expected.join(",")) {
    throw new Error(
      `machine ${machine.id} locations ${locations.join(", ")} disagree with akedata ${expected.join(", ")}`,
    );
  }
}

// The domain transfer sells an item back to the hub for a fixed value, so both
// the per-recipe quantity and the set of items each direction covers are
// derivable. A transfer spends exactly one key of its own direction and no
// recipe makes a key, so no chain of transfers can fund itself.
function assertDomainTransfer(
  items: Item[],
  recipes: Recipe[],
  ake: AkeSnapshot,
): void {
  const keys = new Set<string>(DOMAIN_TRANSFER_DIRECTIONS.map((d) => d.key));
  for (const r of recipes) {
    const key = r.out.find((s) => keys.has(s.item));
    if (key) {
      throw new Error(`recipe ${r.id} produces domain key ${key.item}`);
    }
  }

  const transferred = new Map<string, Set<string>>(
    DOMAIN_TRANSFER_DIRECTIONS.map((d) => [d.key, new Set<string>()]),
  );
  for (const r of recipes) {
    if (!r.producers.includes(DOMAIN_TRANSFER_MACHINE)) continue;

    const direction = DOMAIN_TRANSFER_DIRECTIONS.find((d) =>
      r.id.startsWith(d.prefix),
    );
    if (!direction) {
      throw new Error(
        `recipe ${r.id} is a domain transfer of no known direction`,
      );
    }
    const spent = r.in[0];
    if (r.in.length !== 1 || spent?.item !== direction.key || spent.qty !== 1) {
      throw new Error(
        `recipe ${r.id} does not spend exactly one ${direction.key}`,
      );
    }

    const out = r.out[0];
    if (!out || r.out.length !== 1) {
      throw new Error(`recipe ${r.id} is a domain transfer without one output`);
    }
    transferred.get(direction.key)!.add(out.item);

    const row = ake.factoryItems[akeItemId(out.item)];
    if (!row) {
      throw new Error(
        `recipe ${r.id} transfers ${out.item}, which has no akedata row`,
      );
    }
    const value = out.qty * row.value;
    if (value !== DOMAIN_TRANSFER_VALUE) {
      throw new Error(
        `recipe ${r.id} transfers ${value} of hub value, not ${DOMAIN_TRANSFER_VALUE}`,
      );
    }
  }

  for (const direction of DOMAIN_TRANSFER_DIRECTIONS) {
    const actual = transferred.get(direction.key)!;
    const expected = new Set(
      items
        .filter((i) =>
          ake.factoryItems[akeItemId(i.id)]?.losslessDomainIds.includes(
            direction.domain,
          ),
        )
        .map((i) => i.id),
    );
    for (const id of expected) {
      if (!actual.has(id)) {
        throw new Error(
          `item ${id} is a ${direction.domain} item with no ${direction.prefix} transfer`,
        );
      }
    }
    for (const id of actual) {
      if (!expected.has(id)) {
        throw new Error(
          `item ${id} has a ${direction.prefix} transfer but is not a ${direction.domain} item`,
        );
      }
    }
  }
}
