import { parseApiDashboardConfig, sourceConfigErrors, type SourceConfig, type SourceFieldName } from "../../src/api-dashboard/config.ts";
import { createFormField, type FormFieldComponent } from "./ui-primitives.ts";

let generatedID = 0;
const formFields = new WeakMap<Element, FormFieldComponent>();

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
}

function newSource(existing: SourceConfig[]): SourceConfig {
  let id: string;
  do { id = `source-${Date.now().toString(36)}-${(++generatedID).toString(36)}`; }
  while (existing.some((source) => source.id === id));
  return { id, provider: "uptime-kuma", display_name: "", enabled: true, hostname: "", poll_interval_seconds: 60 };
}

function setFieldError(row: HTMLElement, field: SourceFieldName, message?: string): void {
  const control = row.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-source-field="${field}"]`);
  const error = row.querySelector<HTMLElement>(`[data-source-error="${field}"]`);
  if (!error) return;
  const component = control ? formFields.get(control) : undefined;
  if (component) {
    component.setError(message);
    return;
  }
  error.textContent = message ?? "";
  error.hidden = !message;
}

export interface ApiDashboardSourceEditor {
  getSources(): SourceConfig[];
  setSources(sources: SourceConfig[]): void;
  validate(): boolean;
  syncAdvanced(): void;
}

/** Structured source controls and an optional JSON editor share one validated source model. */
export function createApiDashboardSourceEditor(container: HTMLElement, initialSources: SourceConfig[], advancedJSON?: HTMLTextAreaElement): ApiDashboardSourceEditor {
  const editorID = ++generatedID;
  const rowsContainer = container.querySelector<HTMLElement>("[data-source-rows]") ?? container;
  const error = container.querySelector<HTMLElement>("[data-source-editor-error]");
  let sources = initialSources.length ? initialSources.map((source) => ({ ...source })) : [newSource([])];

  function readSources(): SourceConfig[] {
    return [...rowsContainer.querySelectorAll<HTMLElement>("[data-dashboard-source]")].map((row) => {
      const value = (field: string) => row.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-source-field="${field}"]`)!;
      const source: SourceConfig = {
        ...sources.find((existing) => existing.id === value("id").value),
        id: value("id").value,
        provider: value("provider").value as SourceConfig["provider"],
        display_name: value("display_name").value,
        enabled: (value("enabled") as HTMLInputElement).checked,
        hostname: value("hostname").value,
      };
      const slug = value("slug").value;
      if (slug || sources.some((existing) => existing.id === source.id && Object.hasOwn(existing, "slug"))) source.slug = slug;
      source.poll_interval_seconds = Number(value("poll_interval_seconds").value);
      return source;
    });
  }

  function updateProvider(row: HTMLElement): void {
    const provider = row.querySelector<HTMLSelectElement>('[data-source-field="provider"]')!;
    const slugField = row.querySelector<HTMLElement>("[data-slug-field]")!;
    const relevant = provider.value === "uptime-kuma";
    slugField.hidden = !relevant;
    const slug = row.querySelector<HTMLInputElement>('[data-source-field="slug"]')!;
      slug.hidden = !relevant;
    slug.required = relevant;
    row.classList.toggle("source-editor-row--disabled", !row.querySelector<HTMLInputElement>('[data-source-field="enabled"]')!.checked);
  }

  function render(): void {
    rowsContainer.querySelectorAll("[data-dashboard-source]").forEach((row) => row.remove());
    const rows = sources.map((source, index) => {
      const row = element("fieldset", undefined, "source-editor-row");
      row.dataset.dashboardSource = "true";
      row.dataset.sourceIndex = String(index);
      const legend = element("legend", `Source ${index + 1}`);
      row.append(legend);
      const id = element("input");
      id.type = "hidden";
      id.value = source.id;
      id.dataset.sourceField = "id";
      id.name = "id";
      row.append(id);

      const provider = element("select", undefined, "field-control");
      provider.dataset.sourceField = "provider";
      provider.name = "provider";
      for (const [value, label] of [["uptime-kuma", "Uptime Kuma"], ["atlassian-statuspage", "Atlassian Statuspage"]]) {
        const option = element("option", label) as HTMLOptionElement;
        option.value = value;
        option.selected = source.provider === value;
        provider.append(option);
      }
      const providerField = createFormField("Provider", provider, {
        id: `api-source-editor-${editorID}-${index}-provider`, ownerDocument: document,
      });
      providerField.element.querySelector<HTMLElement>(".form-field__error")!.dataset.sourceError = "provider";
      formFields.set(provider, providerField);
      row.append(providerField.element);

      for (const [field, label, value, maxLength] of [
        ["display_name", "Display name", source.display_name, 100],
        ["hostname", "Hostname", source.hostname, 253],
      ] as const) {
        const input = element("input", undefined, "field-control");
        input.type = "text";
        input.value = value;
        input.maxLength = maxLength;
        input.required = true;
        input.autocomplete = "off";
        input.dataset.sourceField = field;
        input.name = field;
        const fieldComponent = createFormField(label, input, {
          id: `api-source-editor-${editorID}-${index}-${field}`,
          description: field === "hostname" ? "Use the public hostname without a path." : undefined,
          ownerDocument: document,
        });
        fieldComponent.element.querySelector<HTMLElement>(".form-field__error")!.dataset.sourceError = field;
        formFields.set(input, fieldComponent);
        row.append(fieldComponent.element);
      }

      const slug = element("input", undefined, "field-control");
      slug.type = "text";
      slug.value = source.slug ?? "";
      slug.maxLength = 64;
      slug.autocomplete = "off";
      slug.dataset.sourceField = "slug";
      slug.name = "slug";
      const slugField = createFormField("Status-page slug", slug, {
        id: `api-source-editor-${editorID}-${index}-slug`,
        description: "Required for Uptime Kuma sources.",
        ownerDocument: document,
      });
      slugField.element.dataset.slugField = "true";
      slugField.element.querySelector<HTMLElement>(".form-field__error")!.dataset.sourceError = "slug";
      formFields.set(slug, slugField);
      row.append(slugField.element);

      const pollInterval = element("select", undefined, "field-control");
      pollInterval.dataset.sourceField = "poll_interval_seconds";
      pollInterval.name = "poll_interval_seconds";
      for (const [value, label] of [[60, "Every dashboard capture (at least every minute)"], [300, "At least every 5 minutes (staggered)"]] as const) {
        const option = element("option", label) as HTMLOptionElement;
        option.value = String(value);
        option.selected = (source.poll_interval_seconds ?? 60) === value;
        pollInterval.append(option);
      }
      const pollIntervalField = createFormField("Source poll interval", pollInterval, {
        description: "Five-minute sources on dashboards that capture every minute are spread across stable minute slots, which can add up to four minutes after the interval. Upstream cache directives can require earlier validation.",
        ownerDocument: document,
      });
      pollIntervalField.element.querySelector<HTMLElement>(".form-field__error")!.dataset.sourceError = "poll_interval_seconds";
      formFields.set(pollInterval, pollIntervalField);
      row.append(pollIntervalField.element);

      const enabled = element("input");
      enabled.type = "checkbox";
      enabled.checked = source.enabled;
      enabled.dataset.sourceField = "enabled";
      enabled.name = "enabled";
      const enabledField = createFormField("Enabled", enabled, {
        id: `api-source-editor-${editorID}-${index}-enabled`,
        controlFirst: true,
        className: "form-field--choice source-editor-enabled",
        ownerDocument: document,
      });
      row.append(enabledField.element);

      const idError = element("p", undefined, "field-error form-field__error");
      idError.id = `api-source-editor-${editorID}-${index}-id-error`;
      idError.dataset.sourceError = "id";
      idError.hidden = true;
      idError.setAttribute("role", "alert");
      row.append(idError);

      const actions = element("div", undefined, "source-editor-row__actions");
      for (const [key, label, disabled] of [
        ["up", "Move up", index === 0], ["down", "Move down", index === sources.length - 1], ["remove", "Remove source", false],
      ] as const) {
        const action = element("button", label, "button button--quiet");
        action.type = "button";
        action.disabled = disabled;
        action.dataset[`moveSource${key === "up" ? "Up" : key === "down" ? "Down" : "Remove"}`] = "true";
        if (key === "remove") action.dataset.removeDashboardSource = "true";
        actions.append(action);
      }
      row.append(actions);
      updateProvider(row);
      return row;
    });
    rowsContainer.append(...rows);
    if (error) {
      error.textContent = sources.length > 30 ? "A dashboard can contain up to 30 sources." : "";
      error.hidden = sources.length <= 30;
    }
    syncAdvanced();
  }

  function syncAdvanced(): void {
    if (advancedJSON) advancedJSON.value = JSON.stringify(readSources(), null, 2);
  }

  function validate(): boolean {
    const rows = [...rowsContainer.querySelectorAll<HTMLElement>("[data-dashboard-source]")];
    let valid = rows.length >= 1 && rows.length <= 30;
    const seen = new Set<string>();
    const currentSources = readSources();
    rows.forEach((row, index) => {
      const source = currentSources[index];
      const fieldErrors = sourceConfigErrors(source);
      if (seen.has(source.id)) fieldErrors.id = "Source IDs must be unique.";
      seen.add(source.id);
      for (const field of ["id", "provider", "display_name", "enabled", "hostname", "slug", "poll_interval_seconds"] as SourceFieldName[]) {
        setFieldError(row, field, fieldErrors[field]);
        if (fieldErrors[field]) valid = false;
      }
    });
    if (rows.length < 1) valid = false;
    if (rows.length > 30) valid = false;
    if (error) {
      error.textContent = rows.length < 1 ? "Add at least one source." : rows.length > 30 ? "A dashboard can contain up to 30 sources." : "";
      error.hidden = rows.length >= 1 && rows.length <= 30;
    }
    try { parseApiDashboardConfig({ sources: readSources(), width: 1920, height: 1080 }); }
    catch { valid = false; }
    return valid;
  }

  function setSources(nextSources: SourceConfig[]): void {
    sources = nextSources.map((source) => ({ ...source }));
    render();
  }

  container.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const row = target.closest<HTMLElement>("[data-dashboard-source]");
    if (target.closest("[data-add-dashboard-source]")) {
      if (sources.length < 30) setSources([...readSources(), newSource(readSources())]);
      return;
    }
    if (!row) return;
    const index = Number(row.dataset.sourceIndex);
    const current = readSources();
    if (target.closest("[data-remove-dashboard-source]")) current.splice(index, 1);
    else if (target.closest("[data-move-source-up]")) [current[index - 1], current[index]] = [current[index], current[index - 1]];
    else if (target.closest("[data-move-source-down]")) [current[index + 1], current[index]] = [current[index], current[index + 1]];
    else return;
    setSources(current);
    container.dispatchEvent(new Event("input", { bubbles: true }));
  });
  container.addEventListener("input", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return;
    const row = target.closest<HTMLElement>("[data-dashboard-source]");
    if (!row) return;
    if (target.dataset.sourceField === "enabled") updateProvider(row);
    validate();
    syncAdvanced();
  });
  container.addEventListener("change", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLSelectElement)) return;
    const row = target.closest<HTMLElement>("[data-dashboard-source]");
    if (row && target.dataset.sourceField === "provider") {
      updateProvider(row);
      validate();
      syncAdvanced();
    }
  });

  if (advancedJSON) {
    advancedJSON.value = JSON.stringify(sources, null, 2);
    advancedJSON.addEventListener("change", () => {
      try {
        const parsed: unknown = JSON.parse(advancedJSON.value);
        if (!Array.isArray(parsed)) throw new Error("Sources must be a JSON array.");
        parseApiDashboardConfig({ sources: parsed, width: 1920, height: 1080 });
        setSources(parsed as SourceConfig[]);
        if (error) { error.textContent = ""; error.hidden = true; }
      } catch (caught) {
        if (error) {
          error.textContent = caught instanceof Error ? caught.message : "Source JSON is invalid.";
          error.hidden = false;
        }
      }
    });
  }
  render();
  return { getSources: readSources, setSources, validate, syncAdvanced };
}
