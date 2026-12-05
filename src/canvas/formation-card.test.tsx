// @vitest-environment jsdom
//
// A formation position (formation_magic_*_N) is a machine with powerKw 0 and
// no size. It renders as an ordinary recipe card: the machine title, the
// solved machine count and the per-port rates, with nothing derived from power
// or footprint. The card reads neither field today; these tests keep a solved
// formation plan and its card free of NaN / undefined / zero-size output.
import { afterEach, expect, test } from "vitest";
import Fraction from "fraction.js";
import type { ReactNode } from "react";
import { ReactFlowProvider } from "@xyflow/react";
import { cleanup, render } from "@testing-library/react";
import RecipeNode from "./RecipeNode";
import { ItemPackProvider } from "./itemPackContext";
import { makeRecipeNodeProps } from "./node.testkit";
import { LocaleProvider } from "../data/i18n-context";
import { pack } from "../data/load";
import { packIndex } from "../data/pack-index";
import { defaultPlan, type Plan } from "../data/plan";
import {
  deriveAvailability,
  freshAvailabilitySettings,
} from "../data/availability";
import { solveFromPlan } from "../pipeline/solveForRender";
import { checkRenderPlan } from "../pipeline/render/invariants";
import { rationalFromString } from "../pipeline/render/rational";
import { isRecipeUnit } from "../pipeline/types";

afterEach(cleanup);

const RECIPE_ID = "formation_magic_hui_item_copper_hui_4";
const MACHINE_ID = "formation_magic_hui_4";

// 1 copper_hui/s through a position that makes 1 per 10 s: ten positions.
const PLAN: Plan = {
  ...defaultPlan(pack),
  targets: [{ itemId: "copper_hui", ratePerSec: { num: "1", denom: "1" } }],
};

function solveFormationPlan() {
  const { ids } = deriveAvailability(pack, freshAvailabilitySettings(pack));
  return solveFromPlan(PLAN, undefined, ids);
}

function wrap(ui: ReactNode) {
  const { itemById, machineById } = packIndex(pack);
  return render(
    <ReactFlowProvider>
      <LocaleProvider locale="en">
        <ItemPackProvider value={{ itemById, machineById }}>
          {ui}
        </ItemPackProvider>
      </LocaleProvider>
    </ReactFlowProvider>,
  );
}

test("the shipped formation machine has zero power and no size", () => {
  const machine = packIndex(pack).machineById.get(MACHINE_ID);
  expect(machine?.powerKw).toBe(0);
  expect(machine?.size).toBeUndefined();
});

test("a solved formation plan totals ten positions and passes the render invariants", () => {
  const solved = solveFormationPlan();
  const units = solved.plan.units
    .filter(isRecipeUnit)
    .filter((u) => u.recipeId === RECIPE_ID);
  const total = units.reduce(
    (sum, u) => sum.add(rationalFromString(u.multiplicity)),
    new Fraction(0),
  );
  expect(total.toFraction()).toBe("10");

  const violations = checkRenderPlan({
    plan: solved.plan,
    rates: solved.full.rates,
    pack: solved.pack,
    targets: solved.targets,
    itemOverrides: solved.itemOverrides,
    catalystAccount: solved.full.catalystAccount,
  }).flatMap((r) => r.violations);
  expect(violations).toEqual([]);
});

test("a formation card shows the machine, its solved count and finite rates", () => {
  const solved = solveFormationPlan();
  const unit = solved.plan.units
    .filter(isRecipeUnit)
    .find((u) => u.recipeId === RECIPE_ID);
  expect(unit).toBeDefined();
  const recipe = packIndex(pack).recipeById.get(RECIPE_ID);
  expect(recipe).toBeDefined();
  if (unit === undefined || recipe === undefined) {
    return;
  }

  const props = makeRecipeNodeProps({
    recipe,
    kind: "recipe",
    multiplicity: unit.multiplicity,
  });
  const { container } = wrap(<RecipeNode {...props} />);

  const title = container.querySelector(".machine-title .cn");
  expect(title?.getAttribute("title")).toBe("T-Array T4");
  expect(container.querySelector(".rn-mult-chip")?.textContent).toBe("x10");
  const rates = [...container.querySelectorAll(".rn-row .rate")].map(
    (el) => el.textContent,
  );
  expect(rates).toEqual(["60", "60"]);

  const text = container.textContent ?? "";
  expect(text).not.toMatch(/NaN|undefined|Infinity|0 x 0/);
});
