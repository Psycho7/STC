import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { ReactFlow, type Edge, type Node } from "@xyflow/react";
import Fraction from "fraction.js";
import ItemEdge, { type ItemEdgeData } from "../../src/canvas/ItemEdge";
import {
  CHIP_ICON_ONLY_MAX_ZOOM,
  LABEL_MIN_ZOOM,
  STAMP_ROW_EPS,
} from "../../src/canvas/dimensions";
import { properCrossPoint } from "../../src/canvas/crossings";
import { parsePathPoints } from "../../src/canvas/edgePath";
import { itemColor } from "../../src/canvas/itemColor";
import { iconPosition } from "../../src/canvas/iconSprite";
import { pack } from "../../src/data/load";
import { LocaleProvider } from "../../src/data/i18n-context";

afterEach(() => {
  cleanup();
});

const edgeTypes = { item: ItemEdge };

const NODES: Node[] = [
  {
    id: "src",
    position: { x: 0, y: 0 },
    data: { label: "src" },
  },
  {
    id: "tgt",
    position: { x: 300, y: 0 },
    data: { label: "tgt" },
  },
];

function makeEdge(data: ItemEdgeData): Edge {
  return {
    id: "e1",
    type: "item",
    source: "src",
    target: "tgt",
    data: data as unknown as Record<string, unknown>,
  };
}

function renderEdge(data: ItemEdgeData, zoom?: number, nodes: Node[] = NODES) {
  return render(
    <LocaleProvider locale="en">
      <div style={{ width: 800, height: 600 }}>
        <ReactFlow
          nodes={nodes}
          edges={[makeEdge(data)]}
          edgeTypes={edgeTypes}
          minZoom={0.05}
          {...(zoom !== undefined
            ? { defaultViewport: { x: 0, y: 0, zoom } }
            : {})}
        />
      </div>
    </LocaleProvider>,
  );
}

async function findLabel(): Promise<HTMLElement | null> {
  let label: HTMLElement | null = null;
  await waitFor(() => {
    label = document.querySelector<HTMLElement>(
      '[data-testid="item-edge-label-e1"]',
    );
    const edgePath = document.querySelector(".react-flow__edge");
    expect(edgePath).not.toBeNull();
  });
  return label;
}

describe("canvas/ItemEdge", () => {
  it("renders '150/min' chip body for Fraction(5, 2) (2.5/s * 60)", async () => {
    renderEdge({ item: "Iron Plate", rate: new Fraction(5, 2) });
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.textContent).toBe("150/min");
    expect(label!.getAttribute("aria-label")).toBe("Iron Plate x 150/min");
    expect(label!.getAttribute("title")).toBe("Iron Plate x 150/min");
  });

  it("renders '240/min' chip body for Fraction(4, 1) (4/s * 60)", async () => {
    renderEdge({ item: "Copper Plate", rate: new Fraction(4, 1) });
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.textContent).toBe("240/min");
    expect(label!.getAttribute("aria-label")).toBe("Copper Plate x 240/min");
  });

  it("renders '90/min' chip body for Fraction(3, 2) (1.5/s * 60)", async () => {
    renderEdge({ item: "Gear", rate: new Fraction(3, 2) });
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.textContent).toBe("90/min");
    expect(label!.getAttribute("aria-label")).toBe("Gear x 90/min");
  });

  it("groups the digits of a 1234.5/min chip, its aria-label and its tooltip", async () => {
    // 823/40 per sec * 60 = 1234.5/min.
    renderEdge({ item: "Iron Plate", rate: new Fraction(823, 40) });
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.textContent).toBe("1,234.5/min");
    expect(label!.getAttribute("aria-label")).toBe("Iron Plate x 1,234.5/min");
    expect(label!.getAttribute("title")).toBe("Iron Plate x 1,234.5/min");
  });

  it("leaves a 999/min chip ungrouped", async () => {
    renderEdge({ item: "Iron Plate", rate: new Fraction(333, 20) });
    const label = await findLabel();
    expect(label!.textContent).toBe("999/min");
    expect(label!.getAttribute("aria-label")).toBe("Iron Plate x 999/min");
    expect(label!.getAttribute("title")).toBe("Iron Plate x 999/min");
  });

  it("does not render a label when rate is Fraction(0, 1)", async () => {
    renderEdge({ item: "Nothing", rate: new Fraction(0, 1) });
    const label = await findLabel();
    expect(label).toBeNull();
  });

  it("leaves pointerEvents unset so the title tooltip is hoverable", async () => {
    renderEdge({ item: "Iron Plate", rate: new Fraction(2, 1) });
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.style.pointerEvents).toBe("");
  });

  it("applies nodrag and nopan classes to the label", async () => {
    renderEdge({ item: "Iron Plate", rate: new Fraction(2, 1) });
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.classList.contains("nodrag")).toBe(true);
    expect(label!.classList.contains("nopan")).toBe(true);
  });

  it("renders the label inside .flow-chip", async () => {
    renderEdge({ item: "Iron Plate", rate: new Fraction(2, 1) });
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.classList.contains("flow-chip")).toBe(true);
  });

  it("sets --chip-accent to itemColor of the edge item", async () => {
    renderEdge({ item: "Iron Plate", rate: new Fraction(2, 1) });
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.style.getPropertyValue("--chip-accent")).toBe(
      itemColor("Iron Plate"),
    );
  });

  it("renders an .ico-16 .spr sprite for a known item id inside the flow-chip", async () => {
    renderEdge({ item: "belt", rate: new Fraction(1, 1) });
    const label = await findLabel();
    expect(label).not.toBeNull();
    const spr = label!.querySelector<HTMLElement>(".ico.ico-16 .spr");
    expect(spr).not.toBeNull();
    expect(spr!.style.backgroundPosition).not.toBe("");
  });

  it("omits the sprite slot when the item id has no icon entry", async () => {
    renderEdge({ item: "Iron Plate", rate: new Fraction(2, 1) });
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.querySelector(".ico.ico-16")).toBeNull();
  });
});

describe("canvas/ItemEdge zoom gating", () => {
  it("hides the label when zoomed below the threshold", async () => {
    renderEdge({ item: "Iron Plate", rate: new Fraction(2, 1) }, 0.3);
    const label = await findLabel();
    expect(label).toBeNull();
  });

  it("mounts the label at the threshold zoom, collapsed to its icon", async () => {
    // LABEL_MIN_ZOOM is the mount gate; the digits arrive one band higher, at
    // CHIP_ICON_ONLY_MAX_ZOOM.
    renderEdge(
      { item: "Iron Plate", rate: new Fraction(2, 1) },
      LABEL_MIN_ZOOM,
    );
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.classList.contains("icon-only")).toBe(true);
  });

  it("shows the label when zoomed in", async () => {
    renderEdge({ item: "Iron Plate", rate: new Fraction(2, 1) }, 1.5);
    const label = await findLabel();
    expect(label).not.toBeNull();
  });
});

describe("canvas/ItemEdge icon-only collapse", () => {
  const belowIconOnly = CHIP_ICON_ONLY_MAX_ZOOM - 0.05;

  it("draws the full chip at and above the icon-only zoom", async () => {
    // Band 3 of the LOD: icon, digits and unit.
    renderEdge(
      { item: "belt", rate: new Fraction(2, 1) },
      CHIP_ICON_ONLY_MAX_ZOOM,
    );
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.classList.contains("icon-only")).toBe(false);
    expect(label!.textContent).toBe("120/min");
  });

  it("collapses the rate chip to its icon between the two gates", async () => {
    // Band 2: at and above LABEL_MIN_ZOOM but below the icon-only zoom, every
    // chip sheds its digits -- no family is exempt.
    renderEdge({ item: "belt", rate: new Fraction(2, 1) }, belowIconOnly);
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.classList.contains("icon-only")).toBe(true);
    expect(label!.textContent).toBe("");
    expect(label!.getAttribute("title")).toContain("120/min");
  });

  it("drops the rate chip below the label zoom", async () => {
    // Band 1: no chip at all.
    renderEdge(
      { item: "belt", rate: new Fraction(2, 1) },
      LABEL_MIN_ZOOM - 0.05,
    );
    const label = await findLabel();
    expect(label).toBeNull();
  });

  it("keeps the icon and drops the digits in the icon-only band", async () => {
    // The collapse is level of detail and nothing else: no placement rule can
    // take a chip's digits away at a readable zoom.
    renderEdge({ item: "belt", rate: new Fraction(2, 1) }, belowIconOnly);
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.classList.contains("icon-only")).toBe(true);
    // Icon kept, digits dropped; the exact rate stays on the hover tooltip.
    expect(label!.querySelector(".ico.ico-16 .spr")).not.toBeNull();
    expect(label!.textContent).toBe("");
    expect(label!.getAttribute("title")).toContain("120/min");
  });

  it("keeps a focused chip's digits inside the icon-only band", async () => {
    // Hover overrides the LOD gate, so no chip is permanently rate-less.
    renderEdge(
      {
        item: "belt",
        rate: new Fraction(2, 1),
        focused: true,
      },
      belowIconOnly,
    );
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.classList.contains("icon-only")).toBe(false);
    expect(label!.textContent).toBe("120/min");
  });

  it("draws the sprite of an item whose icon id is not its item id", async () => {
    // Upstream does not guarantee that a pack item's icon id equals its item
    // id: the 1.5.3 snapshot renamed the bottled-plant-grass icons to opaque
    // hashes. A collapsed chip is nothing but its icon, so an unresolved lookup
    // leaves an empty tinted box.
    const item = "iron_bottle-liquid_plant_grass_1";
    const icon = pack.items.find((i) => i.id === item)?.icon;
    // Premise guard: the fixture only exercises the lookup while the shipped
    // pack still keeps this icon id apart from its item id.
    expect(icon).toBeDefined();
    expect(icon).not.toBe(item);
    expect(iconPosition(item)).toBeUndefined();

    renderEdge({ item, rate: new Fraction(2, 1) }, belowIconOnly);
    const label = await findLabel();
    expect(label).not.toBeNull();
    const spr = label!.querySelector<HTMLElement>(".ico.ico-16 .spr");
    expect(spr).not.toBeNull();
    expect(spr!.style.backgroundPosition).toBe(iconPosition(icon));
  });
});

describe("canvas/ItemEdge declined fan-out dot", () => {
  // Source and target on DIFFERENT rows, far enough apart that a stamp seated on
  // one port row is unambiguously stale against the other. Without that spread
  // the two staleness axes are indistinguishable.
  const SPLIT_ROW_NODES: Node[] = [
    { id: "src", position: { x: 0, y: 0 }, data: { label: "src" } },
    { id: "tgt", position: { x: 300, y: 160 }, data: { label: "tgt" } },
  ];

  // Live port rows, read off the drawn polyline's ends -- the same discovery the
  // fan-in marker tests do, since the stale check compares a stamp to the props
  // React Flow measured, not to anything the fixture can assert directly.
  async function portRows(): Promise<{
    sourceX: number;
    sourceY: number;
    targetY: number;
  }> {
    await waitFor(() =>
      expect(document.querySelector(".react-flow__edge-path")).not.toBeNull(),
    );
    const pts = parsePathPoints(
      document
        .querySelector<SVGPathElement>(".react-flow__edge-path")!
        .getAttribute("d")!,
    );
    return {
      sourceX: pts[0]![0],
      sourceY: pts[0]![1],
      targetY: pts[pts.length - 1]![1],
    };
  }

  // The same two cards with the SOURCE dragged sideways. The dot marks a column
  // just outside the source port, so this is the drag that walks the port past
  // the stamp while leaving the source row exactly where it was.
  const draggedSourceRight = (dx: number): Node[] => [
    { ...SPLIT_ROW_NODES[0]!, position: { x: dx, y: 0 } },
    SPLIT_ROW_NODES[1]!,
  ];

  // How far outside the source port the fixture seats its peel-off column: far
  // enough that the port can be dragged past it, short enough to stay on the
  // shared prefix.
  const PEEL_OFF_DX = 45;

  async function fanoutDot(): Promise<HTMLElement | null> {
    await waitFor(() =>
      expect(document.querySelector(".react-flow__edge")).not.toBeNull(),
    );
    return document.querySelector<HTMLElement>(
      '[data-testid^="fanout-junction-"]',
    );
  }

  it("draws the dot for a stamp seated on the live SOURCE port row", async () => {
    renderEdge({ item: "belt", rate: new Fraction(1, 1) }, 1, SPLIT_ROW_NODES);
    const { sourceY, targetY } = await portRows();
    // Premise: the two rows are far enough apart to tell the axes apart.
    expect(Math.abs(targetY - sourceY)).toBeGreaterThan(STAMP_ROW_EPS);
    cleanup();

    renderEdge(
      {
        item: "belt",
        rate: new Fraction(1, 1),
        fanoutJunctionX: 120,
        fanoutJunctionY: sourceY,
      },
      1,
      SPLIT_ROW_NODES,
    );
    const dot = await fanoutDot();
    expect(dot).not.toBeNull();
    expect(dot!.getAttribute("data-testid")).toBe("fanout-junction-e1");
  });

  it("drops the dot for a stamp off the source row, even sitting on the target row", async () => {
    // The divergence dot marks a split just outside the SOURCE port, so the
    // drag-staleness check runs against the live source y. A stamp parked on the
    // target row is exactly as stale as any other off-row stamp: it must vanish,
    // not survive because the other end happens to agree with it.
    renderEdge({ item: "belt", rate: new Fraction(1, 1) }, 1, SPLIT_ROW_NODES);
    const { sourceY, targetY } = await portRows();
    expect(Math.abs(targetY - sourceY)).toBeGreaterThanOrEqual(STAMP_ROW_EPS);
    cleanup();

    renderEdge(
      {
        item: "belt",
        rate: new Fraction(1, 1),
        fanoutJunctionX: 120,
        fanoutJunctionY: targetY,
      },
      1,
      SPLIT_ROW_NODES,
    );
    expect(await fanoutDot()).toBeNull();
  });
  it("keeps the dot when a sideways drag leaves it within reach of the line", async () => {
    renderEdge({ item: "belt", rate: new Fraction(1, 1) }, 1, SPLIT_ROW_NODES);
    const { sourceX, sourceY } = await portRows();
    cleanup();

    // Drag the source past the stamp, but not by more than the eps: the stamp
    // is off the end of the line now and still close enough to count.
    const dx = PEEL_OFF_DX + STAMP_ROW_EPS - 8;
    renderEdge(
      {
        item: "belt",
        rate: new Fraction(1, 1),
        fanoutJunctionX: sourceX + PEEL_OFF_DX,
        fanoutJunctionY: sourceY,
      },
      1,
      draggedSourceRight(dx),
    );
    const pts = await portRows();
    expect(pts.sourceY, "the drag left the source row alone").toBe(sourceY);
    expect(pts.sourceX - sourceX).toBe(dx);
    expect(await fanoutDot()).not.toBeNull();
  });

  it("drops the dot when a sideways drag slides the line off the stamp", async () => {
    renderEdge({ item: "belt", rate: new Fraction(1, 1) }, 1, SPLIT_ROW_NODES);
    const { sourceX, sourceY } = await portRows();
    cleanup();

    const dx = PEEL_OFF_DX + STAMP_ROW_EPS * 2;
    renderEdge(
      {
        item: "belt",
        rate: new Fraction(1, 1),
        fanoutJunctionX: sourceX + PEEL_OFF_DX,
        fanoutJunctionY: sourceY,
      },
      1,
      draggedSourceRight(dx),
    );
    const pts = await portRows();
    expect(pts.sourceY, "the drag left the source row alone").toBe(sourceY);
    expect(await fanoutDot()).toBeNull();
  });
});

describe("canvas/ItemEdge fan-in convergence dot", () => {
  // A fan-in trunk drawn entirely from far members has no BusEdge to draw its
  // merge dot, so the seating pass stamps it on one member item edge. It marks
  // the TARGET row, the mirror of the divergence dot above.
  const SPLIT_ROW_NODES: Node[] = [
    { id: "src", position: { x: 0, y: 0 }, data: { label: "src" } },
    { id: "tgt", position: { x: 300, y: 160 }, data: { label: "tgt" } },
  ];

  // The last vertex of the drawn polyline: the target port, whose row the stamp
  // must sit on and whose final run it must stand on.
  async function targetPort(): Promise<{ x: number; y: number }> {
    await waitFor(() =>
      expect(document.querySelector(".react-flow__edge-path")).not.toBeNull(),
    );
    const pts = parsePathPoints(
      document
        .querySelector<SVGPathElement>(".react-flow__edge-path")!
        .getAttribute("d")!,
    );
    const last = pts[pts.length - 1]!;
    return { x: last[0], y: last[1] };
  }

  const faninDot = (): HTMLElement | null =>
    document.querySelector<HTMLElement>('[data-testid^="fanin-junction-"]');

  it("draws the dot for a stamp on the live TARGET port row", async () => {
    renderEdge({ item: "belt", rate: new Fraction(1, 1) }, 1, SPLIT_ROW_NODES);
    const { x, y } = await targetPort();
    cleanup();

    renderEdge(
      {
        item: "belt",
        rate: new Fraction(1, 1),
        faninJunctionX: x - 20,
        faninJunctionY: y,
      },
      1,
      SPLIT_ROW_NODES,
    );
    await targetPort();
    const dot = faninDot();
    expect(dot).not.toBeNull();
    expect(dot!.getAttribute("data-testid")).toBe("fanin-junction-e1");
    expect(dot!.getAttribute("data-family")).toBe("fanin");
  });

  it("drops the dot for a stamp off the target row", async () => {
    renderEdge({ item: "belt", rate: new Fraction(1, 1) }, 1, SPLIT_ROW_NODES);
    const { x, y } = await targetPort();
    cleanup();

    renderEdge(
      {
        item: "belt",
        rate: new Fraction(1, 1),
        faninJunctionX: x - 20,
        faninJunctionY: y - 4 * STAMP_ROW_EPS,
      },
      1,
      SPLIT_ROW_NODES,
    );
    await targetPort();
    expect(faninDot()).toBeNull();
  });
});

describe("canvas/ItemEdge crossing cues", () => {
  // A cue stamp is only drawable while it sits on the edge's own live polyline
  // (the stale-stamp rule), so a fixture has to discover a live on-line point
  // from a plain render first -- the same discovery the fan-in marker tests do.
  async function liveMidpoint(): Promise<{ x: number; y: number }> {
    renderEdge({ item: "belt", rate: new Fraction(1, 1) }, 1);
    await waitFor(() =>
      expect(document.querySelector(".react-flow__edge-path")).not.toBeNull(),
    );
    const pts = parsePathPoints(
      document
        .querySelector<SVGPathElement>(".react-flow__edge-path")!
        .getAttribute("d")!,
    );
    cleanup();
    return { x: pts[0]![0] + 40, y: pts[0]![1] };
  }

  it("masks its own stroke around a stamped crossing", async () => {
    const on = await liveMidpoint();
    renderEdge(
      { item: "belt", rate: new Fraction(1, 1), crossingCues: [on] },
      1,
    );
    await waitFor(() =>
      expect(
        document.querySelector('[data-testid="edge-crossing-cue"]'),
      ).not.toBeNull(),
    );
    const cue = document.querySelector<SVGCircleElement>(
      '[data-testid="edge-crossing-cue"]',
    )!;
    // Centred on the stamped point, in the path's own (graph) coordinates.
    expect(Number(cue.getAttribute("cx"))).toBeCloseTo(on.x, 6);
    expect(Number(cue.getAttribute("cy"))).toBeCloseTo(on.y, 6);
    // Zoom-clamped radius in graph units (a real radius, not the default 0).
    expect(Number(cue.getAttribute("r"))).toBeGreaterThan(0);
    // The cue is a black disc inside an SVG mask -- a hole, not paint: the
    // stroke is simply not drawn there, so whatever lies beneath the
    // crossing (the other stroke, a slab tint) shows through untouched.
    const mask = cue.closest("mask")!;
    expect(mask).not.toBeNull();
    expect(cue.getAttribute("fill")).toBe("black");
    // ...and that mask is applied to THIS edge's coloured path.
    const path = document.querySelector(".react-flow__edge-path")!;
    const masked = path.closest("[mask]")!;
    expect(masked).not.toBeNull();
    expect(masked.getAttribute("mask")).toBe(`url(#${mask.id})`);
  });

  it("draws no cue and applies no mask when the edge carries no crossings", async () => {
    renderEdge({ item: "belt", rate: new Fraction(1, 1) }, 1);
    await waitFor(() =>
      expect(document.querySelector(".react-flow__edge-path")).not.toBeNull(),
    );
    expect(
      document.querySelector('[data-testid="edge-crossing-cue"]'),
    ).toBeNull();
    expect(
      document.querySelector(".react-flow__edge-path")!.closest("[mask]"),
    ).toBeNull();
  });

  it("drops a stale cue whose stamp no longer sits on the live polyline", async () => {
    // The stamp below is well off the drawn line, the state a node drag
    // leaves behind (the seating pass does not rerun on drag).
    renderEdge(
      {
        item: "belt",
        rate: new Fraction(1, 1),
        crossingCues: [{ x: -500, y: -500 }],
      },
      1,
    );
    await waitFor(() =>
      expect(document.querySelector(".react-flow__edge-path")).not.toBeNull(),
    );
    expect(
      document.querySelector('[data-testid="edge-crossing-cue"]'),
    ).toBeNull();
  });

  it("drops a cue whose stamped partner has since moved away, and keeps one whose partner stands still", async () => {
    // The partner-side stale rule: the cue's stamp names the OTHER edge of
    // the crossing pair and records that edge's endpoint node anchors as of
    // the seating pass. Nodes stay mouse-draggable without a re-seat, so a
    // dragged partner leaves the cue's own stamp intact -- its own polyline
    // never moved -- while the crossing itself is gone from the partner's
    // side. The renderer consults React Flow's store (by id, per partner)
    // and drops the cue once the partner edge is missing or either endpoint
    // has drifted past the shared stale eps.
    const on = await liveMidpoint();
    // A second, real edge in the same flow so the store's edge lookup can
    // find the partner: P1 -> P2, both top-level, so their absolute anchor
    // positions are exactly their fixture positions.
    const P1 = {
      id: "P1",
      position: { x: 500, y: 100 },
      data: { label: "P1" },
    };
    const P2 = {
      id: "P2",
      position: { x: 900, y: 100 },
      data: { label: "P2" },
    };
    const partnerEdge: Edge = {
      id: "eP",
      type: "item",
      source: "P1",
      target: "P2",
      data: { item: "belt", rate: new Fraction(1, 1) },
    };
    const renderPair = (partner: {
      edgeId: string;
      source: { x: number; y: number };
      target: { x: number; y: number };
    }): void => {
      render(
        <LocaleProvider locale="en">
          <div style={{ width: 800, height: 600 }}>
            <ReactFlow
              nodes={[...NODES, P1, P2]}
              edges={[
                makeEdge({
                  item: "belt",
                  rate: new Fraction(1, 1),
                  crossingCues: [{ x: on.x, y: on.y, partners: [partner] }],
                }),
                partnerEdge,
              ]}
              edgeTypes={edgeTypes}
              minZoom={0.05}
              defaultViewport={{ x: 0, y: 0, zoom: 1 }}
            />
          </div>
        </LocaleProvider>,
      );
    };
    const cueVisible = async (): Promise<boolean> => {
      await waitFor(() =>
        expect(document.querySelector(".react-flow__edge-path")).not.toBeNull(),
      );
      return (
        document.querySelector('[data-testid="edge-crossing-cue"]') !== null
      );
    };

    // Anchors agreeing with the live nodes: the crossing still stands on
    // both sides, so the gap renders.
    const agreeing = {
      edgeId: "eP",
      source: { x: 500, y: 100 },
      target: { x: 900, y: 100 },
    };
    await renderPair(agreeing);
    expect(await cueVisible()).toBe(true);
    cleanup();

    // The partner's source dragged well past the eps: its end of the
    // crossing is gone, and the cue must vanish instead of cutting a gap in
    // a stroke that no longer crosses there.
    const moved = {
      edgeId: "eP",
      source: { x: 500 + STAMP_ROW_EPS * 2, y: 100 },
      target: { x: 900, y: 100 },
    };
    await renderPair(moved);
    expect(await cueVisible()).toBe(false);
    cleanup();

    // The partner edge deleted outright: same verdict, same rule.
    const gone = {
      edgeId: "eOther",
      source: { x: 500, y: 100 },
      target: { x: 900, y: 100 },
    };
    await renderPair(gone);
    expect(await cueVisible()).toBe(false);
  });

  it("masks only the edge stamped as passing under; its partner stays whole", async () => {
    // The one-edge render contract: the seating pass stamps the crossing
    // point on ONE edge of the pair, and only that edge's renderer cuts its
    // stroke -- the partner draws a continuous line through the gap. A
    // transparent cut-out reads the same in either paint order, so the
    // pair needs no second stamp and no z ruling (selection elevation can
    // invert the order between member edges mid-drag without effect). This
    // pins that the stamped group carries the mask at the crossing and the
    // partner's group carries neither cue nor mask.
    const CROSS_NODES: Node[] = [
      { id: "A1", position: { x: 0, y: 0 }, data: { label: "A1" } },
      { id: "A2", position: { x: 1000, y: 0 }, data: { label: "A2" } },
      { id: "B1", position: { x: 600, y: -160 }, data: { label: "B1" } },
      { id: "B2", position: { x: 1200, y: 200 }, data: { label: "B2" } },
    ];
    const mkItem = (id: string, source: string, target: string): Edge => ({
      id,
      type: "item",
      source,
      target,
      data: { item: "belt", rate: new Fraction(1, 1) },
    });
    // First render both edges plain and read the crossing point off the
    // DRAWN polylines, so the stamp below sits on both live lines whatever
    // port offsets the jsdom harness measures.
    render(
      <LocaleProvider locale="en">
        <div style={{ width: 800, height: 600 }}>
          <ReactFlow
            nodes={CROSS_NODES}
            edges={[mkItem("eA", "A1", "A2"), mkItem("eB", "B1", "B2")]}
            edgeTypes={edgeTypes}
            minZoom={0.05}
            defaultViewport={{ x: 0, y: 0, zoom: 1 }}
          />
        </div>
      </LocaleProvider>,
    );
    await waitFor(() =>
      expect(document.querySelectorAll(".react-flow__edge-path").length).toBe(
        2,
      ),
    );
    const dOf = (id: string): ReadonlyArray<readonly [number, number]> =>
      parsePathPoints(
        document
          .querySelector<SVGPathElement>(`.react-flow__edge-path#${id}`)!
          .getAttribute("d")!,
      );
    const da = dOf("eA");
    const db = dOf("eB");
    let cross: readonly [number, number] | null = null;
    for (let i = 1; i < da.length && cross === null; i++) {
      for (let j = 1; j < db.length && cross === null; j++) {
        cross = properCrossPoint(da[i - 1]!, da[i]!, db[j - 1]!, db[j]!);
      }
    }
    // Premise: the two drawn polylines properly cross.
    expect(cross).not.toBeNull();
    cleanup();

    // eA stamped at the crossing, naming eB as its partner with eB's
    // endpoint anchors (top-level, so absolute positions are the fixture
    // positions) -- the shape the seating pass emits for a pair.
    const cue = {
      x: Math.round(cross![0] * 100) / 100,
      y: Math.round(cross![1] * 100) / 100,
    };
    const stamped: Edge[] = [
      {
        ...mkItem("eA", "A1", "A2"),
        data: {
          item: "belt",
          rate: new Fraction(1, 1),
          crossingCues: [
            {
              ...cue,
              partners: [
                {
                  edgeId: "eB",
                  source: { x: 600, y: -160 },
                  target: { x: 1200, y: 200 },
                },
              ],
            },
          ],
        },
      },
      mkItem("eB", "B1", "B2"),
    ];
    render(
      <LocaleProvider locale="en">
        <div style={{ width: 800, height: 600 }}>
          <ReactFlow
            nodes={CROSS_NODES}
            edges={stamped}
            edgeTypes={edgeTypes}
            minZoom={0.05}
            defaultViewport={{ x: 0, y: 0, zoom: 1 }}
          />
        </div>
      </LocaleProvider>,
    );
    await waitFor(() =>
      expect(document.querySelectorAll(".react-flow__edge-path").length).toBe(
        2,
      ),
    );
    const groupOf = (id: string): Element =>
      document
        .querySelector<SVGPathElement>(`.react-flow__edge-path#${id}`)!
        .closest(".react-flow__edge")!;
    // The stamped edge: one cue disc in its mask, and its path masked by it.
    const a = groupOf("eA");
    const discs = a.querySelectorAll<SVGCircleElement>(
      '[data-testid="edge-crossing-cue"]',
    );
    expect(discs.length).toBe(1);
    expect(Number(discs[0]!.getAttribute("cx"))).toBeCloseTo(cue.x, 5);
    expect(Number(discs[0]!.getAttribute("cy"))).toBeCloseTo(cue.y, 5);
    const maskId = discs[0]!.closest("mask")!.id;
    expect(
      a
        .querySelector(".react-flow__edge-path")!
        .closest("[mask]")!
        .getAttribute("mask"),
    ).toBe(`url(#${maskId})`);
    // The partner edge: whole -- no cue, no mask.
    const b = groupOf("eB");
    expect(b.querySelector('[data-testid="edge-crossing-cue"]')).toBeNull();
    expect(
      b.querySelector(".react-flow__edge-path")!.closest("[mask]"),
    ).toBeNull();
  });
});

describe("canvas/ItemEdge hover reveal", () => {
  it("reveals the rate chip of a focused edge below the label zoom gate", async () => {
    // Hovering singles out one edge to ask for its rate, so the lit edge's chip
    // is exempt from LABEL_MIN_ZOOM: at the dense-plan fit zoom the hover would
    // otherwise answer with no number anywhere.
    renderEdge(
      { item: "Iron Plate", rate: new Fraction(2, 1), focused: true },
      0.3,
    );
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.textContent).toBe("120/min");
  });

  it("keeps a focused chip's digits below the icon-only zoom", async () => {
    renderEdge(
      { item: "Iron Plate", rate: new Fraction(2, 1), focused: true },
      CHIP_ICON_ONLY_MAX_ZOOM - 0.05,
    );
    const label = await findLabel();
    expect(label).not.toBeNull();
    expect(label!.classList.contains("icon-only")).toBe(false);
    expect(label!.textContent).toBe("120/min");
  });
});

describe("canvas/ItemEdge far-owner total chip", () => {
  // The far owner of a fan-out with no near member: a plain item edge that
  // carries its trunk's aggregate stamps alone. Its total chip mounts under the
  // same gates the rate chip reads -- label zoom, hover focus -- plus the two
  // the stamps supply: the shape must seat a trunk anchor, and something must
  // format to text. The nodes stand far enough apart that the source stub holds
  // the box; a shorter stub seats no anchor.
  const SPLIT_ROW_NODES: Node[] = [
    { id: "src", position: { x: 0, y: 0 }, data: { label: "src" } },
    { id: "tgt", position: { x: 700, y: 160 }, data: { label: "tgt" } },
  ];

  const farOwner = (overrides: Partial<ItemEdgeData> = {}): ItemEdgeData => ({
    item: "belt",
    rate: new Fraction(2, 1),
    trunkKey: "belt|u:in:belt",
    busTotalRate: new Fraction(5, 1),
    busMemberCount: 3,
    busChipOwner: true,
    fanoutColumn: true,
    bendX: 400,
    ...overrides,
  });

  async function findDrop(): Promise<HTMLElement | null> {
    await waitFor(() =>
      expect(document.querySelector(".react-flow__edge")).not.toBeNull(),
    );
    return document.querySelector<HTMLElement>(
      '[data-testid="item-edge-e1-drop"]',
    );
  }

  it("draws the trunk total under the item-edge-<id>-drop testId", async () => {
    renderEdge(farOwner(), 1, SPLIT_ROW_NODES);
    const drop = await findDrop();
    expect(drop).not.toBeNull();
    expect(drop!.classList.contains("flow-chip")).toBe(true);
    // The trunk's total (5/s), not the member's own rate (2/s).
    expect(drop!.textContent).toBe("300/min");
    expect(drop!.getAttribute("title")).toContain("300/min");
  });

  it("hides the total below the label zoom gate", async () => {
    renderEdge(farOwner(), 0.3, SPLIT_ROW_NODES);
    expect(await findDrop()).toBeNull();
  });

  it("reveals the total of a focused edge below the gate", async () => {
    renderEdge(farOwner({ focused: true }), 0.3, SPLIT_ROW_NODES);
    const drop = await findDrop();
    expect(drop).not.toBeNull();
    expect(drop!.textContent).toBe("300/min");
  });

  it("collapses to its icon in the icon-only band, like the rate chip", async () => {
    renderEdge(farOwner(), CHIP_ICON_ONLY_MAX_ZOOM - 0.05, SPLIT_ROW_NODES);
    const drop = await findDrop();
    expect(drop).not.toBeNull();
    expect(drop!.classList.contains("icon-only")).toBe(true);
    expect(drop!.getAttribute("title")).toContain("300/min");
  });

  // The gate is the SEATED anchor, not the payload: a member that merely
  // carries the trunk's numbers draws nothing. Each stamp is dropped alone,
  // since a far member that is not the owner still keeps `fanoutColumn`.
  it.each(["busChipOwner", "fanoutColumn"] as const)(
    "draws no total without the %s stamp",
    async (stamp) => {
      const member = farOwner();
      delete member[stamp];
      renderEdge(member, 1, SPLIT_ROW_NODES);
      expect(await findDrop()).toBeNull();
    },
  );

  it("draws no total when nothing formats to text", async () => {
    // Without a trunk total the chip would fall back to the member's own
    // rate, and a zero rate formats to the empty string.
    const member = farOwner({ rate: new Fraction(0, 1) });
    delete member.busTotalRate;
    renderEdge(member, 1, SPLIT_ROW_NODES);
    expect(await findDrop()).toBeNull();
  });
});

describe("canvas/ItemEdge label placement", () => {
  function transformFor(label: HTMLElement): string {
    return label.style.transform;
  }

  it("anchors the label on a horizontal run of its own polyline", async () => {
    // Nodes at different y so the drawn path bends. The chip is a horizontal
    // box, so it stands on the centre of the longest HORIZONTAL run -- never on
    // the bend column, where the box would cut across the line it labels.
    const nodes: Node[] = [
      { id: "src", position: { x: 0, y: 0 }, data: { label: "src" } },
      { id: "tgt", position: { x: 300, y: 100 }, data: { label: "tgt" } },
    ];
    render(
      <LocaleProvider locale="en">
        <div style={{ width: 800, height: 600 }}>
          <ReactFlow
            nodes={nodes}
            edges={[makeEdge({ item: "Iron Plate", rate: new Fraction(2, 1) })]}
            edgeTypes={edgeTypes}
          />
        </div>
      </LocaleProvider>,
    );
    const label = await findLabel();
    expect(label).not.toBeNull();
    const path = document.querySelector<SVGPathElement>(
      ".react-flow__edge-path",
    );
    expect(path).not.toBeNull();
    const d = path!.getAttribute("d")!;
    const m = transformFor(label!).match(
      /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/,
    )!;
    const ax = Number(m[1]);
    const ay = Number(m[2]);
    // Parse the polyline and find the segment the anchor sits on.
    const pts = parsePathPoints(d);
    const onSegment = (
      p: readonly [number, number],
      a: readonly [number, number],
      b: readonly [number, number],
    ): boolean => {
      const cross =
        (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
      if (Math.abs(cross) > 1) return false;
      const within = (lo: number, hi: number, v: number) =>
        v >= Math.min(lo, hi) - 1 && v <= Math.max(lo, hi) + 1;
      return within(a[0], b[0], p[0]) && within(a[1], b[1], p[1]);
    };
    let host:
      | readonly [readonly [number, number], readonly [number, number]]
      | null = null;
    for (let i = 1; i < pts.length; i++) {
      if (onSegment([ax, ay], pts[i - 1]!, pts[i]!)) {
        host = [pts[i - 1]!, pts[i]!];
        break;
      }
    }
    // The anchor lies on the polyline...
    expect(host).not.toBeNull();
    // ...and specifically on a HORIZONTAL segment, at its centre.
    expect(host![0][1]).toBe(host![1][1]);
    expect(ax).toBeCloseTo((host![0][0] + host![1][0]) / 2, 1);
  });

  it("falls back to the smoothstep midpoint", async () => {
    renderEdge({ item: "Iron Plate", rate: new Fraction(2, 1) });
    const label = await findLabel();
    expect(label).not.toBeNull();
    // Midpoint x sits between source and target x; the label still renders.
    expect(transformFor(label!)).toMatch(/translate\(.+px,.+px\)/);
  });
});
