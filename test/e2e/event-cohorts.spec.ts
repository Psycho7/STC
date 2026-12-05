import { test, expect, type ConsoleMessage, type Page } from "@playwright/test";
import { bootExamPage, waitForCanvasReady } from "./viewport";
import { planHash } from "./plan-hash";

test.use({ viewport: { width: 1600, height: 1000 } });

// The event-cohort story on a pack that carries no cohort: the v1.5 rows left
// the shipped pack with the vendor, and the cohort machinery stays for the
// next event. A browser that stored a v1.5 override while that cohort was in
// the pack sees no Events row, no settings indicator and no cohort banner, and
// no activity_ recipe can come back. A share link that still names a v1.5 item
// degrades exactly as a link naming any unknown item does: the damaged-link
// splash, with no console error.
//
// Runs against the built preview like every spec in this suite, so the boot
// path exercised is the production one: seeded localStorage, init-script-free
// app code, real solver. The cohort rows themselves are covered by the vitest
// suites on a synthetic cohort pack.

type ConsoleLog = { errors: string[] };

function attachConsoleListener(page: Page): ConsoleLog {
  const errors: string[] = [];
  page.on("console", (msg: ConsoleMessage) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
  return { errors };
}

// Default locale is zh; UI strings come from src/data/i18n.ts. Hardcoded the
// same way inputs-panel.spec.ts pins its copy: loadI18n cannot be imported
// from a spec because it runtime-imports @aef/data, a vite alias that does
// not resolve from the plain-node side Playwright runs specs in.
const TEXT = {
  openSettings: "打开设置",
  corrupt: "此分享链接已损坏，或来自更新版本的规划器。",
  reset: "从新方案开始",
} as const;

// A v1.5 item the shipped pack no longer carries, and an id no pack ever
// carried: the reference path the retired id must match.
const RETIRED = "activity_xiranite_lung";
const UNKNOWN = "no_such_item";

// The coupon target is the shipped plan that used to reach event content
// without being event content: with v1.5 on, the LP bought coupons through the
// event chain, so it is the plan where a leftover row would show.
const COUPON_TARGETS = [
  { itemId: "jinlong_coupon", ratePerSec: { num: "1", denom: "1" } },
];

async function recipeIdsOnCanvas(page: Page): Promise<string[]> {
  return page
    .locator("[data-recipe-id]")
    .evaluateAll((els) =>
      els
        .map((el) => el.getAttribute("data-recipe-id"))
        .filter((id): id is string => id !== null),
    );
}

test("a stored v1.5 override brings back no event row, indicator or recipe", async ({
  page,
}) => {
  const log = attachConsoleListener(page);
  const hash = await planHash({ targets: COUPON_TARGETS });

  await bootExamPage(page, {
    url: `/#${hash}`,
    readiness: "nodes",
    settle: "none",
    eventOverrides: { "v1.5": true },
  });
  await waitForCanvasReady(page);

  const drawn = await recipeIdsOnCanvas(page);
  expect(drawn.length).toBeGreaterThan(0);
  expect(drawn.filter((id) => id.includes("activity_"))).toEqual([]);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByTestId("settings-indicator")).toHaveCount(0);

  await page.getByRole("button", { name: TEXT.openSettings }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("switch")).toHaveCount(0);
  await expect(dialog.locator(".settings-cohort")).toHaveCount(0);
  await expect(dialog).not.toContainText("v1.5");

  expect(
    log.errors,
    `unexpected console errors:\n${log.errors.join("\n")}`,
  ).toEqual([]);
});

for (const itemId of [RETIRED, UNKNOWN]) {
  test(`a share link naming ${itemId} lands on the damaged-link splash`, async ({
    page,
  }) => {
    const log = attachConsoleListener(page);
    const hash = await planHash({
      targets: [{ itemId, ratePerSec: { num: "1", denom: "2" } }],
    });
    // readiness "none": the link never loads, so no canvas node appears.
    await bootExamPage(page, {
      url: `/#${hash}`,
      readiness: "none",
      settle: "none",
    });

    const alert = page.getByRole("alert");
    await expect(alert).toBeVisible();
    await expect(alert).toContainText(TEXT.corrupt);
    await expect(alert).toContainText(
      `Target references unknown item ${itemId}.`,
    );
    await expect(page.getByRole("button", { name: TEXT.reset })).toBeVisible();
    await expect(page.getByTestId("target-row")).toHaveCount(0);

    expect(
      log.errors,
      `unexpected console errors:\n${log.errors.join("\n")}`,
    ).toEqual([]);
  });
}
