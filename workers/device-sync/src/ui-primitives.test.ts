import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  beginButtonBusy,
  createDefinitionList,
  createDisclosure,
  createFormField,
  createMetricGrid,
  createSettingsGroup,
  inlineCode,
  metricCard,
  scaleMeter,
  setStatusNotice,
  statusBadge,
} from "../public/admin/ui-primitives.ts";
import {
  createBrandLockup,
  createActionGroup,
  createRecordCard,
  createLoadingIndicator,
  createPageHeader,
  createRefreshCoordinator,
  createToolbar,
  createPlaylistSyncStatus,
  setPageHeaderMetadata,
  createRecordFocusManager,
} from "../public/admin/ui-components.ts";
import { createSingleFlight } from "../public/admin/single-flight.ts";
import { requiredElement, requiredElements, requiredFormControl } from "../public/admin/dom.ts";

function requiredMatch<T extends Element>(root: ParentNode, selector: string): T {
  const match = root.querySelector<T>(selector);
  if (!match) throw new Error(`Expected test markup matching ${selector}`);
  return match;
}

test("record focus manager restores the same action in a rebuilt record and reopens its disclosure", () => {
  const dom = new JSDOM("<!doctype html><html><body><h2 id=heading tabindex=-1>Device fleet</h2><div id=records></div></body></html>");
  const { document } = dom.window;
  const records = requiredMatch<HTMLElement>(document, "#records");
  const makeRecord = (id: string, includeDelete = true) => {
    const record = document.createElement("article");
    record.dataset.recordId = id;
    const toggle = document.createElement("button");
    toggle.dataset.recordAction = "toggle-enabled";
    toggle.textContent = "Disable";
    record.append(toggle);
    const disclosure = document.createElement("details");
    const summary = document.createElement("summary");
    summary.dataset.recordAction = "more-actions";
    summary.textContent = `More actions for ${id}`;
    disclosure.append(summary);
    if (includeDelete) {
      const remove = document.createElement("button");
      remove.dataset.recordAction = "delete";
      remove.textContent = "Delete";
      disclosure.append(remove);
    }
    record.append(disclosure);
    return record;
  };
  records.append(makeRecord("pi-office"));
  const selected = requiredMatch<HTMLButtonElement>(records, "[data-record-id='pi-office'] [data-record-action='delete']");
  const disclosure = selected.closest<HTMLDetailsElement>("details");
  assert.ok(disclosure);
  disclosure.open = true;
  selected.focus();
  const manager = createRecordFocusManager({
    containers: [records],
    fallbackTarget: requiredMatch<HTMLElement>(document, "#heading"),
    fallbackActionId: "toggle-enabled",
  });
  const snapshot = manager.capture();

  records.replaceChildren(makeRecord("pi-lobby"), makeRecord("pi-office"));
  assert.equal(manager.restore(snapshot), true);
  assert.equal(document.activeElement?.getAttribute("data-record-action"), "delete");
  assert.equal(document.activeElement?.closest("[data-record-id]")?.getAttribute("data-record-id"), "pi-office");
  assert.equal(document.activeElement?.closest("details")?.hasAttribute("open"), true);
  dom.window.close();
});

test("record focus manager falls back to the record primary action or stable heading", () => {
  const dom = new JSDOM("<!doctype html><html><body><h2 id=heading tabindex=-1>Device fleet</h2><div id=records></div></body></html>");
  const { document } = dom.window;
  const records = requiredMatch<HTMLElement>(document, "#records");
  const makeRecord = (id: string, includeDelete = true) => {
    const record = document.createElement("article");
    record.dataset.recordId = id;
    const toggle = document.createElement("button");
    toggle.dataset.recordAction = "toggle-enabled";
    toggle.textContent = "Disable";
    record.append(toggle);
    if (includeDelete) {
      const remove = document.createElement("button");
      remove.dataset.recordAction = "delete";
      remove.textContent = "Delete";
      record.append(remove);
    }
    return record;
  };
  const heading = requiredMatch<HTMLElement>(document, "#heading");
  const manager = createRecordFocusManager({
    containers: [records],
    fallbackTarget: heading,
    fallbackActionId: "toggle-enabled",
  });
  records.append(makeRecord("pi-office"));
  requiredMatch<HTMLButtonElement>(records, "[data-record-action='delete']").focus();
  const snapshot = manager.capture();

  records.replaceChildren(makeRecord("pi-office", false));
  assert.equal(manager.restore(snapshot), true);
  assert.equal(document.activeElement?.getAttribute("data-record-action"), "toggle-enabled");

  records.replaceChildren(makeRecord("pi-lobby"));
  assert.equal(manager.restore(snapshot), true);
  assert.equal(document.activeElement, heading);
  dom.window.close();
});

test("record focus manager restores the same action in the alternate responsive surface", () => {
  const dom = new JSDOM("<!doctype html><html><body><h2 id=heading>Device fleet</h2><div id=desktop></div><div id=mobile hidden></div></body></html>");
  const { document } = dom.window;
  const desktop = requiredMatch<HTMLElement>(document, "#desktop");
  const mobile = requiredMatch<HTMLElement>(document, "#mobile");
  const makeRecord = () => {
    const record = document.createElement("article");
    record.dataset.recordId = "pi-office";
    const remove = document.createElement("button");
    remove.dataset.recordAction = "delete";
    remove.textContent = "Delete";
    record.append(remove);
    return record;
  };
  desktop.append(makeRecord());
  const selected = requiredMatch<HTMLButtonElement>(desktop, "[data-record-action='delete']");
  selected.focus();
  const manager = createRecordFocusManager({ containers: [desktop, mobile] });
  const snapshot = manager.capture();

  desktop.replaceChildren(makeRecord());
  mobile.replaceChildren(makeRecord());
  desktop.hidden = true;
  mobile.hidden = false;
  assert.equal(manager.restore(snapshot), true);
  assert.equal(mobile.contains(document.activeElement), true);
  assert.equal(document.activeElement?.getAttribute("data-record-action"), "delete");
  dom.window.close();
});

test("definition lists render reusable, semantic label and value pairs", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const { document } = dom.window;
  const value = document.createElement("code");
  value.textContent = "r-123456789012345678901234";
  const list = createDefinitionList([
    { label: "Version", value },
    { label: "Items", value: 3 },
    { label: "Created", value: null },
  ], { className: "device-details__list", ownerDocument: document });

  assert.equal(list.tagName, "DL");
  assert.equal(list.classList.contains("device-details__list"), true);
  assert.deepEqual([...list.querySelectorAll("dt")].map((item) => item.textContent), ["Version", "Items", "Created"]);
  assert.deepEqual([...list.querySelectorAll("dd")].map((item) => item.textContent), ["r-123456789012345678901234", "3", "—"]);
  assert.equal(list.querySelector("dd code"), value, "DOM values remain intact instead of being flattened to text");
  dom.window.close();
});

test("record cards share a safe title, status, definition list, and action slot", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const { document } = dom.window;
  const version = document.createElement("code");
  version.textContent = "r-123456789012345678901234";
  const status = statusBadge("Ready", "neutral", document);
  const actions = document.createElement("div");
  actions.textContent = "Edit";
  const card = createRecordCard({
    title: "<img src=x onerror=alert(1)>",
    status,
    fields: [
      { label: "Playlist", value: "operations" },
      { label: "Version", value: version },
      { label: "Items", value: 4 },
    ],
    hiddenFields: ["Playlist"],
    actions,
    className: "data-card playlist-version-card",
    ownerDocument: document,
  });

  assert.equal(card.tagName, "ARTICLE");
  assert.equal(card.classList.contains("playlist-version-card"), true);
  assert.equal(card.querySelector("h3")?.textContent, "<img src=x onerror=alert(1)>");
  assert.equal(card.querySelector("img"), null, "title text is never parsed as markup");
  assert.equal(card.querySelector(".badge"), status);
  assert.deepEqual([...card.querySelectorAll("dt")].map((item) => item.textContent), ["Version", "Items"]);
  assert.equal(card.querySelector("dd code"), version);
  assert.equal(card.lastElementChild, actions);
  dom.window.close();
});

test("disclosures share native details semantics and a reusable content slot", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const { document } = dom.window;
  const content = document.createElement("p");
  content.textContent = "Latest capture took 180 ms.";
  const disclosure = createDisclosure("Latest capture details", [content], {
    className: "capture-target__latest-details",
    contentClassName: "capture-target__latest-details-content",
    ownerDocument: document,
  });

  assert.equal(disclosure.tagName, "DETAILS");
  assert.equal(disclosure.open, false);
  assert.equal(disclosure.querySelector("summary")?.textContent, "Latest capture details");
  assert.equal(disclosure.querySelector(".capture-target__latest-details-content p"), content);
  dom.window.close();
});

test("action groups are named and preserve native controls in their visual order", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const { document } = dom.window;
  const refresh = document.createElement("button");
  refresh.textContent = "Refresh";
  const more = document.createElement("details");
  more.append(document.createElement("summary"));
  const group = createActionGroup([refresh, more], {
    label: "Actions for Operations status",
    className: "card-actions",
    ownerDocument: document,
  });

  assert.equal(group.getAttribute("role"), "group");
  assert.equal(group.getAttribute("aria-label"), "Actions for Operations status");
  assert.deepEqual([...group.children], [refresh, more]);
  assert.equal(group.classList.contains("card-actions"), true);
  dom.window.close();
});

test("metric cards render labels and values as text in a reusable semantic component", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const document = dom.window.document;
  const card = metricCard("<img src=x onerror=alert(1)>", "10m 0s", "600000ms remaining", document);
  document.body.append(card);

  assert.equal(card.tagName, "ARTICLE");
  assert.equal(requiredMatch<HTMLElement>(card, ".metric-card__label").textContent, "<img src=x onerror=alert(1)>");
  assert.equal(requiredMatch<HTMLElement>(card, ".metric-card__value").textContent, "10m 0s");
  assert.equal(card.querySelector("img"), null, "label text is not parsed as markup");
  dom.window.close();
});

test("inline code is a reusable safe primitive for revision identifiers", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const code = inlineCode("<img src=x onerror=alert(1)>", { ownerDocument: dom.window.document });

  assert.equal(code.tagName, "CODE");
  assert.equal(code.textContent, "<img src=x onerror=alert(1)>");
  assert.equal(code.querySelector("img"), null);
  dom.window.close();
});

test("playlist sync status is a reusable accessible component with revision context", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const status = createPlaylistSyncStatus({
    state: "in_sync",
    appliedRevision: "content-hash",
    activeRevision: "content-hash",
    ownerDocument: dom.window.document,
  });

  assert.equal(status.getAttribute("role"), "group");
  assert.equal(status.getAttribute("aria-label"), "Playlist sync status");
  assert.match(status.textContent ?? "", /In sync/);
  assert.equal(status.querySelectorAll("code").length, 2);
  assert.match(status.textContent ?? "", /Applied/);
  assert.match(status.textContent ?? "", /Active/);
  dom.window.close();
});

test("metric grids compose accessible reusable metric cards with safe text", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const grid = createMetricGrid([
    { label: "Missing assets", value: 2, detail: "Fix before activation" },
    { label: "Fresh captures", value: "4 / 5" },
  ], { className: "playlist-readiness__metrics", ownerDocument: dom.window.document });
  dom.window.document.body.append(grid);

  assert.equal(grid.classList.contains("metric-grid"), true);
  assert.equal(grid.classList.contains("playlist-readiness__metrics"), true);
  assert.deepEqual([...grid.querySelectorAll(".metric-card__label")].map((item) => item.textContent), ["Missing assets", "Fresh captures"]);
  assert.deepEqual([...grid.querySelectorAll(".metric-card__value")].map((item) => item.textContent), ["2", "4 / 5"]);
  assert.equal(grid.querySelectorAll(".metric-card").length, 2);
  dom.window.close();
});

test("brand lockup is a reusable, accessible component with replaceable identity", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const lockup = createBrandLockup({
    brandName: "Ribbonfish",
    markSrc: "/admin/ribbonfish-mark.svg",
    orientation: "stacked",
    ownerDocument: dom.window.document,
  });
  dom.window.document.body.append(lockup);

  assert.equal(lockup.classList.contains("brand-lockup"), true);
  assert.equal(lockup.querySelector("img")?.getAttribute("src"), "/admin/ribbonfish-mark.svg");
  assert.equal(lockup.querySelector("img")?.getAttribute("alt"), "");
  assert.equal(lockup.querySelector(".brand-lockup__name")?.textContent, "Ribbonfish");
  assert.equal(lockup.classList.contains("brand-lockup--stacked"), true);
  dom.window.close();
});

test("loading indicator announces work, counts concurrent callers, and restores its previous label", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const loading = createLoadingIndicator({ ownerDocument: dom.window.document });
  const secondLoading = createLoadingIndicator({ ownerDocument: dom.window.document });
  dom.window.document.body.append(loading.element);
  dom.window.document.body.append(secondLoading.element);
  const label = loading.element.querySelector<HTMLElement>(".loading-indicator__label");
  assert.equal(loading.element.id, "");
  assert.equal(secondLoading.element.id, "");
  assert.equal(loading.element.hidden, true);
  assert.equal(loading.element.getAttribute("role"), "status");
  assert.equal(loading.element.getAttribute("aria-live"), "polite");
  assert.equal(loading.element.querySelector("img")?.getAttribute("alt"), "");

  const finishRefresh = loading.begin("Refreshing data…");
  const finishSave = loading.begin("Saving changes…");
  assert.equal(loading.element.hidden, false);
  assert.equal(label?.textContent, "Saving changes…");
  finishSave();
  assert.equal(label?.textContent, "Refreshing data…");
  finishRefresh();
  assert.equal(loading.element.hidden, true);
  finishRefresh();
  assert.equal(loading.element.hidden, true, "finishing the same operation twice is harmless");
  dom.window.close();
});

test("status notices expose polite informational feedback without an error or success tone", () => {
  const dom = new JSDOM("<!doctype html><html><body><div class='alert alert--success' hidden><span data-feedback-text></span></div></body></html>");
  const notice = requiredMatch<HTMLElement>(dom.window.document, ".alert");
  const text = requiredMatch<HTMLElement>(notice, "[data-feedback-text]");
  setStatusNotice(notice, text, "Refresh paused to preserve your unsaved dashboard edits.", "info");

  assert.equal(text.textContent, "Refresh paused to preserve your unsaved dashboard edits.");
  assert.equal(notice.hidden, false);
  assert.equal(notice.getAttribute("role"), "status");
  assert.equal(notice.getAttribute("aria-live"), "polite");
  assert.equal(notice.classList.contains("alert--info"), true);
  assert.equal(notice.classList.contains("alert--success"), false);
  assert.equal(notice.classList.contains("alert--error"), false);
  dom.window.close();
});

test("refresh coordinator exposes only initial and manual refresh actions", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const loading = createLoadingIndicator({ ownerDocument: dom.window.document });
  let dirty = true;
  let confirmations = 0;
  let loads = 0;
  const refresh = createRefreshCoordinator({
    operation: async () => { loads += 1; },
    hasUnsavedChanges: () => dirty,
    confirmDiscard: () => { confirmations += 1; return false; },
    loading,
  });

  assert.deepEqual(Object.keys(refresh).sort(), ["initial", "manual"]);
  await refresh.initial();
  assert.equal(loads, 0);
  assert.equal(confirmations, 0);
  assert.equal(loading.element.hidden, true);
  await refresh.manual();
  assert.equal(confirmations, 1);
  assert.equal(loads, 0, "a declined discard does not refresh");
  dom.window.close();
});

test("refresh coordinator deduplicates initial/manual work and always clears busy state", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const loading = createLoadingIndicator({ ownerDocument: dom.window.document });
  let calls = 0;
  let rejectLoad: ((error: Error) => void) | undefined;
  const refresh = createRefreshCoordinator({
    operation: () => {
      calls += 1;
      return new Promise<void>((_resolve, reject) => { rejectLoad = reject; });
    },
    hasUnsavedChanges: () => false,
    confirmDiscard: () => true,
    loading,
  });

  const initial = refresh.initial();
  await Promise.resolve();
  const manual = refresh.manual();
  assert.equal(calls, 1);
  assert.equal(loading.element.hidden, false);
  assert.equal(loading.element.querySelector(".loading-indicator__label")?.textContent, "Refreshing Ribbonfish…");
  rejectLoad?.(new Error("network unavailable"));
  await assert.rejects(Promise.all([initial, manual]), /network unavailable/);
  assert.equal(loading.element.hidden, true);
  dom.window.close();
});

test("refresh coordinator reports a refresh skipped to protect unsaved forms", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  let dirty = false;
  let calls = 0;
  let notices = 0;
  const refresh = createRefreshCoordinator({
    operation: async () => { calls += 1; dirty = true; return false; },
    hasUnsavedChanges: () => dirty,
    confirmDiscard: () => true,
    loading: createLoadingIndicator({ ownerDocument: dom.window.document }),
    isSkipped: (result) => result === false,
    onSkipped: () => { notices += 1; },
  });

  await refresh.manual();
  assert.equal(calls, 1);
  assert.equal(notices, 1);
  dom.window.close();
});

test("single-flight calls share work, clear after rejection, and allow a later retry", async () => {
  let resolveTask: ((value: string) => void) | undefined;
  let calls = 0;
  const run = createSingleFlight(() => {
    calls += 1;
    return new Promise<string>((resolve) => { resolveTask = resolve; });
  });
  const first = run();
  const second = run();
  assert.equal(first, second);
  await Promise.resolve();
  assert.equal(calls, 1);
  resolveTask?.("shared result");
  assert.deepEqual(await Promise.all([first, second]), ["shared result", "shared result"]);
  await Promise.resolve();

  let attempts = 0;
  const retryable = createSingleFlight(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("temporary failure");
    return "recovered";
  });
  await assert.rejects(retryable(), /temporary failure/);
  assert.equal(await retryable(), "recovered");
  assert.equal(attempts, 2);
});

test("scale meters clamp fills and markers and describe the scale to assistive technology", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const document = dom.window.document;
  const meter = scaleMeter({
    label: "Forecast per day",
    value: 120,
    valueLabel: "2m 0s",
    max: 100,
    maxLabel: "1m 40s",
    markers: [
      { label: "Ribbonfish budget", value: 50, valueLabel: "50s", tone: "ribbonfish" },
      { label: "Cloudflare account allowance", value: 150, valueLabel: "2m 30s", tone: "cloudflare", quotaMarker: "free-plan" },
    ],
    ownerDocument: document,
  });
  document.body.append(meter);

  assert.equal(meter.getAttribute("role"), "img");
  assert.match(meter.getAttribute("aria-label") ?? "", /Forecast per day: 2m 0s/);
  assert.match(meter.getAttribute("aria-label") ?? "", /Cloudflare account allowance: 2m 30s/);
  assert.equal(requiredMatch<HTMLElement>(meter, ".scale-meter__fill").style.width, "100%");
  assert.deepEqual([...meter.querySelectorAll<HTMLElement>(".scale-meter__marker")].map((marker) => marker.style.left), ["50%", "100%"]);
  assert.equal(meter.querySelector("[data-quota-marker='free-plan']") !== null, true);
  dom.window.close();
});

test("scale meters can draw labelled site segments on the shared scale", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const meter = scaleMeter({
    label: "Forecast per day",
    value: 175,
    valueLabel: "2m 55s",
    max: 100,
    maxLabel: "1m 40s",
    segments: [
      { value: 25, captureId: "site-a", className: "site--a" },
      { value: 150, captureId: "site-b", className: "site--b" },
    ],
    ownerDocument: dom.window.document,
  });
  const stack = requiredMatch<HTMLElement>(meter, ".scale-meter__stack");
  const segments = [...meter.querySelectorAll<HTMLElement>(".scale-meter__segment")];

  assert.equal(stack.style.width, "100%", "the segment stack spans the track so percentage widths can resolve");
  assert.deepEqual(segments.map((segment) => segment.style.width), ["25%", "100%"]);
  assert.deepEqual(segments.map((segment) => segment.dataset.captureId), ["site-a", "site-b"]);
  dom.window.close();
});

test("requiredElement returns a typed match and explains missing required markup", () => {
  const dom = new JSDOM("<!doctype html><html><body><form id='site'><input name='name' value='Ada'><input name='choice' value='one'><input name='choice' value='two'></form><form id='other'></form></body></html>");
  const form = requiredElement<HTMLFormElement>(dom.window.document, "#site");
  assert.equal(form.tagName, "FORM");
  assert.throws(() => requiredElement(dom.window.document, "#missing"), /Required element not found: #missing/);
  assert.deepEqual(requiredElements<HTMLFormElement>(dom.window.document, "form").map((item) => item.id), ["site", "other"]);
  const input = requiredFormControl<HTMLInputElement>(form, "name");
  assert.equal(input.value, "Ada");
  assert.throws(() => requiredFormControl<HTMLInputElement>(form, "missing"), /Required form control not found: missing/);
  assert.throws(() => requiredFormControl<HTMLInputElement>(form, "choice"), /Required form control not found: choice/);
  dom.window.close();
});

test("form field components connect labels, help text, and recoverable errors", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const { document } = dom.window;
  const input = document.createElement("input");
  input.type = "text";
  const field = createFormField("Hostname", input, {
    id: "source-hostname",
    description: "Enter the public hostname for this status source.",
    ownerDocument: document,
  });
  document.body.append(field.element);

  assert.equal(field.element.tagName, "DIV");
  assert.equal(field.element.classList.contains("form-field"), true);
  assert.equal(field.element.querySelector("label")?.htmlFor, "source-hostname");
  assert.equal(field.control, input);
  assert.equal(input.getAttribute("aria-describedby"), "source-hostname-help");
  assert.equal(field.element.querySelector("#source-hostname-help")?.textContent,
    "Enter the public hostname for this status source.");

  field.setError("Enter a valid public hostname.");
  assert.equal(input.getAttribute("aria-invalid"), "true");
  assert.equal(input.getAttribute("aria-describedby"), "source-hostname-help source-hostname-error");
  assert.equal(field.element.querySelector("#source-hostname-error")?.textContent,
    "Enter a valid public hostname.");

  field.setError();
  assert.equal(input.hasAttribute("aria-invalid"), false);
  assert.equal(input.getAttribute("aria-describedby"), "source-hostname-help");
  dom.window.close();
});

test("settings groups provide a labelled section and a reusable content slot", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const group = createSettingsGroup("Schedule and settings", {
    description: "Controls shared by playlists that use this site.",
    headingLevel: "h4",
    id: "site-schedule",
    ownerDocument: dom.window.document,
  });
  group.content.append(dom.window.document.createElement("select"));
  dom.window.document.body.append(group.element);

  assert.equal(group.element.tagName, "SECTION");
  assert.equal(group.element.getAttribute("aria-labelledby"), "site-schedule-title");
  assert.equal(group.element.querySelector("h4")?.textContent, "Schedule and settings");
  assert.equal(group.element.querySelector("#site-schedule-description")?.textContent,
    "Controls shared by playlists that use this site.");
  assert.equal(group.content.children.length, 1);
  dom.window.close();
});

test("page headers render a named title, associated description, metadata, and actions", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const { document } = dom.window;
  const action = document.createElement("a");
  action.href = "#capture-site-editor";
  action.textContent = "Add site";
  const header = createPageHeader({
    eyebrow: "Sites",
    title: "Capture sites",
    titleLevel: "h2",
    titleId: "sites-title",
    description: "Register pages and review their screenshot schedules.",
    metadata: ["12 sites", "Updated just now"],
    actions: [action],
    actionsLabel: "Capture site actions",
    ownerDocument: document,
  });
  document.body.append(header);

  const title = requiredMatch<HTMLHeadingElement>(header, "h2");
  const description = requiredMatch<HTMLElement>(header, ".page-header__description");
  const actions = requiredMatch<HTMLElement>(header, ".page-header__actions");
  assert.equal(header.tagName, "HEADER");
  assert.equal(title.textContent, "Capture sites");
  assert.equal(title.id, "sites-title");
  assert.equal(title.getAttribute("aria-describedby"), description.id);
  assert.match(description.textContent, /review their screenshot schedules/);
  assert.deepEqual([...header.querySelectorAll(".page-header__meta span")].map((item) => item.textContent), ["12 sites", "Updated just now"]);
  assert.equal(actions.getAttribute("role"), "group");
  assert.equal(actions.getAttribute("aria-label"), "Capture site actions");
  assert.equal(actions.querySelector("a"), action, "the caller's native action remains intact");
  dom.window.close();
});

test("toolbars group labeled native controls without imposing composite toolbar keyboard behavior", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const { document } = dom.window;
  const search = document.createElement("label");
  search.textContent = "Search sites";
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  search.append(searchInput);
  const status = document.createElement("label");
  status.textContent = "Status";
  const statusSelect = document.createElement("select");
  status.append(statusSelect);
  const toolbar = createToolbar({
    label: "Capture site filters",
    groups: [
      { label: "Site search", items: [search] },
      { label: "Site status", items: [status] },
    ],
    className: "capture-filters",
    ownerDocument: document,
  });

  assert.equal(toolbar.getAttribute("role"), "group");
  assert.equal(toolbar.getAttribute("aria-label"), "Capture site filters");
  assert.notEqual(toolbar.getAttribute("role"), "toolbar", "ordinary controls do not claim composite toolbar behavior");
  assert.deepEqual([...toolbar.querySelectorAll(".toolbar__group")].map((group) => group.getAttribute("aria-label")), ["Site search", "Site status"]);
  assert.deepEqual([...toolbar.querySelectorAll("input, select")], [searchInput, statusSelect]);
  assert.equal(toolbar.classList.contains("toolbar"), true);
  assert.equal(toolbar.classList.contains("capture-filters"), true);
  dom.window.close();
});

test("page header status can be updated and cleared without rebuilding its title", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const header = createPageHeader({ title: "Devices", ownerDocument: dom.window.document });
  const metadata = requiredMatch<HTMLElement>(header, ".page-header__meta");
  assert.equal(metadata.hidden, true);
  assert.equal(metadata.getAttribute("role"), "status");
  assert.equal(metadata.getAttribute("aria-live"), "polite");

  setPageHeaderMetadata(header, ["10 devices", "2 awaiting approval"]);
  assert.equal(metadata.hidden, false);
  assert.deepEqual([...metadata.querySelectorAll("span")].map((item) => item.textContent), ["10 devices", "2 awaiting approval"]);
  assert.equal(header.querySelector("h1")?.textContent, "Devices");

  setPageHeaderMetadata(header, []);
  assert.equal(metadata.hidden, true);
  assert.equal(metadata.children.length, 0);
  dom.window.close();
});

test("busy button state disables duplicate actions and restores the original label", () => {
  const dom = new JSDOM("<!doctype html><html><body><button>Save changes</button><p role='status'></p></body></html>");
  const button = requiredMatch<HTMLButtonElement>(dom.window.document, "button");
  const status = requiredMatch<HTMLElement>(dom.window.document, "[role=status]");
  const finish = beginButtonBusy(button, "Saving changes…", status);

  assert.equal(button.disabled, true);
  assert.equal(button.textContent, "Saving changes…");
  assert.equal(status.textContent, "Saving changes…");
  finish();
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "Save changes");
  assert.equal(status.textContent, "");
  dom.window.close();
});
