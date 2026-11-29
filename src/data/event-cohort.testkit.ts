// A synthetic event cohort for the suites that exercise the cohort machinery.
// The shipped pack carries no event content, so these suites lay a small v1.5
// chain over it, shaped like the rows that cohort used to ship:
//
//   xiranite_powder -> event_nugget -> event_box  \
//   copper_cmpt + xiranite_powder -> event_tool   -> event_lung -> jinlong_coupon
//   xiranite_powder -> event_poly (jinlong only)
//
// The ids are not in the shipped i18n sidecar, so they display as themselves
// unless a suite also mocks the sidecar with withEventCohortNames. No imports
// beyond the schema on purpose: App suites mock ../data/load with this helper
// applied to the real module, so it must not import that module itself.

import type { Item, Recipe, RecipePack, Stoich } from "@aef/schema";

// The cohort is past against the shipped pack's own version, so it defaults
// off, as the real v1.5 cohort did once its event had ended.
export const EVENT_COHORT = "v1.5";
// The only producer is the event recipe of the same id, fed by two event
// intermediates (each the sole product of its own event recipe).
export const EVENT_LUNG = "event_lung";
export const EVENT_BOX = "event_box";
export const EVENT_TOOL = "event_tool";
// Every producer is jinlong-only, so in the tundra both the area and the
// cohort can be what blocks it.
export const EVENT_POLY = "event_poly";

function stoich(item: string, qty: number): Stoich {
  return { item, qty };
}

function eventItem(id: string): Item {
  return {
    id,
    name: id,
    category: "activity",
    icon: id,
    row: 0,
    raw: false,
    transportKind: "belt",
    stack: 50,
    event: EVENT_COHORT,
  };
}

function eventRecipe(
  id: string,
  inputs: Stoich[],
  output: Stoich,
  producer: string,
  time: number,
  locations?: string[],
): Recipe {
  return {
    id,
    name: id,
    category: "activity",
    icon: output.item,
    row: 0,
    time,
    in: inputs,
    out: [output],
    producers: [producer],
    ...(locations !== undefined ? { locations } : {}),
    event: EVENT_COHORT,
  };
}

const EVENT_ITEMS: readonly Item[] = [
  "event_nugget",
  EVENT_BOX,
  EVENT_TOOL,
  EVENT_LUNG,
  EVENT_POLY,
].map(eventItem);

const EVENT_RECIPES: readonly Recipe[] = [
  eventRecipe(
    "event_nugget",
    [stoich("xiranite_powder", 1)],
    stoich("event_nugget", 1),
    "furnance_1",
    2,
  ),
  eventRecipe(
    EVENT_BOX,
    [stoich("event_nugget", 1)],
    stoich(EVENT_BOX, 1),
    "shaper_1",
    2,
  ),
  eventRecipe(
    EVENT_TOOL,
    [stoich("copper_cmpt", 4), stoich("xiranite_powder", 1)],
    stoich(EVENT_TOOL, 1),
    "tools_asm_mc_1",
    2,
  ),
  eventRecipe(
    EVENT_LUNG,
    [stoich(EVENT_BOX, 5), stoich(EVENT_TOOL, 5)],
    stoich(EVENT_LUNG, 1),
    "tools_asm_mc_1",
    10,
  ),
  eventRecipe(
    EVENT_POLY,
    [stoich("xiranite_powder", 1)],
    stoich(EVENT_POLY, 1),
    "furnance_1",
    2,
    ["jinlong"],
  ),
  eventRecipe(
    `jinlong_coupon-${EVENT_LUNG}`,
    [stoich(EVENT_LUNG, 1)],
    stoich("jinlong_coupon", 100),
    "settlement-jinlong_coupon",
    10,
  ),
];

// Display names for the chain's items, per locale. None contains its id, so a
// banner that leaks a raw id is told apart from one that names the item.
const EVENT_ITEM_NAMES: Readonly<Record<string, Record<string, string>>> = {
  en: {
    event_nugget: "Festive Nugget",
    [EVENT_BOX]: "Festive Crate",
    [EVENT_TOOL]: "Festive Wrench",
    [EVENT_LUNG]: "Festive Bellows",
    [EVENT_POLY]: "Festive Lantern",
  },
  zh: {
    event_nugget: "节庆块",
    [EVENT_BOX]: "节庆箱",
    [EVENT_TOOL]: "节庆扳手",
    [EVENT_LUNG]: "节庆风箱",
    [EVENT_POLY]: "节庆灯笼",
  },
};

type I18nSidecar = {
  names: Record<string, Record<string, Record<string, string>>>;
};

// The given i18n sidecar with the chain's item names added to its en and zh
// item buckets, for suites that mock the sidecar module.
export function withEventCohortNames<T extends I18nSidecar>(base: T): T {
  const names = { ...base.names };
  for (const [locale, items] of Object.entries(EVENT_ITEM_NAMES)) {
    const bucket = names[locale] ?? {};
    names[locale] = { ...bucket, items: { ...bucket.items, ...items } };
  }
  return { ...base, names };
}

// The given pack with the synthetic cohort appended. Every machine and common
// item the chain names must already be in it, so a pack bump that drops one
// fails here instead of leaving a chain that silently cannot solve.
export function withEventCohort(base: RecipePack): RecipePack {
  const items = new Set(base.items.map((i) => i.id));
  const machines = new Set(base.machines.map((m) => m.id));
  for (const recipe of EVENT_RECIPES) {
    for (const producer of recipe.producers) {
      if (!machines.has(producer)) {
        throw new Error(`event fixture: no machine ${producer} in the pack`);
      }
    }
    for (const s of [...recipe.in, ...recipe.out]) {
      if (!items.has(s.item) && !EVENT_ITEMS.some((i) => i.id === s.item)) {
        throw new Error(`event fixture: no item ${s.item} in the pack`);
      }
    }
  }
  return {
    ...base,
    items: [...base.items, ...EVENT_ITEMS],
    recipes: [...base.recipes, ...EVENT_RECIPES],
  };
}
