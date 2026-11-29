// Every chip of every corpus plan stands where the rule says, on the geometry
// the canvas actually draws.
//
// Two properties, both whole-corpus and both without a baseline -- they are
// invariants of the anchor rule, not measurements of a pass:
//   1. ON ITS OWN LINE. Every anchor -- a 1-to-1 edge's label anchor, a trunk's
//      aggregate anchor, a member's own anchor -- lies on a HORIZONTAL segment
//      of that edge's own polyline. A chip is a horizontal box, so a seat on a
//      diagonal or a vertical does not read as a label of the run beneath it.
//   2. IN ITS RESERVE ZONE. layerModel widens every inter-layer gap to hold a
//      source chip reserve, the trunk columns and a target chip reserve; a
//      trunk chip that stands outside its side's zone is standing in room
//      reserved for something else. The chip is measured as the BOX it draws
//      (chipMetrics), and it must also clear its trunk's junction dot by
//      RESERVE_COLUMN_PAD, the column-side pad of that same model.
//
// Plain 1-to-1 chips are deliberately out of scope for (2): they follow their
// own longest run wherever it goes, and only trunk chips are reserve-placed.

import { describe, it, expect } from "vitest";
import type { Edge } from "@xyflow/react";

import { layoutSolved } from "../../src/canvas/layoutSolved";
import {
  PORT_STUB,
  chipBoxAt,
  chipBoxClearsCards,
  drawnEdge,
  horizontalRuns,
  type DrawnEdge,
} from "../../src/canvas/edgePath";
import {
  cardRectsFor,
  portKeepOutRect,
  type CardRect,
} from "../../src/canvas/chipSeating";
import {
  drawnPortsOf,
  edgeItem,
  flowKeyOf,
  nodeIndexOf,
} from "../../src/canvas/nodeGeometry";
import {
  RESERVE_COLUMN_PAD,
  buildLayerModel,
  layerSpanOf,
  type GapRecord,
  type LayerModel,
} from "../../src/canvas/layerModel";
import {
  CHIP_HALF_H,
  aggregateChipText,
  branchChipText,
  chipSeatHalfW,
  rateChipText,
} from "../../src/canvas/chipMetrics";
import { isTrunkOwner } from "../../src/canvas/busRouting";
import { pack } from "../../src/data/load";
import { solveForRender } from "../../src/pipeline/solveForRender";
import type { ItemTarget } from "../../src/data/targets";
import type { RFAnyNode } from "../../src/canvas/layout";
import { SCENARIOS } from "../e2e/scenarios";
import { segmentEntersRect, segmentsOf } from "../e2e/geometry";

// Floating-point slack: the anchors and the zone bounds are sums of the same
// fractional layout coordinates, so they agree well inside a pixel.
const EPS = 1e-6;

// The path builder rounds every coordinate it emits to two decimals, so an
// anchor read off a drawn polyline and the same seat recomputed here from
// unrounded layout coordinates differ by up to half a hundredth of a unit.
const ROUNDING = 0.005 + EPS;

type Chip = {
  plan: string;
  edge: string;
  kind: string;
  x: number;
  y: number;
  halfW: number;
};

type Laid = {
  nodes: RFAnyNode[];
  edges: Edge[];
  gaps: ReadonlyArray<GapRecord>;
};

async function layOut(scenarioId: string): Promise<Laid> {
  const scenario = SCENARIOS.find((s) => s.id === scenarioId)!;
  const targets: ItemTarget[] = scenario.targets.map((t) => ({
    itemId: t.itemId,
    ratePerSec: t.ratePerSec,
  }));
  return layoutSolved(solveForRender({ targets, pack }));
}

// Every chip one edge draws, at the anchor the path builder put it on.
function chipsOf(plan: string, edge: Edge, drawn: DrawnEdge): Chip[] {
  const half = (text: Parameters<typeof chipSeatHalfW>[0]): number =>
    chipSeatHalfW(text, false);
  if (drawn.shape === "item") {
    const chips: Chip[] = [
      {
        plan,
        edge: edge.id,
        kind: "item",
        x: drawn.labelAnchor.x,
        y: drawn.labelAnchor.y,
        halfW: half(rateChipText(edge.data)),
      },
    ];
    // The far owner of a fan-out trunk with no near member draws that trunk's
    // aggregate on the item shape, seated on its source stub. It is appended,
    // so the member-seat suite below still reads this edge's own chip at [0].
    if (drawn.trunkAnchor !== undefined) {
      chips.push({
        plan,
        edge: edge.id,
        kind: "fanout aggregate",
        x: drawn.trunkAnchor.x,
        y: drawn.trunkAnchor.y,
        halfW: half(aggregateChipText(edge.data)),
      });
    }
    return chips;
  }
  const out: Chip[] = [
    {
      plan,
      edge: edge.id,
      kind: `${drawn.shape} member`,
      x: drawn.branchAnchor.x,
      y: drawn.branchAnchor.y,
      halfW: half(branchChipText(edge.data)),
    },
  ];
  if (isTrunkOwner(edge.data)) {
    out.push({
      plan,
      edge: edge.id,
      kind: `${drawn.shape} aggregate`,
      x: drawn.trunkAnchor.x,
      y: drawn.trunkAnchor.y,
      halfW: half(aggregateChipText(edge.data)),
    });
  }
  return out;
}

// Is the point on a HORIZONTAL segment of this polyline?
function onHorizontalSegment(
  p: { x: number; y: number },
  pts: ReadonlyArray<readonly [number, number]>,
): boolean {
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1]!;
    const [x1, y1] = pts[i]!;
    if (y0 !== y1) continue;
    if (Math.abs(p.y - y0) > EPS) continue;
    if (p.x >= Math.min(x0, x1) - EPS && p.x <= Math.max(x0, x1) + EPS) {
      return true;
    }
  }
  return false;
}

// The chip boxes that stand over a card and are NOT the seating rule's to move:
// the aggregate chips of a retyped trunk, seated in the gap reserve beside the
// port they label, where sliding one along its run would walk it out of the
// reserve it was charged to. Every FAR member now falls back to the card-clear
// slide on its own runs like a 1-to-1 chip, which is what emptied this list.
// No growth allowed.
const RESIDUE: Array<{ plan: string; edge: string; kind: string }> = [];

// Debt: far members whose chip is off the run the rule names on the game
// v1.7.2 pack. No render fix has been made for them. multi6 e:22's chip
// stands at the midpoint of its long run at y 1090.5 instead of on its named
// source-stub run. Pinned exactly as measured: an entry that changes is
// re-measured, one that holds the rule leaves the list, and no entry may join.
const OFF_RUN: Array<Chip & { run: string }> = [
  {
    plan: "multi6",
    edge: "e:22:u:class:q:26->u:surplus:liquid_sewage:liquid_sewage",
    kind: "item",
    x: 4554.09,
    y: 1090.5,
    halfW: 47.25,
    run: "[2839, 3207.17] @ 1191",
  },
];

// The gap a chip of THIS edge is reserved in. Scoped: a root gap and a container
// interior gap can cover one x band, and the edge's own frame is the scope its
// two endpoints share.
const gapAt = (
  gaps: ReadonlyArray<GapRecord>,
  model: LayerModel,
  edge: Edge,
  x: number,
): GapRecord | undefined => {
  const span = layerSpanOf(model, edge.source, edge.target);
  if (span === undefined) return undefined;
  return gaps.find((g) => g.scope === span.scope && x > g.left && x < g.right);
};

describe("every chip anchor stands on a horizontal run of its own line", () => {
  it("holds on every corpus plan", async () => {
    const offLine: Array<Chip> = [];
    let checked = 0;

    for (const scenario of SCENARIOS) {
      const { nodes, edges } = await layOut(scenario.id);
      const byId = nodeIndexOf(nodes);
      for (const edge of edges) {
        if (edge.type !== "item" && edge.type !== "bus") continue;
        const ends = drawnPortsOf(edge, byId);
        if (ends === null) continue;
        const drawn = drawnEdge(ends, edge.type, edge.data);
        for (const chip of chipsOf(scenario.id, edge, drawn)) {
          checked += 1;
          if (!onHorizontalSegment(chip, drawn.pts)) offLine.push(chip);
        }
      }
    }

    // Premise: the corpus really does draw chips, so the empty list below is a
    // verdict rather than an empty scan.
    expect(checked).toBeGreaterThan(0);
    expect(offLine).toEqual([]);
  }, 600_000);
});

describe("every trunk chip's box stands in its gap's chip reserve", () => {
  it("holds on every corpus plan", async () => {
    const outside: Array<Chip & { zone: string; box: [number, number] }> = [];
    const onDot: Array<Chip & { dot: [number, number] }> = [];
    let checked = 0;

    for (const scenario of SCENARIOS) {
      const { nodes, edges, gaps } = await layOut(scenario.id);
      const byId = nodeIndexOf(nodes);
      const model = buildLayerModel(nodes);
      for (const edge of edges) {
        if (edge.type !== "bus") continue;
        const ends = drawnPortsOf(edge, byId);
        if (ends === null) continue;
        const drawn = drawnEdge(ends, edge.type, edge.data);
        if (drawn.shape === "item") continue;
        // A DUAL member (a fan-out member handing its flow to a fan-in column)
        // owns only the run BETWEEN the two columns, which is the column zone
        // by construction: it is not reserve-placed and is ruled out here.
        const dual =
          drawn.shape === "fanout" &&
          (edge.data as { faninJoinX?: number } | undefined)?.faninJoinX !==
            undefined;
        for (const chip of chipsOf(scenario.id, edge, drawn)) {
          if (dual && chip.kind.endsWith("member")) continue;
          // Which side of the gap a chip is reserved on follows the port it
          // labels: a fan-out aggregate and a fan-in member stand beside their
          // source, a fan-in aggregate and a fan-out member leg beside their
          // target. The reserve was charged to the gap beside THAT port, which
          // for a member reaching two layers over is not the gap its trunk
          // column stands in.
          const sourceSide =
            chip.kind === "fanout aggregate" || chip.kind === "fanin member";
          const gap = gapAt(
            gaps,
            model,
            edge,
            sourceSide ? ends.sourceX : ends.targetX,
          );
          if (gap === undefined) continue;
          const zone = sourceSide ? gap.sourceZone : gap.targetZone;
          checked += 1;
          const box: [number, number] = [
            chip.x - chip.halfW,
            chip.x + chip.halfW,
          ];
          if (box[0] < zone.left - EPS || box[1] > zone.right + EPS) {
            outside.push({
              ...chip,
              zone: `${sourceSide ? "source" : "target"}[${zone.left}, ${zone.right}]`,
              box,
            });
          }
          const clearsX =
            Math.abs(drawn.junction.x - chip.x) >=
            chip.halfW + RESERVE_COLUMN_PAD - EPS;
          const clearsY =
            Math.abs(drawn.junction.y - chip.y) >=
            CHIP_HALF_H + RESERVE_COLUMN_PAD - EPS;
          if (!clearsX && !clearsY) {
            onDot.push({ ...chip, dot: [drawn.junction.x, drawn.junction.y] });
          }
        }
      }
    }

    expect(checked).toBeGreaterThan(0);
    expect(outside).toEqual([]);
    expect(onDot).toEqual([]);
  }, 600_000);
});

// The eps the e2e chip census shrinks a box by before asking what enters it
// (auditChipForeignStrokes): a stroke grazing the boundary is not inside.
const STROKE_EPS = 0.5;

// The 1-to-1 chips that keep a foreign vertical in their box: the seating
// slide asks its three obstacle tiers in turn, and when no seat on the line
// clears the verticals it falls back to the furniture and then to the cards,
// where the cards win the seat and the column stays in the box. Empty today,
// so every corpus plan seats clear of the verticals. No growth allowed.
const FOREIGN_VERTICAL_FALLBACK: Array<{
  plan: string;
  edge: string;
  stroke: string;
}> = [];

describe("no seated 1-to-1 chip box holds a foreign vertical", () => {
  it("holds on every corpus plan", async () => {
    // A chip renders in the label layer, above every stroke, so a vertical of
    // ANOTHER flow crossing the run under the box disappears into it -- and
    // with it the crossing cue that would have told the reader the two lines
    // pass rather than join. The seating pass slides the box clear of every
    // foreign vertical, so a foreign column crosses the run and not the box on
    // every plan below; a site that cannot be seated clear falls back to the
    // card tier and is recorded in FOREIGN_VERTICAL_FALLBACK, which is why a
    // red run here is either a regression or an unrecorded fallback site.
    // Same-flow strokes are exempt: one flow is one visual line, and a trunk's
    // own column under its member's chip reads as that line.
    const through: Array<{ plan: string; edge: string; stroke: string }> = [];
    let checked = 0;

    for (const scenario of SCENARIOS) {
      const { nodes, edges } = await layOut(scenario.id);
      const byId = nodeIndexOf(nodes);
      // Every drawn polyline of the plan, with the flow that drew it.
      const drawnByEdge: Array<{
        edge: Edge;
        flowKey: string;
        drawn: DrawnEdge;
      }> = [];
      for (const edge of edges) {
        if (edge.type !== "item" && edge.type !== "bus") continue;
        const ends = drawnPortsOf(edge, byId);
        if (ends === null) continue;
        drawnByEdge.push({
          edge,
          flowKey: flowKeyOf(edgeItem(edge), edge.source),
          drawn: drawnEdge(ends, edge.type, edge.data),
        });
      }

      for (const own of drawnByEdge) {
        if (own.edge.type !== "item" || own.drawn.shape !== "item") continue;
        const chip = chipsOf(scenario.id, own.edge, own.drawn)[0]!;
        const box = chipBoxAt(chip.x, chip.y, chip.halfW);
        checked += 1;
        for (const other of drawnByEdge) {
          if (other.flowKey === own.flowKey) continue;
          for (const [a, b] of segmentsOf(other.drawn.pts)) {
            if (a[0] !== b[0] || a[1] === b[1]) continue;
            if (!segmentEntersRect(a, b, box, STROKE_EPS)) continue;
            through.push({
              plan: chip.plan,
              edge: chip.edge,
              stroke: `${other.edge.id} @x${a[0]}`,
            });
          }
        }
      }
    }

    // Premise: the corpus really does seat 1-to-1 chips.
    expect(checked).toBeGreaterThan(0);
    expect(through).toEqual(FOREIGN_VERTICAL_FALLBACK);
  }, 600_000);
});

// The rects a chip box must not stand on: the RAW drawn card boxes, container
// slabs excluded (a slab is a tint behind a whole group, not a label surface).
function cardRectsOf(nodes: ReadonlyArray<RFAnyNode>): ReadonlyArray<CardRect> {
  const byId = nodeIndexOf(nodes);
  return cardRectsFor(
    nodes.filter((node) => node.type !== "group"),
    byId,
  );
}

// Each card's PORT FURNITURE: the keep-out band straddling its port edge, which
// the PortGlyph hangs into from inside the card. A chip box seated flush against
// a card edge does not stand on the card, but it does stand on the glyph of
// every port on that edge, which reads exactly like the card's own label -- so
// the furniture is part of the surface a chip must clear.
function portFurnitureOf(
  nodes: ReadonlyArray<RFAnyNode>,
): ReadonlyArray<{ id: string } & PortZoneRect> {
  return cardRectsOf(nodes).flatMap((card) => [
    { id: `${card.id} out-port`, ...portKeepOutRect(card, "source") },
    { id: `${card.id} in-port`, ...portKeepOutRect(card, "target") },
  ]);
}

type PortZoneRect = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};

describe("no two chips of one trunk overlap", () => {
  it("holds on every corpus plan", async () => {
    // A trunk draws one aggregate chip and one chip per member. They label
    // different quantities on different stretches of the same structure, so two
    // of them standing on one another is a misread, not a crowding nuisance.
    const overlaps: Array<{ plan: string; a: string; b: string }> = [];
    let checked = 0;

    for (const scenario of SCENARIOS) {
      const { nodes, edges } = await layOut(scenario.id);
      const byId = nodeIndexOf(nodes);
      const byTrunk = new Map<string, Chip[]>();
      for (const edge of edges) {
        if (edge.type !== "item" && edge.type !== "bus") continue;
        const key = (edge.data as { trunkKey?: string } | undefined)?.trunkKey;
        if (key === undefined) continue;
        const ends = drawnPortsOf(edge, byId);
        if (ends === null) continue;
        const drawn = drawnEdge(ends, edge.type, edge.data);
        const list = byTrunk.get(key) ?? [];
        list.push(...chipsOf(scenario.id, edge, drawn));
        byTrunk.set(key, list);
      }
      for (const chips of byTrunk.values()) {
        for (let i = 0; i < chips.length; i++) {
          for (let j = i + 1; j < chips.length; j++) {
            const a = chips[i]!;
            const b = chips[j]!;
            checked += 1;
            if (
              Math.abs(a.x - b.x) < a.halfW + b.halfW - EPS &&
              Math.abs(a.y - b.y) < 2 * CHIP_HALF_H - EPS
            ) {
              overlaps.push({
                plan: scenario.id,
                a: `${a.edge} ${a.kind}`,
                b: `${b.edge} ${b.kind}`,
              });
            }
          }
        }
      }
    }

    // Premise: the corpus really does draw multi-chip trunks.
    expect(checked).toBeGreaterThan(0);
    expect(overlaps).toEqual([]);
  }, 600_000);
});

describe("a far trunk member's chip stands on the run the rule names", () => {
  it("holds on every corpus plan", async () => {
    // A member pinned to a trunk's column (faninColumn / fanoutColumn) is drawn
    // as a plain item edge, and the run that is its OWN is not the longest one:
    // a far fan-in member owns its source stub (the first run) and a far fan-out
    // member its leg into the target (the last run). Everything else is the
    // trunk's shared stroke.
    //
    // The named seat holds while its BOX clears every card and its port
    // furniture. Where it does not -- a jogged member's leg can start just past
    // the card it dodged and be too short to carry the box a port stub back from
    // the port -- the member falls back to the same card-clear slide a 1-to-1
    // chip takes, over its own runs: the chip then stands wherever on its OWN
    // polyline the box clears the cards.
    const wrong: Array<Chip & { run: string }> = [];
    let checked = 0;

    for (const scenario of SCENARIOS) {
      const { nodes, edges } = await layOut(scenario.id);
      const byId = nodeIndexOf(nodes);
      const cards = cardRectsOf(nodes);
      const withFurniture = [...cards, ...portFurnitureOf(nodes)];
      for (const edge of edges) {
        if (edge.type !== "item") continue;
        const data = edge.data as
          | { faninColumn?: boolean; fanoutColumn?: boolean }
          | undefined;
        const fanout = data?.fanoutColumn === true;
        const fanin = data?.faninColumn === true;
        if (!fanout && !fanin) continue;
        const ends = drawnPortsOf(edge, byId);
        if (ends === null) continue;
        const drawn = drawnEdge(ends, edge.type, edge.data);
        if (drawn.shape !== "item") continue;
        const runs = horizontalRuns(drawn.pts);
        // A dual far member -- both flags -- reads as the fan-out member it is.
        const run = fanout ? runs[runs.length - 1] : runs[0];
        if (run === undefined) continue;
        const chip = chipsOf(scenario.id, edge, drawn)[0]!;
        checked += 1;
        const port = fanout ? ends.targetX : ends.sourceX;
        const seat = fanout
          ? port - PORT_STUB - chip.halfW
          : port + PORT_STUB + chip.halfW;
        const onRun =
          Math.abs(chip.y - run.y) <= EPS &&
          chip.x >= run.lo - EPS &&
          chip.x <= run.hi + EPS;
        // The seat is the port-stub one, or the run's own end where the run is
        // too short to hold the box that far out.
        const seated =
          Math.abs(chip.x - seat) <= ROUNDING ||
          Math.abs(chip.x - run.lo) <= ROUNDING ||
          Math.abs(chip.x - run.hi) <= ROUNDING;
        // The named seat as the rule resolves it: the port-stub seat clamped
        // onto the named run.
        const namedX = Math.min(Math.max(seat, run.lo), run.hi);
        if (chipBoxClearsCards(namedX, run.y, chip.halfW, withFurniture)) {
          if (!onRun || !seated) {
            wrong.push({ ...chip, run: `[${run.lo}, ${run.hi}] @ ${run.y}` });
          }
          continue;
        }
        // Fallen back: on one of the member's own runs, with a clear box.
        const slid =
          onHorizontalSegment(
            { x: chip.x, y: chip.y },
            drawn.pts.map(([x, y]) => [x, y] as const),
          ) && chipBoxClearsCards(chip.x, chip.y, chip.halfW, cards);
        if (!slid && !(onRun && seated)) {
          wrong.push({ ...chip, run: `[${run.lo}, ${run.hi}] @ ${run.y}` });
        }
      }
    }

    // Premise: the corpus really does pin far members to trunk columns.
    expect(checked).toBeGreaterThan(0);
    expect(wrong).toEqual(OFF_RUN);
  }, 600_000);
});

describe("no 1-to-1 chip box stands over a card", () => {
  it("holds on every corpus plan", async () => {
    // A chip box on a card reads as that card's own label. The 1-to-1 rule
    // slides the box along its run to the nearest card-clear seat (next-longest
    // run when none clears), so this list is empty; the residue below is the
    // chip families that rule does not cover -- trunk chips, which are
    // reserve-placed beside a port and may not leave their reserve.
    //
    // The cards carry their PORT FURNITURE for every edge that crosses a layer
    // boundary: those corridors are the ones the reserve model widened, so a
    // flush seat burying a port glyph is a failure there. Two cards of ONE layer
    // can stand a corridor narrower than one chip box apart and no gap was ever
    // charged for the pair, so there the cards alone stand.
    const overCard: Array<Chip & { card: string }> = [];
    const residue: Array<{ plan: string; edge: string; kind: string }> = [];
    let checked = 0;

    for (const scenario of SCENARIOS) {
      const { nodes, edges } = await layOut(scenario.id);
      const byId = nodeIndexOf(nodes);
      const cards = cardRectsOf(nodes);
      const furniture = portFurnitureOf(nodes);
      const model = buildLayerModel(nodes);
      for (const edge of edges) {
        if (edge.type !== "item" && edge.type !== "bus") continue;
        const ends = drawnPortsOf(edge, byId);
        if (ends === null) continue;
        const drawn = drawnEdge(ends, edge.type, edge.data);
        const span = layerSpanOf(model, edge.source, edge.target);
        const crossesLayer = span !== undefined && span.from !== span.to;
        const obstacles = crossesLayer ? [...cards, ...furniture] : cards;
        for (const chip of chipsOf(scenario.id, edge, drawn)) {
          checked += 1;
          const box = chipBoxAt(chip.x, chip.y, chip.halfW);
          const hit = obstacles.find(
            (card) =>
              box.right > card.left + EPS &&
              box.left < card.right - EPS &&
              box.bottom > card.top + EPS &&
              box.top < card.bottom - EPS,
          );
          if (hit === undefined) continue;
          if (drawn.shape === "item" && chip.kind === "item") {
            overCard.push({ ...chip, card: hit.id });
            continue;
          }
          residue.push({ plan: chip.plan, edge: chip.edge, kind: chip.kind });
        }
      }
    }

    // Premise: the corpus really does draw chips against cards.
    expect(checked).toBeGreaterThan(0);
    expect(overCard).toEqual([]);
    expect(residue).toEqual(RESIDUE);
  }, 600_000);
});
