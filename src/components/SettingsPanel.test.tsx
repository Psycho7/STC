// @vitest-environment jsdom
//
// The settings modal shell (#123's surface) with the Locale row (#123), the
// Area group (#124), the Recipes section (#125) and the Events section (#144):
// open and close paths (Escape, overlay, close button, focus return), the
// per-cohort switch storing exactly one override, the section reset clearing
// all, the current/past pill following the pack's own version and the ended
// events, the recipe
// expansion, and the recipe toggles over the shipped pack. The shipped pack
// carries no event cohort, so the Events rows are exercised on the shipped pack
// plus the synthetic v1.5 chain (event-cohort.testkit). The harness mirrors
// how App mounts the panel: an opener button flips it into the tree, and
// onClose unmounts it.
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { RecipePack } from "@aef/schema";
import { SettingsPanel } from "./SettingsPanel";
import { LocaleProvider } from "../data/i18n-context";
import {
  packCohortOf,
  readStoredArea,
  readStoredDisabledRecipes,
  unavailableCauses,
  unavailableItems,
  writeStoredArea,
  writeStoredDisabledRecipes,
  type EventCohortOverrides,
} from "../data/availability";
import { pack as realPack } from "../data/load";
import { EVENT_COHORT, withEventCohort } from "../data/event-cohort.testkit";
import type { Locale } from "../data/i18n";
import {
  AREA_STORAGE_KEY,
  DISABLED_RECIPES_STORAGE_KEY,
  LOCALE_STORAGE_KEY,
} from "../data/storage-keys";

afterEach(cleanup);
afterEach(() => window.localStorage.clear());

const NO_TARGETS: ReadonlySet<string> = new Set<string>();

// The shipped pack plus the synthetic v1.5 chain. The pack's own version is
// later than v1.5, so the cohort must read "past" and default off.
const pastPack: RecipePack = withEventCohort(realPack);

// The same rows re-tagged with the pack's own cohort, which no ended event
// lists: the "current" fixture.
const ownCohort = packCohortOf(realPack);
const currentPack: RecipePack = {
  ...pastPack,
  items: pastPack.items.map((i) =>
    i.event === EVENT_COHORT ? { ...i, event: ownCohort } : i,
  ),
  recipes: pastPack.recipes.map((r) =>
    r.event === EVENT_COHORT ? { ...r, event: ownCohort } : r,
  ),
};

function renderSettings({
  pack = realPack,
  overrides = {},
  locale = "en",
}: {
  pack?: RecipePack;
  overrides?: EventCohortOverrides;
  locale?: Locale;
} = {}) {
  const onOverridesChange = vi.fn();
  const onClose = vi.fn();
  // The controlled owner the way App is one: overrides live here, the panel's
  // emissions are applied back, and every close path unmounts the panel.
  let latest = overrides;
  function Host() {
    const [open, setOpen] = useState(false);
    const [current, setCurrent] = useState(overrides);
    // The area is owned exactly the way App owns it: read from storage once,
    // and every change applied to memory and storage by one writer. That is
    // what makes the persistence assertions below about the real seam rather
    // than about a mock the test wrote.
    const [area, setArea] = useState(() => readStoredArea(pack));
    // #125's set, owned on the same terms: read once, and one writer applying
    // memory and storage together.
    const [disabled, setDisabled] = useState(() =>
      readStoredDisabledRecipes(pack),
    );
    return (
      <>
        <button
          type="button"
          data-testid="settings-opener"
          onClick={() => setOpen(true)}
        >
          opener
        </button>
        {open ? (
          <SettingsPanel
            pack={pack}
            packCohort={packCohortOf(pack)}
            overrides={current}
            onOverridesChange={(next) => {
              latest = next;
              onOverridesChange(next);
              setCurrent(next);
            }}
            area={area}
            onAreaChange={(next) => {
              setArea(next);
              writeStoredArea(next);
            }}
            disabledRecipeIds={disabled}
            onDisabledRecipesChange={(next) => {
              setDisabled(next);
              writeStoredDisabledRecipes(next);
            }}
            unavailableCauses={unavailableCauses(pack, {
              eventOverrides: current,
              ...(area !== undefined ? { area } : {}),
              disabledRecipeIds: disabled,
            })}
            // No committed plan behind this harness, so the stranded-target
            // notice has nothing to name; App.recipe-toggles covers that line.
            committedTargetItemIds={NO_TARGETS}
            unavailableItemCauses={unavailableItems(pack, {
              eventOverrides: current,
              ...(area !== undefined ? { area } : {}),
              disabledRecipeIds: disabled,
            })}
            onClose={() => {
              onClose();
              setOpen(false);
            }}
          />
        ) : null}
      </>
    );
  }
  render(
    <LocaleProvider locale={locale}>
      <Host />
    </LocaleProvider>,
  );
  return {
    onOverridesChange,
    onClose,
    overrides: () => latest,
  };
}

function openPanel(): void {
  fireEvent.click(screen.getByTestId("settings-opener"));
}

function switchFor(cohort: string): HTMLInputElement {
  return screen.getByRole("switch", {
    name: `Toggle the ${cohort} event`,
  }) as HTMLInputElement;
}

test("renders nothing until opened; the opener mounts a labelled dialog", () => {
  renderSettings();
  expect(screen.queryByRole("dialog")).toBeNull();
  openPanel();
  const dialog = screen.getByRole("dialog", { name: "Settings" });
  // Opening puts focus inside the dialog, not on the page behind it.
  expect(document.activeElement).toBe(dialog);
});

test("Escape closes the panel", () => {
  const h = renderSettings();
  openPanel();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(h.onClose).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("an overlay click closes; a click inside the dialog does not", () => {
  const h = renderSettings();
  openPanel();
  fireEvent.click(screen.getByText("Area"));
  expect(h.onClose).not.toHaveBeenCalled();
  fireEvent.click(document.querySelector(".settings-backdrop")!);
  expect(h.onClose).toHaveBeenCalledTimes(1);
});

test("the close button closes the panel", () => {
  const h = renderSettings();
  openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(h.onClose).toHaveBeenCalledTimes(1);
});

test("focus returns to the opener button on close", () => {
  renderSettings();
  const opener = screen.getByTestId("settings-opener");
  opener.focus();
  openPanel();
  expect(document.activeElement).toBe(screen.getByRole("dialog"));
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
});

test("the locale control lives in the dialog and persists the choice", () => {
  renderSettings();
  openPanel();
  const dialog = screen.getByRole("dialog");
  const select = screen.getByTestId("locale-switcher") as HTMLSelectElement;
  expect(dialog.contains(select)).toBe(true);
  fireEvent.change(select, { target: { value: "zh" } });
  expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("zh");
});

// #124's Area section: a role="group" of aria-pressed buttons. Labels come
// from the pack's i18n sidecar, so the en harness reads the English settlement
// names.
function areaGroup(): HTMLElement {
  return screen.getByRole("group", { name: "Area" });
}

function areaOption(name: string): HTMLElement {
  return within(areaGroup()).getByRole("button", { name });
}

test("the area group offers one option per settlement and no all-areas option", () => {
  renderSettings();
  openPanel();
  const options = within(areaGroup()).getAllByRole("button");
  expect(options.map((o) => o.textContent)).toEqual(["Valley IV", "Wuling"]);
  // Nothing stored: the latest settlement is selected.
  expect(areaOption("Wuling").getAttribute("aria-pressed")).toBe("true");
  expect(areaOption("Valley IV").getAttribute("aria-pressed")).toBe("false");
});

test("choosing an area persists it and presses exactly that option", () => {
  renderSettings();
  openPanel();
  fireEvent.click(areaOption("Valley IV"));
  expect(window.localStorage.getItem(AREA_STORAGE_KEY)).toBe("tundra");
  expect(areaOption("Valley IV").getAttribute("aria-pressed")).toBe("true");
  expect(areaOption("Wuling").getAttribute("aria-pressed")).toBe("false");
  // Choosing the default writes it too, so a later pack cannot move the user.
  fireEvent.click(areaOption("Wuling"));
  expect(window.localStorage.getItem(AREA_STORAGE_KEY)).toBe("jinlong");
  expect(areaOption("Wuling").getAttribute("aria-pressed")).toBe("true");
});

test("the panel opens on the stored area, not the default", () => {
  window.localStorage.setItem(AREA_STORAGE_KEY, "tundra");
  renderSettings();
  openPanel();
  expect(areaOption("Valley IV").getAttribute("aria-pressed")).toBe("true");
  expect(areaOption("Wuling").getAttribute("aria-pressed")).toBe("false");
});

test("the shipped pack carries no cohort, so the panel has no Events section", () => {
  // A stale stored override for a cohort that left the pack changes nothing.
  renderSettings({ overrides: { "v1.5": true } });
  openPanel();
  expect(screen.queryByRole("region", { name: "Events" })).toBeNull();
  expect(screen.queryByText("Events")).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Reset to defaults" }),
  ).toBeNull();
  expect(document.querySelectorAll(".settings-cohort")).toHaveLength(0);
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByText("past")).toBeNull();
  expect(screen.queryByText("current")).toBeNull();
  expect(screen.queryByTestId("settings-default-tag")).toBeNull();
});

test("a pack's own cohort whose event is running reads current and defaults on", () => {
  renderSettings({ pack: currentPack });
  openPanel();
  expect(screen.getByText("current")).toBeTruthy();
  expect(screen.queryByText("past")).toBeNull();
  expect(switchFor(ownCohort).checked).toBe(true);
  expect(screen.getByTestId("settings-default-tag").textContent).toBe(
    "default",
  );
});

test("a cohort from a later-version pack reads past and defaults off", () => {
  renderSettings({ pack: pastPack });
  openPanel();
  expect(screen.getByText("past")).toBeTruthy();
  expect(screen.queryByText("current")).toBeNull();
  expect(switchFor("v1.5").checked).toBe(false);
  // No override anywhere: the row sits at the version-rule default.
  expect(screen.getByTestId("settings-default-tag").textContent).toBe(
    "default",
  );
  expect(screen.getByText("5 items · 6 recipes")).toBeTruthy();
});

test("flipping the switch stores exactly one cohort boolean", () => {
  const h = renderSettings({ pack: pastPack });
  openPanel();
  fireEvent.click(switchFor("v1.5"));
  expect(h.onOverridesChange).toHaveBeenCalledTimes(1);
  expect(h.onOverridesChange).toHaveBeenCalledWith({ "v1.5": true });
  expect(h.overrides()).toEqual({ "v1.5": true });
});

test("a flip merges into the existing overrides and touches nothing else", () => {
  const h = renderSettings({ pack: pastPack, overrides: { "v1.2": true } });
  openPanel();
  fireEvent.click(switchFor("v1.5"));
  expect(h.onOverridesChange).toHaveBeenCalledWith({
    "v1.2": true,
    "v1.5": true,
  });
});

test("the default tag disappears once an override exists for the row", () => {
  renderSettings({ pack: pastPack });
  openPanel();
  expect(screen.getByTestId("settings-default-tag")).toBeTruthy();
  fireEvent.click(switchFor("v1.5"));
  expect(screen.queryByTestId("settings-default-tag")).toBeNull();
  // The controlled owner applied the emission, so the switch reads back on.
  expect(switchFor("v1.5").checked).toBe(true);
});

test("the section reset clears every cohort override", () => {
  const h = renderSettings({ pack: pastPack, overrides: { "v1.5": true } });
  openPanel();
  expect(switchFor("v1.5").checked).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
  expect(h.onOverridesChange).toHaveBeenCalledTimes(1);
  expect(h.onOverridesChange).toHaveBeenCalledWith({});
  expect(h.overrides()).toEqual({});
  // Applied back through the harness: the cohort is on the default rule again,
  // which leaves the past v1.5 cohort off.
  expect(switchFor("v1.5").checked).toBe(false);
});

test("the show-recipes expansion lists the cohort's recipes with machine and inputs", () => {
  renderSettings({ pack: pastPack });
  openPanel();
  expect(
    document.querySelectorAll('[data-testid="settings-recipe-row"]').length,
  ).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "Show recipes" }));
  const rows = document.querySelectorAll('[data-testid="settings-recipe-row"]');
  expect(rows).toHaveLength(6);
  // Each row carries the localized machine label and the inputs summary.
  const first = rows[0]!;
  expect(first.textContent).toContain("machine ");
  expect(first.textContent).toContain("in ");
  expect(first.textContent).toContain("×");
  // Hiding collapses the list again.
  fireEvent.click(screen.getByRole("button", { name: "Hide recipes" }));
  expect(
    document.querySelectorAll('[data-testid="settings-recipe-row"]').length,
  ).toBe(0);
});

// #125's Recipes section. The counts below are measured against the shipped
// pack and are meant to move only when the pack does: 35 items have more than
// one producer, carrying 123 producer rows between them, and the 228 non-supply
// recipes sit on 40 machines (ten of them listed twice, once per producer).
const MULTI_PRODUCER_ITEMS = 35;
const PRODUCER_ROWS = 123;
const MACHINE_GROUPS = 40;

function itemGroups(): NodeListOf<HTMLElement> {
  return document.querySelectorAll('[data-testid="settings-item-group"]');
}

function machineGroups(): NodeListOf<HTMLElement> {
  return document.querySelectorAll('[data-testid="settings-machine-group"]');
}

function recipeCheckboxes(root: ParentNode = document): HTMLInputElement[] {
  return [
    ...root.querySelectorAll<HTMLInputElement>(
      '[data-testid="settings-recipe-checkbox"]',
    ),
  ];
}

function expandAllRecipes(): void {
  fireEvent.click(screen.getByRole("button", { name: "Show all recipes" }));
}

function filterRecipes(value: string): void {
  fireEvent.change(screen.getByTestId("settings-recipe-filter"), {
    target: { value },
  });
}

// Recipes reads last: it is the longest section by far, and the three short
// controls above it stay reachable without scrolling past 123 producer rows.
function sectionLabels(): (string | null)[] {
  return [...document.querySelectorAll<HTMLElement>(".settings-section")].map(
    (s) => s.getAttribute("aria-label"),
  );
}

test("the shipped pack's sections read Locale, Area, Recipes", () => {
  renderSettings();
  openPanel();
  expect(sectionLabels()).toEqual(["Language", "Area", "Recipes"]);
});

test("a pack with a cohort reads Locale, Area, Events, Recipes", () => {
  renderSettings({ pack: pastPack });
  openPanel();
  expect(sectionLabels()).toEqual(["Language", "Area", "Events", "Recipes"]);
});

test("the default recipe view is the multi-producer items, one row per producer", () => {
  renderSettings();
  openPanel();
  expect(itemGroups()).toHaveLength(MULTI_PRODUCER_ITEMS);
  expect(recipeCheckboxes()).toHaveLength(PRODUCER_ROWS);
  // The full list is collapsed on open: no machine group is in the DOM.
  expect(machineGroups()).toHaveLength(0);
  // Nothing stored, so every row reads enabled.
  expect(recipeCheckboxes().every((c) => c.checked)).toBe(true);
  // Each row carries its machine and its inputs, the way the events expansion
  // does.
  const liquidCopper = document.querySelector<HTMLElement>(
    '[data-testid="settings-item-group"][data-item="liquid_copper"]',
  )!;
  expect(liquidCopper.textContent).toContain("Cuprium Solution");
  expect(liquidCopper.textContent).toContain("machine ");
  expect(liquidCopper.textContent).toContain("in ");
});

test("a toggle stores the recipe id and reads back off", () => {
  renderSettings();
  openPanel();
  const row = document.querySelector<HTMLElement>(
    '[data-testid="settings-recipe-toggle"][data-recipe="phase_trans_1-liquid_copper"]',
  )!;
  const box = recipeCheckboxes(row)[0]!;
  fireEvent.click(box);

  expect(window.localStorage.getItem(DISABLED_RECIPES_STORAGE_KEY)).toBe(
    '["phase_trans_1-liquid_copper"]',
  );
  expect(recipeCheckboxes(row)[0]!.checked).toBe(false);

  // And back on: the id leaves the stored set rather than lingering as false.
  fireEvent.click(recipeCheckboxes(row)[0]!);
  expect(window.localStorage.getItem(DISABLED_RECIPES_STORAGE_KEY)).toBe("[]");
  expect(recipeCheckboxes(row)[0]!.checked).toBe(true);
});

test("the expansion groups every recipe by machine, listing a two-producer recipe under both", () => {
  renderSettings();
  openPanel();
  expandAllRecipes();
  expect(machineGroups()).toHaveLength(MACHINE_GROUPS);

  const rowsFor = (machine: string) =>
    document.querySelectorAll<HTMLElement>(
      `[data-testid="settings-machine-group"][data-machine="${machine}"] [data-recipe="liquid_copper"]`,
    );
  expect(rowsFor("mix_pool_1")).toHaveLength(1);
  expect(rowsFor("mix_pool_2")).toHaveLength(1);

  // One toggle, two rows: the checkbox is keyed on the recipe id, so flipping
  // either seat moves both.
  fireEvent.click(recipeCheckboxes(rowsFor("mix_pool_1")[0]!)[0]!);
  expect(recipeCheckboxes(rowsFor("mix_pool_1")[0]!)[0]!.checked).toBe(false);
  expect(recipeCheckboxes(rowsFor("mix_pool_2")[0]!)[0]!.checked).toBe(false);
  expect(window.localStorage.getItem(DISABLED_RECIPES_STORAGE_KEY)).toBe(
    '["liquid_copper"]',
  );

  // Collapsing hides the machine groups and leaves the item view standing.
  fireEvent.click(screen.getByRole("button", { name: "Hide all recipes" }));
  expect(machineGroups()).toHaveLength(0);
  expect(itemGroups()).toHaveLength(MULTI_PRODUCER_ITEMS);
});

test("the filter matches a zh name under the en locale", () => {
  renderSettings();
  openPanel();
  filterRecipes("赤铜溶液");
  expect([...itemGroups()].map((g) => g.dataset.item)).toEqual([
    "liquid_copper",
  ]);
  // The same needle carries into the expansion, which keeps both of that
  // item's producers under their own machines.
  expandAllRecipes();
  const shown = new Set(
    [
      ...document.querySelectorAll('[data-testid="settings-recipe-toggle"]'),
    ].map((r) => r.getAttribute("data-recipe")),
  );
  expect([...shown].sort()).toEqual([
    "liquid_copper",
    "phase_trans_1-liquid_copper",
  ]);
});

test("the filter matches an en name under the zh locale", () => {
  renderSettings({ locale: "zh" });
  openPanel();
  fireEvent.change(screen.getByTestId("settings-recipe-filter"), {
    target: { value: "Cuprium Solution" },
  });
  expect([...itemGroups()].map((g) => g.dataset.item)).toEqual([
    "liquid_copper",
  ]);
});

test("a needle naming a machine keeps that machine's group and all its rows in the expansion", () => {
  renderSettings();
  openPanel();
  expandAllRecipes();
  const rowsUnder = (machine: string) =>
    [
      ...document.querySelectorAll(
        `[data-testid="settings-machine-group"][data-machine="${machine}"] [data-testid="settings-recipe-toggle"]`,
      ),
    ].map((r) => r.getAttribute("data-recipe"));
  const allRows = rowsUnder("mix_pool_1");
  const allZhRows = rowsUnder("mix_pool_2");

  // Neither machine name appears in any item or recipe name, so only the
  // group title can keep these rows on screen.
  filterRecipes("Reactor Crucible");
  expect([...machineGroups()].map((g) => g.dataset.machine)).toEqual([
    "mix_pool_1",
  ]);
  expect(rowsUnder("mix_pool_1")).toEqual(allRows);
  expect(emptyMessages()).toHaveLength(0);

  // The zh name of a machine matches under the en locale too.
  filterRecipes("扩容反应池");
  expect([...machineGroups()].map((g) => g.dataset.machine)).toEqual([
    "mix_pool_2",
  ]);
  expect(rowsUnder("mix_pool_2")).toEqual(allZhRows);
  expect(emptyMessages()).toHaveLength(0);
});

function emptyMessages(): NodeListOf<HTMLElement> {
  return document.querySelectorAll<HTMLElement>(".settings-recipe-empty");
}

test("a needle that matches only expansion rows does not show the empty message while collapsed", () => {
  renderSettings();
  openPanel();
  // copper_bottle and its two producers are all single-producer entities, so
  // the item view has nothing to show for this needle and every match sits
  // behind the disclosure.
  filterRecipes("copper_bottle");
  expect(itemGroups()).toHaveLength(0);
  expect(emptyMessages()).toHaveLength(0);

  expandAllRecipes();
  const shown = new Set(
    [
      ...document.querySelectorAll('[data-testid="settings-recipe-toggle"]'),
    ].map((r) => r.getAttribute("data-recipe")),
  );
  expect([...shown].sort()).toEqual([
    "copper_bottle",
    "copper_bottle-liquid_plant_grass_1",
    "copper_bottle-liquid_plant_grass_2",
  ]);
});

test("a needle that matches nothing at all shows the empty message", () => {
  renderSettings();
  openPanel();
  filterRecipes("no such recipe exists");
  expect(itemGroups()).toHaveLength(0);
  expect(emptyMessages()).toHaveLength(1);
  expect(emptyMessages()[0]!.textContent).toBe("No recipe matches that name");

  // The disclosure does not change the verdict: there is nothing behind it.
  expandAllRecipes();
  expect(machineGroups()).toHaveLength(0);
  expect(emptyMessages()).toHaveLength(1);
});

test("an area-hidden recipe is a disabled row carrying its reason", () => {
  window.localStorage.setItem(AREA_STORAGE_KEY, "tundra");
  renderSettings();
  openPanel();
  // copper_nugget is tagged for 武陵; under the tundra it is not a choice the
  // user has, so the row states the reason instead of offering a toggle.
  const row = document.querySelector<HTMLElement>(
    '[data-testid="settings-recipe-toggle"][data-recipe="copper_nugget"]',
  )!;
  expect(recipeCheckboxes(row)[0]!.disabled).toBe(true);
  expect(row.textContent).toContain("Valley IV");

  // A recipe the area keeps is still a live toggle in the same view.
  const live = document.querySelector<HTMLElement>(
    '[data-testid="settings-recipe-toggle"][data-recipe="carbon_enr_powder-carbon_powder"]',
  )!;
  expect(recipeCheckboxes(live)[0]!.disabled).toBe(false);
});
