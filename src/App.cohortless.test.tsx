// @vitest-environment jsdom
//
// The shipped pack carries no event cohort (the v1.5 rows left with the
// vendor). That is a supported state: no Events section, no settings-indicator
// entry, no cohort banner, whatever a browser stored while v1.5 was in the
// pack. A share link that still names a v1.5 item degrades exactly the way a
// link naming any unknown item does, on first load and over a drawn plan, and
// a stored hand toggle naming a v1.5 recipe is dropped like any unknown recipe
// id. The app keeps no plan in localStorage, so the URL hash is the only place
// a plan can name a retired item.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

vi.mock("./canvas/layout", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./canvas/layout")>();
  return {
    ...orig,
    layoutRenderPlan: vi.fn(async () => ({ nodes: [], edges: [] })),
  };
});

vi.mock("./canvas/Canvas", async () => {
  const { canvasSpy } = await import("./App.testkit");
  return {
    default: (props: { status?: string }) => {
      canvasSpy.status = props.status ?? "";
      return null;
    },
  };
});

import App from "./App";
import {
  defaultPlan,
  describePlanLoadError,
  encodePlan,
  type Plan,
} from "./data/plan";
import { pack } from "./data/load";
import { loadI18n, type Locale } from "./data/i18n";
import { eventCohortsOf, readStoredDisabledRecipes } from "./data/availability";
import {
  AREA_STORAGE_KEY,
  DISABLED_RECIPES_STORAGE_KEY,
  EVENT_COHORT_OVERRIDES_STORAGE_KEY,
  LOCALE_STORAGE_KEY,
} from "./data/storage-keys";
import { VALLEY, canvasSpy } from "./App.testkit";

const en = loadI18n("en");
// A v1.5 item and recipe id the shipped pack no longer carries.
const RETIRED = "activity_xiranite_lung";
// An id no pack ever carried: the reference path a retired id must match.
const UNKNOWN = "no_such_item";

function targeting(itemId: string): Plan {
  return {
    ...defaultPlan(pack),
    targets: [{ itemId, ratePerSec: { num: "1", denom: "1" } }],
  };
}

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  window.location.hash = "";
  window.localStorage.clear();
  window.localStorage.setItem(LOCALE_STORAGE_KEY, "en");
  canvasSpy.status = "";
  consoleError = vi.spyOn(console, "error");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.location.hash = "";
  window.localStorage.clear();
});

async function bootDefaultPlan(): Promise<void> {
  window.location.hash = "#" + (await encodePlan(defaultPlan(pack)));
  render(<App />);
  await screen.findAllByTestId("target-row");
  await waitFor(() => expect(canvasSpy.status).toBe("READY"));
}

test("the shipped pack carries no event item and no event recipe", () => {
  expect(eventCohortsOf(pack)).toEqual([]);
  expect(pack.items.some((i) => i.id === RETIRED)).toBe(false);
  expect(pack.recipes.some((r) => r.id === RETIRED)).toBe(false);
});

test.each([true, false])(
  "a stored v1.5 override (%s) shows no Events section, no indicator and no banner",
  async (value) => {
    window.localStorage.setItem(
      EVENT_COHORT_OVERRIDES_STORAGE_KEY,
      JSON.stringify({ "v1.5": value }),
    );
    await bootDefaultPlan();

    expect(screen.queryByTestId("settings-indicator")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).queryByRole("region", { name: "Events" })).toBeNull();
    expect(within(dialog).queryByText("Events")).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "Reset to defaults" }),
    ).toBeNull();
    expect(dialog.querySelectorAll(".settings-cohort")).toHaveLength(0);
    expect(screen.queryByRole("switch")).toBeNull();
    expect(dialog.textContent).not.toContain("v1.5");
    expect(dialog.textContent).not.toContain("v1.7");
    expect(consoleError).not.toHaveBeenCalled();
  },
);

// With no Events section in Settings, the blocked banner's pointer names the
// area alone. copper_nugget has no producer the tundra can build.
test.each<Locale>(["en", "zh"])(
  "an area-blocked target's banner points at the area only (%s)",
  async (locale) => {
    const i18n = loadI18n(locale);
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    window.localStorage.setItem(AREA_STORAGE_KEY, VALLEY);
    window.location.hash = "#" + (await encodePlan(targeting("copper_nugget")));
    render(<App />);

    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain(i18n.displayName(VALLEY));
    expect(banner.textContent).toContain(
      i18n.t("app.error.blocked.settings-area"),
    );
    expect(banner.textContent).not.toContain(
      i18n.t("app.error.blocked.settings"),
    );
  },
);

test("a stored hand toggle naming a v1.5 recipe is dropped like any unknown recipe id", async () => {
  window.localStorage.setItem(
    DISABLED_RECIPES_STORAGE_KEY,
    JSON.stringify([RETIRED, "no_such_recipe"]),
  );
  expect(readStoredDisabledRecipes(pack)).toEqual(new Set());

  await bootDefaultPlan();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByTestId("settings-indicator")).toBeNull();
  expect(consoleError).not.toHaveBeenCalled();
});

// The alert a link naming itemId raises on first load: the damaged-link splash
// with the structured load error in its details.
async function firstLoadAlert(itemId: string): Promise<string> {
  window.location.hash = "#" + (await encodePlan(targeting(itemId)));
  render(<App />);
  const alert = await screen.findByRole("alert");
  expect(screen.queryAllByTestId("target-row")).toHaveLength(0);
  const text = alert.textContent ?? "";
  cleanup();
  window.location.hash = "";
  return text;
}

test("a share link naming a v1.5 item lands on the unknown-item splash", async () => {
  const retired = await firstLoadAlert(RETIRED);
  const unknown = await firstLoadAlert(UNKNOWN);

  expect(retired).toContain(en.t("app.error.corrupt"));
  expect(retired).toContain(
    describePlanLoadError({ kind: "unknown-target-item", itemId: RETIRED }),
  );
  expect(retired).toBe(unknown.replaceAll(UNKNOWN, RETIRED));
  expect(consoleError).not.toHaveBeenCalled();
});

// The banner a link naming itemId raises when it is opened over a drawn plan;
// the drawn plan stays.
async function navigationAlert(itemId: string): Promise<string> {
  await bootDefaultPlan();
  const rowsBefore = screen.getAllByTestId("target-row").length;
  window.location.hash = "#" + (await encodePlan(targeting(itemId)));
  window.dispatchEvent(new HashChangeEvent("hashchange"));
  const alert = await screen.findByRole("alert");
  expect(screen.getAllByTestId("target-row")).toHaveLength(rowsBefore);
  const text = alert.textContent ?? "";
  cleanup();
  window.location.hash = "";
  return text;
}

test("a share link naming a v1.5 item opened over a drawn plan raises the unknown-item banner", async () => {
  const retired = await navigationAlert(RETIRED);
  const unknown = await navigationAlert(UNKNOWN);

  expect(retired).toContain(
    describePlanLoadError({ kind: "unknown-target-item", itemId: RETIRED }),
  );
  expect(retired).toBe(unknown.replaceAll(UNKNOWN, RETIRED));
  expect(consoleError).not.toHaveBeenCalled();
});
