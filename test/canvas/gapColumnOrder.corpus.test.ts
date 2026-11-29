// The gap column order is honoured on the corpus: every constraint of every
// gap, checked against the columns as routed (columnOrderViolations). This
// check, not each column pass's own logic, is the proof that the passes read
// one order.
//
// The list below is what no pass can keep. coupon-web's sewage bend e:8 once
// stood right of the descent of e:29 that it must precede; under the pairwise
// cost relation the bend is ordered in its gap as well (it now stands at 1034,
// left of the copper_nugget trunk's walk) and the descent keeps right of it.
//
// Debt from the game v1.7.2 reroute; no render fix has been made for it.
// Each entry passed the "no free pitch" check below; one that leaves the
// list is removed, and none may join.
//
// multi6 gap #4: e:58's arrival row on q:30 (left row 1833, right row 1643)
// must stand left of e:27's jog descent (right row 1763), whose run would
// otherwise cross the arrival's vertical. The descent must stand at 3933.5 or
// right of it, inside a zone that ends at 3957.5, where e:3's bend holds
// 3941.5 and e:25's descent (the same constraint against q:21's row) took
// 3957.5 first. No pitch is free, so e:27 keeps its next free slot, 3749.5.
//
// ARRIVAL_ALLOCATOR_MISSES is not that: two bends with no free pitch only
// because the arrival allocator keeps the arrival in its slot. Moving the
// arrival one 16 px slot left would give each bend a legal column, so these
// are router misses, also from the v1.7.2 reroute, pinned exactly the same way.
//
// coupon-web gap #1: e:8's arrival row on q:3 (left row 524, right row 445)
// must stand left of e:9's bend (left row 546, right row 526.5), since the
// other order runs 524 and 526.5 within the floor. The column zone is
// [1002, 1098] and the arrival takes slot 0 at 1090, so the bend needs 1106 or
// right and keeps its fan column 1050. With the arrival at 1074 the bend
// would have a legal column at 1090.
//
// rot-jinlong_coupon gap #1, the same shape: e:7's arrival row on q:0 (left
// row 463, right row 384) must stand left of e:8's bend (left row 485, right
// row 465.5). The zone is [979.5, 1075.5] and the arrival stands at 1067.5, so
// the bend needs 1083.5 or right and keeps its fan column 1027.5. With the
// arrival at 1051.5 the bend would have a legal column at 1067.5.

import { describe, it, expect } from "vitest";

import { layoutSolved } from "../../src/canvas/layoutSolved";
import {
  buildGapColumnOrder,
  columnOrderViolations,
} from "../../src/canvas/gapColumnOrder";
import { pack } from "../../src/data/load";
import { solveForRender } from "../../src/pipeline/solveForRender";
import type { ItemTarget } from "../../src/data/targets";
import { SCENARIOS } from "../e2e/scenarios";

// rot-jinlong_coupon, the plan whose two arrival-column pairs issue #192
// names, pinned by its targets rather than by a rotating exam file.
const PLANS = [
  ...SCENARIOS.map((s) => ({ id: s.id, targets: s.targets })),
  {
    id: "rot-jinlong_coupon",
    targets: [
      { itemId: "jinlong_coupon", ratePerSec: { num: "1", denom: "2" } },
    ],
  },
];

const EXPECTED: ReadonlyArray<string> = [
  "multi6: a:u:class:q:30@164300 -> d:e:27:u:class:q:29->u:class:q:20:copper_nugget",
];

const ARRIVAL_ALLOCATOR_MISSES: ReadonlyArray<string> = [
  "coupon-web: a:u:class:q:3@44500 -> b:e:9:u:class:q:4->u:surplus:liquid_sewage:liquid_sewage",
  "rot-jinlong_coupon: a:u:class:q:0@38400 -> b:e:8:u:class:q:4->u:surplus:liquid_sewage:liquid_sewage",
];

// Constraint cycles per plan (GapColumnOrder.cycles), before any is broken.
// None on the corpus; gapColumnOrder.test.ts builds one synthetically.
const EXPECTED_CYCLES: Readonly<Record<string, number>> = {
  default: 0,
  battery5: 0,
  "battery5-xiranite": 0,
  crystal: 0,
  equip4: 0,
  multi6: 0,
  tundra: 0,
  script43: 0,
  "coupon-web": 0,
  "gas-web": 0,
  "rot-bottled_food_3": 0,
  "rot-bottled_food_4": 0,
  transmuters: 0,
  "copper-script43": 0,
  "script43-xiranite": 0,
  "rot-jinlong_coupon": 0,
};

describe("the gap column order is honoured", () => {
  it("breaks only the listed constraints on the corpus", async () => {
    const found: string[] = [];
    const cycles: Record<string, number> = {};
    let constraints = 0;
    for (const plan of PLANS) {
      const targets: ItemTarget[] = plan.targets.map((t) => ({
        itemId: t.itemId,
        ratePerSec: t.ratePerSec,
      }));
      const { nodes, edges, baseEdges, gaps } = await layoutSolved(
        solveForRender({ targets, pack }),
      );
      const order = buildGapColumnOrder(nodes, baseEdges, gaps);
      cycles[plan.id] = order.cycles;
      for (const c of order.byId.values()) {
        constraints += order.rightNeighbours(c.id).length;
      }
      for (const v of columnOrderViolations(order, nodes, edges)) {
        found.push(`${plan.id}: ${v.left} -> ${v.right}`);
      }
    }

    // Premise: the corpus has constraints to break, so the list is a verdict.
    expect(constraints).toBeGreaterThan(0);
    expect(found.sort()).toEqual(
      [...EXPECTED, ...ARRIVAL_ALLOCATOR_MISSES].sort(),
    );
    expect(cycles).toEqual(EXPECTED_CYCLES);
  }, 600_000);
});
