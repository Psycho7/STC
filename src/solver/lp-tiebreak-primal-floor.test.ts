import { afterEach, describe, expect, it, vi } from "vitest";
import { solveLp, type LpPassReport } from "./lp";
import { makePack } from "./closed-form-fixtures";
import { VALIDATE_ENV_VAR } from "../util/dev-asserts";

// javascript-lp-solver can flag a pass feasible while its tableau holds a
// large negative basic value (a phase-2 ratio test that skips a blocking row).
// The shipped pack never makes that the sole reason a pass is rejected, so the
// engine is wrapped here: the solve of the chosen pass gets one extra basic
// variable at -1000 appended to its final tableau. The phantom column is in no
// row and costs nothing, so the pass stays feasible, cost-valid and
// balance-valid; only its lowest primal changes.

const PHANTOM_ID = "x_phantom";
const PHANTOM_VALUE = -1000;

type Pass = LpPassReport["pass"];

const injection = vi.hoisted(() => ({
  into: [] as string[],
  // Mode of the model solveLp built last; each model is solved right after it
  // is built, so this names the pass the next Solve call belongs to.
  building: undefined as string | undefined,
}));

type Tableau = {
  matrix: ArrayLike<number>;
  width: number;
  height: number;
  rhsColumn: number;
  varIndexByRow: ArrayLike<number>;
  variablesPerIndex: ArrayLike<{ id: string; isSlack?: boolean } | undefined>;
};

// The tableau with one more row whose basic variable is the phantom column at
// PHANTOM_VALUE. Every existing row keeps its variable and value.
function withPhantomRow(t: Tableau): Tableau {
  const matrix = Array.from(t.matrix);
  const row = new Array<number>(t.width).fill(0);
  row[t.rhsColumn] = PHANTOM_VALUE;
  matrix.push(...row);

  const variablesPerIndex = Array.from(t.variablesPerIndex);
  variablesPerIndex.push({ id: PHANTOM_ID });

  return {
    ...t,
    matrix,
    height: t.height + 1,
    varIndexByRow: [
      ...Array.from(t.varIndexByRow),
      variablesPerIndex.length - 1,
    ],
    variablesPerIndex,
  };
}

vi.mock("javascript-lp-solver", async (importOriginal) => {
  const actual = (await importOriginal()) as {
    default: { Solve: (...args: unknown[]) => unknown };
  };
  const Solve = (...args: unknown[]): unknown => {
    const solution = actual.default.Solve(...args) as { _tableau?: Tableau };
    if (
      injection.building === undefined ||
      !injection.into.includes(injection.building) ||
      solution._tableau === undefined
    ) {
      return solution;
    }

    return { ...solution, _tableau: withPhantomRow(solution._tableau) };
  };
  return { ...actual, default: { ...actual.default, Solve } };
});

// One raw ore smelted into plate: ore is a boundary item, so all three passes
// run, and without injection the lex pass is the one kept.
const PACK = makePack(
  [{ id: "smelt", time: 1, in: { ore: 1 }, out: { plate: 1 } }],
  [{ id: "ore", raw: true }, { id: "plate" }],
);

function solveInjecting(into: Pass[]): {
  passes: LpPassReport[];
  smelt: string | undefined;
} {
  injection.into = into;
  injection.building = undefined;
  const passes: LpPassReport[] = [];
  const r = solveLp({
    targets: [{ itemId: "plate", ratePerSec: { num: "1", denom: "2" } }],
    pack: PACK,
    onModel: (mode) => {
      injection.building = mode;
    },
    onPass: (p) => passes.push(p),
  });
  return { passes, smelt: r.rates.get("smelt")?.toFraction() };
}

function accepted(passes: LpPassReport[]): Record<Pass, boolean | undefined> {
  const of = (pass: Pass) => passes.find((p) => p.pass === pass)?.accepted;
  return { primary: of("primary"), boundary: of("boundary"), lex: of("lex") };
}

function keptPass(passes: LpPassReport[]): Pass | undefined {
  return passes.find((p) => p.acceptedFinal)?.pass;
}

function armDevAsserts(armed: boolean): void {
  vi.stubEnv("DEV", armed);
  vi.stubEnv(VALIDATE_ENV_VAR, undefined);
}

afterEach(() => {
  injection.into = [];
  vi.unstubAllEnvs();
});

describe("tie-break pass below the negative-primal floor", () => {
  describe.each([
    ["disarmed", false],
    ["armed", true],
  ])("with dev asserts %s", (_label, armed) => {
    it("keeps the lex pass when nothing is injected", () => {
      armDevAsserts(armed);
      const { passes, smelt } = solveInjecting([]);

      expect(accepted(passes)).toEqual({
        primary: true,
        boundary: true,
        lex: true,
      });
      expect(keptPass(passes)).toBe("lex");
      expect(smelt).toBe("1/2");
    });

    it("rejects the lex pass and falls back to the boundary pass", () => {
      armDevAsserts(armed);
      const { passes, smelt } = solveInjecting(["lex"]);

      expect(accepted(passes)).toEqual({
        primary: true,
        boundary: true,
        lex: false,
      });
      expect(keptPass(passes)).toBe("boundary");
      expect(smelt).toBe("1/2");
    });

    // A rejected boundary pass sets no boundary cap, so the lex pass runs
    // unconstrained by it and is kept.
    it("rejects the boundary pass and keeps the lex pass", () => {
      armDevAsserts(armed);
      const { passes, smelt } = solveInjecting(["boundary"]);

      expect(accepted(passes)).toEqual({
        primary: true,
        boundary: false,
        lex: true,
      });
      expect(keptPass(passes)).toBe("lex");
      expect(smelt).toBe("1/2");
    });

    it("rejects both tie-break passes and falls back to pass 1", () => {
      armDevAsserts(armed);
      const { passes, smelt } = solveInjecting(["boundary", "lex"]);

      expect(accepted(passes)).toEqual({
        primary: true,
        boundary: false,
        lex: false,
      });
      expect(keptPass(passes)).toBe("primary");
      expect(smelt).toBe("1/2");
    });
  });
});

describe("pass 1 below the negative-primal floor", () => {
  it("throws when dev asserts are armed", () => {
    armDevAsserts(true);

    expect(() => solveInjecting(["primary"])).toThrow(
      new RegExp(`tableau primal ${PHANTOM_ID} = ${PHANTOM_VALUE} is below`),
    );
  });

  // Also shows the disarmed stub above really disarms the asserts.
  it("does not throw when dev asserts are disarmed", () => {
    armDevAsserts(false);

    expect(() => solveInjecting(["primary"])).not.toThrow();
  });
});
