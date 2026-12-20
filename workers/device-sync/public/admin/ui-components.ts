import { createSingleFlight } from "./single-flight.ts";
import { formatTimestamp } from "./admin-formatters.ts";
import {
  createDefinitionList,
  inlineCode,
  linkButton,
  button,
  node,
  statusBadge,
  type DefinitionListItem,
} from "./ui-primitives.ts";
import type { PlaylistSyncState } from "../../src/playlist-sync-state.ts";

export type ScreenshotQuality = "complete" | "incomplete" | "uncertain";
export type ScreenshotQualityReason = "loading" | "missing_content" | "authentication" | "layout" | "other";

export interface ScreenshotQualityReviewOptions {
  value?: ScreenshotQuality | null;
  reason?: ScreenshotQualityReason | null;
  ownerDocument?: Document;
  onSave(quality: ScreenshotQuality, reason: ScreenshotQualityReason | null): void | Promise<void>;
}

let generatedQualityReviewID = 0;

/** Render a reusable, accessible control for human review of captured page completeness. */
export function createScreenshotQualityReview(options: ScreenshotQualityReviewOptions): HTMLElement {
  const ownerDocument = options.ownerDocument ?? document;
  const id = `screenshot-quality-review-${++generatedQualityReviewID}`;
  const fieldset = node("fieldset", undefined, "screenshot-quality-review", ownerDocument);
  fieldset.append(node("legend", "Screenshot completeness", undefined, ownerDocument));

  const label = node("label", "Review label", "screenshot-quality-review__label", ownerDocument);
  const select = node("select", undefined, "field-control screenshot-quality-review__select", ownerDocument);
  select.id = id;
  select.setAttribute("aria-label", "Screenshot completeness");
  select.required = true;
  const empty = node("option", "Choose a review label", undefined, ownerDocument);
  empty.value = "";
  select.append(empty);
  const labels: Array<[ScreenshotQuality, string]> = [
    ["complete", "Complete"],
    ["incomplete", "Incomplete"],
    ["uncertain", "Uncertain"],
  ];
  for (const [quality, text] of labels) {
    const option = node("option", text, undefined, ownerDocument);
    option.value = quality;
    select.append(option);
  }
  if (options.value) select.value = options.value;
  label.append(select);

  const reasonLabel = node("label", "Incomplete reason (optional)", "screenshot-quality-review__reason-label", ownerDocument);
  const reasonSelect = node("select", undefined, "field-control screenshot-quality-review__reason", ownerDocument);
  reasonSelect.setAttribute("aria-label", "Incomplete screenshot reason");
  const noReason = node("option", "Choose a reason", undefined, ownerDocument);
  noReason.value = "";
  reasonSelect.append(noReason);
  const reasons: Array<[ScreenshotQualityReason, string]> = [
    ["loading", "Page still loading"],
    ["missing_content", "Important content missing"],
    ["authentication", "Login or access screen"],
    ["layout", "Layout or clipping problem"],
    ["other", "Other issue"],
  ];
  for (const [reason, text] of reasons) {
    const option = node("option", text, undefined, ownerDocument);
    option.value = reason;
    reasonSelect.append(option);
  }
  if (options.reason) reasonSelect.value = options.reason;
  reasonLabel.append(reasonSelect);
  reasonLabel.hidden = select.value !== "incomplete";
  select.addEventListener("change", () => {
    reasonLabel.hidden = select.value !== "incomplete";
    if (select.value !== "incomplete") reasonSelect.value = "";
  });

  const save = button("Save review", "secondary", ownerDocument);
  const status = node("p", options.value ? `Latest screenshot reviewed as ${options.value}.` : "No completeness review recorded.",
    "screenshot-quality-review__status", ownerDocument);
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  save.addEventListener("click", () => { void submit(); });
  fieldset.append(label, reasonLabel, save, status);

  async function submit() {
    const quality = select.value;
    if (!labels.some(([value]) => value === quality)) {
      status.textContent = "Choose a screenshot completeness label before saving.";
      status.setAttribute("role", "status");
      return;
    }
    save.disabled = true;
    save.textContent = "Saving review…";
    status.textContent = "Saving screenshot review…";
    status.setAttribute("role", "status");
    try {
      const reason = reasons.some(([value]) => value === reasonSelect.value)
        ? reasonSelect.value as ScreenshotQualityReason : null;
      await options.onSave(quality as ScreenshotQuality, quality === "incomplete" ? reason : null);
      status.textContent = `Review saved as ${quality}.`;
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "Screenshot review could not be saved.";
      status.setAttribute("role", "alert");
    } finally {
      save.disabled = false;
      save.textContent = "Save review";
    }
  }

  return fieldset;
}

export interface BrandLockupOptions {
  brandName?: string;
  markSrc?: string;
  orientation?: "horizontal" | "stacked";
  ownerDocument?: Document;
}

/** Render the Ribbonfish mark and wordmark as one reusable identity component. */
export function createBrandLockup(options: BrandLockupOptions = {}): HTMLElement {
  const ownerDocument = options.ownerDocument ?? document;
  const orientation = options.orientation ?? "horizontal";
  const lockup = node("span", undefined, `brand-lockup brand-lockup--${orientation}`, ownerDocument);
  const mark = node("img", undefined, "brand-lockup__mark", ownerDocument);
  mark.src = options.markSrc ?? "/admin/ribbonfish-mark.svg";
  mark.alt = "";
  mark.width = 56;
  mark.height = 45;
  mark.decoding = "async";
  lockup.append(mark, node("span", options.brandName ?? "Ribbonfish", "brand-lockup__name", ownerDocument));
  return lockup;
}

export interface LoadingIndicatorOptions {
  defaultLabel?: string;
  imageSrc?: string;
  ownerDocument?: Document;
}

export interface LoadingIndicatorComponent {
  element: HTMLElement;
  begin(label?: string): () => void;
  isLoading(): boolean;
}

export interface RefreshCoordinatorOptions<T> {
  operation(): Promise<T>;
  hasUnsavedChanges(): boolean;
  confirmDiscard(): boolean;
  loading: LoadingIndicatorComponent;
  isSkipped?(result: T): boolean;
  onSkipped?(): void;
}

export interface RefreshActions<T> {
  initial(): Promise<T | undefined>;
  manual(): Promise<T | undefined>;
}

/** Coordinate the one initial load and explicit refreshes, with shared in-flight work and busy feedback. */
export function createRefreshCoordinator<T>(options: RefreshCoordinatorOptions<T>): RefreshActions<T> {
  const operation = createSingleFlight(async () => {
    const result = await options.operation();
    if (options.isSkipped?.(result)) options.onSkipped?.();
    return result;
  });
  const run = async (mode: "initial" | "manual") => {
    if (options.hasUnsavedChanges()) {
      if (mode === "initial") return undefined;
      if (!options.confirmDiscard()) return undefined;
    }

    const finishLoading = options.loading.begin(mode === "initial" ? "Loading Ribbonfish…" : "Refreshing Ribbonfish…");
    try {
      return await operation();
    } finally {
      finishLoading();
    }
  };
  return {
    initial: () => run("initial"),
    manual: () => run("manual"),
  };
}

/** A shared mascot status overlay that remains visible until every operation finishes. */
export function createLoadingIndicator(options: LoadingIndicatorOptions = {}): LoadingIndicatorComponent {
  const ownerDocument = options.ownerDocument ?? document;
  const defaultLabel = options.defaultLabel ?? "Loading Ribbonfish…";
  const element = node("div", undefined, "loading-indicator ribbonfish-loading", ownerDocument);
  element.hidden = true;
  element.setAttribute("role", "status");
  element.setAttribute("aria-live", "polite");
  element.setAttribute("aria-atomic", "true");

  const image = node("img", undefined, "loading-indicator__mascot", ownerDocument);
  image.src = options.imageSrc ?? "/admin/ribbonfish-loading.svg";
  image.alt = "";
  image.width = 128;
  image.height = 70;
  const label = node("span", defaultLabel, "loading-indicator__label", ownerDocument);
  element.append(image, label);

  const activeOperations: Array<{ label: string }> = [];
  const update = () => {
    element.hidden = activeOperations.length === 0;
    label.textContent = activeOperations.at(-1)?.label ?? defaultLabel;
  };

  return {
    element,
    begin(nextLabel = defaultLabel) {
      const operation = { label: nextLabel };
      activeOperations.push(operation);
      update();
      let finished = false;
      return () => {
        if (finished) return;
        finished = true;
        const index = activeOperations.indexOf(operation);
        if (index >= 0) activeOperations.splice(index, 1);
        update();
      };
    },
    isLoading: () => activeOperations.length > 0,
  };
}

export interface SidebarControllerOptions {
  shell: HTMLElement;
  sidebar: HTMLElement;
  toggleButton: HTMLButtonElement;
  initialExpanded?: boolean;
}

export interface SidebarController {
  expand(): void;
  collapse(): void;
  toggle(): void;
  dispose(): void;
}

export interface PageHeaderOptions {
  eyebrow?: string;
  title: string;
  titleId?: string;
  titleLevel?: "h1" | "h2" | "h3";
  description?: string;
  metadata?: string[];
  actions?: HTMLElement[];
  actionsLabel?: string;
  ownerDocument?: Document;
}

let generatedPageHeaderDescriptionID = 0;

/** Render a reusable page heading with optional context and native actions. */
export function createPageHeader(options: PageHeaderOptions): HTMLElement {
  const ownerDocument = options.ownerDocument ?? document;
  const header = node("header", undefined, "page-header", ownerDocument);
  const content = node("div", undefined, "page-header__content", ownerDocument);

  if (options.eyebrow) content.append(node("p", options.eyebrow, "eyebrow", ownerDocument));

  const title = node(options.titleLevel ?? "h1", options.title, "page-header__title", ownerDocument);
  if (options.titleId) title.id = options.titleId;
  content.append(title);

  if (options.description) {
    const description = node("p", options.description, "page-header__description", ownerDocument);
    description.id = `page-header-description-${++generatedPageHeaderDescriptionID}`;
    title.setAttribute("aria-describedby", description.id);
    content.append(description);
  }

  const metadata = node("div", undefined, "page-header__meta", ownerDocument);
  metadata.setAttribute("role", "status");
  metadata.setAttribute("aria-live", "polite");
  options.metadata?.forEach((item) => metadata.append(node("span", item, undefined, ownerDocument)));
  metadata.hidden = !options.metadata?.length;
  content.append(metadata);

  header.append(content);
  if (options.actions?.length) {
    const actions = node("div", undefined, "page-header__actions", ownerDocument);
    actions.setAttribute("role", "group");
    actions.setAttribute("aria-label", options.actionsLabel ?? "Page actions");
    actions.append(...options.actions);
    header.append(actions);
  }

  return header;
}

/** Update the page's concise live status without rebuilding its heading or actions. */
export function setPageHeaderMetadata(header: HTMLElement, items: string[]): void {
  const metadata = header.querySelector<HTMLElement>(".page-header__meta");
  if (!metadata) return;
  metadata.replaceChildren(...items.map((item) => node("span", item, undefined, header.ownerDocument)));
  metadata.hidden = items.length === 0;
}

export interface ToolbarGroupOptions {
  label: string;
  items: HTMLElement[];
  alignEnd?: boolean;
}

export interface ToolbarOptions {
  label: string;
  groups: ToolbarGroupOptions[];
  className?: string;
  ownerDocument?: Document;
}

/** Group independent controls in source order without adding composite keyboard behavior. */
export function createToolbar(options: ToolbarOptions): HTMLElement {
  const ownerDocument = options.ownerDocument ?? document;
  const className = ["toolbar", options.className].filter(Boolean).join(" ");
  const toolbar = node("div", undefined, className, ownerDocument);
  toolbar.setAttribute("role", "group");
  toolbar.setAttribute("aria-label", options.label);

  options.groups.forEach((groupOptions) => {
    const group = node("div", undefined, `toolbar__group${groupOptions.alignEnd ? " toolbar__group--end" : ""}`, ownerDocument);
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", groupOptions.label);
    group.append(...groupOptions.items);
    toolbar.append(group);
  });

  return toolbar;
}

export interface ActionGroupOptions {
  label: string;
  className?: string;
  ownerDocument?: Document;
}

/** Group an entity's actions with a name that remains meaningful to assistive technology. */
export function createActionGroup(actions: HTMLElement[], options: ActionGroupOptions): HTMLElement {
  const ownerDocument = options.ownerDocument ?? document;
  const className = ["action-group", options.className].filter(Boolean).join(" ");
  const group = node("div", undefined, className, ownerDocument);
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", options.label);
  group.append(...actions);
  return group;
}

export interface RecordCardOptions {
  title: string | HTMLElement;
  fields: DefinitionListItem[];
  status?: HTMLElement;
  actions?: HTMLElement;
  hiddenFields?: string[];
  className?: string;
  ownerDocument?: Document;
}

export interface RecordFocusSnapshot {
  recordId: string;
  actionId: string;
  container: HTMLElement;
}

export interface RecordFocusManagerOptions {
  /** Stable roots whose record markup may be replaced during a refresh. */
  containers: HTMLElement[];
  /** Focus this stable target when the captured record is no longer present. */
  fallbackTarget?: HTMLElement;
  /** Resolve a fallback target after renderers that replace their heading node. */
  getFallbackTarget?: () => HTMLElement | null;
  /** Focus this action on the same record when the original action disappeared. */
  fallbackActionId?: string;
}

export interface RecordFocusManager {
  capture(): RecordFocusSnapshot | null;
  restore(snapshot: RecordFocusSnapshot | null): boolean;
}

/** Preserve focus by stable record and action keys while a responsive record list is rebuilt. */
export function createRecordFocusManager(options: RecordFocusManagerOptions): RecordFocusManager {
  const findByData = (root: ParentNode, selector: string, dataName: string, value: string): HTMLElement | null =>
    [...root.querySelectorAll<HTMLElement>(selector)].find((element) => element.dataset[dataName] === value) ?? null;

  const canFocus = (element: HTMLElement | null): element is HTMLElement =>
    Boolean(element && !element.hasAttribute("disabled") && !element.hidden);

  const openAncestorDisclosures = (target: HTMLElement, record: HTMLElement) => {
    for (let ancestor = target.parentElement; ancestor && record.contains(ancestor); ancestor = ancestor.parentElement) {
      if (ancestor.localName === "details" && !(target.localName === "summary" && target.parentElement === ancestor)) {
        (ancestor as HTMLDetailsElement).open = true;
      }
    }
  };

  return {
    capture() {
      const activeElement = options.containers[0]?.ownerDocument.activeElement;
      if (!activeElement) return null;
      const container = options.containers.find((candidate) => candidate.contains(activeElement));
      if (!container) return null;
      const record = activeElement.closest<HTMLElement>("[data-record-id]");
      const action = activeElement.closest<HTMLElement>("[data-record-action]");
      if (!record || !action || !container.contains(record) || !container.contains(action)) return null;
      const recordId = record.dataset.recordId;
      const actionId = action.dataset.recordAction;
      if (!recordId || !actionId) return null;
      return { recordId, actionId, container };
    },
    restore(snapshot) {
      if (!snapshot) return false;
      const containers = [snapshot.container, ...options.containers.filter((container) => container !== snapshot.container)];
      const records = containers.flatMap((container) => {
        const record = findByData(container, "[data-record-id]", "recordId", snapshot.recordId);
        return record ? [record] : [];
      });
      const focusInRecord = (record: HTMLElement, actionId: string): boolean => {
        const target = findByData(record, "[data-record-action]", "recordAction", actionId);
        if (!canFocus(target)) return false;
        openAncestorDisclosures(target, record);
        target.focus({ preventScroll: true });
        return record.ownerDocument.activeElement === target;
      };
      for (const record of records) {
        if (focusInRecord(record, snapshot.actionId)) return true;
      }
      if (options.fallbackActionId) {
        for (const record of records) {
          if (focusInRecord(record, options.fallbackActionId)) return true;
        }
      }
      const fallbackTarget = options.getFallbackTarget?.() ?? options.fallbackTarget;
      if (fallbackTarget) {
        if (!fallbackTarget.hasAttribute("tabindex")) fallbackTarget.tabIndex = -1;
        fallbackTarget.focus({ preventScroll: true });
        return fallbackTarget.ownerDocument.activeElement === fallbackTarget;
      }
      return false;
    },
  };
}

/** Render the common responsive record card used by playlist, device, and activity lists. */
export function createRecordCard(options: RecordCardOptions): HTMLElement {
  const ownerDocument = options.ownerDocument ?? document;
  const card = node("article", undefined, options.className ?? "data-card", ownerDocument);
  const header = node("div", undefined, "data-card__header", ownerDocument);
  const heading = node("h3", undefined, undefined, ownerDocument);
  if (typeof options.title === "string") heading.textContent = options.title;
  else heading.append(options.title);
  header.append(heading);
  if (options.status) header.append(options.status);
  card.append(header);

  const hiddenFields = new Set(options.hiddenFields ?? []);
  const visibleFields = options.fields.filter(({ label }) => !hiddenFields.has(label));
  if (visibleFields.length) {
    card.append(createDefinitionList(visibleFields, {
      className: "data-card__details",
      ownerDocument,
    }));
  }
  if (options.actions) card.append(options.actions);
  return card;
}

export interface PlaylistSyncStatusOptions {
  state: PlaylistSyncState;
  appliedRevision?: string | number | null;
  activeRevision?: string | number | null;
  ownerDocument?: Document;
}

const PLAYLIST_SYNC_PRESENTATION: Record<PlaylistSyncState, { label: string; tone: string }> = {
  in_sync: { label: "In sync", tone: "success" },
  behind: { label: "Behind active playlist", tone: "warning" },
  unreported: { label: "Not reported", tone: "neutral" },
  no_active_revision: { label: "No active revision", tone: "neutral" },
  disabled: { label: "Disabled", tone: "neutral" },
};

/** Present playlist delivery state consistently in device details and readiness recipients. */
export function createPlaylistSyncStatus(options: PlaylistSyncStatusOptions): HTMLElement {
  const ownerDocument = options.ownerDocument ?? document;
  const presentation = PLAYLIST_SYNC_PRESENTATION[options.state];
  const component = node("div", undefined, `playlist-sync-status playlist-sync-status--${options.state}`, ownerDocument);
  component.setAttribute("role", "group");
  component.setAttribute("aria-label", "Playlist sync status");
  component.append(statusBadge(presentation.label, presentation.tone, ownerDocument));

  const hasRevisions = options.appliedRevision !== null && options.appliedRevision !== undefined &&
    options.activeRevision !== null && options.activeRevision !== undefined;
  if (hasRevisions && (options.state === "in_sync" || options.state === "behind")) {
    const applied = String(options.appliedRevision);
    const active = String(options.activeRevision);
    const revisions = createDefinitionList([
      { label: "Applied", value: inlineCode(applied.length > 18 ? `${applied.slice(0, 10)}…${applied.slice(-6)}` : applied, { ownerDocument }) },
      { label: "Active", value: inlineCode(active.length > 18 ? `${active.slice(0, 10)}…${active.slice(-6)}` : active, { ownerDocument }) },
    ], { className: "playlist-sync-status__revisions", ownerDocument });
    revisions.querySelectorAll("code").forEach((code, index) => {
      code.title = index === 0 ? applied : active;
    });
    component.append(revisions);
  }
  return component;
}

/** Add optional collapse/reveal behavior while leaving native navigation links intact. */
export function createSidebarController(options: SidebarControllerOptions): SidebarController {
  const { shell, sidebar, toggleButton } = options;
  const ownerDocument = sidebar.ownerDocument;
  if (!sidebar.id) throw new Error("Sidebar navigation must have an id.");
  if (toggleButton.getAttribute("aria-controls") !== sidebar.id) {
    throw new Error("Sidebar toggle must reference the navigation id with aria-controls.");
  }

  let disposed = false;
  const setExpanded = (expanded: boolean) => {
    if (disposed) throw new Error("Sidebar controller has been disposed.");
    if (!expanded && sidebar.contains(ownerDocument.activeElement)) toggleButton.focus();
    sidebar.hidden = !expanded;
    toggleButton.setAttribute("aria-expanded", String(expanded));
    shell.classList.toggle("management-shell--nav-collapsed", !expanded);
  };
  const isHidden = () => Boolean(sidebar.hidden);
  const onToggle = () => setExpanded(isHidden());

  toggleButton.type = "button";
  toggleButton.addEventListener("click", onToggle);
  toggleButton.hidden = false;
  setExpanded(options.initialExpanded ?? !isHidden());

  return {
    expand: () => setExpanded(true),
    collapse: () => setExpanded(false),
    toggle: () => setExpanded(isHidden()),
    dispose() {
      if (disposed) return;
      toggleButton.removeEventListener("click", onToggle);
      disposed = true;
      sidebar.hidden = false;
      shell.classList.remove("management-shell--nav-collapsed");
      toggleButton.setAttribute("aria-expanded", "true");
      toggleButton.hidden = true;
    },
  };
}

export type FindingCardModel = {
  key: string;
  title: string;
  severity: "action" | "review";
  evidence: string;
  updatedAt: number | null;
  action: { label: string; href: string };
};

export interface FindingCardOptions {
  ownerDocument?: Document;
}

/** Render a reusable evidence card with a clear severity and next action. */
export function renderFindingCard(finding: FindingCardModel, options: FindingCardOptions = {}): HTMLElement {
  const ownerDocument = options.ownerDocument ?? document;
  const card = node("article", undefined, `finding-card finding-card--${finding.severity}`, ownerDocument);
  card.dataset.findingKey = finding.key;
  card.setAttribute("role", "listitem");
  card.setAttribute("aria-labelledby", `finding-card-${finding.key}-title`);

  const heading = node("div", undefined, "finding-card__heading", ownerDocument);
  const title = node("h4", finding.title, undefined, ownerDocument);
  title.id = `finding-card-${finding.key}-title`;
  const badge = statusBadge(
    finding.severity === "action" ? "Action needed" : "Review",
    finding.severity === "action" ? "warning" : "neutral",
    ownerDocument,
  );
  heading.append(title, badge);

  const evidence = node("p", undefined, "finding-card__evidence", ownerDocument);
  evidence.append(node("strong", "Evidence: ", undefined, ownerDocument), ownerDocument.createTextNode(finding.evidence));
  card.append(heading, evidence);
  if (finding.updatedAt !== null) {
    card.append(node("p", `Updated ${formatTimestamp(finding.updatedAt)}`, "finding-card__updated", ownerDocument));
  }
  card.append(linkButton(finding.action.href, finding.action.label, "secondary", ownerDocument));
  return card;
}

export interface FindingListOptions extends FindingCardOptions {
  emptyMessage?: string;
}

/** Render findings as a reusable accessible list, including a useful clear state. */
export function renderFindingList(
  findings: FindingCardModel[],
  options: FindingListOptions | string = {},
): HTMLElement {
  const emptyMessage = typeof options === "string" ? options : options.emptyMessage ?? "No current issues need attention.";
  const ownerDocument = typeof options === "string" ? document : options.ownerDocument ?? document;
  if (!findings.length) return node("p", emptyMessage, "finding-list__empty", ownerDocument);
  const list = node("div", undefined, "finding-list", ownerDocument);
  list.setAttribute("role", "list");
  list.append(...findings.map((finding) => renderFindingCard(finding, { ownerDocument })));
  return list;
}
