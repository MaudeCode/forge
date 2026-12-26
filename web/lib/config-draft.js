import { signal, computed } from "./h.js";
import { clone, moveItem, repoFromPath, uuid } from "./format.js";

export const config = signal(null);
export const base = signal(null);
export const providers = signal([]);
export const sources = signal(null); // T3 projects, tracker projects with columns, and labels; loaded on demand
export const selectedModel = signal(0);
export const selectedProject = signal(0);

export const dirty = computed(
  () => !!config.value && JSON.stringify(config.value) !== JSON.stringify(base.value),
);
// Number of settings that differ between the saved config and the edits.
export const changes = computed(() => (config.value && base.value ? diff(base.value, config.value) : 0));
function diff(a, b) {
  if (a === b) return 0;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return 1;
  if (Array.isArray(a) !== Array.isArray(b) || (Array.isArray(a) && a.length !== b.length)) return 1;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  let n = 0;
  for (const k of keys) n += diff(a[k], b[k]);
  return n;
}

// Keep the baseline of local edits so a save still detects outside changes.
export function syncDraft(saved, reset) {
  if (!config.value || reset || !dirty.value) {
    config.value = clone(saved);
    base.value = clone(saved);
  }
}

export const at = (path) => path.reduce((o, k) => o?.[k], config.value);
function assign(target, path, value) {
  const [key, ...rest] = path;
  const copy = Array.isArray(target) ? [...target] : { ...target };
  copy[key] = rest.length ? assign(target[key], rest, value) : value;
  return copy;
}
export function set(path, value) {
  config.value = assign(config.value, path, value);
}
export function update(mutate) {
  const next = clone(config.value);
  mutate(next);
  config.value = next;
}

// A switch saves immediately, even while unrelated edits are pending.
export function syncToggle(section, saved) {
  for (const copy of [base, config])
    copy.value = !section
      ? assign(copy.value, ["enabled"], saved.enabled)
      : copy.value[section]
        ? assign(copy.value, [section, "enabled"], saved[section]?.enabled)
        : copy.value;
}

// Ready is the first column, done is every final column, when the tracker catalog knows the project.
export function statusesFor(trackerProjectId) {
  const columns = sources.value?.tracker.columns[trackerProjectId];
  if (!columns?.length) return { readyStatuses: ["todo"], doneStatuses: ["done"] };
  const done = columns.filter((c) => c.isFinal).map((c) => c.slug);
  return { readyStatuses: [columns.find((c) => c.slug === "todo")?.slug ?? columns.find((c) => !c.isFinal)?.slug ?? columns[0].slug], doneStatuses: done.length ? done : [columns.at(-1).slug] };
}

export function chooseModel(index, instance, slug) {
  const available = providers.value.find((p) => p.instanceId === instance)?.models || [];
  const selected =
    available.find((x) => x.slug === slug) || available.find((x) => x.isDefault) || available[0];
  if (!selected) throw new Error("No models available for that provider");
  update((c) => {
    const m = c.models[index];
    m.model = {
      instanceId: instance,
      model: selected.slug,
      options: (selected.capabilities?.optionDescriptors || [])
        .filter((d) => d.type === "select")
        .map((d) => ({
          id: d.id,
          value: d.options.find((o) => o.isDefault)?.id ?? d.currentValue ?? d.options[0]?.id,
        }))
        .filter((o) => o.value !== undefined),
    };
    if (selected.slug.includes("fable")) m.quotaWindowId = "seven_day_fable";
    else delete m.quotaWindowId;
  });
}
export function setModelOption(index, id, value) {
  update((c) => {
    const m = c.models[index];
    m.model.options = [...m.model.options.filter((o) => o.id !== id), { id, value }];
  });
}

export function addModel() {
  const provider = providers.value.find((p) => p.driver === "codex") || providers.value[0];
  if (!provider) throw new Error("No supported provider is configured in T3.");
  update((c) =>
    c.models.push({
      id: "model-" + uuid().slice(0, 8),
      name: "New model",
      automatic: false,
      maxDifficulty: "high",
      model: { instanceId: provider.instanceId, model: "", options: [] },
    }),
  );
  const index = config.value.models.length - 1;
  chooseModel(index, provider.instanceId, "");
  selectedModel.value = index;
}

// Moves a model or project in the config draft and keeps the moved one selected. Config order is their priority.
const moveIn = (key, selected) => (from, to) => {
  update((c) => (c[key] = moveItem(c[key], from, to)));
  selected.value = to;
};
export const draftActions = {
  moveModel: moveIn("models", selectedModel),
  moveProject: moveIn("projects", selectedProject),
  removeModel: (index) => {
    selectedModel.value = Math.max(0, index - 1);
    update((c) => c.models.splice(index, 1));
  },
  // A project starts from what the runtime and the tracker already know about it; everything stays editable.
  addProject: (runtime, picked) => {
    update((c) =>
      c.projects.push({
        name: runtime?.title ?? picked?.name ?? "New project",
        enabled: false,
        key: picked?.slug ?? "",
        trackerProjectId: picked?.id ?? "",
        ...(picked?.workspaceId ? { trackerWorkspaceId: picked.workspaceId } : {}),
        runtimeProjectId: runtime?.id ?? "",
        repoPath: runtime?.workspaceRoot ?? "",
        githubRepo: picked?.githubRepo ?? repoFromPath(runtime?.workspaceRoot),
        baseBranch: "main",
        ...statusesFor(picked?.id),
        priorityLabels: [],
        upstreams: [],
      }),
    );
    selectedProject.value = config.value.projects.length - 1;
  },
  removeProject: (index) => {
    selectedProject.value = Math.max(0, index - 1);
    update((c) => c.projects.splice(index, 1));
  },
  linkRuntime: (index, id) => {
    const runtime = sources.value?.runtime.find((p) => p.id === id);
    update((c) => Object.assign(c.projects[index], { runtimeProjectId: id, repoPath: runtime?.workspaceRoot ?? c.projects[index].repoPath }));
  },
  linkTracker: (index, id) => {
    const picked = sources.value?.tracker.projects.find((p) => p.id === id);
    update((c) => Object.assign(c.projects[index], { trackerProjectId: id, trackerWorkspaceId: picked?.workspaceId ?? c.projects[index].trackerWorkspaceId ?? c.tracker.workspaceId, key: picked?.slug ?? c.projects[index].key, ...statusesFor(id) }));
  },
  addUpstream: (project, entry) => update((c) => (c.projects[project].upstreams ??= []).push(entry)),
  setUpstream: (project, index, entry) => update((c) => (c.projects[project].upstreams[index] = entry)),
  removeUpstream: (project, index) => update((c) => c.projects[project].upstreams.splice(index, 1)),
};
