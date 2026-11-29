// The canvas captions are decorative chrome and must lose to graph content: a
// card panned under a caption paints over it, while empty canvas still shows
// the caption. Which element paints on top is a stacking-context outcome that
// only a real browser computes, so this reads the browser's own hit-test stack,
// which follows paint order.
import { test, expect, type Page } from "@playwright/test";

import { bootExamPage, waitForStableViewport } from "./viewport";
import { SCENARIOS, scenarioHash } from "./scenarios";

test.use({ viewport: { width: 1920, height: 1080 } });

const ZOOM = 0.75;
// Graph-unit offset of the card point parked under the caption's centre: far
// enough into the header that the caption's right half lies over the card.
const CARD_INSET = { x: 40, y: 10 };
const SAMPLES = 8;

type Sample = {
  x: number;
  // The sample box, for the pixel check: one SAMPLES-th of the caption wide.
  box: { x: number; y: number; width: number; height: number };
  // Any card at the point, above or below the caption: the same isCard
  // predicate the "card" verdict applies to what paints above it.
  overCard: boolean;
  // What paints at the point: a card above the caption, the caption with
  // nothing opaque above it, or the caption hidden by something else.
  seen: "card" | "caption" | "covered" | "missing";
};

// Pan so a recipe card's header sits under the top-left caption.
async function parkCardUnderCaption(page: Page): Promise<void> {
  await page.evaluate(
    ({ zoom, inset }) => {
      const caption = document.querySelector(".canvas-annot.top-left")!;
      const node = document.querySelector<HTMLElement>(
        ".react-flow__node-recipe",
      )!;
      const pos = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(
        node.style.transform,
      )!;
      const flow = document
        .querySelector(".react-flow")!
        .getBoundingClientRect();
      const c = caption.getBoundingClientRect();
      const sx = c.left + c.width / 2 - flow.left;
      const sy = c.top + c.height / 2 - flow.top;
      window.__stcExam!.setViewport({
        x: sx - (Number(pos[1]) + inset.x) * zoom,
        y: sy - (Number(pos[2]) + inset.y) * zoom,
        zoom,
      });
    },
    { zoom: ZOOM, inset: CARD_INSET },
  );
  await waitForStableViewport(page);
}

// Read the hit-test stack at points along the caption's midline. The caption
// is pointer-events:none, which drops it from the stack, so that is lifted for
// the read only. Over empty canvas React Flow's transparent pane sits above
// the caption in the stack without hiding it, so a caption only counts as
// covered when something above it paints a background or is a card. The stack
// misses pointer-events:none elements and paint other than a background colour,
// so the "caption" verdict is backed by pixels (captionPaints).
async function sampleCaption(page: Page): Promise<Sample[]> {
  return page.evaluate((samples) => {
    const caption = document.querySelector<HTMLElement>(
      ".canvas-annot.top-left",
    )!;
    const c = caption.getBoundingClientRect();
    const isCard = (el: Element): boolean =>
      el.closest(".react-flow__node") !== null;
    const paints = (el: Element): boolean => {
      const bg = getComputedStyle(el).backgroundColor;
      return bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent";
    };

    caption.style.pointerEvents = "auto";
    const out: Sample[] = [];
    const step = c.width / samples;
    for (let i = 0; i < samples; i++) {
      const x = c.left + (i + 0.5) * step;
      const y = c.top + c.height / 2;
      const box = {
        x: c.left + i * step,
        y: c.top,
        width: step,
        height: c.height,
      };
      const stack = document.elementsFromPoint(x, y);
      const overCard = stack.some(isCard);
      const at = stack.indexOf(caption);
      const above = at < 0 ? stack : stack.slice(0, at);
      let seen: Sample["seen"];
      if (above.some(isCard)) {
        seen = "card";
      } else if (at < 0) {
        seen = "missing";
      } else if (above.some(paints)) {
        seen = "covered";
      } else {
        seen = "caption";
      }
      out.push({ x: Math.round(x), box, overCard, seen });
    }
    caption.style.pointerEvents = "";
    return out;
  }, SAMPLES);
}

// Whether the caption changes the pixels of a box: a screenshot of the box with
// the caption shown differs from one with it hidden.
async function captionPaints(page: Page, box: Sample["box"]): Promise<boolean> {
  const setCaption = (visibility: string) =>
    page.evaluate((v) => {
      document.querySelector<HTMLElement>(
        ".canvas-annot.top-left",
      )!.style.visibility = v;
    }, visibility);
  const shown = await page.screenshot({ clip: box, animations: "disabled" });
  await setCaption("hidden");
  const hidden = await page.screenshot({ clip: box, animations: "disabled" });
  await setCaption("");
  return !shown.equals(hidden);
}

test("a card under the top-left caption paints over it", async ({ page }) => {
  const scenario = SCENARIOS.find((s) => s.id === "gas-web")!;
  await bootExamPage(page, {
    url: `/#${await scenarioHash(scenario)}`,
    readiness: "nodes",
    settle: "both",
  });

  await parkCardUnderCaption(page);
  const samples = await sampleCaption(page);
  const detail = JSON.stringify(samples);

  const overCard = samples.filter((s) => s.overCard);
  const overCanvas = samples.filter((s) => !s.overCard);
  // The park must actually split the caption, or the spec proves nothing.
  expect(overCard.length, detail).toBeGreaterThan(0);
  expect(overCanvas.length, detail).toBeGreaterThan(0);

  for (const s of overCard) {
    expect(s.seen, detail).toBe("card");
  }
  for (const s of overCanvas) {
    expect(s.seen, detail).toBe("caption");
    expect(await captionPaints(page, s.box), `x=${s.x} ${detail}`).toBe(true);
  }
});
