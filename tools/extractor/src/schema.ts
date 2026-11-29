// Project-owned recipe-pack schema.
// The extractor produces this; the planner consumes it.

export const SCHEMA_VERSION = "0.2";

// Open-set identifier for the transport phase an item flows on. Canonical
// values live in TRANSPORT_KIND; the type stays string so new game kinds slot
// in without a type change.
export type TransportKindId = string;

export const TRANSPORT_KIND = {
  BELT: "belt",
  PIPE: "pipe",
  GAS: "gas",
} as const;

// Locales joined into the i18n sidecar. The order here is the order written to
// the sidecar's `locales` array.
export const LOCALES = ["en", "ja", "ru", "zh"] as const;
export type Locale = (typeof LOCALES)[number];

// Open-set identifier for a recipe marker (see Recipe.flags). Canonical values
// live in RECIPE_FLAG; the type stays string because the planner adds markers
// of its own ("target-only") to the recipes it builds. The extractor rejects an
// upstream flag outside RECIPE_FLAG, so the shipped pack carries only these.
export type RecipeFlagId = string;

export const RECIPE_FLAG = {
  MINING: "mining",
  WORLD_NODE: "world-node",
  FORMATION: "formation",
  HIDE_PRODUCER: "hideProducer",
} as const;

export interface RecipePack {
  schemaVersion: typeof SCHEMA_VERSION;
  source: SourceProvenance;
  // Every vendor the pack draws on, the one `source` names included. Additive:
  // `source` stays the single record readers key provenance off.
  sources?: VendorProvenance[];
  categories: Category[];
  locations: Location[];
  items: Item[];
  machines: Machine[];
  transports: Transport[];
  recipes: Recipe[];
}

// The atmosphere a recipe has to run in. Upstream ships no field for it; the
// extractor reads it off the AKEData craft row (FactoryMachineCraftTable.gasEnv,
// 1 stable and 3 acidic) of the craft the recipe joined.
export type EnvironmentId = "stable" | "acidic";

export interface SourceProvenance {
  name: string;
  sourceRepo: string;
  sourceCommit: string;
  gameVersion: string;
  extractedAt: string;
}

// One vendor's provenance. The two vendors do not share a key shape - AKEData
// publishes versioned snapshots and has no commit to pin - so the record is a
// union discriminated on `vendor` and neither side carries an empty field to
// look like the other.
export type VendorProvenance = EndfieldCalcProvenance | AkedataProvenance;

export interface EndfieldCalcProvenance extends SourceProvenance {
  vendor: "endfield-calc";
}

export interface AkedataProvenance {
  vendor: "akedata";
  name: string;
  repo: string;
  version: string;
  hotfixVersion: string;
  publishedAt: string;
  snapshotDate: string;
  tableCfgPath: string;
}

export interface Category {
  id: string;
  name: string;
  icon: string;
}

export interface Location {
  id: string;
  name: string;
  icon: string;
}

export interface Item {
  id: string;
  name: string;
  category: string;
  // Stack size for solid items. Omitted for fluids (liquids and other
  // unstackable items). Use absence as a "this item is fluid-like" signal.
  stack?: number;
  icon: string;
  row: number;
  buildIcon?: string[];
  // Whether this item is a raw input boundary in the production graph.
  // Computed by the extractor after synthetic-chain collapse.
  raw: boolean;
  // Transport phase this item flows on. Read off the AKEData item row
  // (FactoryItemTable.phaseType, 1 belt, 2 pipe, 4 gas). The few items with no
  // row there fall back to belt.
  transportKind: TransportKindId;
  // The event cohort this row belongs to: the v<major>.<minor> of the AKEData
  // game version that first shipped the item. Absent = not event-bound.
  event?: string;
}

export type PowerType = "electric" | "burner";

export interface Machine {
  id: string;
  name: string;
  icon: string;
  speed: number;
  powerType: PowerType;
  // Default per-recipe power draw in kW. Negative on burner machines (null) and
  // on synthetic/internal machines that have no real power load.
  powerKw: number | null;
  hideRate: boolean;
  // [width, height] in tiles. Null for synthetic machines (e.g. __domain_transfer).
  size?: [number, number];
  // If present, the machine is only available in these locations.
  locations?: string[];
  // Upstream marker; semantics unclear. Preserved verbatim.
  totalRecipe?: boolean;
}

export interface Transport {
  id: string;
  kind: TransportKindId;
  name: string;
  icon: string;
  speed: number;
}

export interface Stoich {
  item: string;
  qty: number;
}

export interface Recipe {
  id: string;
  name: string;
  category: string;
  icon: string;
  row: number;
  time: number;
  in: Stoich[];
  // Inputs the machine cycles rather than consumes: the draw is present while
  // the recipe runs but comes back out, so it never appears in `out` and never
  // counts against the recipe's material balance. Only the phase transmuters
  // carry one today, always a single xiranite entry.
  catalyst?: Stoich[];
  // Outputs in upstream key order, preserved verbatim. out[0] is load-bearing:
  // the planner reads it as the recipe's PRIMARY output - the item the recipe
  // exists to make - and keys shared-vs-per-consumer replica dispatch, the
  // node title, and the recipe-category predicates on it. Every other entry is
  // a co-product. Reordering an output here silently repoints all of that, so
  // the pack census in src/solver/pack-shape.test.ts pins out[0] for every
  // multi-output recipe.
  out: Stoich[];
  producers: string[];
  locations?: string[];
  // Recipe markers the planner reads. "mining", copied verbatim from upstream,
  // marks the 8 miner and pump recipes; "world-node", derived here, marks the
  // recipes whose every producer sits in the extractor's WORLD_NODE_MACHINES
  // hand table, unioned with any upstream machine still carrying the
  // cost === -1 skip sentinel (the purification nodes; upstream dropped that
  // sentinel in 1.5.3, so the hand table is what names them). Both name
  // recipes a plan never builds. "formation", copied from upstream, marks a
  // formation position's expected-value conversion, emitted already netted:
  // p of one input for p of the other item per cycle, 0 < p <= 1.
  // "hideProducer" passes through from upstream unread.
  flags?: RecipeFlagId[];
  // Per-recipe power override in kW. Negative => the recipe generates power
  // (e.g. power-gen recipes). When absent, the machine's powerKw applies.
  usage?: number;
  // Atmosphere this recipe has to run in. Absent means the recipe runs anywhere.
  environment?: EnvironmentId;
  // The event cohort this row belongs to: the v<major>.<minor> of the AKEData
  // game version that first shipped the event item that binds this recipe.
  // Absent = not event-bound.
  event?: string;
  // Upstream solver hint. cost === -1 marks recipes the default solver should
  // skip (e.g. waste-disposal sinks). Other values are priority weights.
  cost?: number;
}

// Sidecar i18n file. One file holds all locales, name maps split by entity
// kind to mirror the recipe-pack split (so callers look up by id without
// re-disambiguating).
export interface RecipePackI18n {
  schemaVersion: typeof SCHEMA_VERSION;
  source: SourceProvenance;
  sources?: VendorProvenance[];
  locales: Locale[];
  names: Record<Locale, LocaleNames>;
}

export interface LocaleNames {
  categories: Record<string, string>;
  locations: Record<string, string>;
  items: Record<string, string>;
  machines: Record<string, string>;
  transports: Record<string, string>;
  recipes: Record<string, string>;
}
