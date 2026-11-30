import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createScreenshotQualityReview } from "../public/admin/ui-components.ts";

test("screenshot quality review exposes an optional structured reason for incomplete screenshots", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const saved: Array<[string, string | null]> = [];
  const control = createScreenshotQualityReview({
    value: "uncertain",
    ownerDocument: dom.window.document,
    onSave: async (quality, reason) => { saved.push([quality, reason]); },
  });
  dom.window.document.body.append(control);

  const select = control.querySelector<HTMLSelectElement>("select[aria-label='Screenshot completeness']");
  assert.ok(select);
  assert.deepEqual([...select.options].map((option) => option.value), ["", "complete", "incomplete", "uncertain"]);
  assert.equal(select.value, "uncertain");
  const reasonLabel = control.querySelector<HTMLElement>(".screenshot-quality-review__reason-label");
  const reason = control.querySelector<HTMLSelectElement>("select[aria-label='Incomplete screenshot reason']");
  assert.ok(reasonLabel);
  assert.ok(reason);
  assert.equal(reasonLabel.hidden, true);
  select.value = "incomplete";
  select.dispatchEvent(new dom.window.Event("change"));
  assert.equal(reasonLabel.hidden, false);
  assert.deepEqual([...reason.options].map((option) => option.value), ["", "loading", "missing_content", "authentication", "layout", "other"]);
  reason.value = "missing_content";
  control.querySelector<HTMLButtonElement>("button")?.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(saved, [["incomplete", "missing_content"]]);

  select.value = "complete";
  select.dispatchEvent(new dom.window.Event("change"));
  assert.equal(reasonLabel.hidden, true);
  control.querySelector<HTMLButtonElement>("button")?.click();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(saved, [["incomplete", "missing_content"], ["complete", null]]);
  assert.match(control.textContent ?? "", /review saved/i);
  dom.window.close();
});

test("screenshot quality review requires a choice and announces save failures", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  let saves = 0;
  const control = createScreenshotQualityReview({
    ownerDocument: dom.window.document,
    onSave: async () => { saves += 1; throw new Error("review failed"); },
  });
  const button = control.querySelector<HTMLButtonElement>("button");
  const status = control.querySelector<HTMLElement>("[role='status']");
  assert.ok(button);
  assert.ok(status);
  button.click();
  assert.equal(saves, 0);
  assert.match(status.textContent ?? "", /choose/i);

  const select = control.querySelector<HTMLSelectElement>("select");
  assert.ok(select);
  select.value = "incomplete";
  button.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(status.getAttribute("role"), "alert");
  assert.match(status.textContent ?? "", /review failed/);
  dom.window.close();
});
