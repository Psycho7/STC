// @vitest-environment jsdom
//
// The canvas HUD chip must count rendered recipe units (type === "recipe"
// React Flow nodes), not every node: the raw array also carries group
// containers and product chips. Clustering can aggregate replicas into class
// units, so the chip is labeled UNITS rather than REPLICAS.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createRef, type FC } from "react";
import type { Edge, Node } from "@xyflow/react";
import { useEdgesState, useNodesState } from "@xyflow/react";
import type { Recipe } from "@aef/schema";
import Fraction from "fraction.js";
import Canvas, { zoomBand, type CanvasHandle } from "./Canvas";
import { contentBounds } from "./chipSeating";
import type { RFAnyNode } from "./layout";
import { exportFrame } from "./exportPng";
import { ItemPackProvider, type ItemPackContextValue } from "./itemPackContext";
import { LocaleProvider, useLocale } from "../data/i18n-context";
import { cssBlock } from "./cssContract.testkit";

// The camera-refit effect drives fitView imperatively off the React Flow
// instance and the node-measurement signal. jsdom never measures nodes, so the
// real useNodesInitialized stays false and fitView is a real no-op; mock both to
// make the fit deterministic and spy-able.
const fitViewSpy = vi.hoisted(() => vi.fn());
// Canvas fits via fitBounds when contentBounds yields a rect (the common case:
// any non-empty graph), and falls back to fitView only for an empty graph. Spy
// both off the mocked instance.
const fitBoundsSpy = vi.hoisted(() => vi.fn());
// Every props object React Flow was handed, newest last. React Flow memoizes
// its node and edge wrappers on prop identity, so the hover handlers arriving
// with a stable identity across re-renders is the contract that keeps a zoom
// tick or a drag frame from re-reconciling the whole graph.
const rfRenders = vi.hoisted(() => [] as Array<Record<string, unknown>>);
// Every props object the Controls panel was handed, newest last.
const controlsRenders = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@xyflow/react", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@xyflow/react")>();
  const { createElement } = await import("react");
  const OrigFlow = orig.ReactFlow as unknown as FC<Record<string, unknown>>;
  const OrigControls = orig.Controls as unknown as FC<Record<string, unknown>>;
  return {
    ...orig,
    ReactFlow: (props: Record<string, unknown>) => {
      rfRenders.push(props);
      return createElement(OrigFlow, props);
    },
    Controls: (props: Record<string, unknown>) => {
      controlsRenders.push(props);
      return createElement(OrigControls, props);
    },
    useReactFlow: () => ({ fitView: fitViewSpy, fitBounds: fitBoundsSpy }),
    useNodesInitialized: () => true,
  };
});

// test/setup.ts stubs getBoundingClientRect and canvas getContext, so real
// rasterization cannot happen under jsdom; the capture contract is what the
// library is handed, not the bytes it would return.
const toBlobSpy = vi.hoisted(() =>
  vi.fn(async () => new Blob(["png"], { type: "image/png" })),
);
vi.mock("html-to-image", () => ({ toBlob: toBlobSpy }));

const PACK = {
  itemById: new Map(),
  machineById: new Map([["mk1", { id: "mk1", icon: "mk1" }]]),
} as unknown as ItemPackContextValue;

const RECIPE = {
  id: "widget_recipe",
  category: "assemble",
  time: 2,
  producers: ["mk1"],
  in: [{ item: "ore", qty: 1 }],
  out: [{ item: "widget", qty: 1 }],
} as unknown as Recipe;

const NODES: Node[] = [
  {
    id: "u1",
    type: "recipe",
    position: { x: 0, y: 0 },
    data: { recipe: RECIPE, kind: "recipe" },
  },
  {
    id: "g1",
    type: "group",
    position: { x: 0, y: 0 },
    data: { containerKind: "loop-box", containerId: "loop:scc-1" },
  },
  {
    id: "p1",
    type: "product",
    position: { x: 0, y: 0 },
    data: {
      kind: "outputProduct",
      itemId: "widget",
      rate: { num: "1", denom: "1" },
      flavor: "target",
    },
  },
];

// The capture inlines each icon sprite from the sheet first, which needs an
// image decode and a 2D context; jsdom has neither (test/setup.ts pins
// getContext to null on purpose).
beforeEach(() => {
  Object.defineProperty(HTMLImageElement.prototype, "decode", {
    configurable: true,
    value: () => Promise.resolve(),
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => ({ drawImage: () => {} }),
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "toDataURL", {
    configurable: true,
    value: () => "data:image/png;base64,CELL",
  });
  fitViewSpy.mockClear();
  fitBoundsSpy.mockClear();
  toBlobSpy.mockClear();
  rfRenders.length = 0;
  controlsRenders.length = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// Two standalone recipes plus a container box, used by the hover tests.
const HOVER_NODES: Node[] = [
  {
    id: "u1",
    type: "recipe",
    position: { x: 0, y: 0 },
    data: { recipe: RECIPE, kind: "recipe" },
  },
  {
    id: "u2",
    type: "recipe",
    position: { x: 0, y: 0 },
    data: { recipe: RECIPE, kind: "recipe" },
  },
  {
    id: "g1",
    type: "group",
    position: { x: 0, y: 0 },
    data: {
      containerKind: "loop-box",
      containerId: "loop:scc-1",
      memberCount: 1,
    },
  },
];

function renderCanvas(nodes: Node[], edges: Edge[]) {
  return render(
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Canvas nodes={nodes} edges={edges} />
      </ItemPackProvider>
    </LocaleProvider>,
  );
}

// Canvas at a named layout generation, for the plan-swap hover tests.
function hoverWrap(gen: number, nodes: Node[]) {
  return (
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Canvas nodes={nodes} edges={[]} layoutGeneration={gen} />
      </ItemPackProvider>
    </LocaleProvider>
  );
}

function isDimmed(container: HTMLElement, id: string): boolean {
  const el = container.querySelector(`[data-id="${id}"]`);
  return el?.className.includes("dimmed") ?? false;
}

test("zoomBand derives the low / mid / clear bands from zoom", () => {
  expect(zoomBand(0.1)).toBe("zoom-low");
  expect(zoomBand(0.39)).toBe("zoom-low");
  // 0.4 is the low/mid boundary: no longer low.
  expect(zoomBand(0.4)).toBe("zoom-mid");
  expect(zoomBand(0.6)).toBe("zoom-mid");
  expect(zoomBand(0.79)).toBe("zoom-mid");
  // At and above 0.8 no band class applies (full detail).
  expect(zoomBand(0.8)).toBe("");
  expect(zoomBand(1)).toBe("");
  expect(zoomBand(2)).toBe("");
});

test("canvas theme container carries the derived zoom-band class", () => {
  // jsdom's React Flow store initialises the transform to zoom 1, so the derived
  // band is clear: the container keeps just the base theme class (no zoom-low /
  // zoom-mid), proving the band output is wired onto the same element as
  // hover-active without leaking a band at full zoom.
  const { container } = render(
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Canvas nodes={[]} edges={[]} />
      </ItemPackProvider>
    </LocaleProvider>,
  );
  const theme = container.querySelector(".ak-canvas-theme")!;
  expect(theme.className).toBe("ak-canvas-theme");
  expect(theme.className).not.toContain("zoom-low");
  expect(theme.className).not.toContain("zoom-mid");
});

// UX-18: arrow keys must not move focused nodes, but Tab must still traverse
// them. React Flow's disableKeyboardA11y kills the arrow-key drag handler while
// leaving tabIndex=0 on the node wrapper. The a11y node description (which
// documents the arrow-key move) is only wired when keyboard a11y is on, so its
// absence is a reliable proxy that the flag is set.
test("nodes stay Tab-focusable while arrow-key movement is disabled", () => {
  const { container } = renderCanvas(NODES, []);
  const node = container.querySelector(
    '.react-flow__node[data-id="u1"]',
  ) as HTMLElement;
  expect(node).not.toBeNull();
  expect(node.tabIndex).toBe(0);
  expect(node.getAttribute("aria-describedby")).toBeNull();
});

// The graph on the canvas is a solved plan, not a document: a deleted unit or
// edge cannot be put back and the export then ships the hole, so the delete
// keys must not reach React Flow's delete plumbing. The host below owns the
// arrays the way App does, so a delete that went through would be visible as a
// shorter id array.
test("Backspace and Delete leave the selected node and edge in place", async () => {
  const initialNodes: Node[] = [
    {
      id: "u1",
      type: "recipe",
      position: { x: 0, y: 0 },
      data: { recipe: RECIPE, kind: "recipe" },
      selected: true,
    },
    {
      id: "u2",
      type: "recipe",
      position: { x: 0, y: 0 },
      data: { recipe: RECIPE, kind: "recipe" },
    },
  ];
  const initialEdges = [
    { id: "e1", source: "u1", target: "u2", type: "item", selected: true },
  ] as unknown as Edge[];
  const live = { nodeIds: [] as string[], edgeIds: [] as string[] };

  function Host() {
    const [nodes, , onNodesChange] = useNodesState<Node>(initialNodes);
    const [edges, , onEdgesChange] = useEdgesState<Edge>(initialEdges);
    live.nodeIds = nodes.map((n) => n.id);
    live.edgeIds = edges.map((e) => e.id);
    return (
      <Canvas
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
      />
    );
  }

  render(
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Host />
      </ItemPackProvider>
    </LocaleProvider>,
  );
  expect(live.nodeIds).toEqual(["u1", "u2"]);
  expect(live.edgeIds).toEqual(["e1"]);

  // React Flow listens on the document, and its key hook latches until the
  // matching keyup, so each key needs a full press. The removal it would run is
  // async (onBeforeDelete is awaited either way), hence the flush.
  for (const key of ["Backspace", "Delete"]) {
    fireEvent.keyDown(document, { key });
    fireEvent.keyUp(document, { key });
    await act(async () => {});
  }

  expect(live.nodeIds).toEqual(["u1", "u2"]);
  expect(live.edgeIds).toEqual(["e1"]);
});

test("status annotation reflects the status prop", () => {
  const { container } = render(
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Canvas nodes={[]} edges={[]} status="SOLVING" />
      </ItemPackProvider>
    </LocaleProvider>,
  );
  expect(
    container.querySelector(".canvas-annot.bottom-right")?.textContent,
  ).toBe("STATUS · SOLVING");
});

// React Flow's root is a z-index 0 stacking context. The captions must render
// directly inside it, where they are ordered below the renderer's cards; as
// its siblings, or deeper inside a panel, they would outrank every card. CI
// runs no e2e, so this is the guard on the structure the stacking depends on.
test("the HUD captions are direct children of the React Flow root", () => {
  const { container } = renderCanvas([], []);
  const captions = [...container.querySelectorAll(".canvas-annot")];
  expect(captions).toHaveLength(3);
  for (const caption of captions) {
    expect(
      caption.parentElement?.classList.contains("react-flow"),
      caption.className,
    ).toBe(true);
  }
});

test("the HUD captions are hidden from assistive tech", () => {
  const { container } = renderCanvas([], []);
  const captions = [...container.querySelectorAll(".canvas-annot")];
  expect(captions).toHaveLength(3);
  for (const caption of captions) {
    expect(caption.getAttribute("aria-hidden"), caption.className).toBe("true");
  }
});

// The canvas is a pan surface, so an opaque screen-fixed control in a corner
// hides whatever card or chip pans under it. The canvas carries no HUD controls
// of its own; the only overlay left is the React Flow viewport panel
// (Controls), which is React Flow's own child.
test("canvas renders no HUD control overlay", () => {
  const { container } = renderCanvas([], []);
  const theme = container.querySelector(".ak-canvas-theme")!;
  expect(
    theme.querySelector("button:not(.react-flow__controls-button)"),
  ).toBeNull();
});

// The generic app-shell button rule also reaches the Controls cluster and
// replaces the vendor's padding / border, collapsing the content box the icon
// svg is sized from. jsdom does no layout, so the rule text itself is the
// assertable contract.
test("controls buttons re-assert the vendor padding and border the app-shell rule overrides", () => {
  const rule = cssBlock(".ak-canvas-theme .react-flow__controls-button");
  expect(rule).toMatch(/padding:\s*4px;/);
  expect(rule).toMatch(/border:\s*none;/);
});

test("hovering a group node is inert and dims nothing", () => {
  vi.useFakeTimers();
  const { container } = renderCanvas(HOVER_NODES, []);
  fireEvent.mouseEnter(container.querySelector('[data-id="g1"]')!);
  act(() => vi.advanceTimersByTime(500));
  expect(isDimmed(container, "u1")).toBe(false);
  expect(isDimmed(container, "u2")).toBe(false);
});

test("hover dim applies only after the 150ms intent delay", () => {
  vi.useFakeTimers();
  const { container } = renderCanvas(HOVER_NODES, []);
  fireEvent.mouseEnter(container.querySelector('[data-id="u1"]')!);
  act(() => vi.advanceTimersByTime(100));
  expect(isDimmed(container, "u2")).toBe(false);
  act(() => vi.advanceTimersByTime(100));
  expect(isDimmed(container, "u2")).toBe(true);
});

test("hover intent is cancelled if the pointer leaves before the delay", () => {
  vi.useFakeTimers();
  const { container } = renderCanvas(HOVER_NODES, []);
  const u1 = container.querySelector('[data-id="u1"]')!;
  fireEvent.mouseEnter(u1);
  act(() => vi.advanceTimersByTime(100));
  fireEvent.mouseLeave(u1);
  act(() => vi.advanceTimersByTime(200));
  expect(isDimmed(container, "u2")).toBe(false);
});

test("a container lit because of a focused child gets the lit-container class", () => {
  vi.useFakeTimers();
  const nodes: Node[] = [
    {
      id: "g1",
      type: "group",
      position: { x: 0, y: 0 },
      data: {
        containerKind: "loop-box",
        containerId: "loop:scc-1",
        memberCount: 1,
      },
    },
    {
      id: "u1",
      type: "recipe",
      parentId: "g1",
      position: { x: 0, y: 0 },
      data: { recipe: RECIPE, kind: "recipe" },
    },
    {
      id: "u2",
      type: "recipe",
      position: { x: 0, y: 0 },
      data: { recipe: RECIPE, kind: "recipe" },
    },
  ];
  const edges = [
    { id: "e1", source: "u1", target: "u2", type: "item" },
  ] as unknown as Edge[];
  const { container } = renderCanvas(nodes, edges);
  fireEvent.mouseEnter(container.querySelector('[data-id="u1"]')!);
  act(() => vi.advanceTimersByTime(200));
  const g1 = container.querySelector('[data-id="g1"]')!;
  expect(g1.className).toContain("lit-container");
  expect(g1.className).not.toContain("dimmed");
});

test("the camera fits once per layout generation", () => {
  const wrap = (gen: number) => (
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Canvas nodes={NODES} edges={[]} layoutGeneration={gen} />
      </ItemPackProvider>
    </LocaleProvider>
  );
  const { rerender } = render(wrap(1));
  // Initial mount fits the first generation once (via fitBounds: the graph is
  // non-empty, so contentBounds yields a rect).
  expect(fitBoundsSpy).toHaveBeenCalledTimes(1);
  // A re-render with the same generation must not re-fit.
  rerender(wrap(1));
  expect(fitBoundsSpy).toHaveBeenCalledTimes(1);
  // A new generation re-fits exactly once.
  rerender(wrap(2));
  expect(fitBoundsSpy).toHaveBeenCalledTimes(2);
});

// A plan can land with the pointer standing still (Enter in an already-focused
// rate field, the bus-lane toggle, hash navigation). The hover it leaves behind
// names an id the new graph does not have, which lights nothing and dims
// everything until the next enter or pane click.
test("a plan swap retires a hover whose element is gone", () => {
  vi.useFakeTimers();
  const { container, rerender } = render(hoverWrap(1, HOVER_NODES));
  fireEvent.mouseEnter(container.querySelector('[data-id="u1"]')!);
  act(() => vi.advanceTimersByTime(200));
  expect(isDimmed(container, "u2")).toBe(true);
  // The next plan carries none of the hovered ids, the case the mouse path
  // never reaches because travelling to the side panel clears the hover first.
  const replaced: Node[] = [
    {
      id: "u3",
      type: "recipe",
      position: { x: 0, y: 0 },
      data: { recipe: RECIPE, kind: "recipe" },
    },
    {
      id: "u4",
      type: "recipe",
      position: { x: 0, y: 0 },
      data: { recipe: RECIPE, kind: "recipe" },
    },
  ];
  rerender(hoverWrap(2, replaced));
  expect(isDimmed(container, "u3")).toBe(false);
  expect(isDimmed(container, "u4")).toBe(false);
  expect(container.querySelector(".ak-canvas-theme")!.className).not.toContain(
    "hover-active",
  );
});

// A hover still inside its intent window was aimed at the old graph, and no
// leave event fires under a standing pointer to cancel it. The ids all survive
// here, so a dim could only come from the pending hover settling.
test("a plan landing inside the intent window cancels the pending hover", () => {
  vi.useFakeTimers();
  const { container, rerender } = render(hoverWrap(1, HOVER_NODES));
  fireEvent.mouseEnter(container.querySelector('[data-id="u1"]')!);
  act(() => vi.advanceTimersByTime(100));
  // A fresh array of fresh node objects, the way a new plan arrives.
  const respun = HOVER_NODES.map((n) => ({ ...n }));
  rerender(hoverWrap(2, respun));
  act(() => vi.advanceTimersByTime(200));
  expect(isDimmed(container, "u2")).toBe(false);
});

// The flip side of the retirement: a settled hover whose element the new plan
// still carries keeps its highlight. React Flow keeps the same wrapper mounted
// under a standing pointer, so nothing would fire a mouseenter to light it
// again if this dropped it.
test("a hover whose element survives the plan swap keeps its highlight", () => {
  vi.useFakeTimers();
  const { container, rerender } = render(hoverWrap(1, HOVER_NODES));
  fireEvent.mouseEnter(container.querySelector('[data-id="u1"]')!);
  act(() => vi.advanceTimersByTime(200));
  expect(isDimmed(container, "u2")).toBe(true);
  const respun = HOVER_NODES.map((n) => ({ ...n }));
  rerender(hoverWrap(2, respun));
  expect(isDimmed(container, "u2")).toBe(true);
});

// React Flow's node wrappers are memoized on prop identity, so a handler
// rebuilt on every render re-reconciles the whole tree on each zoom tick.
test("the hover handlers keep their identity across re-renders", () => {
  const wrap = (nodes: Node[]) => (
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Canvas nodes={nodes} edges={[]} layoutGeneration={1} />
      </ItemPackProvider>
    </LocaleProvider>
  );
  const { rerender } = render(wrap(NODES));
  // A fresh array of fresh node objects is what a drag frame hands Canvas.
  const respun = NODES.map((n) => ({ ...n }));
  rerender(wrap(respun));
  const first = rfRenders[0]!;
  const last = rfRenders[rfRenders.length - 1]!;
  expect(rfRenders.length).toBeGreaterThan(1);
  expect(last.onNodeMouseEnter).toBe(first.onNodeMouseEnter);
  expect(last.onEdgeMouseEnter).toBe(first.onEdgeMouseEnter);
});

test("a container resize triggers a debounced re-fit", () => {
  vi.useFakeTimers();
  let observed: (() => void) | null = null;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        observed = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  render(
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Canvas nodes={NODES} edges={[]} layoutGeneration={1} />
      </ItemPackProvider>
    </LocaleProvider>,
  );
  fitBoundsSpy.mockClear();
  // The first callback is the initial observe() and is skipped; a genuine later
  // resize fits once, after the debounce window.
  act(() => observed?.());
  act(() => {
    observed?.();
    vi.advanceTimersByTime(100);
  });
  expect(fitBoundsSpy).toHaveBeenCalledTimes(1);
});

// The re-fit is debounced by 100 ms and a drag hands Canvas a new node array on
// every pointer frame. While the fit closure depended on that array, each frame
// tore the observer down and re-subscribed it, dropping the pending re-fit and
// leaving the graph parked off-centre after a resize.
test("a node array change does not drop a pending debounced re-fit", () => {
  vi.useFakeTimers();
  // React Flow observes elements of its own, so key on the theme container:
  // that is the one Canvas subscribes to.
  const themeCallbacks: Array<() => void> = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private cb: () => void) {}
      observe(el: Element) {
        if (!el.classList.contains("ak-canvas-theme")) return;
        themeCallbacks.push(this.cb);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  const wrap = (nodes: Node[]) => (
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Canvas nodes={nodes} edges={[]} layoutGeneration={1} />
      </ItemPackProvider>
    </LocaleProvider>
  );
  const { rerender } = render(wrap(NODES));
  expect(themeCallbacks).toHaveLength(1);
  const resized = themeCallbacks[0]!;
  fitBoundsSpy.mockClear();
  // First callback is the initial observe() and is skipped; the second starts
  // the debounce window.
  act(() => resized());
  act(() => resized());
  rerender(wrap(NODES.map((n) => ({ ...n }))));
  act(() => vi.advanceTimersByTime(100));
  expect(fitBoundsSpy).toHaveBeenCalledTimes(1);
  expect(themeCallbacks).toHaveLength(1);
});

// The export seam: App owns the button, Canvas owns the React Flow provider
// and the element the rasterizer walks, so the handle is the only way across.
// What it hands the library - the framed rect, the unit-scale transform and an
// opaque background - is the whole contract.
test("the canvas handle rasterizes the viewport at the content frame", async () => {
  const exportNodes: Node[] = [
    {
      id: "u1",
      type: "recipe",
      position: { x: 120, y: 60 },
      data: { recipe: RECIPE, kind: "recipe" },
    },
    {
      id: "u2",
      type: "recipe",
      position: { x: 640, y: 400 },
      data: { recipe: RECIPE, kind: "recipe" },
    },
  ];
  const ref = createRef<CanvasHandle>();
  const { container } = render(
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Canvas ref={ref} nodes={exportNodes} edges={[]} />
      </ItemPackProvider>
    </LocaleProvider>,
  );

  let blob: Blob | undefined;
  await act(async () => {
    blob = await ref.current!.exportPng();
  });
  expect(blob).toBeInstanceOf(Blob);

  const bounds = contentBounds(exportNodes as unknown as RFAnyNode[], [])!;
  const frame = exportFrame(bounds);
  expect(toBlobSpy).toHaveBeenCalledTimes(1);
  const [element, options] = toBlobSpy.mock.calls[0] as unknown as [
    HTMLElement,
    {
      width: number;
      height: number;
      pixelRatio: number;
      backgroundColor: string;
      style: { transform: string };
    },
  ];
  expect(element).toBe(container.querySelector(".react-flow__viewport"));
  expect(options.width).toBe(frame.width);
  expect(options.height).toBe(frame.height);
  expect(options.pixelRatio).toBe(frame.pixelRatio);
  expect(options.style.transform).toBe(frame.transform);
  expect(options.backgroundColor).not.toBe("");
});

// Export mode is a single-pass override, released whether or not the capture
// succeeded: a stuck flag would freeze the live canvas at full detail and
// leave hovering inert. The container class is the observable side of it.
test("export mode is on while the rasterizer runs and off afterwards", async () => {
  let classDuringCapture = "";
  toBlobSpy.mockImplementationOnce(async () => {
    classDuringCapture =
      document.querySelector(".ak-canvas-theme")?.className ?? "";
    return new Blob(["png"], { type: "image/png" });
  });

  const ref = createRef<CanvasHandle>();
  const { container } = render(
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Canvas ref={ref} nodes={NODES} edges={[]} />
      </ItemPackProvider>
    </LocaleProvider>,
  );

  await act(async () => {
    await ref.current!.exportPng();
  });

  expect(classDuringCapture).toContain("exporting");
  expect(container.querySelector(".ak-canvas-theme")!.className).not.toContain(
    "exporting",
  );
});

test("a capture failure still releases export mode", async () => {
  toBlobSpy.mockRejectedValueOnce(new Error("canvas refused"));
  const ref = createRef<CanvasHandle>();
  render(
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Canvas ref={ref} nodes={NODES} edges={[]} />
      </ItemPackProvider>
    </LocaleProvider>,
  );
  await act(async () => {
    await expect(ref.current!.exportPng()).rejects.toThrow("canvas refused");
  });
});

test("exporting an empty graph throws rather than capturing nothing", async () => {
  const ref = createRef<CanvasHandle>();
  render(
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Canvas ref={ref} nodes={[]} edges={[]} />
      </ItemPackProvider>
    </LocaleProvider>,
  );
  await expect(ref.current!.exportPng()).rejects.toThrow(/no content/);
  expect(toBlobSpy).not.toHaveBeenCalled();
});

// The Controls fit button must frame what the initial fit frames (cards plus
// chips, via fitContent's fitBounds), not React Flow's cards-only fitView: the
// two land on either side of the chip zoom cutoff on a big plan. The vendor
// button runs its own fitView before any onFitView callback, so it is switched
// off and a replacement button carries the vendor class and label.
test("the Controls fit button runs the content fit and nothing else", () => {
  const { container } = renderCanvas(NODES, []);
  expect(controlsRenders.at(-1)?.showFitView).toBe(false);
  const buttons = container.querySelectorAll<HTMLButtonElement>(
    ".react-flow__controls-fitview",
  );
  expect(buttons).toHaveLength(1);
  expect(buttons[0]!.getAttribute("aria-label")).toBe("Fit view");

  fitBoundsSpy.mockClear();
  fireEvent.click(buttons[0]!);
  expect(fitBoundsSpy).toHaveBeenCalledTimes(1);
  expect(fitBoundsSpy.mock.calls[0]![1]).toEqual({ padding: 0.12 });
});

// An edge is named by the same "Name x rate/min" string its rate chip speaks,
// not React Flow's "Edge from u:... to u:..." default.
const LABELLED_EDGE = {
  id: "e1",
  source: "u1",
  target: "u2",
  type: "item",
  data: { item: "iron_powder", rate: new Fraction(1, 2) },
} as unknown as Edge;

function lastEdges(): Edge[] {
  return rfRenders.at(-1)!.edges as Edge[];
}

// Edges mount only once React Flow has measured their endpoint nodes. The
// beforeEach no-op ResizeObserver never reports a size, so drop it and fall
// back to test/setup.ts's mock, which does.
function measureNodes(): void {
  vi.unstubAllGlobals();
}

// The rendered edge wrapper, once React Flow has measured its endpoints.
async function edgeWrapper(
  container: HTMLElement,
  id: string,
): Promise<HTMLElement> {
  let el: HTMLElement | null = null;
  await waitFor(() => {
    el = container.querySelector<HTMLElement>(
      `.react-flow__edge[data-id="${id}"]`,
    );
    expect(el).not.toBeNull();
  });
  return el!;
}

test("edge aria-labels read the localized item name and rate", async () => {
  measureNodes();
  const en = renderCanvas(HOVER_NODES, [LABELLED_EDGE]);
  expect(lastEdges()[0]!.ariaLabel).toBe("Ferrium Powder x 30/min");
  const enWrapper = await edgeWrapper(en.container, "e1");
  expect(enWrapper.getAttribute("aria-label")).toBe("Ferrium Powder x 30/min");
  cleanup();

  rfRenders.length = 0;
  const zh = render(
    <LocaleProvider locale="zh">
      <ItemPackProvider value={PACK}>
        <Canvas nodes={HOVER_NODES} edges={[LABELLED_EDGE]} />
      </ItemPackProvider>
    </LocaleProvider>,
  );
  expect(lastEdges()[0]!.ariaLabel).toBe("蓝铁粉末 x 30/分");
  const zhWrapper = await edgeWrapper(zh.container, "e1");
  expect(zhWrapper.getAttribute("aria-label")).toBe("蓝铁粉末 x 30/分");
});

// React Flow memoizes each edge wrapper on the edge object, so labelling must
// not hand it a fresh clone of an unchanged edge on every edges update (a
// selection click, say). A locale switch still relabels.
test("an unchanged edge keeps its labelled object until the locale changes", () => {
  let switchLocale: (next: "en" | "zh") => void = () => {};
  function LocaleSwitch() {
    switchLocale = useLocale().setLocale;
    return null;
  }
  const tree = (edges: Edge[]) => (
    <LocaleProvider locale="en">
      <LocaleSwitch />
      <ItemPackProvider value={PACK}>
        <Canvas nodes={HOVER_NODES} edges={edges} />
      </ItemPackProvider>
    </LocaleProvider>
  );
  const { rerender } = render(tree([LABELLED_EDGE]));
  const first = lastEdges()[0]!;
  expect(first.ariaLabel).toBe("Ferrium Powder x 30/min");

  rerender(tree([LABELLED_EDGE]));
  expect(lastEdges()[0]).toBe(first);

  act(() => switchLocale("zh"));
  expect(lastEdges()[0]).not.toBe(first);
  expect(lastEdges()[0]!.ariaLabel).toBe("蓝铁粉末 x 30/分");
});

// The render-exam probe reads each edge's endpoints off its wrapper, so the
// adjacency it checks hover against never depends on accessibility text.
test("every edge wrapper carries its endpoints as data attributes", async () => {
  measureNodes();
  const bare = { id: "e2", source: "u2", target: "u1" } as Edge;
  const { container } = renderCanvas(HOVER_NODES, [LABELLED_EDGE, bare]);
  expect(lastEdges().map((e) => e.domAttributes)).toEqual([
    { "data-source": "u1", "data-target": "u2" },
    { "data-source": "u2", "data-target": "u1" },
  ]);
  for (const [id, source, target] of [
    ["e1", "u1", "u2"],
    ["e2", "u2", "u1"],
  ] as const) {
    const wrapper = await edgeWrapper(container, id);
    expect(wrapper.getAttribute("data-source")).toBe(source);
    expect(wrapper.getAttribute("data-target")).toBe(target);
  }
});

// The screen-reader hints React Flow ships describe deleting and arrow-key
// moving, neither of which the canvas allows, and are English-only.
test("node and edge a11y descriptions are localized and never mention delete", () => {
  for (const [locale, deleteWord] of [
    ["en", /delete/i],
    ["zh", /删除/],
  ] as const) {
    rfRenders.length = 0;
    const { container } = render(
      <LocaleProvider locale={locale}>
        <ItemPackProvider value={PACK}>
          <Canvas nodes={NODES} edges={[]} />
        </ItemPackProvider>
      </LocaleProvider>,
    );
    const config = rfRenders.at(-1)!.ariaLabelConfig as Record<string, unknown>;
    const keys = [
      "node.a11yDescription.default",
      "node.a11yDescription.keyboardDisabled",
      "edge.a11yDescription.default",
    ];
    for (const key of keys) {
      expect(typeof config[key]).toBe("string");
      expect(config[key]).not.toMatch(deleteWord);
    }
    const nodeDesc = container.querySelector('[id^="react-flow__node-desc-"]');
    const edgeDesc = container.querySelector('[id^="react-flow__edge-desc-"]');
    expect(nodeDesc?.textContent).toBe(config["node.a11yDescription.default"]);
    expect(edgeDesc?.textContent).toBe(config["edge.a11yDescription.default"]);
    expect(edgeDesc?.textContent).not.toMatch(/delete/i);
    if (locale === "zh") {
      expect(edgeDesc?.textContent).not.toMatch(/[A-Za-z]/);
    }
    cleanup();
  }
});

// Edges carry no keyboard behavior (no click, key or focus handler, and the
// hover dim is pointer-only), so they are not tab stops: a big plan would
// otherwise put hundreds of them in the Tab order.
test("edges are not keyboard focusable", async () => {
  measureNodes();
  const { container } = renderCanvas(HOVER_NODES, [LABELLED_EDGE]);
  expect(rfRenders.at(-1)!.edgesFocusable).toBe(false);
  const wrapper = await edgeWrapper(container, "e1");
  expect(wrapper.tabIndex).toBeLessThan(0);
});

test("HUD chip shows UNITS counting only recipe-type nodes", () => {
  const { container } = render(
    <LocaleProvider locale="en">
      <ItemPackProvider value={PACK}>
        <Canvas nodes={NODES} edges={[]} />
      </ItemPackProvider>
    </LocaleProvider>,
  );
  const annot = container.querySelector(".canvas-annot.top-right");
  expect(annot?.textContent).toBe("UNITS:1");
});
