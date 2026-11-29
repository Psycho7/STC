import Fraction from "fraction.js";
import solver from "javascript-lp-solver";
import type { Recipe, RecipePack } from "@aef/schema";
import { rationalFromString, type ItemTarget } from "../data/targets";
import type { ItemOverride } from "../data/plan";
import type { RecipeId, ItemId } from "./types";
import type { SupplyTable } from "./effectiveSupply";
import { buildSupplyTable } from "./effectiveSupply";
import {
  isExcludedProducer,
  isExtractionRecipe,
} from "../data/recipe-category";
import { devAsserts } from "../util/dev-asserts";

export type LpInput = {
  targets: ReadonlyArray<ItemTarget>;
  pack: RecipePack;
  itemOverrides?: ItemOverride[];
  recipeCosts?: Map<RecipeId, number>;
  // App-level availability state (#144): recipe ids switched off for this
  // solve. Treated mechanically like the extraction ban - no LP variable - but
  // unlike the extraction ban it never renumbers lexRank (see below). Defaults
  // empty, i.e. the full pack; a fresh browser does NOT run with that (it has
  // ended cohorts and other settlements off).
  unavailableRecipeIds?: ReadonlySet<RecipeId>;
  // Test seam: called once per model built, with the pass label. The model is
  // the object handed to the engine; observing it is how a suite pins the model
  // itself rather than the solution it produces.
  onModel?: (mode: string, model: LpModel) => void;
  // Test seam: called once per pass that ran, in pass order, after the solve
  // settles. A tie-break pass retried with its frozen columns back is still one
  // pass, reported by the retry's outcome after those columns are dropped from
  // its result. See LpPassReport.
  onPass?: (report: LpPassReport) => void;
};

// One solve pass's outcome. `accepted`: the pass met its own check (primary:
// feasible and bounded; boundary: cost and balance hold and no primal is below
// the negative-primal floor; lex: those plus the boundary optimum). `acceptedFinal`: the result came from this pass; exactly
// one pass of a feasible solve has it, none of an infeasible one.
export type LpPassReport = {
  pass: "primary" | "boundary" | "lex";
  accepted: boolean;
  acceptedFinal: boolean;
};

export type LpResult = {
  rates: Map<RecipeId, Fraction>;
  surplus: Map<ItemId, Fraction>;
  deficit: Map<ItemId, Fraction>;
  // External boundary draw per finite-capped item: how much of the item's cap
  // the solution actually pulled in (0 <= draw <= cap). Items without a finite
  // positive cap never appear. Zero draws are omitted.
  draws: Map<ItemId, Fraction>;
  objectiveValue: number;
  solverWallClockMs: number;
  // Solver outcome. "infeasible"/"unbounded" come from the raw solver flags;
  // for those, rates/surplus/deficit are always empty (a failed solve leaves
  // junk partial values that must not leak) and softFeasible is always false.
  // "empty" is feasible but no recipe runs at a positive rate; "feasible" means
  // at least one runs. softFeasible is false when any material demand stays
  // unmet, judged from the raw pre-snap deficit variables (the solver pays
  // 1e9/unit for them), not from the extracted deficit map.
  status: "feasible" | "infeasible" | "unbounded" | "empty";
  softFeasible: boolean;
};

// Model and result shapes accepted by javascript-lp-solver.
type LpModelVars = Record<string, Record<string, number>>;
type LpModelConstraints = Record<
  string,
  { equal?: number; min?: number; max?: number }
>;
export type LpModel = {
  optimize: string;
  opType: "min" | "max";
  constraints: LpModelConstraints;
  variables: LpModelVars;
};
type LpRaw = Record<string, number> & {
  feasible?: boolean;
  result?: number;
  bounded?: boolean;
  // The most negative unclamped tableau primal, 0 when none is negative.
  lowestPrimal?: number;
};

// Soft penalty weights for the primary objective. Surplus is cheap to leave on
// the table; deficit is huge so the LP only leaves demand unmet when nothing can
// satisfy it. Exported so the optimality screen scores against the same weights
// solveLp minimizes instead of a hand-copied duplicate.
export const SURPLUS_WEIGHT = 1e-3;
export const DEFICIT_WEIGHT = 1e9;

// Big-M cost for target-only and excluded-producer recipes. Named once so the
// tie-break passes' big-M column exclusion and recipeCostWeight key on the same
// value.
export const BIG_M_COST = 1e6;

// Default cost weights. The ordering deficit >> recipe >> surplus is the cost
// contract. Target-only and excluded-producer recipes get a big-M cost so the LP
// only runs them when no alternative exists. Miners and pumps are the one
// excluded class this does not decide: solveLp gives them no variable at all,
// so their big-M weight is never priced and no cost can make one run.
// Big-M is priced per execution, not per unit delivered. One __domain_transfer
// execution covers hundreds of units at pack scale, so its per-unit cost lands
// orders of magnitude under DEFICIT_WEIGHT: a transfer always pre-empts a
// deficit on an item it can supply.
export function recipeCostWeight(
  r: Recipe,
  overrides: Map<RecipeId, number> | undefined,
): number {
  // Clamp to non-negative: a negative override would reward unbounded execution
  // of this recipe. 0 means "run if useful, no cost".
  if (overrides?.has(r.id)) return Math.max(0, overrides.get(r.id)!);
  if (r.flags?.includes("target-only") || isExcludedProducer(r))
    return BIG_M_COST;
  return 1;
}

// Scale floor for relative residual tolerances: min(1, largest per-item
// demand). Plans at unit scale and above keep the historical absolute floor of
// 1; sub-unit plans shrink the floor to the plan's own magnitude so a 1e-6
// relative tolerance keeps meaning at tiny scales instead of swallowing the
// whole plan. Shared by the extraction hygiene gate and the invariant checkers
// (solver and render) so all of them tag at the same threshold.
export function toleranceScaleFloor(demand: Map<ItemId, number>): number {
  let maxDemand = 0;
  for (const d of demand.values()) maxDemand = Math.max(maxDemand, Math.abs(d));
  return maxDemand > 0 ? Math.min(1, maxDemand) : 1;
}

// The relative slack for a residual: max(scaleFloor, ...magnitudes) * REL_TOL.
// Magnitudes are taken as given, so a caller that wants |x| passes Math.abs(x).
export function relSlack(scaleFloor: number, ...magnitudes: number[]): number {
  return Math.max(scaleFloor, ...magnitudes) * REL_TOL;
}

// Relative tolerance for PLAN-RATE residuals, shared by the extraction hygiene
// gate and every invariant checker (solver and render). Applied as
// Math.max(toleranceScaleFloor(demandByItem(targets)), |magnitude|) * REL_TOL.
// The cap-slack check in solver/invariants floors at an absolute 1 instead,
// because a plan-scale floor is too tight against large caps.
//
// Directional constraint: the extraction hygiene gate must never leave a
// residual checkMassBalance would tag, i.e. the gate's tolerance stays at or
// below the checkers'. Both are this one value today. An extraction gate that
// ever needs to be looser must declare its own constant that is <= REL_TOL;
// raising this shared constant instead inverts that direction silently, so
// raising it is forbidden.
//
// Not the LP objective tolerance (solver/optimality), not the transport
// capacity tolerance (pipeline/expand/edge-rates), and not for tools/oracle,
// whose cross-check must stay independent of this value.
export const REL_TOL = 1e-6;

// Demand per item: sum over targets of the requested net-export rate.
// Duplicate targets on the same item accumulate. Shared with the invariant
// checkers so model and checks read demand the same way.
export function demandByItem(
  targets: ReadonlyArray<ItemTarget>,
): Map<ItemId, number> {
  const demand = new Map<ItemId, number>();
  for (const t of targets) {
    const rate = Number(t.ratePerSec.num) / Number(t.ratePerSec.denom);
    demand.set(t.itemId, (demand.get(t.itemId) ?? 0) + rate);
  }
  return demand;
}

// Relative tolerance for comparing pass-2's recomputed objective against
// pass-1's cost cap, floored so a zero-cost cap still admits solver noise.
// This is the OBJECTIVE/COST domain, deliberately NOT the plan-rate REL_TOL
// above: the two answer different questions and may move apart.
const COST_REL_TOL = 1e-6;

// Primary-pass objective recomputed from a raw solve's float primals, using the
// same weights buildModel("primary") minimizes: sum_r cost(r)*x_r +
// SURPLUS_WEIGHT*surplus + DEFICIT_WEIGHT*deficit. The model gives EVERY item a
// surplus and a deficit column, infinite-supply items included; what those items
// lack is the mass-balance row, so their columns sit unconstrained at a positive
// cost and the minimizer leaves them at 0. Summing over every item therefore
// matches the model, and the `?? 0` only covers a primal the engine omitted.
// Draw variables cost 0 and are omitted. Used to verify the lex pass stayed
// within the cost cap the engine may not have enforced.
function primaryObjective(
  raw: LpRaw,
  recipes: Recipe[],
  items: RecipePack["items"],
  costById: Map<RecipeId, number>,
): number {
  let total = 0;
  for (const r of recipes)
    total += costById.get(r.id)! * (raw[`x_${r.id}`] ?? 0);
  for (const it of items) {
    total += SURPLUS_WEIGHT * (raw[`surplus_${it.id}`] ?? 0);
    total += DEFICIT_WEIGHT * (raw[`deficit_${it.id}`] ?? 0);
  }
  return total;
}

// Boundary-pass objective recomputed from a raw solve's float primals: total
// boundary-item input drawn by the running recipes. Mirror of primaryObjective,
// used the same way - to verify a pass against the cap it was solved under
// rather than trusting the engine's own `result`.
function boundaryObjective(
  raw: LpRaw,
  recipes: Recipe[],
  boundaryCoefById: Map<RecipeId, number>,
): number {
  let total = 0;
  for (const r of recipes)
    total += boundaryCoefById.get(r.id)! * (raw[`x_${r.id}`] ?? 0);
  return total;
}

// Slack added on top of a frozen tie-break cap row. Relative to the cap so
// normal plans get a proportional epsilon, floored so a zero or sub-unit cap
// still admits solver noise, and clamped at the top end: a large recipeCost
// override (or a huge big-M sum) inflates the cost cap enough that a purely
// relative slack would let a tie-break pass under-produce an unrelated active
// recipe. The clamp is the slack a 1e6 big-M cap already produces, clean at
// unit scale, so an inflated objective cannot loosen the row further; the pass
// then fails the recomputed-objective check and the solve falls back.
// Recipe-id rank folded into the boundary objective at a weight far below any
// real difference in boundary consumption, so it only orders columns the
// boundary coefficients tie (many of them are 0: a recipe fed entirely from
// in-plan items). Not cosmetic: javascript-lp-solver picks its phase-1 entering
// column by a quotient against the objective row, and a boundary objective flat
// across hundreds of columns sends it into a phase-1 loop it never leaves
// (real-pack witness: tundra_coupon at 1/s, which solves in ~70ms with the
// perturbation and does not return without it).
const BOUNDARY_RANK_EPS = 1e-9;

const CAP_SLACK_REL = 1e-9;
const CAP_SLACK_MIN = 1e-9;
const CAP_SLACK_MAX = 1e-3;
function capSlack(cap: number): number {
  return Math.min(
    Math.max(Math.abs(cap) * CAP_SLACK_REL, CAP_SLACK_MIN),
    CAP_SLACK_MAX,
  );
}

// The slice of javascript-lp-solver's full Solution the primal read needs. The
// library types Solve's return as unknown, and a library upgrade could move any
// of these, so readTableauPrimals checks each one at runtime.
type EngineTableau = {
  matrix: ArrayLike<number>;
  width: number;
  height: number;
  rhsColumn: number;
  varIndexByRow: ArrayLike<number>;
  variablesPerIndex: ArrayLike<{ id: string; isSlack?: boolean } | undefined>;
};
type EngineSolution = {
  feasible: boolean;
  bounded: boolean;
  evaluation: number;
  _tableau?: Partial<EngineTableau>;
};
const TABLEAU_FIELDS = [
  "matrix",
  "width",
  "height",
  "rhsColumn",
  "varIndexByRow",
  "variablesPerIndex",
] as const;

export type TableauRead = {
  feasible: boolean;
  bounded: boolean;
  result: number;
  // Every basic non-slack variable at its unrounded value, zero and negative
  // values included. Variables missing here are non-basic, so 0.
  primals: Map<string, number>;
};

// Solve a model and read its primals straight from the final tableau. Solve's
// plain result rounds every primal to the engine precision (1e-8), and a
// __domain_transfer column moves hundreds of units per execution, so rounded
// primals left balance rows several 1e-6 off. The read mirrors the library's
// generateSolutionSet without the rounding: each tableau row past the cost row
// names its basic variable, and the row's RHS is that variable's value. That
// holds for these models: no integer, unrestricted or bounded-simplex variables.
export function readTableauPrimals(model: LpModel): TableauRead {
  const solution = solver.Solve(model, undefined, true) as EngineSolution;
  const tableau = solution._tableau;
  if (tableau === undefined) {
    throw new Error(
      "javascript-lp-solver returned no _tableau; the exact primal read needs it",
    );
  }
  for (const field of TABLEAU_FIELDS) {
    if (tableau[field] === undefined) {
      throw new Error(
        `javascript-lp-solver _tableau has no ${field}; the exact primal read needs it`,
      );
    }
  }

  const { matrix, width, height, rhsColumn, varIndexByRow, variablesPerIndex } =
    tableau as EngineTableau;
  const primals = new Map<string, number>();
  for (let row = 1; row < height; row++) {
    const variable = variablesPerIndex[varIndexByRow[row]!];
    if (variable === undefined || variable.isSlack === true) continue;
    primals.set(variable.id, matrix[row * width + rhsColumn]!);
  }
  return {
    feasible: solution.feasible,
    bounded: solution.bounded,
    result: solution.evaluation,
    primals,
  };
}

// A basic variable the engine leaves negative is within its 1e-8 absolute row
// tolerance (the tie-break passes leave deficit_ columns near -8e-9). Anything
// below -NEGATIVE_PRIMAL_REL * plan scale is not tolerance noise, and clamping
// it to 0 would hide a real defect.
const NEGATIVE_PRIMAL_REL = 1e-6;

export function solveLp(input: LpInput): LpResult {
  const t0 = performance.now();
  const { targets, pack, itemOverrides = [], unavailableRecipeIds } = input;

  if (targets.length === 0) {
    return {
      rates: new Map(),
      surplus: new Map(),
      deficit: new Map(),
      draws: new Map(),
      objectiveValue: 0,
      solverWallClockMs: performance.now() - t0,
      status: "empty",
      softFeasible: true,
    };
  }

  // Sort recipes and items by id for deterministic iteration / lex-rank.
  // Miners, pumps, world nodes, and unavailable recipes are dropped outright
  // rather than priced at big-M: the model gets no x_ variable for them, so no
  // solution can run one. A big-M cost would still let the LP recruit one
  // whenever nothing else covers the demand, which is exactly the case that
  // matters - a raw item capped below what the plan consumes must report the
  // shortfall as a deficit, not grow its own mine; and a switched-off event
  // recipe must leave its item's demand unmet, not run anyway.
  const sortedRecipes = [...pack.recipes].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const recipes = sortedRecipes.filter(
    (r) => !isExtractionRecipe(r) && !unavailableRecipeIds?.has(r.id),
  );
  const items = [...pack.items].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const recipeById = new Map(pack.recipes.map((r) => [r.id, r]));

  // Effective supply per item. Infinity = free boundary; finite = fixed cap.
  const supplyTable = buildSupplyTable(pack, itemOverrides);

  const demand = demandByItem(targets);

  // Lex rank per recipe (sorted by id) for the pass-2 tie-break. Ranked over
  // the FULL sorted list, gaps for the dropped miners AND the unavailable
  // recipes included. The ranks are objective coefficients, not just an
  // ordering, so compacting them would reweight the pass-2 objective and move
  // which cost-equal solution wins; keeping every surviving recipe on its
  // historical rank is what stops dropping a miner - or toggling an event
  // cohort off - from silently reshuffling pinned plans.
  const lexRank = new Map<RecipeId, number>();
  sortedRecipes.forEach((r, i) => lexRank.set(r.id, i));

  // Per-recipe objective cost, computed once. buildModel reads it in both passes
  // (variable objective and the pass-2 cost cap) instead of recomputing.
  const costById = new Map<RecipeId, number>();
  for (const r of recipes)
    costById.set(r.id, recipeCostWeight(r, input.recipeCosts));

  // Per-recipe boundary consumption: how much external supply one execution
  // pulls in, i.e. the summed qty of the inputs whose item is a boundary item
  // (uncapped free supply, or a finite positive cap). Non-raw uncapped items
  // (cap 0) are built in-plan, so consuming them is not a boundary pull.
  // Catalysts are excluded: a catalyst charge is fixed per machine, not a
  // choice between recipes, and it lives in r.catalyst rather than r.in.
  const boundaryCoefById = new Map<RecipeId, number>();
  for (const r of recipes) {
    let coef = 0;
    for (const i of r.in) {
      const supply = supplyTable.supplyOf(i.item);
      const isBoundary = supply === Infinity || supply.valueOf() > 0;
      if (isBoundary) coef += i.qty;
    }
    boundaryCoefById.set(r.id, coef);
  }
  const hasBoundaryConsumption = [...boundaryCoefById.values()].some(
    (coef) => coef > 0,
  );

  // Three-pass deterministic solve, each pass frozen under the previous ones'
  // optima:
  //  - "primary":  minimize weighted recipe cost + soft surplus/deficit penalty.
  //  - "boundary": minimize total boundary-item consumption under a frozen cost
  //                cap, so among cost-optimal solutions the plan pulls the least
  //                external supply (free boundary draws are invisible to cost).
  //  - "lex":      minimize recipe-id rank under both caps, breaking whatever
  //                ties survive.
  //
  // Mass balance, one equality per finite-supply item:
  //   production - consumption + draw - surplus + deficit = demand
  // A finite positive cap is a bounded draw variable (0..cap), never a
  // forced injection: the LP pulls in only what the solution consumes, so an
  // unconsumed cap remainder produces neither phantom surplus nor recruited
  // consumers. The draw costs 0 in both passes (raw boundary draws are free,
  // so a capped draw is too); cap 0 emits no variable, keeping no-override
  // models identical to before. Where production and draw are cost-equal the
  // solve prefers the draw (use external supply first); a recipe-cost
  // override of 0 ties with the free draw and the pick is solver-arbitrary
  // (the lex pass ranks only recipes). Accepted corner.
  //
  // These rows are the same in every pass, so they are built once here and
  // copied into each pass's model. Row and coefficient insertion order matches
  // an item-by-item build, since the engine indexes rows and columns in key order.
  const balanceTermsByItem = new Map<ItemId, [RecipeId, number][]>();
  for (const r of recipes) {
    // First listed entry per item, as a per-item find over r.out / r.in reads.
    const outQty = new Map<ItemId, number>();
    for (const o of r.out) if (!outQty.has(o.item)) outQty.set(o.item, o.qty);
    const inQty = new Map<ItemId, number>();
    for (const i of r.in) if (!inQty.has(i.item)) inQty.set(i.item, i.qty);
    for (const item of new Set([...outQty.keys(), ...inQty.keys()])) {
      const coef = (outQty.get(item) ?? 0) - (inQty.get(item) ?? 0);
      if (coef === 0) continue;
      const terms = balanceTermsByItem.get(item);
      if (terms) {
        terms.push([r.id, coef]);
      } else {
        balanceTermsByItem.set(item, [[r.id, coef]]);
      }
    }
  }

  const balanceRows: LpModelConstraints = {};
  const balanceCoefs: LpModelVars = {};
  for (const r of recipes) balanceCoefs[`x_${r.id}`] = {};
  for (const it of items) {
    balanceCoefs[`surplus_${it.id}`] = {};
    balanceCoefs[`deficit_${it.id}`] = {};
  }
  const drawVariables: string[] = [];
  for (const it of items) {
    const supply = supplyTable.supplyOf(it.id);
    if (supply === Infinity) continue;
    const cn = `mb_${it.id}`;
    balanceRows[cn] = { equal: demand.get(it.id) ?? 0 };
    for (const [recipeId, coef] of balanceTermsByItem.get(it.id) ?? []) {
      balanceCoefs[`x_${recipeId}`]![cn] = coef;
    }
    balanceCoefs[`surplus_${it.id}`]![cn] = -1;
    balanceCoefs[`deficit_${it.id}`]![cn] = 1;
    const cap = (supply as Fraction).valueOf();
    if (cap > 0) {
      const capName = `drawcap_${it.id}`;
      balanceCoefs[`draw_${it.id}`] = { [cn]: 1, [capName]: 1 };
      drawVariables.push(`draw_${it.id}`);
      balanceRows[capName] = { max: cap };
    }
  }

  const buildModel = (
    mode: "primary" | "boundary" | "lex",
    costCap?: number,
    boundaryCap?: number,
    frozenZero?: ReadonlySet<RecipeId>,
  ): LpModel => {
    // Fresh objects per pass: an onModel observer may hold every pass's model.
    const variables: LpModelVars = {};
    const constraints: LpModelConstraints = {};
    for (const [name, row] of Object.entries(balanceRows)) {
      constraints[name] = { ...row };
    }

    // Recipes that get a column in this pass. The tie-break passes leave out
    // the big-M recipes pass 1 kept at zero, see frozenZero below.
    const columns =
      frozenZero === undefined
        ? recipes
        : recipes.filter((r) => !frozenZero.has(r.id));

    for (const r of columns) {
      const objective =
        mode === "primary"
          ? costById.get(r.id)!
          : mode === "boundary"
            ? boundaryCoefById.get(r.id)! +
              BOUNDARY_RANK_EPS * (lexRank.get(r.id)! + 1)
            : lexRank.get(r.id)!;
      const name = `x_${r.id}`;
      variables[name] = { objective, ...balanceCoefs[name] };
    }

    for (const it of items) {
      const surplus = `surplus_${it.id}`;
      variables[surplus] = {
        objective: mode === "primary" ? SURPLUS_WEIGHT : 0,
        ...balanceCoefs[surplus],
      };
      const deficit = `deficit_${it.id}`;
      variables[deficit] = {
        objective: mode === "primary" ? DEFICIT_WEIGHT : 0,
        ...balanceCoefs[deficit],
      };
    }

    for (const name of drawVariables) {
      variables[name] = { objective: 0, ...balanceCoefs[name] };
    }

    // Tie-break passes: freeze pass-1 cost as an upper bound (with a small
    // epsilon) so neither tie-break objective can do anything but reorder
    // cost-optimal solutions. A pass that slips past the row anyway is caught
    // by the recomputed-objective check at the call site, which falls back to
    // the validated pass-1.
    if (mode !== "primary" && costCap !== undefined) {
      const capName = "cost_cap";
      constraints[capName] = { max: costCap + capSlack(costCap) };
      for (const r of columns) {
        const cost = costById.get(r.id)!;
        if (cost !== 0) variables[`x_${r.id}`]![capName] = cost;
      }
      for (const it of items) {
        variables[`surplus_${it.id}`]![capName] = SURPLUS_WEIGHT;
        variables[`deficit_${it.id}`]![capName] = DEFICIT_WEIGHT;
      }
    }

    // Pass 3 additionally freezes the boundary pass's consumption, so the lex
    // rank only reorders solutions that are optimal on both earlier objectives.
    // The cap is in plan-rate units and can be well below 1, which is why the
    // slack keeps its absolute floor.
    if (mode === "lex" && boundaryCap !== undefined) {
      const capName = "boundary_cap";
      constraints[capName] = { max: boundaryCap + capSlack(boundaryCap) };
      for (const r of columns) {
        const coef = boundaryCoefById.get(r.id)!;
        if (coef !== 0) variables[`x_${r.id}`]![capName] = coef;
      }
    }

    const model: LpModel = {
      optimize: "objective",
      opType: "min",
      constraints,
      variables,
    };
    input.onModel?.(mode, model);
    return model;
  };

  // checkMassBalance mirror: the residual tolerance the checkers tag at. Read
  // by the tie-break gate below and by the extraction's repair loop.
  const scaleFloor = toleranceScaleFloor(demand);
  const mbTol = (itemId: ItemId): number =>
    relSlack(scaleFloor, Math.abs(demand.get(itemId) ?? 0));

  // Plan scale: the magnitude this plan operates at. Sizes the negative-primal
  // floor below and the extraction's noise ceiling.
  let planScale = 1;
  for (const d of demand.values()) planScale = Math.max(planScale, Math.abs(d));

  // One pass: exact tableau primals, negatives clamped to 0 (a variable is
  // non-negative; a slightly negative basic value is the engine's row
  // tolerance), zeros omitted as the engine's plain result omits them. The
  // lowest primal is kept for the tie-break acceptance step. Only pass 1, which
  // has no pass to fall back to, asserts on it here; a tie-break pass must
  // reach that step to be rejected instead of throwing.
  const negativePrimalFloor = -NEGATIVE_PRIMAL_REL * planScale;
  const solvePass = (model: LpModel, assertPrimals = false): LpRaw => {
    const read = readTableauPrimals(model);
    const raw = {
      feasible: read.feasible,
      bounded: read.bounded,
      result: read.result,
    } as LpRaw;
    let lowest = 0;
    const assertFloor =
      assertPrimals && read.feasible && devAsserts()
        ? negativePrimalFloor
        : -Infinity;
    for (const [name, value] of read.primals) {
      if (value < assertFloor) {
        throw new Error(
          `solveLp: tableau primal ${name} = ${value} is below ${assertFloor}, more negative than engine tolerance`,
        );
      }
      lowest = Math.min(lowest, value);
      if (value > 0) raw[name] = value;
    }
    raw.lowestPrimal = lowest;
    return raw;
  };

  const pass1 = solvePass(buildModel("primary"), true);
  let lpResult: LpRaw;
  if (pass1.feasible === false || pass1.bounded === false) {
    // Infeasible or unbounded: skip the lex pass. A non-finite pass-1 objective
    // would corrupt the pass-2 cost cap, and the status gate below reads
    // pass1's feasible/bounded flags directly. (Unbounded can't happen for a valid
    // model: every objective coefficient is non-negative under a min objective, so
    // the optimum is bounded below by 0.)
    lpResult = pass1;
    input.onPass?.({ pass: "primary", accepted: false, acceptedFinal: false });
  } else {
    const costCap = pass1.result ?? 0;
    // Enforce the cost cap the engine may not have. A tie-break pass must only
    // reorder cost-optimal solutions, so its true cost must EQUAL pass-1's. But
    // javascript-lp-solver polices the cost_cap and mass-balance rows with an
    // absolute 1e-8 tolerance against coefficients up to 1e9 (deficit) / 1e6
    // (big-M); on that unscaled spread it can admit a pass that either pays a
    // big-M transfer above the cap (cost too HIGH) or leaves an equality row
    // unsatisfied without paying the deficit penalty (cost too LOW) - both drop a
    // real producer. Recompute each tie-break pass's true primary objective and
    // keep it only when it matches pass-1's within tolerance; otherwise fall
    // back to the last validated pass. Also covers "numerically infeasible".
    //
    // The cost check alone misses a small unpaid row break: against a cost_cap
    // near 2.5e9 (a deficit at weight 1e9) its tolerance is ~2500 cost units,
    // while an mb_ row left 1.5e-6 short costs nothing. So each mb_ row's raw
    // residual is held to the extraction's own mass-balance tolerance too.
    const costTol = Math.max(Math.abs(costCap) * COST_REL_TOL, COST_REL_TOL);
    const balanceHolds = (raw: LpRaw): boolean => {
      for (const it of items) {
        if (supplyTable.supplyOf(it.id) === Infinity) continue;
        let lhs =
          (raw[`draw_${it.id}`] ?? 0) -
          (raw[`surplus_${it.id}`] ?? 0) +
          (raw[`deficit_${it.id}`] ?? 0);
        for (const [recipeId, coef] of balanceTermsByItem.get(it.id) ?? []) {
          lhs += coef * (raw[`x_${recipeId}`] ?? 0);
        }
        if (Math.abs(lhs - (demand.get(it.id) ?? 0)) > mbTol(it.id)) {
          return false;
        }
      }
      return true;
    };

    // A tie-break pass with a primal below the negative-primal floor is
    // rejected as well, in every build. javascript-lp-solver's phase-2 ratio
    // test skips a blocking row whose ratio is positive but under 1e-8, so a
    // pass it flags feasible can carry a large negative primal: a formation
    // tier basic at 4e-8 in a row where a 1e6-cost transfer enters with
    // coefficient ~1e6 (ratio 4e-14) is pivoted to -666. The cost cap's
    // scaling feeds it: a sub-tolerance deficit (-5e-10) weighs 1e9 in the
    // cost_cap row and buys 0.5 cost units, so the frozen pass fails the cost
    // check and the retry with the big-M columns back in hits the skipped row.
    // Clamping that primal to 0 would keep a vertex that breaks its rows, so
    // the pass falls back exactly as a cost-invalid one does.
    const costValid = (raw: LpRaw): boolean =>
      raw.feasible !== false &&
      (raw.lowestPrimal ?? 0) >= negativePrimalFloor &&
      Math.abs(primaryObjective(raw, recipes, items, costById) - costCap) <=
        costTol &&
      balanceHolds(raw);

    const boundaryTol = (value: number): number =>
      Math.max(Math.abs(value) * COST_REL_TOL, COST_REL_TOL);

    // Big-M recipes pass 1 left at zero get no column in the tie-break passes.
    // The cost cap's slack (up to CAP_SLACK_MAX cost units) can otherwise buy a
    // ~1e-9 execution of a 1e6-cost transfer, which the boundary objective
    // takes because it lowers the boundary draw, and at exact primals that is
    // a ~1.5e-6 row break once the transfer is dropped. Leaving the columns out
    // only shrinks the feasible region, and pass 1's point stays feasible in it.
    // The smaller model can land on a vertex that fails costValid where the full
    // one does not (crystal x1: a -1e-9 deficit buys one cost unit), so a pass
    // that fails on the frozen model is solved once more with every column.
    const frozenZero = new Set<RecipeId>();
    for (const r of recipes) {
      if (costById.get(r.id)! < BIG_M_COST) continue;
      if ((pass1[`x_${r.id}`] ?? 0) > RATE_ZERO) continue;
      frozenZero.add(r.id);
    }
    const solveTieBreak = (
      mode: "boundary" | "lex",
      boundaryCap: number | undefined,
      valid: (raw: LpRaw) => boolean,
    ): LpRaw => {
      const frozen = solvePass(
        buildModel(mode, costCap, boundaryCap, frozenZero),
      );
      if (valid(frozen) || frozenZero.size === 0) return frozen;
      // The retry's frozen columns are dropped before the caller validates it,
      // so a pass that needed one of them fails balanceHolds instead of leaking.
      const full = solvePass(buildModel(mode, costCap, boundaryCap));
      for (const id of frozenZero) delete full[`x_${id}`];
      return full;
    };

    // A pack whose surviving recipes pull nothing from the boundary has no
    // boundary pass and no boundary_cap row, so it builds the same lex model it
    // always did.
    let boundaryPass: LpRaw | undefined;
    let boundaryBest: number | undefined;
    if (hasBoundaryConsumption) {
      const pass = solveTieBreak("boundary", undefined, costValid);
      if (costValid(pass)) {
        boundaryPass = pass;
        boundaryBest = boundaryObjective(pass, recipes, boundaryCoefById);
      }
    }

    // The boundary_cap row is added to the lex model only when the boundary
    // optimum is a MATERIAL saving over pass 1. A row that merely restates what
    // pass 1 already drew is not free: the cost cap carries a numerical slack a
    // second row lets the lex objective spend, and the vertex it then lands on
    // arrives with epsilon-rate chains hanging off it. Whether the row is there
    // or not, the lex result is still held to the boundary optimum below, so
    // dropping it never lets a thriftier solution get away.
    const pass1Boundary = boundaryObjective(pass1, recipes, boundaryCoefById);
    const boundaryCap =
      boundaryBest !== undefined &&
      pass1Boundary - boundaryBest > boundaryTol(pass1Boundary)
        ? boundaryBest
        : undefined;

    const lexHolds = (raw: LpRaw): boolean => {
      if (!costValid(raw)) return false;
      if (boundaryBest === undefined) return true;
      const lexBoundary = boundaryObjective(raw, recipes, boundaryCoefById);
      return Math.abs(lexBoundary - boundaryBest) <= boundaryTol(boundaryBest);
    };
    const lexPass = solveTieBreak("lex", boundaryCap, lexHolds);
    const lexValid = lexHolds(lexPass);

    lpResult = lexValid ? lexPass : (boundaryPass ?? pass1);
    if (input.onPass !== undefined) {
      const boundaryKept = boundaryPass !== undefined;
      input.onPass({
        pass: "primary",
        accepted: true,
        acceptedFinal: !lexValid && !boundaryKept,
      });
      if (hasBoundaryConsumption) {
        input.onPass({
          pass: "boundary",
          accepted: boundaryKept,
          acceptedFinal: !lexValid && boundaryKept,
        });
      }
      input.onPass({
        pass: "lex",
        accepted: lexValid,
        acceptedFinal: lexValid,
      });
    }
    // Report pass-1's objective; the later passes' "result" is a tie-break.
    lpResult.result = costCap;
  }

  // Status gate: a failed solve leaves arbitrary partial variable values on the
  // raw result object, so extraction must not run on it. Return empty maps and
  // an honest softFeasible:false.
  if (lpResult.feasible === false || lpResult.bounded === false) {
    return {
      rates: new Map(),
      surplus: new Map(),
      deficit: new Map(),
      draws: new Map(),
      objectiveValue: lpResult.result ?? 0,
      solverWallClockMs: performance.now() - t0,
      status: lpResult.feasible === false ? "infeasible" : "unbounded",
      softFeasible: false,
    };
  }

  return extractResult({
    lpResult,
    recipes,
    items,
    recipeById,
    supplyTable,
    demand,
    planScale,
    mbTol,
    targets,
    t0,
  });
}

// ---------------------------------------------------------------------------
// Post-solve extraction hygiene
// ---------------------------------------------------------------------------

// Constants for the extraction hygiene pass.
//  - PLAIN_SNAP_REL: snap window of plainSnap, the rational reading of every
//    rate. Applied as min(PLAIN_SNAP_REL, |v|*PLAIN_SNAP_REL): absolute from 1
//    up, relative below, so sub-unit rates keep their magnitude. Bounded on
//    both sides by a witness. At 1e-6 it mis-snaps rates whose denominators
//    legitimately run near 8e5 (copper-script43 with copper_ore capped at
//    500019/10000 per second left copper_nugget 1/830554 short). At 1e-9 it
//    misses the 3.5e-8 relative feasibility slop of the boundary pass on
//    xiranite_enr_powder at 6/min.
//  - SNAP_REL: snapDraw's window for landing a draw on its cap, the historical
//    1e-6 absolute radius, relative above 1.
//  - RATE_ZERO: hard zero floor; raw primals at or below it are solver dust.
//  - NOISE_CEILING_REL: noise-sweep candidate ceiling relative to plan scale.
//    Deliberately decoupled from (decades above) the snap window: epsilon
//    chains exist precisely because they exceed the snap window (1/900900).
//  - Mass-balance residuals use the shared REL_TOL declared above: residuals
//    the extraction leaves unreported must stay at or below what
//    checkMassBalance tags, which is why the gate reads the checkers' own
//    constant rather than a local copy that could drift above it.
//  - DEFICIT_MATERIAL_REL: materiality threshold for raw deficit variables,
//    relative to the item's demand.
const PLAIN_SNAP_REL = 1e-7;
const SNAP_REL = 1e-6;
// Exported so the optimality screen filters active recipes on the same floor
// solveLp used to build its rates map, instead of a hand-copied duplicate.
export const RATE_ZERO = 1e-12;
const NOISE_CEILING_REL = 1e-4;
const DEFICIT_MATERIAL_REL = 1e-9;

// Test seam: lets a test replay the 1e-6 mis-snap and turn off the window-0
// re-snap of the repair loop. Production code never writes it.
export const extractionTuning = {
  plainSnapRel: PLAIN_SNAP_REL,
  exactResnap: true,
};

// The exact rational a finite non-negative double is, as [n, 2^k]: doubling a
// double is exact, so the loop ends on the integer mantissa.
function exactDyadic(value: number): [bigint, bigint] {
  let n = value;
  let d = 1n;
  while (n % 1 !== 0) {
    n *= 2;
    d *= 2n;
  }
  return [BigInt(n), d];
}

// A positive float primal read as the exact rational it is, with no snap.
function exactRate(v: number): Fraction {
  const [n, d] = exactDyadic(v);
  return new Fraction(n, d);
}

// Relative rational snap: the extraction's default reading of a float primal.
// Parses v exactly as a binary rational, then returns its first
// continued-fraction convergent (the full fraction excluded) within
// eps = min(PLAIN_SNAP_REL, |v| * PLAIN_SNAP_REL) of it, else the exact binary
// rational itself. Throws a RangeError on v = 0 (a zero window).
export function plainSnap(v: number): Fraction {
  const rel = extractionTuning.plainSnapRel;
  const eps = Math.min(rel, Math.abs(v) * rel);
  const ieps = BigInt(Math.ceil(1 / eps));
  const [pn, pd] = exactDyadic(Math.abs(v));
  const sign = v < 0 ? -1n : 1n;

  let hPrev = 0n;
  let h = 1n;
  let kPrev = 1n;
  let k = 0n;
  let x = pn;
  let y = pd;
  while (y !== 0n) {
    const term = x / y;
    [x, y] = [y, x % y];
    [hPrev, h] = [h, term * h + hPrev];
    [kPrev, k] = [k, term * k + kPrev];
    if (y === 0n) break;

    const diff = h * pd - pn * k;
    if ((diff < 0n ? -diff : diff) * ieps < k * pd) {
      return new Fraction(sign * h, k);
    }
  }
  return new Fraction(sign * pn, pd);
}

/**
 * Read one boundary-draw primal exactly, against a finite positive cap.
 *
 * The draw commonly saturates its cap, and a float must not be allowed to
 * round onto some nearby rational instead, so a primal inside the snap window
 * of the cap is snapped onto the cap as an exact Fraction.
 *
 * The tolerance is the historical radius of this snap: absolute 1e-6 at unit
 * scale, relative to the cap above it.
 */
export function snapDraw(primal: number, cap: Fraction): Fraction {
  const capValue = cap.valueOf();
  if (Math.abs(primal - capValue) <= Math.max(SNAP_REL, SNAP_REL * capValue)) {
    return cap;
  }
  return plainSnap(primal);
}

const FRAC_ZERO = new Fraction(0);

type ExtractArgs = {
  lpResult: LpRaw;
  recipes: Recipe[];
  items: RecipePack["items"];
  recipeById: Map<string, Recipe>;
  supplyTable: SupplyTable;
  demand: Map<ItemId, number>;
  planScale: number;
  mbTol: (itemId: ItemId) => number;
  targets: ReadonlyArray<ItemTarget>;
  t0: number;
};

// Turn the raw float primals of a feasible solve into an exact, self-consistent
// LpResult. Ordered hygiene pass:
//   1. snap rates (relative snap)
//   2. tentatively zero sub-noise rates (flow-blind candidate set)
//   3. recompute per-item slack exactly; re-admit whatever the checkers would
//      tag (in-pass checkMassBalance-tolerance gate)
//   4. derive surplus/deficit from the recompute and softFeasible from the raw
//      pre-snap deficit variables
function extractResult(args: ExtractArgs): LpResult {
  const {
    lpResult,
    recipes,
    items,
    recipeById,
    supplyTable,
    demand,
    planScale,
    mbTol,
    targets,
    t0,
  } = args;

  // Exact demand per item: rational mirror of demandByItem (duplicate targets
  // accumulate). The model floats lose exactness; the slack recompute below
  // nets against these.
  const demandExact = new Map<ItemId, Fraction>();
  for (const t of targets) {
    const rate = rationalFromString(t.ratePerSec);
    demandExact.set(
      t.itemId,
      (demandExact.get(t.itemId) ?? FRAC_ZERO).add(rate),
    );
  }

  // Rate extraction. A big-M recipe pass 1 kept at zero has no column in the
  // tie-break models, so no pass can hand it a rate to drop here.
  const rates = new Map<RecipeId, Fraction>();
  for (const r of recipes) {
    const v = lpResult[`x_${r.id}`] ?? 0;
    if (v <= RATE_ZERO) continue;
    rates.set(r.id, plainSnap(v));
  }

  // Bounded boundary draws for finite positive caps, read through snapDraw.
  // Zero draws are omitted. The extracted draws join the exact slack recompute
  // below, so the reported rows close exactly against the reported draws.
  const draws = new Map<ItemId, Fraction>();
  for (const it of items) {
    const supply = supplyTable.supplyOf(it.id);
    if (supply === Infinity) continue;
    const cap = supply as Fraction;
    if (!(cap.valueOf() > 0)) continue;
    const v = lpResult[`draw_${it.id}`] ?? 0;
    if (v <= RATE_ZERO) continue;
    draws.set(it.id, snapDraw(v, cap));
  }

  // Noise-sweep candidates: every positive rate at or below the ceiling,
  // regardless of graph connectivity (an epsilon chain can be anchored on a
  // live consumer). All candidates are tentatively zeroed; the repair loop
  // below re-admits exactly those whose removal breaks mass balance beyond
  // checker tolerance.
  const zeroed = new Set<RecipeId>();
  const ceiling = NOISE_CEILING_REL * planScale;
  for (const [recipeId, rate] of rates) {
    if (rate.valueOf() <= ceiling) zeroed.add(recipeId);
  }

  // Exact per-item slack over the active rates: production - consumption +
  // draw - demand. Mirror of the mb_ row built above (bounded-draw supply
  // semantics); a reformulation of the row must change this recompute in the
  // same commit.
  const computeSlack = (): Map<ItemId, Fraction> => {
    const net = new Map<ItemId, Fraction>();
    for (const [recipeId, rate] of rates) {
      if (zeroed.has(recipeId)) continue;
      const r = recipeById.get(recipeId)!;
      for (const o of r.out) {
        if (o.qty === 0) continue;
        net.set(o.item, (net.get(o.item) ?? FRAC_ZERO).add(rate.mul(o.qty)));
      }
      for (const i of r.in) {
        if (i.qty === 0) continue;
        net.set(i.item, (net.get(i.item) ?? FRAC_ZERO).sub(rate.mul(i.qty)));
      }
    }
    const slackByItem = new Map<ItemId, Fraction>();
    for (const it of items) {
      if (supplyTable.isFree(it.id)) continue;
      slackByItem.set(
        it.id,
        (net.get(it.id) ?? FRAC_ZERO)
          .add(draws.get(it.id) ?? FRAC_ZERO)
          .sub(demandExact.get(it.id) ?? FRAC_ZERO),
      );
    }
    return slackByItem;
  };

  // Material deficit: the raw pre-snap deficit variable is the honest signal
  // (the solver pays DEFICIT_WEIGHT per unit for it); snap- or sweep-induced
  // negative slack has a raw value of ~0.
  const hasMaterialRawDeficit = (itemId: ItemId): boolean => {
    const dv = lpResult[`deficit_${itemId}`] ?? 0;
    return (
      dv >
      Math.max(
        RATE_ZERO,
        DEFICIT_MATERIAL_REL * Math.max(1, demand.get(itemId) ?? 0),
      )
    );
  };

  // Repair loop: zeroing candidates must not leave an item with a raw-clean
  // negative slack the checkers would tag. Re-admit zeroed producers of a
  // broken item (their removal caused the shortfall). A broken row with no
  // zeroed producer left can still be a snap artefact: each rate is snapped on
  // its own, so a row whose rates carry large denominators may not close. Its
  // live producers and consumers are then re-read at their exact float value
  // (window 0) before the shortfall counts as real; the mis-snap can sit on
  // either side. Each round shrinks the zeroed set or grows the re-read set
  // and neither ever reverses, so the loop runs at most |zeroed| + |rates|
  // rounds.
  let slack = computeSlack();
  const forcedDeficit = new Set<ItemId>();
  const exactRead = new Set<RecipeId>();
  for (;;) {
    const broken: ItemId[] = [];
    for (const [itemId, s] of slack) {
      if (s.compare(0) >= 0) continue;
      if (hasMaterialRawDeficit(itemId)) continue;
      if (Math.abs(s.valueOf()) < mbTol(itemId)) continue;
      broken.push(itemId);
    }
    if (broken.length === 0) break;
    const producesBroken = (recipeId: RecipeId): boolean => {
      const r = recipeById.get(recipeId)!;
      return r.out.some((o) => o.qty > 0 && broken.includes(o.item));
    };
    const readmit = [...zeroed].filter(producesBroken);
    if (readmit.length > 0) {
      for (const recipeId of readmit) zeroed.delete(recipeId);
      slack = computeSlack();
      continue;
    }
    const touchesBroken = (recipeId: RecipeId): boolean => {
      const r = recipeById.get(recipeId)!;
      return (
        producesBroken(recipeId) ||
        r.in.some((i) => i.qty > 0 && broken.includes(i.item))
      );
    };
    const reread = [...rates.keys()].filter(
      (recipeId) =>
        extractionTuning.exactResnap &&
        !zeroed.has(recipeId) &&
        !exactRead.has(recipeId) &&
        touchesBroken(recipeId),
    );
    if (reread.length > 0) {
      for (const recipeId of reread) {
        rates.set(recipeId, exactRate(lpResult[`x_${recipeId}`]!));
        exactRead.add(recipeId);
      }
      slack = computeSlack();
      continue;
    }
    // Nothing can close these rows: no producer to re-admit, no rate to re-read.
    // Report the shortfall honestly as a deficit (softFeasible goes false in the
    // surplus/deficit derivation below) instead of swallowing a broken row and
    // claiming the plan is feasible. The broken slack is negative by construction
    // here, so the derivation reports -slack as the deficit.
    for (const itemId of broken) forcedDeficit.add(itemId);
    if (import.meta.env.DEV) {
      console.warn(
        `solveLp extraction reporting unmet demand as deficit on: ${broken.join(", ")}`,
      );
    }
    break;
  }
  for (const recipeId of zeroed) rates.delete(recipeId);

  // The sweep can zero the only consumer of a finite-capped item, orphaning
  // its draw: the entry would report a pull the surviving solution never
  // consumes (violating the draws contract) and leak into surplus. Drop draws
  // on items no surviving recipe consumes, then refresh the slack the
  // surplus/deficit derivation below reads so the rows still close exactly.
  //
  // A draw on an item that carries external demand is NOT orphaned: it feeds
  // the target directly through the mb row (draw - demand), so it is kept.
  // Target items with a finite cap routinely reach this case: an external draw
  // of the target item counts toward meeting it. This also bounds the drop.
  // Post-drop slack on an item with no surviving consumer is production -
  // demand (the consumption term is zero by the drop condition, and the draw
  // is gone), so it can only go negative when demand > 0 - exactly the case
  // excluded here. The drop therefore can never create a shortfall the
  // (already-converged) repair loop would need to re-enter for.
  if (draws.size > 0) {
    const consumedItems = new Set<ItemId>();
    for (const recipeId of rates.keys()) {
      const r = recipeById.get(recipeId)!;
      for (const i of r.in) if (i.qty > 0) consumedItems.add(i.item);
    }
    let drawsDropped = false;
    for (const itemId of draws.keys()) {
      if (consumedItems.has(itemId)) continue;
      if (!(demandExact.get(itemId) ?? FRAC_ZERO).equals(0)) continue;
      draws.delete(itemId);
      drawsDropped = true;
    }
    if (drawsDropped) slack = computeSlack();
  }

  // Free-boundary target items (effectiveSupply === Infinity: raw:true, or a
  // plan:true non-raw item) carry no mass-balance row and no draw variable in
  // the model - their supply is unlimited and free, so the LP has nothing to
  // decide. But when such an item is itself a target, the demand is met by
  // pulling it in at the boundary, and the render layer needs that pull
  // reported. Account for it here as pure post-solve accounting:
  //   draw = demand - net production  (= demand + net consumption)
  // the exact amount the boundary must supply to net-export the item at its
  // rate on top of whatever running recipes consume. A non-positive result
  // means running recipes already net-produce the demand (boundary free
  // disposal absorbs the excess), so no draw is reported. Non-target
  // free-boundary items (demand 0) are skipped, leaving the raw-input draw path
  // untouched.
  for (const it of items) {
    if (!supplyTable.isFree(it.id)) continue;
    const demandIt = demandExact.get(it.id) ?? FRAC_ZERO;
    if (demandIt.equals(0)) continue;
    let net = FRAC_ZERO;
    for (const [recipeId, rate] of rates) {
      const r = recipeById.get(recipeId)!;
      for (const o of r.out) {
        if (o.qty !== 0 && o.item === it.id) net = net.add(rate.mul(o.qty));
      }
      for (const i of r.in) {
        if (i.qty !== 0 && i.item === it.id) net = net.sub(rate.mul(i.qty));
      }
    }
    const drawAmt = demandIt.sub(net);
    if (drawAmt.compare(0) > 0) draws.set(it.id, drawAmt);
  }

  // Surplus/deficit from the exact recompute, never from the raw slack
  // variables: the extracted point's rows then close exactly. A material raw
  // deficit surfaces as the recomputed shortfall (or, when the snapped rates
  // happen to cover it, as the snapped raw value so the unmet-demand signal
  // survives). Non-material negative slack is snap drift below every checker
  // tolerance (enforced by the repair loop) and reports neither.
  const surplus = new Map<ItemId, Fraction>();
  const deficit = new Map<ItemId, Fraction>();
  let softFeasible = true;
  for (const [itemId, s] of slack) {
    const material = hasMaterialRawDeficit(itemId);
    const forced = forcedDeficit.has(itemId);
    if (material || forced) softFeasible = false;
    if (s.compare(0) > 0) surplus.set(itemId, s);
    if (!material && !forced) continue;
    if (s.compare(0) < 0) {
      deficit.set(itemId, s.neg());
    } else if (material) {
      const df = plainSnap(lpResult[`deficit_${itemId}`] ?? 0);
      if (!df.equals(0)) deficit.set(itemId, df);
    }
  }

  return {
    rates,
    surplus,
    deficit,
    draws,
    objectiveValue: lpResult.result ?? 0,
    solverWallClockMs: performance.now() - t0,
    status: rates.size === 0 ? "empty" : "feasible",
    softFeasible,
  };
}
