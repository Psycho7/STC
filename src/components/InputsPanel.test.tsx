// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { useState } from "react";
import Fraction from "fraction.js";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { InputsPanel, displayedInputCount } from "./InputsPanel";
import { makePack } from "../solver/closed-form-fixtures";
import type { CatalystAccount } from "../solver/catalyst";
import { LocaleProvider, useLocale } from "../data/i18n-context";
import { loadI18n } from "../data/i18n";
import { pack as realPack } from "../data/load";
import {
  EVENT_COHORT,
  EVENT_LUNG,
  withEventCohort,
} from "../data/event-cohort.testkit";
import {
  unavailableEventItems,
  unavailableItems,
  type AvailabilitySettings,
} from "../data/availability";
import type { ItemOverride } from "../data/plan";
import {
  controlledOwner,
  pickerTile,
  rateInputs,
  type ControlledOwner,
} from "./panel.testkit";

afterEach(cleanup);
afterEach(() => vi.useRealTimers());

const PACK = makePack([], [{ id: "widget" }]);

const PACK3 = makePack(
  [],
  [{ id: "widget" }, { id: "gadget" }, { id: "sprocket" }],
);

// The two transmuter catalysts: liquid_xiranite is not a raw item and only
// ever reaches the panel through the catalyst draw, gas_xiranite is raw and
// can carry a balanced draw as well. widget is in the pack but no recipe
// cycles it, so it is outside the catalyst set.
const CATALYST_PACK = makePack(
  [
    {
      id: "transmute",
      time: 1,
      in: {},
      out: { widget: 1 },
      catalyst: [
        { item: "gas_xiranite", qty: 1 },
        { item: "liquid_xiranite", qty: 1 },
      ],
    },
  ],
  [
    { id: "liquid_xiranite" },
    { id: "gas_xiranite", raw: true },
    { id: "widget" },
  ],
);

// One account entry, in items per SECOND like the solver's: 1/10 per second is
// the 6 per minute one machine cycles.
function account(
  itemId: string,
  parts: {
    need: string;
    fromCatalyst?: string;
    fromGeneral?: string;
    unmet?: string;
  },
): CatalystAccount {
  return new Map([
    [
      itemId,
      {
        need: new Fraction(parts.need),
        fromCatalyst: new Fraction(parts.fromCatalyst ?? 0),
        fromGeneral: new Fraction(parts.fromGeneral ?? 0),
        unmet: new Fraction(parts.unmet ?? 0),
      },
    ],
  ]);
}

// Rows carry the item on data-item-id and the pool on data-role, so a split
// item's two rows are told apart by role, never by DOM order.
function rowFor(itemId: string, role?: "catalyst"): HTMLElement {
  const found = screen
    .getAllByTestId("input-row")
    .find(
      (r) =>
        r.getAttribute("data-item-id") === itemId &&
        (r.getAttribute("data-role") ?? undefined) === role,
    );
  if (found === undefined) throw new Error(`no ${role ?? "general"} row`);
  return found;
}

function toggleIn(row: HTMLElement): HTMLInputElement | null {
  return row.querySelector('[data-testid="input-catalyst-toggle"]');
}

function rateText(row: HTMLElement): string | undefined {
  return (
    row.querySelector('[data-testid="input-realized-rate"]')?.textContent ??
    undefined
  );
}
// The supply counters must count the rows the panel actually renders: with no
// overrides, the assumed-raw auto-rows are on screen, so a count of 0 lies.
test("supply head count includes assumed-raw auto rows, not just overrides", () => {
  const { container } = render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[]}
        onChange={() => {}}
        pack={PACK3}
        assumedRawItemIds={["widget", "gadget"]}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>,
  );
  const v = container.querySelector(".side-section-head .count .v");
  expect(v?.textContent).toBe("2");
});

test("displayedInputCount counts overrides plus non-overridden auto rows", () => {
  expect(displayedInputCount([], ["a", "b", "c"])).toBe(3);
  // "a" is overridden, so it counts once (as an override), and b + c stay as
  // auto rows: 1 override + 2 auto = 3.
  expect(displayedInputCount([{ itemId: "a" }], ["a", "b", "c"])).toBe(3);
  // A non-raw override adds to the three auto rows: 1 + 3 = 4.
  expect(displayedInputCount([{ itemId: "z" }], ["a", "b", "c"])).toBe(4);
  expect(displayedInputCount([], [])).toBe(0);
});

// D5: an override on one item must not hide the assumed-raw auto-rows for the
// items that still have no explicit override.
test("assumed-raw items without an override stay visible alongside an override", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[{ itemId: "widget" }]}
        onChange={() => {}}
        pack={PACK3}
        assumedRawItemIds={["widget", "gadget", "sprocket"]}
        supplyRateByItem={
          new Map([
            ["gadget", { num: "1", denom: "1" }],
            ["sprocket", { num: "2", denom: "1" }],
          ])
        }
      />
    </LocaleProvider>,
  );
  const autoRows = screen.getAllByTestId("input-auto-row");
  // widget is the override; gadget + sprocket remain auto-rows with demand.
  expect(autoRows.map((r) => r.getAttribute("data-item-id"))).toEqual([
    "gadget",
    "sprocket",
  ]);
  expect(screen.getAllByTestId("input-row").length).toBe(1);
  // Counter reflects the union (1 override + 2 auto = 3).
  const { container } = render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[{ itemId: "widget" }]}
        onChange={() => {}}
        pack={PACK3}
        assumedRawItemIds={["widget", "gadget", "sprocket"]}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>,
  );
  expect(
    container.querySelector(".side-section-head .count .v")?.textContent,
  ).toBe("3");
});

// Each head is gated on its own rows. With the only drawn item capped there
// is no auto-row left, so an "Assumed unlimited · 0 rows" head would announce
// a body that is not there.
test("the Assumed head is absent when every drawn item is overridden", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[
          { itemId: "widget", ratePerSec: { num: "1", denom: "1" } },
        ]}
        onChange={() => {}}
        pack={PACK}
        assumedRawItemIds={["widget"]}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>,
  );
  expect(screen.queryAllByTestId("input-auto-row").length).toBe(0);
  expect(screen.queryByTestId("inputs-block-assumed")).toBeNull();
  expect(screen.getByTestId("inputs-block-supplies")).not.toBeNull();
});

// The mirror case: auto-rows with no override declared.
test("the Supplies head is absent when nothing is overridden", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[]}
        onChange={() => {}}
        pack={PACK}
        assumedRawItemIds={["widget"]}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>,
  );
  expect(screen.queryByTestId("inputs-block-supplies")).toBeNull();
  expect(screen.getByTestId("inputs-block-assumed")).not.toBeNull();
});

// 40/27 per sec * 60 = 800/9 = 88.888.../min. The realized-demand readout now
// shares the canvas chip's decimal formatter, so it shows "88.9" -- never a
// vulgar fraction next to decimals, never the raw 88.8888888888889 float.
test("realized input demand renders as the shared decimal, not a fraction", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[]}
        onChange={() => {}}
        pack={PACK}
        assumedRawItemIds={["widget"]}
        supplyRateByItem={new Map([["widget", { num: "40", denom: "27" }]])}
      />
    </LocaleProvider>,
  );

  const readout = screen.getByTestId("input-realized-rate");
  expect(readout.textContent).toContain("88.9");
  expect(readout.textContent).not.toMatch(/\d\.\d{3,}/);
});

// The override-row readout is a separate JSX path from the auto-row above, so
// cover both override flavors.
test("realized demand on an uncapped override row renders as the shared decimal", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[{ itemId: "widget" }]}
        onChange={() => {}}
        pack={PACK}
        supplyRateByItem={new Map([["widget", { num: "40", denom: "27" }]])}
      />
    </LocaleProvider>,
  );

  const readout = screen.getByTestId("input-realized-rate");
  expect(readout.textContent).toContain("88.9");
  expect(readout.textContent).not.toMatch(/\d\.\d{3,}/);
});

// Typing a cap does not commit until blur.
test("typing a cap does not commit; blur commits it", () => {
  const owner = controlledOwner<ItemOverride[]>([{ itemId: "widget" }]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={PACK}
        />
      </LocaleProvider>
    )),
  );
  const input = rateInputs()[0]!;
  fireEvent.change(input, { target: { value: "120" } });
  expect(owner.emissions.length).toBe(0);
  fireEvent.blur(input);
  // 120/min = 2/1 per sec.
  expect(owner.latest).toEqual([
    { itemId: "widget", ratePerSec: { num: "2", denom: "1" } },
  ]);
});

// An input's 0 is a real zero cap ("import none of this"), unlike a target's.
test("an input row accepts 0 as a zero cap", () => {
  const owner = controlledOwner<ItemOverride[]>([{ itemId: "widget" }]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={PACK}
        />
      </LocaleProvider>
    )),
  );
  const input = rateInputs()[0]!;
  fireEvent.change(input, { target: { value: "0" } });
  fireEvent.blur(input);
  expect(owner.latest).toEqual([
    { itemId: "widget", ratePerSec: { num: "0", denom: "1" } },
  ]);
  expect(screen.queryByTestId("rate-invalid")).toBeNull();
});

test("an input row commits padded text as the trimmed cap", () => {
  const owner = controlledOwner<ItemOverride[]>([{ itemId: "widget" }]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={PACK}
        />
      </LocaleProvider>
    )),
  );
  const input = rateInputs()[0]!;
  fireEvent.change(input, { target: { value: " 45 " } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(owner.latest).toEqual([
    { itemId: "widget", ratePerSec: { num: "3", denom: "4" } },
  ]);
});

test("an input row shows distinct messages for non-numeric and negative text", () => {
  const owner = controlledOwner<ItemOverride[]>([{ itemId: "widget" }]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={PACK}
        />
      </LocaleProvider>
    )),
  );
  const input = rateInputs()[0]!;
  fireEvent.change(input, { target: { value: "abc" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByTestId("rate-invalid").textContent).toBe(
    "Enter a number, e.g. 30 or 1/3",
  );
  fireEvent.change(input, { target: { value: "-5" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByTestId("rate-invalid").textContent).toBe(
    "A rate cannot be negative",
  );
  expect(owner.emissions.length).toBe(0);
});

// Blur with an empty cap uncaps the override (empty means Unlimited here).
// This row's item is outside the assumed set, so it has no Assumed row to fall
// back to and the field-less override survives; the case below, where the item
// IS assumed, is the one that demotes.
test("blurring an emptied cap outside the assumed set keeps the override", () => {
  const owner = controlledOwner<ItemOverride[]>([
    { itemId: "gas_xiranite", ratePerSec: { num: "2", denom: "1" } },
  ]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={CATALYST_PACK}
        />
      </LocaleProvider>
    )),
  );
  const input = rateInputs()[0]!;
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.blur(input);
  expect(owner.latest).toEqual([{ itemId: "gas_xiranite" }]);
});

// Removing a row with an uncommitted cap edit must never commit that edit.
test("removing a row with an uncommitted edit does not commit it", () => {
  vi.useFakeTimers();
  const owner = controlledOwner<ItemOverride[]>([
    { itemId: "widget", ratePerSec: { num: "1", denom: "1" } },
    { itemId: "gadget", ratePerSec: { num: "2", denom: "1" } },
    { itemId: "sprocket", ratePerSec: { num: "3", denom: "1" } },
  ]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={PACK3}
        />
      </LocaleProvider>
    )),
  );
  // Type into row 0 (widget) but never blur; then remove it.
  fireEvent.change(rateInputs()[0]!, { target: { value: "999" } });
  fireEvent.click(screen.getAllByTestId("remove-input")[0]!);
  expect(owner.latest.map((o) => o.itemId)).toEqual(["gadget", "sprocket"]);
  expect(owner.emissions.length).toBe(1);
});

// A promoted row that is later removed comes back as an Assumed row with no
// rate field at all: there is no typed text left anywhere to resurrect.
test("a removed override returns to Assumed with no rate field", () => {
  const ui = (overrides: ItemOverride[]) => (
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={overrides}
        onChange={() => {}}
        pack={PACK}
        assumedRawItemIds={["widget"]}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>
  );
  const { rerender } = render(
    ui([{ itemId: "widget", ratePerSec: { num: "5", denom: "3" } }]),
  );
  expect(rateInputs()[0]!.value).toBe("100");
  rerender(ui([]));
  const reborn = screen.getByTestId("input-auto-row");
  expect(reborn.querySelector("input[type=text]")).toBeNull();
  expect(
    screen.getByTestId("inputs-section").querySelectorAll("input[type=text]")
      .length,
  ).toBe(0);
});

// The Assumed block is read-only in the "no rate field" sense only: the pool
// checkbox is the one live control it keeps, alongside the promotion button.
test("an Assumed row renders no rate field but keeps its catalyst toggle", () => {
  const onChange = vi.fn();
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[]}
        onChange={onChange}
        pack={CATALYST_PACK}
        assumedRawItemIds={["gas_xiranite"]}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>,
  );
  const assumedBody = screen.getByTestId("inputs-assumed-body");
  const row = screen.getByTestId("input-auto-row");
  expect(assumedBody.contains(row)).toBe(true);
  expect(row.querySelector("input[type=text]")).toBeNull();
  expect(toggleIn(row)).not.toBeNull();
  expect(
    row
      .querySelector('[data-testid="input-set-cap"]')
      ?.getAttribute("aria-label"),
  ).toBe(`Set cap for ${loadI18n("en").displayName("gas_xiranite")}`);
  expect(onChange).not.toHaveBeenCalled();
});

// Promotion is the button, and the field it opens is empty and focused: the
// point of the redesign is that nothing is capped until the user types.
function promotedField(): HTMLInputElement {
  return screen.getByTestId("input-pending-cap") as HTMLInputElement;
}

// The click is a UI gesture only. It opens the field on the row where it
// stands and leaves the plan alone, so the item keeps the assumed-unlimited
// supply its block advertises until a rate lands.
test("set cap opens an empty focused rate field and commits nothing", () => {
  const owner = controlledOwner<ItemOverride[]>([]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={PACK}
          assumedRawItemIds={["widget"]}
          supplyRateByItem={new Map()}
        />
      </LocaleProvider>
    )),
  );
  fireEvent.click(screen.getByTestId("input-set-cap"));
  expect(owner.emissions).toEqual([]);
  expect(owner.latest).toEqual([]);
  const row = screen.getByTestId("input-auto-row");
  expect(screen.getByTestId("inputs-assumed-body").contains(row)).toBe(true);
  expect(screen.queryAllByTestId("input-row").length).toBe(0);
  const field = promotedField();
  expect(field.value).toBe("");
  expect(document.activeElement).toBe(field);
  // The button is gone while its own field is open.
  expect(row.querySelector('[data-testid="input-set-cap"]')).toBeNull();
});

// The committed rate is the one thing that reaches the plan, and it arrives
// as a capped override in a single emission: one commit, one solve.
test("committing a rate on a promoted row appends exactly one capped override", () => {
  const owner = controlledOwner<ItemOverride[]>([]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={PACK}
          assumedRawItemIds={["widget"]}
          supplyRateByItem={new Map()}
        />
      </LocaleProvider>
    )),
  );
  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.change(promotedField(), { target: { value: "60" } });
  fireEvent.keyDown(promotedField(), { key: "Enter" });
  expect(owner.emissions.length).toBe(1);
  expect(owner.latest).toEqual([
    { itemId: "widget", ratePerSec: { num: "1", denom: "1" } },
  ]);
  // Only now does the row move to Supplies, carrying the committed text.
  expect(screen.queryByTestId("input-pending-cap")).toBeNull();
  expect(screen.queryByTestId("input-auto-row")).toBeNull();
  const promoted = screen.getByTestId("input-row");
  expect(screen.getByTestId("inputs-supplies-body").contains(promoted)).toBe(
    true,
  );
  expect(rateInputs()[0]!.value).toBe("60");
});

// Both ways out of a promotion that never got a number: an empty commit and
// Escape. Either one drops the field and leaves the plan untouched.
test("a promotion abandoned without a rate leaves the overrides alone", () => {
  const owner = controlledOwner<ItemOverride[]>([]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={PACK}
          assumedRawItemIds={["widget"]}
          supplyRateByItem={new Map()}
        />
      </LocaleProvider>
    )),
  );
  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.blur(promotedField());
  expect(owner.emissions).toEqual([]);
  expect(owner.latest).toEqual([]);
  expect(screen.queryByTestId("input-pending-cap")).toBeNull();

  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.change(promotedField(), { target: { value: "60" } });
  fireEvent.keyDown(promotedField(), { key: "Escape" });
  expect(owner.emissions).toEqual([]);
  expect(owner.latest).toEqual([]);
  expect(screen.queryByTestId("input-pending-cap")).toBeNull();
  expect(screen.getByTestId("input-set-cap")).not.toBeNull();
});

// The promotion fixture the pending-cap cases below share: one drawn item, no
// overrides, and a real owner that applies the updater so a commit comes back
// as a prop.
function renderAssumedWidget(owner: ControlledOwner<ItemOverride[]>) {
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={PACK}
          assumedRawItemIds={["widget"]}
          supplyRateByItem={new Map()}
        />
      </LocaleProvider>
    )),
  );
}

// Zero is a rate like any other, and a meaningful one: "import none of this".
// It must not take the empty-text cancel path.
test("committing a zero cap promotes the row with a zero-rate override", () => {
  const owner = controlledOwner<ItemOverride[]>([]);
  renderAssumedWidget(owner);
  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.change(promotedField(), { target: { value: "0" } });
  fireEvent.keyDown(promotedField(), { key: "Enter" });
  expect(owner.emissions.length).toBe(1);
  expect(owner.latest).toEqual([
    { itemId: "widget", ratePerSec: { num: "0", denom: "1" } },
  ]);
  expect(screen.queryByTestId("input-auto-row")).toBeNull();
  expect(rateInputs()[0]!.value).toBe("0");
});

// The promoted row shows the text that was typed. Deriving the field from the
// committed rational instead would print 1/3 per minute as 0.3333333333333333
// and the next blur would commit that rounded value.
test("a fraction cap survives promotion as the text that was typed", () => {
  const owner = controlledOwner<ItemOverride[]>([]);
  renderAssumedWidget(owner);
  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.change(promotedField(), { target: { value: "1/3" } });
  fireEvent.keyDown(promotedField(), { key: "Enter" });
  expect(owner.emissions.length).toBe(1);
  // 1/3 per minute is 1/180 per second, exactly.
  expect(owner.latest).toEqual([
    { itemId: "widget", ratePerSec: { num: "1", denom: "180" } },
  ]);
  expect(rateInputs()[0]!.value).toBe("1/3");
});

// The seeded text is committed, not an edit in flight: re-blurring the promoted
// field must not fire a second update.
test("blurring a promoted row's untouched field commits nothing further", () => {
  const owner = controlledOwner<ItemOverride[]>([]);
  renderAssumedWidget(owner);
  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.change(promotedField(), { target: { value: "1/3" } });
  fireEvent.keyDown(promotedField(), { key: "Enter" });
  fireEvent.blur(rateInputs()[0]!);
  expect(owner.emissions.length).toBe(1);
  expect(rateInputs()[0]!.value).toBe("1/3");
});

// Enter on unparseable text keeps the field open so the user can fix it in
// place, with the invalid cue and its message.
test("invalid text on the pending field keeps it open on Enter", () => {
  const owner = controlledOwner<ItemOverride[]>([]);
  renderAssumedWidget(owner);
  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.change(promotedField(), { target: { value: "1/" } });
  fireEvent.keyDown(promotedField(), { key: "Enter" });
  expect(owner.emissions).toEqual([]);
  expect(owner.latest).toEqual([]);
  const field = promotedField();
  expect(field.value).toBe("1/");
  expect(field.getAttribute("aria-invalid")).toBe("true");
  const row = screen.getByTestId("input-auto-row");
  expect(row.querySelector('[data-testid="rate-invalid"]')).not.toBeNull();
  expect(field.getAttribute("aria-describedby")).toBe("i-rate-err-widget");
});

// Blur is the "moved on" gesture, so it cancels the promotion rather than
// keeping a rejected field open behind the user's back. Same policy as an
// override row's blur-revert.
test("invalid text on the pending field cancels on blur", () => {
  const owner = controlledOwner<ItemOverride[]>([]);
  renderAssumedWidget(owner);
  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.change(promotedField(), { target: { value: "1/" } });
  fireEvent.blur(promotedField());
  expect(owner.emissions).toEqual([]);
  expect(owner.latest).toEqual([]);
  expect(screen.queryByTestId("input-pending-cap")).toBeNull();
  expect(screen.queryByTestId("rate-invalid")).toBeNull();
  expect(screen.getByTestId("input-set-cap")).not.toBeNull();
  // The cancelled promotion reports itself on the row the field left, the same
  // one-line policy an override row's blur-revert follows.
  const status = screen.getByTestId("rate-reverted");
  expect(status.getAttribute("role")).toBe("status");
  expect(status.textContent).toBe(loadI18n("en").t("rate.reverted"));
  expect(status.id).toBe("");
  // Reopening the field retires it.
  fireEvent.click(screen.getByTestId("input-set-cap"));
  expect(screen.queryByTestId("rate-reverted")).toBeNull();
});

// The pending field commits through the shared rate rule, so its error and its
// blur revert name the reason like an override row's field does.
test("the pending field names the reason a rate was refused", () => {
  const owner = controlledOwner<ItemOverride[]>([]);
  renderAssumedWidget(owner);
  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.change(promotedField(), { target: { value: "-5" } });
  fireEvent.keyDown(promotedField(), { key: "Enter" });
  expect(screen.getByTestId("rate-invalid").textContent).toBe(
    "A rate cannot be negative",
  );
  fireEvent.change(promotedField(), { target: { value: "1e7" } });
  fireEvent.blur(promotedField());
  expect(screen.getByTestId("rate-reverted").textContent).toBe(
    "A rate cannot exceed 1,000,000/min; the edit was discarded",
  );
  expect(owner.emissions).toEqual([]);
});

// Empty text is a cancel, not a rejected number: there is nothing to report.
test("abandoning an empty pending field shows no revert status", () => {
  const owner = controlledOwner<ItemOverride[]>([]);
  renderAssumedWidget(owner);
  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.blur(promotedField());
  expect(screen.queryByTestId("rate-reverted")).toBeNull();
});

// Escape unmounts the field, so focus would land on the body: a keyboard user
// who backs out of a promotion has to get the button back.
test("Escape on the pending field returns focus to its Set cap button", () => {
  const owner = controlledOwner<ItemOverride[]>([]);
  renderAssumedWidget(owner);
  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.change(promotedField(), { target: { value: "60" } });
  fireEvent.keyDown(promotedField(), { key: "Escape" });
  expect(owner.emissions).toEqual([]);
  expect(screen.queryByTestId("input-pending-cap")).toBeNull();
  expect(document.activeElement).toBe(screen.getByTestId("input-set-cap"));
});

// The pending field points at whichever message the row is showing, exactly as
// an override row's field does: the shortage while the text is fine, the parse
// error once it is not.
test("the pending field is described by the visible shortage message", () => {
  const onChange = vi.fn();
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[]}
        onChange={onChange}
        pack={CATALYST_PACK}
        assumedRawItemIds={["gas_xiranite"]}
        catalystAccount={account("gas_xiranite", {
          need: "1/10",
          unmet: "1/10",
        })}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>,
  );
  fireEvent.click(screen.getByTestId("input-set-cap"));
  expect(screen.getByTestId("rate-catalyst-short").id).toBe(
    "i-rate-err-gas_xiranite",
  );
  expect(promotedField().getAttribute("aria-describedby")).toBe(
    "i-rate-err-gas_xiranite",
  );
  // Unparseable text takes the one message slot over, and the association
  // follows it.
  fireEvent.change(promotedField(), { target: { value: "1/" } });
  fireEvent.keyDown(promotedField(), { key: "Enter" });
  expect(screen.queryByTestId("rate-catalyst-short")).toBeNull();
  expect(screen.getByTestId("rate-invalid").id).toBe("i-rate-err-gas_xiranite");
  expect(promotedField().getAttribute("aria-describedby")).toBe(
    "i-rate-err-gas_xiranite",
  );
  expect(onChange).not.toHaveBeenCalled();
});

// The live case the pending state exists for. liquid_xiranite is not raw and
// the shipped pack produces it, so a bare override would read as unlimited
// boundary supply (0 per second becomes Infinity) and let the solve replace
// that production with a free import, before any rate was typed.
test("set cap on a producible non-raw item appends no override", () => {
  const item = realPack.items.find((it) => it.id === "liquid_xiranite");
  expect(item?.raw).not.toBe(true);
  expect(
    realPack.recipes.some((r) =>
      r.out.some((o) => o.item === "liquid_xiranite"),
    ),
  ).toBe(true);
  const onChange = vi.fn();
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[]}
        onChange={onChange}
        pack={realPack}
        assumedRawItemIds={["liquid_xiranite"]}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>,
  );
  fireEvent.click(screen.getByTestId("input-set-cap"));
  expect(onChange).not.toHaveBeenCalled();
  expect(promotedField().value).toBe("");
});

// The same family rule for the auto-row editor: an auto row that leaves (its
// item stops being drawn from the boundary) and later returns must not show a
// stale revert status from its previous life.
test("an auto row's revert status does not outlive the row", () => {
  const ui = (assumed: string[]) => (
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[]}
        onChange={() => {}}
        pack={PACK}
        assumedRawItemIds={assumed}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>
  );
  const { rerender } = render(ui(["widget"]));
  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.change(promotedField(), { target: { value: "1/" } });
  fireEvent.blur(promotedField());
  expect(screen.getByTestId("rate-reverted")).not.toBeNull();
  // The plan stops drawing widget from the boundary: the auto row leaves.
  rerender(ui([]));
  expect(screen.queryByTestId("input-auto-row")).toBeNull();
  // It returns with the next solve; the stale flag must not come with it.
  rerender(ui(["widget"]));
  expect(screen.getByTestId("input-auto-row")).not.toBeNull();
  expect(screen.queryByTestId("rate-reverted")).toBeNull();
});

// Blur on an invalid cap reverts the field to the last-good value.
test("blur on invalid cap reverts an override row to its last-good value", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[
          { itemId: "widget", ratePerSec: { num: "1", denom: "1" } },
        ]}
        onChange={() => {}}
        pack={PACK}
      />
    </LocaleProvider>,
  );
  const input = rateInputs()[0]!;
  expect(input.value).toBe("60");
  fireEvent.change(input, { target: { value: "1/" } });
  fireEvent.blur(input);
  expect(input.value).toBe("60");
  expect(input.getAttribute("aria-invalid")).toBeNull();
  // The revert says so instead of happening behind the user's back, as a
  // status: the cap on screen is valid again.
  const status = screen.getByTestId("rate-reverted");
  expect(status.getAttribute("role")).toBe("status");
  expect(status.textContent).toBe(loadI18n("en").t("rate.reverted"));
  // It describes nothing: the label already names the row, so the field has
  // no aria-describedby while only the (id-less) status is showing.
  expect(status.id).toBe("");
  expect(input.getAttribute("aria-describedby")).toBeNull();
  // Short-lived: the next keystroke retires it.
  fireEvent.change(input, { target: { value: "30" } });
  expect(screen.queryByTestId("rate-reverted")).toBeNull();
});

// An uncapped row has no previous rate to restore: its blur revert leaves the
// field EMPTY, so the status copy may only report the discard. Copy that says
// a rate "is back" is false on this row and on auto rows.
test("revert copy on an uncapped row reports a discard, not a restored rate", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[{ itemId: "widget" }]}
        onChange={() => {}}
        pack={PACK}
      />
    </LocaleProvider>,
  );
  const input = rateInputs()[0]!;
  expect(input.value).toBe("");
  fireEvent.change(input, { target: { value: "1/" } });
  fireEvent.blur(input);
  expect(input.value).toBe("");
  const status = screen.getByTestId("rate-reverted");
  expect(status.textContent).toBe(loadI18n("en").t("rate.reverted"));
  expect(status.textContent).not.toMatch(/previous rate|is back/);
});

// An item with a row in both pools: the rows are told apart by pool, so their
// controls have to be too.
test("a split item's two rows carry distinct control names", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[
          { itemId: "gas_xiranite" },
          { itemId: "gas_xiranite", role: "catalyst" },
        ]}
        onChange={() => {}}
        pack={CATALYST_PACK}
      />
    </LocaleProvider>,
  );
  const i18n = loadI18n("en");
  const name = i18n.displayName("gas_xiranite");
  const label = (row: HTMLElement, testid: string) =>
    row.querySelector(`[data-testid="${testid}"]`)!.getAttribute("aria-label");
  const general = rowFor("gas_xiranite");
  const catalyst = rowFor("gas_xiranite", "catalyst");
  const generalRate = general.querySelector("input[type=text]")!;
  const catalystRate = catalyst.querySelector("input[type=text]")!;
  expect(generalRate.getAttribute("aria-label")).toBe(
    i18n.t("inputs.rate.forItem", {
      name,
      pool: i18n.t("inputs.pool.general"),
    }),
  );
  expect(catalystRate.getAttribute("aria-label")).toBe(
    i18n.t("inputs.rate.forItem", {
      name,
      pool: i18n.t("inputs.pool.catalyst"),
    }),
  );
  expect(generalRate.getAttribute("aria-label")).not.toBe(
    catalystRate.getAttribute("aria-label"),
  );
  expect(label(general, "remove-input")).toBe(
    i18n.t("inputs.remove.forItem", {
      name,
      pool: i18n.t("inputs.pool.general"),
    }),
  );
  expect(label(catalyst, "remove-input")).toBe(
    i18n.t("inputs.remove.forItem", {
      name,
      pool: i18n.t("inputs.pool.catalyst"),
    }),
  );
  expect(label(general, "remove-input")).not.toBe(
    label(catalyst, "remove-input"),
  );
});

// The pool toggle names its row the same way the rate and remove controls do,
// so a screen-reader user can tell which row's checkbox it is.
test("the catalyst toggle names its row like the rate and remove controls", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[
          { itemId: "gas_xiranite" },
          { itemId: "gas_xiranite", role: "catalyst" },
        ]}
        onChange={() => {}}
        pack={CATALYST_PACK}
      />
    </LocaleProvider>,
  );
  const i18n = loadI18n("en");
  const name = i18n.displayName("gas_xiranite");
  const forItem = (pool: string) =>
    i18n.t("inputs.catalyst.role.forItem", { name, pool });
  expect(toggleIn(rowFor("gas_xiranite"))!.getAttribute("aria-label")).toBe(
    forItem(i18n.t("inputs.pool.general")),
  );
  expect(
    toggleIn(rowFor("gas_xiranite", "catalyst"))!.getAttribute("aria-label"),
  ).toBe(forItem(i18n.t("inputs.pool.catalyst")));
});

// Clearing the cap on a RAW row sends it back to Assumed unlimited. A
// field-less override would otherwise strand the row in Supplies, which is the
// one state that block promises it never holds.
test("clearing a cap on a raw row returns it to Assumed unlimited", () => {
  const owner = controlledOwner<ItemOverride[]>([
    { itemId: "gas_xiranite", ratePerSec: { num: "2", denom: "1" } },
  ]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={CATALYST_PACK}
          assumedRawItemIds={["gas_xiranite"]}
          supplyRateByItem={new Map()}
        />
      </LocaleProvider>
    )),
  );
  const input = rateInputs()[0]!;
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.blur(input);
  expect(owner.latest).toEqual([]);
  const assumedBody = screen.getByTestId("inputs-assumed-body");
  const row = screen.getByTestId("input-auto-row");
  expect(row.getAttribute("data-item-id")).toBe("gas_xiranite");
  expect(assumedBody.contains(row)).toBe(true);
  expect(screen.queryAllByTestId("input-row").length).toBe(0);
});

// A raw override carrying plan: true is a forced internal build, not an
// uncapped import. Deleting it on a cleared cap would flip the item to
// unlimited import, so only the cap goes and the plan flag stays.
test("clearing a cap on a raw row with plan: true keeps the plan flag", () => {
  const owner = controlledOwner<ItemOverride[]>([
    {
      itemId: "gas_xiranite",
      plan: true,
      ratePerSec: { num: "2", denom: "1" },
    },
  ]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={CATALYST_PACK}
          assumedRawItemIds={["gas_xiranite"]}
          supplyRateByItem={new Map()}
        />
      </LocaleProvider>
    )),
  );
  const input = rateInputs()[0]!;
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.blur(input);
  expect(owner.latest).toEqual([{ itemId: "gas_xiranite", plan: true }]);
});

// Navigation remounts the panel via a plan-identity key, discarding an
// uncommitted cap edit.
test("uncommitted cap edit is discarded when the plan changes", () => {
  function PlanSwapOwner() {
    const [epoch, setEpoch] = useState(0);
    const [o, setO] = useState<ItemOverride[]>([
      { itemId: "widget", ratePerSec: { num: "2", denom: "1" } },
    ]);
    return (
      <LocaleProvider locale="en">
        <button
          data-testid="navigate"
          onClick={() => {
            setO([{ itemId: "widget", ratePerSec: { num: "1", denom: "1" } }]);
            setEpoch((e) => e + 1);
          }}
        />
        <InputsPanel
          key={epoch}
          itemOverrides={o}
          onChange={() => {}}
          pack={PACK}
        />
      </LocaleProvider>
    );
  }
  render(<PlanSwapOwner />);
  const input = rateInputs()[0]!;
  fireEvent.change(input, { target: { value: "777" } });
  expect(input.value).toBe("777");
  fireEvent.click(screen.getByTestId("navigate"));
  expect(rateInputs()[0]!.value).toBe("60");
});

test("realized demand on a capped override row renders as the shared decimal", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[
          { itemId: "widget", ratePerSec: { num: "1", denom: "1" } },
        ]}
        onChange={() => {}}
        pack={PACK}
        supplyRateByItem={new Map([["widget", { num: "40", denom: "27" }]])}
      />
    </LocaleProvider>,
  );

  const readout = screen.getByTestId("input-realized-rate");
  expect(readout.textContent).toContain("88.9");
  expect(readout.textContent).not.toMatch(/\d\.\d{3,}/);
});

// A catalyst charge billed to the general pool is shown on the item's G row,
// added to whatever ordinary draw that row already carries. The panel takes
// the auto-row set as given instead of re-deriving it from item.raw: the
// non-raw liquid_xiranite only ever reaches the panel through a catalyst
// charge. The row is an ordinary auto-row; only data-is-raw follows the item.
test("a non-raw catalyst item renders as a plain auto-row with its draw", () => {
  const accounts: CatalystAccount = new Map([
    ...account("gas_xiranite", { need: "1/10", fromGeneral: "1/10" }),
    ...account("liquid_xiranite", { need: "1/10", fromGeneral: "1/10" }),
  ]);
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[]}
        onChange={() => {}}
        pack={CATALYST_PACK}
        assumedRawItemIds={["gas_xiranite", "liquid_xiranite"]}
        catalystAccount={accounts}
        supplyRateByItem={new Map([["gas_xiranite", { num: "1", denom: "2" }]])}
      />
    </LocaleProvider>,
  );
  const rows = screen.getAllByTestId("input-auto-row");
  // Name order: "Liquid Xiranite" before "Xiragen".
  expect(rows.map((r) => r.getAttribute("data-item-id"))).toEqual([
    "liquid_xiranite",
    "gas_xiranite",
  ]);
  const readouts = rows.map(
    (r) => r.querySelector('[data-testid="input-realized-rate"]')?.textContent,
  );
  expect(readouts).toEqual(["needed 6/min", "needed 36/min"]);
  expect(rows[0]!.getAttribute("data-is-raw")).toBe("false");
  expect(rows[1]!.getAttribute("data-is-raw")).toBe("true");
});

// Promotion is the same gesture on every Assumed row: a non-raw catalyst item
// reaches Supplies through its own "set cap" button, like a raw one, and on
// the same terms - the typed rate is what commits.
test("set cap on a non-raw catalyst Assumed row commits its typed rate", () => {
  const updaters: Array<(cur: ItemOverride[]) => ItemOverride[]> = [];
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[]}
        onChange={(u) => updaters.push(u)}
        pack={CATALYST_PACK}
        assumedRawItemIds={["liquid_xiranite"]}
        supplyRateByItem={
          new Map([["liquid_xiranite", { num: "1", denom: "10" }]])
        }
      />
    </LocaleProvider>,
  );
  fireEvent.click(screen.getByTestId("input-set-cap"));
  expect(updaters.length).toBe(0);
  const field = promotedField();
  fireEvent.change(field, { target: { value: "30" } });
  fireEvent.blur(field);
  expect(updaters.length).toBe(1);
  expect(updaters[0]!([])).toEqual([
    { itemId: "liquid_xiranite", ratePerSec: { num: "1", denom: "2" } },
  ]);
});

// Clearing the cap on a NON-RAW row drops the override entirely instead of
// leaving a field-less one: for a non-raw item that override reads as free
// boundary import, which would make its balanced uses free as well. The row
// falls back to the catalyst auto-row.
test("clearing the cap on a non-raw row removes the override", () => {
  let latest: ItemOverride[] = [
    { itemId: "liquid_xiranite", ratePerSec: { num: "1", denom: "2" } },
  ];
  function Parent() {
    const [o, setO] = useState(latest);
    return (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={o}
          onChange={(update) => {
            latest = update(latest);
            setO(latest);
          }}
          pack={CATALYST_PACK}
          assumedRawItemIds={["liquid_xiranite"]}
          supplyRateByItem={
            new Map([["liquid_xiranite", { num: "1", denom: "10" }]])
          }
        />
      </LocaleProvider>
    );
  }
  render(<Parent />);
  const input = rateInputs()[0]!;
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.blur(input);
  expect(latest).toEqual([]);
  // The item is back to an auto-row, not gone from the panel.
  expect(
    screen.getByTestId("input-auto-row").getAttribute("data-item-id"),
  ).toBe("liquid_xiranite");
});

// A catalyst item that also carries an explicit override is one row, not two:
// the override replaces its auto-row, exactly as for a raw item.
test("a catalyst row counts once whether it is auto or overridden", () => {
  expect(displayedInputCount([], ["gas_xiranite", "liquid_xiranite"])).toBe(2);
  expect(
    displayedInputCount(
      [{ itemId: "liquid_xiranite" }],
      ["gas_xiranite", "liquid_xiranite"],
    ),
  ).toBe(2);
});

// The clear-cap drop is scoped to auto-rows. A non-raw item that is NOT in the
// boundary-supply set has no auto-row to fall back to, so dropping its override
// would flip it to a forced internal build instead of the free import the
// picker added. Its cleared cap leaves a field-less override, as a raw row's
// does.
test("clearing the cap on a non-raw row outside the auto-row set keeps the override", () => {
  let latest: ItemOverride[] = [
    { itemId: "liquid_xiranite", ratePerSec: { num: "1", denom: "2" } },
  ];
  function Parent() {
    const [o, setO] = useState(latest);
    return (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={o}
          onChange={(update) => {
            latest = update(latest);
            setO(latest);
          }}
          pack={CATALYST_PACK}
          assumedRawItemIds={[]}
          supplyRateByItem={new Map()}
        />
      </LocaleProvider>
    );
  }
  render(<Parent />);
  const input = rateInputs()[0]!;
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.blur(input);
  expect(latest).toEqual([{ itemId: "liquid_xiranite" }]);
});

// ---------------------------------------------------------------------------
// Off-cohort event items in the inputs picker (#144's T6).

// The shipped pack carries no event cohort, so these run on it plus the
// synthetic v1.5 chain, the cohort forced off through the real helper - the
// same map App derives from its stored overrides.
const EVENT_PACK = withEventCohort(realPack);
const V15_OFF = unavailableItems(EVENT_PACK, {
  eventOverrides: { [EVENT_COHORT]: false },
});
// The tundra with the v1.5 cohort off: both dimming causes are live at once,
// so the map below can be told apart from the target picker's.
const TUNDRA: AvailabilitySettings = {
  eventOverrides: { [EVENT_COHORT]: false },
  area: "tundra",
};
const TUNDRA_INPUTS = unavailableEventItems(EVENT_PACK, TUNDRA);
const firstCause = V15_OFF.values().next().value!;
const COHORT = firstCause.kind === "event" ? firstCause.cohort : "";

function pickerHintText(): string | null {
  return (
    document.querySelector('[data-testid="picker-hint"]')?.textContent ?? null
  );
}

// Open the Add-input picker under the given locale.
function openAddPicker(
  locale: "en" | "zh",
  props: Partial<Parameters<typeof InputsPanel>[0]> = {},
) {
  render(
    <LocaleProvider locale={locale}>
      <InputsPanel
        itemOverrides={[]}
        onChange={() => {}}
        pack={EVENT_PACK}
        {...props}
      />
    </LocaleProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: locale === "zh" ? "添加输入" : "Add input",
    }),
  );
}

test("off-cohort event items render as disabled tiles with the cohort hint (inputs picker)", () => {
  openAddPicker("en", { unavailableItems: V15_OFF });
  for (const id of V15_OFF.keys()) {
    expect(pickerTile(id)).not.toBeNull();
    expect(pickerTile(id)!.disabled).toBe(true);
  }
  expect(pickerTile(EVENT_LUNG)!.disabled).toBe(true);
  expect(pickerTile("iron_powder")!.disabled).toBe(false);
  const hint = pickerHintText();
  expect(hint).toBe(loadI18n("en").t("picker.event.off", { cohorts: COHORT }));
  // Parity with the validation message: both carry the same raw cohort token.
  const validation = loadI18n("en").t("app.error.producer-unavailable.event", {
    item: EVENT_LUNG,
    cohort: COHORT,
  });
  expect(validation).toContain(COHORT);
  expect(hint).toContain(COHORT);
});

test("the inputs picker's cohort hint localizes under zh with the same token parity", () => {
  openAddPicker("zh", { unavailableItems: V15_OFF });
  const hint = pickerHintText();
  expect(hint).toBe(loadI18n("zh").t("picker.event.off", { cohorts: COHORT }));
  expect(hint).not.toBe(
    loadI18n("en").t("picker.event.off", { cohorts: COHORT }),
  );
  const validation = loadI18n("zh").t("app.error.producer-unavailable.event", {
    item: EVENT_LUNG,
    cohort: COHORT,
  });
  expect(validation).toContain(COHORT);
  expect(hint).toContain(COHORT);
});

// An area restriction says where a recipe can be BUILT, which is no statement
// about whether the item can be brought in: an input with no local producer is
// exactly the case imports exist for. So the map the owner hands this panel
// carries event causes only, and an area-blocked item stays pickable.
test("an item with no producer in the selected area stays pickable as an input", () => {
  openAddPicker("en", { unavailableItems: TUNDRA_INPUTS });
  // copper_nugget is jinlong-tagged, so under the tundra nothing produces it.
  expect(pickerTile("copper_nugget")!.disabled).toBe(false);
  // Its cause is real, it just belongs to the target picker, not this one.
  expect(unavailableItems(EVENT_PACK, TUNDRA).get("copper_nugget")).toEqual({
    kind: "area",
    area: "tundra",
  });
  // The off-cohort item still dims: the event pass is the one that survives.
  expect(pickerTile(EVENT_LUNG)!.disabled).toBe(true);
});

// Without the map no tile dims for cohort reasons and the hint line is absent
// (the prop defaults empty), which is what every pre-T6 caller still sees.
test("without unavailableItems the inputs picker shows no hint", () => {
  openAddPicker("en");
  expect(pickerTile(EVENT_LUNG)!.disabled).toBe(false);
  expect(document.querySelector('[data-testid="picker-hint"]')).toBeNull();
});

// The hint now covers up to two dimming causes. Both present: the listed
// sentence and the event sentence render together, joined with the panel's
// " · " separator.
test("the hint joins the listed and event sentences when both causes apply", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[{ itemId: "widget" }]}
        onChange={() => {}}
        pack={PACK3}
        unavailableItems={
          new Map([["gadget", { kind: "event", cohort: "v1.5" } as const]])
        }
      />
    </LocaleProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Add input" }));
  // widget is dimmed because it is listed; gadget because its cohort is off;
  // sprocket for neither.
  expect(pickerTile("widget")!.disabled).toBe(true);
  expect(pickerTile("gadget")!.disabled).toBe(true);
  expect(pickerTile("sprocket")!.disabled).toBe(false);
  expect(pickerHintText()).toBe(
    [
      loadI18n("en").t("inputs.picker.listed"),
      loadI18n("en").t("picker.event.off", { cohorts: "v1.5" }),
    ].join(" · "),
  );
});

// Single cause, listed only: exactly the pre-T6 hint, unchanged.
test("the hint is the listed sentence alone when only listed items are dimmed", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[{ itemId: "widget" }]}
        onChange={() => {}}
        pack={PACK3}
      />
    </LocaleProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Add input" }));
  expect(pickerHintText()).toBe(loadI18n("en").t("inputs.picker.listed"));
});

// Single cause, event only: the event sentence alone, no listed sentence.
test("the hint is the event sentence alone when only event items are dimmed", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[]}
        onChange={() => {}}
        pack={PACK3}
        unavailableItems={
          new Map([["gadget", { kind: "event", cohort: "v1.5" } as const]])
        }
      />
    </LocaleProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Add input" }));
  expect(pickerHintText()).toBe(
    loadI18n("en").t("picker.event.off", { cohorts: "v1.5" }),
  );
});

function searchPicker(text: string) {
  const search = document.querySelector<HTMLInputElement>(
    ".recipe-picker-search",
  )!;
  fireEvent.change(search, { target: { value: text } });
}

// The hint describes the dimmed tiles on screen, not the whole catalogue. The
// owner never hands this panel an area cause, but the prop takes any cause, so
// the map is built by hand: a search that hides the listed tile drops its
// sentence.
test("a search leaving only an out-of-area tile dimmed shows only the area sentence", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[{ itemId: "widget" }]}
        onChange={() => {}}
        pack={PACK3}
        unavailableItems={
          new Map([["gadget", { kind: "area", area: "tundra" } as const]])
        }
      />
    </LocaleProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Add input" }));
  const en = loadI18n("en");
  searchPicker("gadget");
  expect(pickerTile("widget")).toBeNull();
  expect(pickerTile("gadget")!.disabled).toBe(true);
  expect(pickerHintText()).toBe(en.t("picker.area.off"));

  searchPicker("");
  expect(pickerHintText()).toBe(
    [en.t("inputs.picker.listed"), en.t("picker.area.off")].join(" · "),
  );
});

// ---------------------------------------------------------------------------
// Catalyst (C) rows: a second pool per item, keyed (itemId, role).
// ---------------------------------------------------------------------------

// The checkbox is the only way to move a row between the two pools, so it
// appears exactly on the rows that can hold a catalyst charge.
test("the catalyst checkbox shows on catalyst-capable rows only", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[
          { itemId: "gas_xiranite" },
          { itemId: "gas_xiranite", role: "catalyst" },
          { itemId: "widget" },
        ]}
        onChange={() => {}}
        pack={CATALYST_PACK}
      />
    </LocaleProvider>,
  );
  expect(toggleIn(rowFor("gas_xiranite"))?.checked).toBe(false);
  expect(toggleIn(rowFor("gas_xiranite", "catalyst"))?.checked).toBe(true);
  expect(toggleIn(rowFor("widget"))).toBeNull();
});

// Checking the box moves the row to pool C: the cap follows it, and the
// wire-only plan flag does not (a C row can never carry one).
test("checking the box converts a G row, carrying the cap and dropping plan", () => {
  const owner = controlledOwner<ItemOverride[]>([
    {
      itemId: "gas_xiranite",
      ratePerSec: { num: "1", denom: "2" },
      plan: true,
    },
  ]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={CATALYST_PACK}
        />
      </LocaleProvider>
    )),
  );
  fireEvent.click(toggleIn(rowFor("gas_xiranite"))!);
  expect(owner.latest).toEqual([
    {
      itemId: "gas_xiranite",
      ratePerSec: { num: "1", denom: "2" },
      role: "catalyst",
    },
  ]);
});

test("unchecking the box converts a C row back and keeps the cap", () => {
  const owner = controlledOwner<ItemOverride[]>([
    {
      itemId: "gas_xiranite",
      ratePerSec: { num: "1", denom: "2" },
      role: "catalyst",
    },
  ]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={CATALYST_PACK}
        />
      </LocaleProvider>
    )),
  );
  fireEvent.click(toggleIn(rowFor("gas_xiranite", "catalyst"))!);
  expect(owner.latest).toEqual([
    { itemId: "gas_xiranite", ratePerSec: { num: "1", denom: "2" } },
  ]);
});

// A conversion is an identity change, like an item swap: an uncommitted edit
// on the row is dropped rather than applied to the row that replaces it.
test("a conversion discards a pending uncommitted rate edit", () => {
  const owner = controlledOwner<ItemOverride[]>([
    { itemId: "gas_xiranite", ratePerSec: { num: "1", denom: "1" } },
  ]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={CATALYST_PACK}
        />
      </LocaleProvider>
    )),
  );
  fireEvent.change(rateInputs()[0]!, { target: { value: "999" } });
  fireEvent.click(toggleIn(rowFor("gas_xiranite"))!);
  // Only the conversion committed, and the C row shows the carried cap.
  expect(owner.emissions.length).toBe(1);
  expect(owner.latest).toEqual([
    {
      itemId: "gas_xiranite",
      ratePerSec: { num: "1", denom: "1" },
      role: "catalyst",
    },
  ]);
  expect(rateInputs()[0]!.value).toBe("60");
});

test("a conversion is refused when the other role already exists", () => {
  const owner = controlledOwner<ItemOverride[]>([
    { itemId: "gas_xiranite" },
    { itemId: "gas_xiranite", role: "catalyst" },
  ]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={CATALYST_PACK}
        />
      </LocaleProvider>
    )),
  );
  fireEvent.click(toggleIn(rowFor("gas_xiranite"))!);
  expect(owner.emissions.length).toBe(0);
  expect(screen.getByRole("alert").textContent).toBe("Item already declared");
  // And the same refusal from the C side.
  fireEvent.click(toggleIn(rowFor("gas_xiranite", "catalyst"))!);
  expect(owner.emissions.length).toBe(0);
});

// The two rows show two different quantities: C holds what the catalyst pool
// is asked for (need less whatever the general pool covered), G holds its own
// ordinary draw plus the part of the charge billed to it.
test("the C row shows need less fromGeneral, the G row its draw plus fromGeneral", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[
          { itemId: "gas_xiranite" },
          { itemId: "gas_xiranite", role: "catalyst" },
        ]}
        onChange={() => {}}
        pack={CATALYST_PACK}
        catalystAccount={account("gas_xiranite", {
          need: "1/10",
          fromCatalyst: "1/20",
          fromGeneral: "1/20",
        })}
        supplyRateByItem={new Map([["gas_xiranite", { num: "1", denom: "2" }]])}
      />
    </LocaleProvider>,
  );
  // need 6/min less the 3/min the general pool covered.
  expect(rateText(rowFor("gas_xiranite", "catalyst"))).toBe("needed 3/min");
  // 30/min of ordinary draw plus that same 3/min.
  expect(rateText(rowFor("gas_xiranite"))).toBe("needed 33/min");
  expect(
    rowFor("gas_xiranite").querySelector('[data-testid="input-catalyst-part"]')
      ?.textContent,
  ).toBe("3/min catalyst");
  // The C row is not double-counting the general share as its own.
  expect(
    rowFor("gas_xiranite", "catalyst").querySelector(
      '[data-testid="input-catalyst-part"]',
    ),
  ).toBeNull();
});

test("a C row whose item the plan cycles none of reads zero need", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[{ itemId: "gas_xiranite", role: "catalyst" }]}
        onChange={() => {}}
        pack={CATALYST_PACK}
        catalystAccount={new Map()}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>,
  );
  expect(rateText(rowFor("gas_xiranite", "catalyst"))).toBe("needed 0/min");
});

test("no catalyst tag on a G row whose charge is billed elsewhere", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[
          { itemId: "gas_xiranite" },
          { itemId: "gas_xiranite", role: "catalyst" },
        ]}
        onChange={() => {}}
        pack={CATALYST_PACK}
        catalystAccount={account("gas_xiranite", {
          need: "1/10",
          fromCatalyst: "1/10",
        })}
        supplyRateByItem={new Map([["gas_xiranite", { num: "1", denom: "2" }]])}
      />
    </LocaleProvider>,
  );
  expect(rateText(rowFor("gas_xiranite"))).toBe("needed 30/min");
  expect(screen.queryByTestId("input-catalyst-part")).toBeNull();
});

// The shortage is a report on the row that was asked to hold the charge.
test("an unmet charge is reported on the C row when there is one", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[
          { itemId: "gas_xiranite" },
          { itemId: "gas_xiranite", role: "catalyst" },
        ]}
        onChange={() => {}}
        pack={CATALYST_PACK}
        catalystAccount={account("gas_xiranite", {
          need: "1/10",
          fromCatalyst: "1/20",
          unmet: "1/20",
        })}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>,
  );
  const shortage = rowFor("gas_xiranite", "catalyst").querySelector(
    ".b-rate-err",
  );
  expect(shortage?.textContent).toBe("catalyst short by 3/min");
  expect(rowFor("gas_xiranite").querySelector(".b-rate-err")).toBeNull();
});

test("an unmet charge falls to the G row when the item has no C row", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[]}
        onChange={() => {}}
        pack={CATALYST_PACK}
        assumedRawItemIds={["gas_xiranite"]}
        catalystAccount={account("gas_xiranite", {
          need: "1/10",
          unmet: "1/10",
        })}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>,
  );
  expect(
    screen.getByTestId("input-auto-row").querySelector(".b-rate-err")
      ?.textContent,
  ).toBe("catalyst short by 6/min");
});

// One .b-rate-err slot, two claimants: while the field is unparseable the user
// needs the parse error, not the accounting report.
test("the invalid-rate message takes precedence over the shortage", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[{ itemId: "gas_xiranite", role: "catalyst" }]}
        onChange={() => {}}
        pack={CATALYST_PACK}
        catalystAccount={account("gas_xiranite", {
          need: "1/10",
          unmet: "1/10",
        })}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>,
  );
  const input = rateInputs()[0]!;
  fireEvent.change(input, { target: { value: "1/" } });
  fireEvent.keyDown(input, { key: "Enter" });
  const slots = rowFor("gas_xiranite", "catalyst").querySelectorAll(
    ".b-rate-err",
  );
  expect(slots.length).toBe(1);
  expect(slots[0]!.getAttribute("data-testid")).toBe("rate-invalid");
});

// Auto-rows are per side: the C override does not retire the item's G
// auto-row, and there is no C auto-row to go with it.
test("a G auto-row coexists with a C override on the same item", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[{ itemId: "gas_xiranite", role: "catalyst" }]}
        onChange={() => {}}
        pack={CATALYST_PACK}
        assumedRawItemIds={["gas_xiranite"]}
        catalystAccount={account("gas_xiranite", {
          need: "1/10",
          fromCatalyst: "1/10",
        })}
        supplyRateByItem={new Map([["gas_xiranite", { num: "1", denom: "2" }]])}
      />
    </LocaleProvider>,
  );
  const autos = screen.getAllByTestId("input-auto-row");
  expect(autos.length).toBe(1);
  expect(autos[0]!.getAttribute("data-role")).toBeNull();
  expect(screen.getAllByTestId("input-row").length).toBe(1);
  expect(rowFor("gas_xiranite", "catalyst")).toBeDefined();
});

test("converting an auto-row adds the C override and leaves the G auto-row", () => {
  const owner = controlledOwner<ItemOverride[]>([]);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={CATALYST_PACK}
          assumedRawItemIds={["gas_xiranite"]}
          supplyRateByItem={
            new Map([["gas_xiranite", { num: "1", denom: "2" }]])
          }
        />
      </LocaleProvider>
    )),
  );
  const auto = screen.getByTestId("input-auto-row");
  fireEvent.click(toggleIn(auto)!);
  expect(owner.latest).toEqual([{ itemId: "gas_xiranite", role: "catalyst" }]);
  // The G side still has its ordinary draw, so it auto-rows itself again.
  expect(screen.getAllByTestId("input-auto-row").length).toBe(1);
  expect(rowFor("gas_xiranite", "catalyst")).toBeDefined();
});

// The two rows of a split item must not collide in the DOM: aria-describedby
// and every id query would otherwise resolve to whichever row rendered first.
test("a split item's rows carry distinct DOM ids and a role attribute", () => {
  // React logs an error when two siblings share a key, so a row key that was
  // still the bare item id would fail here rather than silently reuse state.
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const { container } = render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[
          { itemId: "gas_xiranite" },
          { itemId: "gas_xiranite", role: "catalyst" },
        ]}
        onChange={() => {}}
        pack={CATALYST_PACK}
      />
    </LocaleProvider>,
  );
  expect(consoleError).not.toHaveBeenCalled();
  consoleError.mockRestore();
  expect(container.querySelectorAll("#i-name-gas_xiranite").length).toBe(1);
  expect(container.querySelectorAll("#i-name-gas_xiranite-cat").length).toBe(1);
  expect(rowFor("gas_xiranite").getAttribute("data-role")).toBeNull();
  expect(rowFor("gas_xiranite", "catalyst").getAttribute("data-role")).toBe(
    "catalyst",
  );
  // Each row's rate input is described by nothing at rest: its label already
  // names the row, so the name id would be redundant.
  expect(
    rowFor("gas_xiranite", "catalyst")
      .querySelector("input[type=text]")
      ?.getAttribute("aria-describedby"),
  ).toBeNull();
});

// The counters denominate against pack.items.length, so a split item has to
// count as the one item it is.
test("counters count a split item once", () => {
  expect(
    displayedInputCount(
      [
        { itemId: "gas_xiranite" },
        { itemId: "gas_xiranite", role: "catalyst" },
      ],
      ["gas_xiranite"],
    ),
  ).toBe(1);
  const { container } = render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[
          { itemId: "gas_xiranite", role: "catalyst" },
          { itemId: "widget" },
        ]}
        onChange={() => {}}
        pack={CATALYST_PACK}
        assumedRawItemIds={["gas_xiranite"]}
        supplyRateByItem={new Map([["gas_xiranite", { num: "1", denom: "2" }]])}
      />
    </LocaleProvider>,
  );
  // gas_xiranite (C row + G auto-row) plus widget: two items, three rows.
  expect(
    container.querySelector(".side-section-head .count .v")?.textContent,
  ).toBe("2");
});

// Input caps share the rule, so their blur revert names the reason too; the
// wording stays a neutral discard since an uncapped row reverts to empty.
test("a cap's blur revert names a negative or over-bound reason", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[{ itemId: "widget" }]}
        onChange={() => {}}
        pack={PACK}
      />
    </LocaleProvider>,
  );
  const input = rateInputs()[0]!;
  const seen: string[] = [];
  for (const text of ["-5", "1e7"]) {
    fireEvent.change(input, { target: { value: text } });
    fireEvent.blur(input);
    expect(input.value).toBe("");
    seen.push(screen.getByTestId("rate-reverted").textContent!);
  }
  expect(seen).toEqual([
    "A rate cannot be negative; the edit was discarded",
    "A rate cannot exceed 1,000,000/min; the edit was discarded",
  ]);
});

// The committed cap moves the row out of Assumed unlimited and into Supplies.
// Focus follows it to the rate field the Enter commit hands it to, and the
// row is scrolled into view, since it lands wherever Supplies ends.
test("committing a cap moves focus to the new Supplies row and reveals it", () => {
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
  const owner = controlledOwner<ItemOverride[]>([]);
  renderAssumedWidget(owner);
  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.change(promotedField(), { target: { value: "60" } });
  fireEvent.keyDown(promotedField(), { key: "Enter" });
  const row = rowFor("widget");
  expect(screen.getByTestId("inputs-supplies-body").contains(row)).toBe(true);
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement).toBe(rateInputs()[0]);
  expect(row.contains(document.activeElement)).toBe(true);
  expect(scroll).toHaveBeenCalledTimes(1);
  expect(scroll.mock.contexts[0]).toBe(row);
  expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
  scroll.mockRestore();
});

// A catalyst row sits directly under the general row of its item, whatever
// order the stored list holds them in. The order is display-only: the stored
// list (which the share hash encodes) keeps its own order through an edit.
test("a catalyst row displays after its general row without reordering the overrides", () => {
  const stored: ItemOverride[] = [
    { itemId: "gas_xiranite", role: "catalyst" },
    { itemId: "widget" },
    { itemId: "gas_xiranite" },
    { itemId: "liquid_xiranite", role: "catalyst" },
  ];
  const owner = controlledOwner<ItemOverride[]>(stored);
  render(
    owner.element((overrides, onChange) => (
      <LocaleProvider locale="en">
        <InputsPanel
          itemOverrides={overrides}
          onChange={onChange}
          pack={CATALYST_PACK}
          supplyRateByItem={new Map()}
        />
      </LocaleProvider>
    )),
  );
  const order = () =>
    screen
      .getAllByTestId("input-row")
      .map(
        (r) =>
          `${r.getAttribute("data-item-id")}${r.getAttribute("data-role") === "catalyst" ? "#c" : ""}`,
      );
  expect(order()).toEqual([
    "widget",
    "gas_xiranite",
    "gas_xiranite#c",
    "liquid_xiranite#c",
  ]);
  const field = rowFor(
    "gas_xiranite",
    "catalyst",
  ).querySelector<HTMLInputElement>("input[type=text]")!;
  fireEvent.change(field, { target: { value: "6" } });
  fireEvent.blur(field);
  expect(owner.emissions.length).toBe(1);
  expect(owner.latest.map((o) => [o.itemId, o.role])).toEqual(
    stored.map((o) => [o.itemId, o.role]),
  );
  expect(owner.latest[0]!.ratePerSec).toEqual({ num: "1", denom: "10" });
});

// Assumed rows read in the order of their names as the active locale spells
// them, and re-sort when the locale changes.
test("assumed rows sort by localized display name and re-sort on a locale switch", () => {
  const ids = [
    "copper_ore",
    "gas_inert",
    "gas_xiranite",
    "iron_ore",
    "liquid_water",
    "originium_ore",
    "quartz_sand",
  ];
  const expected = (locale: "en" | "zh") => {
    const i18n = loadI18n(locale);
    const collator = new Intl.Collator(locale);
    return ids
      .slice()
      .sort((a, b) =>
        collator.compare(i18n.displayName(a), i18n.displayName(b)),
      );
  };
  // Guards on the fixture: the three orders differ, so each assertion below
  // proves a sort happened rather than a pass-through.
  expect(expected("en")).not.toEqual(ids);
  expect(expected("zh")).not.toEqual(ids);
  expect(expected("en")).not.toEqual(expected("zh"));
  // Switches the live locale the way the settings panel does.
  function SwitchToZh() {
    const { setLocale } = useLocale();
    return (
      <button type="button" onClick={() => setLocale("zh")}>
        zh
      </button>
    );
  }
  render(
    <LocaleProvider locale="en">
      <SwitchToZh />
      <InputsPanel
        itemOverrides={[]}
        onChange={() => {}}
        pack={realPack}
        assumedRawItemIds={ids}
        supplyRateByItem={new Map()}
      />
    </LocaleProvider>,
  );
  const shown = () =>
    screen
      .getAllByTestId("input-auto-row")
      .map((r) => r.getAttribute("data-item-id"));
  expect(shown()).toEqual(expected("en"));
  fireEvent.click(screen.getByRole("button", { name: "zh" }));
  expect(shown()).toEqual(expected("zh"));
});

// The inputs subtitle is localized like the targets one.
test("the inputs subtitle comes from the locale tables", () => {
  for (const locale of ["en", "zh"] as const) {
    const { container, unmount } = render(
      <LocaleProvider locale={locale}>
        <InputsPanel
          itemOverrides={[]}
          onChange={() => {}}
          pack={PACK}
          supplyRateByItem={new Map()}
        />
      </LocaleProvider>,
    );
    expect(container.querySelector(".side-section-sub")?.textContent).toBe(
      loadI18n(locale).t("inputs.head.sub"),
    );
    unmount();
  }
  expect(loadI18n("zh").t("inputs.head.sub")).not.toBe(
    loadI18n("en").t("inputs.head.sub"),
  );
});

// Enter on an empty field cancels the promotion like Escape does, and hands
// focus back to the row's Set cap button the same way.
test("Enter on an empty pending field returns focus to its Set cap button", () => {
  const owner = controlledOwner<ItemOverride[]>([]);
  renderAssumedWidget(owner);
  fireEvent.click(screen.getByTestId("input-set-cap"));
  fireEvent.keyDown(promotedField(), { key: "Enter" });
  expect(owner.emissions).toEqual([]);
  expect(screen.queryByTestId("input-pending-cap")).toBeNull();
  expect(document.activeElement).toBe(screen.getByTestId("input-set-cap"));
});

// Panel readouts group their digits in both locales ("1,000,000", the same
// Western grouping the too-large error already uses). 50000/3 per second is
// exactly 1,000,000/min.
test("a 1,000,000/min readout is digit-grouped in en and zh", () => {
  const cases = [
    { locale: "en", text: "needed 1,000,000/min" },
    { locale: "zh", text: "需求 1,000,000/分" },
  ] as const;
  for (const { locale, text } of cases) {
    render(
      <LocaleProvider locale={locale}>
        <InputsPanel
          itemOverrides={[]}
          onChange={() => {}}
          pack={CATALYST_PACK}
          assumedRawItemIds={["gas_xiranite"]}
          supplyRateByItem={
            new Map([["gas_xiranite", { num: "50000", denom: "3" }]])
          }
        />
      </LocaleProvider>,
    );
    expect(screen.getByTestId("input-realized-rate").textContent).toBe(text);
    cleanup();
  }
});

// Every rate the rows print as text is grouped: the catalyst part, the
// shortage line, the capped row's realized chip. The editable cap is not: the
// field shows the value as it would be typed.
test("catalyst part, shortage and cap chip are grouped; the cap input is not", () => {
  render(
    <LocaleProvider locale="en">
      <InputsPanel
        itemOverrides={[
          { itemId: "gas_xiranite", ratePerSec: { num: "50000", denom: "3" } },
          { itemId: "gas_xiranite", role: "catalyst" },
        ]}
        onChange={() => {}}
        pack={CATALYST_PACK}
        catalystAccount={account("gas_xiranite", {
          need: "100000/3",
          fromGeneral: "50000/3",
          unmet: "50000/3",
        })}
        supplyRateByItem={
          new Map([["gas_xiranite", { num: "50000", denom: "3" }]])
        }
      />
    </LocaleProvider>,
  );
  const general = rowFor("gas_xiranite");
  const catalyst = rowFor("gas_xiranite", "catalyst");
  expect(rateText(catalyst)).toBe("needed 1,000,000/min");
  expect(
    general.querySelector('[data-testid="input-catalyst-part"]')?.textContent,
  ).toBe("1,000,000/min catalyst");
  expect(
    catalyst.querySelector('[data-testid="rate-catalyst-short"]')?.textContent,
  ).toBe("catalyst short by 1,000,000/min");
  expect(rateText(general)).toBe("2,000,000/min");
  expect(general.querySelector("input[type=text]")).toHaveProperty(
    "value",
    "1000000",
  );
});
