import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { COWTAIL_DELIVERY, DELIVERY_HINT, NOTIFICATIONS, DIFFICULTIES, PROVIDERS, WINDOW_NAMES, githubRepoPattern, releaseLink, safeLink, stateLabel, milestoneFeeds, isOpen, modelStatus, projectLink, repoLink } from "../web/lib/format.js";
import type { Token } from "./tokens.ts";
import type { Config } from "./config.ts";
import { previewEnabled, releases, reviewOffer, versioned } from "./web-native-offers.ts";
import type { WebStreamOptions } from "./web-stream.ts";

export const settings = { route: "/settings", text: "Settings", symbol: "gearshape" };
const requires = ["controls", "settings.v1"];
const input = z.strictObject({
  base: z.string().length(64).optional(),
  edits: z.array(z.strictObject({
    values: z.record(z.string().max(512), z.string().max(4096)),
    action: z.string().max(512).optional(),
  })).max(128).default([]),
}).prefault({});
type Option = { value: string; text: string };
type Field = {
  id: string; text: string; value: string; control: string; options?: Option[];
  min?: number; max?: number; step?: number; unlimited?: boolean; required?: boolean;
  available?: boolean; refresh?: boolean; immediate?: string; when?: { field: string; equals: string };
};
type Command = {
  intent: string; target: string; text: string; symbol: string; available?: boolean; denial?: string;
  destructive?: boolean; dialog?: { title: string; message: string; confirm: string };
};
type Group = {
  id: string; text: string; detail?: string; workflowFiles?: string[]; fields: Field[]; menu: Command[];
  actions: Command[]; dates?: Option[]; order?: string; parent?: string; head?: Command[]; editor?: string;
};
type Tab = { id: string; text: string; groups: Group[]; paths?: string[] };

// The only writable keys are controls offered on this exact draft. The client
// never gets a config object, an arbitrary path setter or a command endpoint.
class Registry {
  tabs: Tab[] = [];
  actions = new Map<string, () => void>();
  controls = new Map<string, { field: Field; write: (value: string) => void }>();

  tab(id: string, text: string, paths = ["/settings/" + id]) {
    const tab: Tab = { id, text, groups: [], paths };
    this.tabs.push(tab);
    return (id: string, text: string, detail?: string) => {
      const group: Group = { id, text, detail, fields: [], menu: [], actions: [] };
      tab.groups.push(group);
      return group;
    };
  }

  field(group: Group, descriptor: Field, write: (value: string) => void) {
    group.fields.push(descriptor);
    if (descriptor.available === false || descriptor.immediate) return;
    const apply = (value: string) => {
      const { control, options, min, max, step, unlimited } = descriptor;
      if (control === "chips") {
        const ids = value ? value.split(",") : [];
        if (new Set(ids).size !== ids.length || ids.some(id => !options?.some(o => o.value === id))) throw invalid();
      } else if (min !== undefined && max !== undefined) {
        const n = Number(value);
        if (!(unlimited && value === "unlimited") &&
            (!Number.isInteger(n) || String(n) !== value || n < min || n > max || (n - min) % (step ?? 1))) throw invalid();
      } else if (options && !options.some(o => o.value === value)) throw invalid();
      else if (control === "toggle" && !["true", "false"].includes(value)) throw invalid();
      else if (control === "datetime" && !z.iso.datetime({ offset: true }).safeParse(value).success) throw invalid();
      if (value.includes("\0")) throw invalid();
      write(value);
    };
    this.controls.set(descriptor.id, { field: descriptor, write: apply });
  }

  choice(group: Group, id: string, text: string, value: string, options: Option[], write: (v: string) => void,
         control = "picker", refresh = true) {
    const choices = options.length ? options : [option("unavailable", value || "Unavailable")];
    this.field(group, { id, text, value, control, options: choices, refresh, available: options.length > 0 }, write);
  }

  slots(group: Group, id: string, text: string, value: number | null, write: (v: number | null) => void, unlimited = false,
        min = unlimited ? 1 : 0, picks = [0, 1, 2, 3, 5, 10, 20]) {
    this.field(group, { id, text, value: String(value ?? "unlimited"), control: "slots", min, max: 1000000,
      options: picks.filter(n => n >= min).map(n => option(String(n), n ? String(n) : "Off")), unlimited },
      v => write(v === "unlimited" ? null : Number(v)));
  }

  action(target: string, text: string, symbol: string, apply: () => void, denial?: string, warning?: string): Command {
    if (!denial) this.actions.set(target, apply);
    return { intent: "apply", target, text, symbol, available: !denial, denial, ...(warning ? {
      destructive: true, dialog: { title: text + "?", message: warning, confirm: text },
    } : {}) };
  }

  sortable<T>(row: Group, items: T[], i: number, name: string, own: Command[], edit = true) {
    row.order = name;
    const move = (to: number) => () => items.splice(to, 0, items.splice(i, 1)[0]);
    const moves: Command[] = [];
    if (i) moves.push(this.action(row.id + ":up", "Move up", "arrow.up", move(i - 1)));
    if (i + 1 < items.length) moves.push(this.action(row.id + ":down", "Move down", "arrow.down", move(i + 1)));
    this.moves.set(row.id, { name, size: items.length, move });
    if (edit) row.head = own;
    row.menu = [...(edit ? [{ intent: "choose", target: row.id, text: "Edit", symbol: "pencil" }] : []), ...moves, ...own];
  }

  moves = new Map<string, { name: string; size: number; move: (n: number) => () => void }>();
  resolve(key: string) {
    const [source, destination] = key.split(":to:");
    if (!destination) return this.actions.get(key);
    const order = this.moves.get(source);
    if (!order || order.name !== this.moves.get(destination)?.name) return;
    const index = Number(destination.split(".").at(-1));
    return Number.isInteger(index) && index >= 0 && index < order.size ? order.move(index) : undefined;
  }

  number(group: Group, id: string, text: string, value: number | null, set: (n: number) => void, min: number, max: number, step = 1) {
    this.field(group, { id, text, value: String(value), control: "range", min, max, step }, v => set(Number(v)));
  }

  custom(group: Group, id: string, text: string, add: (value: string) => void) {
    this.field(group, { id, text, control: "text", value: "" }, v => {
      const value = v.trim();
      if (!value || ["__proto__", "constructor", "prototype"].includes(value)) throw invalid();
      add(value);
    });
  }

  text(group: Group, id: string, text: string, value: string, set: (v: string) => void) {
    this.field(group, { id, text, value, control: "text", required: true }, set);
  }
}

const invalid = () => new Error("This setting changed or is no longer available.");
const option = (value: string, text = value): Option => ({ value, text });
const link = (text: string, target: string): Command => ({ intent: "external", text, target, symbol: "arrow.up.right", available: !!target });
export type Catalog = (name: "sources" | "model-catalog") => Promise<unknown>;
const named = z.object({ id: z.string(), name: z.string() });
const sourceSchema = z.object({
  runtime: z.array(z.object({ id: z.string(), title: z.string(), workspaceRoot: z.string() })),
  tracker: z.object({ name: z.string(), workspaces: z.array(named), labels: z.array(z.string()),
    projects: z.array(named.extend({ workspaceId: z.string().optional(), slug: z.string(), githubRepo: z.string().nullish() })),
    columns: z.record(z.string(), z.array(z.object({ slug: z.string(), name: z.string(), isFinal: z.boolean().optional() }))),
  }),
});
const scalar = z.union([z.string(), z.number(), z.boolean()]);
const modelOption = z.object({ id: scalar, label: z.string().nullish(), isDefault: z.boolean().optional() });
const select = z.object({ type: z.literal("select"), id: z.string(), label: z.string().nullish(),
  currentValue: scalar.nullish(), options: z.array(modelOption) });
const modelSchema = z.object({ providers: z.array(z.object({
  instanceId: z.string(), driver: z.string(), enabled: z.boolean().optional(), installed: z.boolean().optional(),
  models: z.array(z.object({ slug: z.string(), name: z.string().nullish(), isDefault: z.boolean().optional(),
    capabilities: z.object({ optionDescriptors: z.array(z.unknown()).optional() }).nullish() })),
})) });
const quota = z.object({
  driver: z.string().optional(), capturedAt: z.string().nullish(), allowed: z.boolean().optional(),
  factoryRouting: z.object({ modelId: z.string().optional(), fableRemainingPercent: z.number().nullish() }).nullish(),
  windows: z.array(z.object({ name: z.string(), remaining: z.number().nullish(), reserved: z.number().nullish(),
    resetsAt: z.string().nullish() })).default([]),
});
const workflowRun = z.object({ id: z.number(), url: z.string() });
export const statusSchema = z.object({
  streams: z.array(z.object({ driver: z.string(), quota: quota.nullish(), reason: z.string().nullish(), quotaError: z.string().nullish(),
    models: z.array(z.object({ id: z.string(), reason: z.string().optional() })).optional() })).catch([]),
  decision: z.object({ quota: quota.nullish() }).nullish().catch(null),
  upstreams: releases.catch([]),
  repairs: z.array(z.object({
    projectId: z.string(), project: z.string(), repo: z.string(), branch: z.string(), workflow: z.string(),
    finished: workflowRun.extend({ conclusion: z.string(), failedJobs: z.array(z.string()).optional() }).nullish(),
    following: workflowRun.extend({ status: z.string() }).nullish(),
    lastRepair: z.object({ runId: z.number(), jobId: z.string(), unrepaired: z.array(z.string()), endedAt: z.string().nullish() }).nullish(),
    repairing: z.boolean(), pending: z.boolean(), checkedAt: z.string().nullish(), cooldownEndsAt: z.string().nullish(),
    hold: z.string().nullish(), checkError: z.string().nullish(),
  })).catch([]),
  sessionTickets: z.object({ rows: z.array(z.unknown()).optional(), total: z.number().optional(), at: z.string().nullish(),
    error: z.object({ message: z.string() }).nullish() }).nullish().catch(null),
  triageStreams: z.array(z.unknown()).catch([]),
  triageReports: z.array(z.object({ data: z.object({ stage: z.string() }) })).catch([]),
  milestones: z.object({ disabled: z.boolean().optional(),
    feeds: z.record(z.string(), z.object({ mode: z.string(), checkedAt: z.string().optional(), error: z.string().optional() })).optional(),
    lastEvent: z.object({ name: z.string(), transport: z.string(), jobId: z.string(), label: z.string(), receivedAt: z.string() }).nullish(),
  }).nullish().catch(null),
  jobs: z.array(z.object({ id: z.string().optional(), kind: z.string().optional(), label: z.string().optional(), createdAt: z.string().optional(), projectId: z.string().nullish(), state: z.string(), historyOnly: z.boolean().optional() })).optional(),
  discovery: z.array(z.object({ projectId: z.string(), nextAt: z.string().nullish(), lastAt: z.string().nullish() })).catch([]),
});
export function allowance(status: z.infer<typeof statusSchema>, driver: string) {
  const direct = status.decision?.quota;
  return [status.streams.find(x => x.driver === driver)?.quota, direct?.driver === driver ? direct : null]
    .filter(x => !!x).sort((a, b) => (Date.parse(b!.capturedAt ?? "") || 0) - (Date.parse(a!.capturedAt ?? "") || 0))[0];
}
type Project = Config["projects"][number];
type Watch = Project["upstreams"][number];
type Context = { capabilities: string[]; runtime: string; watchIds: Map<Watch, string>; savedWatches: Map<Watch, string>;
  savedWorkflows: Map<Project, string[]>;
  providers: z.infer<typeof modelSchema>["providers"]; now: number; sources?: z.infer<typeof sourceSchema>; status: z.infer<typeof statusSchema>; original: Map<Project, string> };

function projects(r: Registry, c: Config, { sources, status, original }: Context) {
  const group = r.tab("projects", "Projects", ["/settings", "/settings/projects"]), tracker = sources?.tracker;
  const add = group("setup", "Setup", sources ? undefined : "Catalog unavailable. Saved mappings are unchanged.");
  add.actions.push(r.action("addProject", "Add project", "plus", () => c.projects.push({
    name: "New project", enabled: false, trackerProjectId: "", runtimeProjectId: "", key: "", repoPath: "",
    githubRepo: "", baseBranch: "main", readyStatuses: ["todo"], doneStatuses: ["done"],
    priorityLabels: [], labelLimits: {}, upstreams: [], phoneValidation: false, repositoryApprovals: false, repairWorkflows: [],
  }), sources ? undefined : "Refresh to add a project"));
  c.projects.forEach((p, i) => {
    const id = "projects." + i, d = status.discovery.find(x => x.projectId === p.trackerProjectId);
    const row = group(id, p.name || "New project", d?.nextAt ? "Next discovery · " + d.nextAt :
      d?.lastAt ? "Last discovery · " + d.lastAt : "Discovery hasn’t run");
    const busy = !status.jobs || status.jobs.some(j => j.projectId && isOpen(j) &&
      (j.projectId === p.trackerProjectId || j.projectId === original.get(p)));
    r.sortable(row, c.projects, i, "projects", [
      link("Open on GitHub", repoLink(p.githubRepo)), link("Open in " + (tracker?.name ?? "tracker"), projectLink(c, p.trackerProjectId)),
      r.action(id + ":toggle", (p.enabled ? "Disable" : "Enable") + " automatic work", "power", () => p.enabled = !p.enabled),
      r.action(id + ":remove", "Remove project", "trash", () => c.projects.splice(i, 1),
        c.projects.length === 1 ? "Keep at least one project" : busy ? "Runs are still open for this project" : undefined,
        "Remove " + p.name + " and its settings when you save?"),
    ]);
    const text = (key: "name" | "repoPath" | "githubRepo" | "baseBranch" | "key", name: string) =>
      r.text(row, id + "." + key, name, p[key], v => p[key] = v);
    text("name", "Name");
    r.field(row, { id: id + ".enabled", control: "toggle", text: "Automatic work", value: String(p.enabled) }, v => p.enabled = v === "true");
    r.field(row, { id: id + ".repositoryApprovals", control: "toggle", text: "Use approvals in the repository", value: String(p.repositoryApprovals) }, v => p.repositoryApprovals = v === "true");
    text("githubRepo", "GitHub owner/repository");
    text("baseBranch", "Base branch");
    const runtime = sources?.runtime.filter(t => !c.projects.some(other => other !== p && other.runtimeProjectId === t.id)) ?? [];
    r.choice(row, id + ".runtime", "T3 project", p.runtimeProjectId, runtime.map(t => option(t.id, t.title)), v => {
      p.runtimeProjectId = v;
      p.repoPath = runtime.find(t => t.id === v)!.workspaceRoot;
    });
    text("repoPath", "Repository path");
    const path = runtime.find(t => t.id === p.runtimeProjectId)?.workspaceRoot;
    if (path && path !== p.repoPath) row.actions.push(r.action(id + ":path", "Use T3 path " + path, "folder", () => p.repoPath = path));

    const workspace = p.trackerWorkspaceId ?? c.tracker.workspaceId;
    r.choice(row, id + ".workspace", "Workspace", workspace, tracker?.workspaces.map(w => option(w.id, w.name)) ?? [], v => {
      if (v === workspace) return;
      p.trackerWorkspaceId = v;
      p.trackerProjectId = p.key = "";
      p.readyStatuses = [];
      p.doneStatuses = [];
    });
    const choices = tracker?.projects.filter(t => (t.workspaceId ?? c.tracker.workspaceId) === workspace &&
      !c.projects.some(other => other !== p && other.trackerProjectId === t.id)) ?? [];
    r.choice(row, id + ".tracker", (tracker?.name ?? "Tracker") + " project", p.trackerProjectId,
      choices.map(t => option(t.id, t.name + " (" + t.slug + ")")), v => {
        const target = choices.find(t => t.id === v)!;
        p.trackerProjectId = v;
        p.trackerWorkspaceId = workspace;
        p.key = target.slug;
        if (p.name === "New project") p.name = target.name;
        if (!p.githubRepo && target.githubRepo) p.githubRepo = target.githubRepo;
        const columns = tracker?.columns[v] ?? [];
        p.readyStatuses = [columns.find(x => x.slug === "todo")?.slug ?? columns.find(x => !x.isFinal)?.slug ?? "todo"];
        p.doneStatuses = columns.filter(x => x.isFinal).map(x => x.slug);
        if (!p.doneStatuses.length) p.doneStatuses = [columns.at(-1)?.slug ?? "done"];
      });
    text("key", "Ticket prefix");
    const columns = tracker?.columns[p.trackerProjectId] ?? [];
    for (const key of ["readyStatuses", "doneStatuses"] as const) {
      const opts = columns.map(x => option(x.slug, x.name));
      for (const saved of p[key]) if (!opts.some(x => x.value === saved)) opts.push(option(saved));
      r.choice(row, id + "." + key, key === "readyStatuses" ? "Ready columns" : "Done columns", p[key].join(","),
        opts, v => p[key] = v ? v.split(",") : [], "chips", false);
    }

    const child = (suffix: string, text: string, detail?: string) => {
      const child = group(id + "." + suffix, text, detail);
      child.parent = id;
      return child;
    };
    const ranked = new Set(p.priorityLabels.flat()), labels = tracker?.labels ?? [];
    const available = labels.filter(label => !ranked.has(label)).map(v => option(v));
    const priority = child("priority", "Priority");
    r.custom(priority, id + ".customRank", "New rank with custom label", v => {
      if (ranked.has(v)) throw invalid();
      p.priorityLabels.push([v]);
    });
    r.custom(priority, id + ".customLimit", "Limit a custom label", v => {
      if (Object.hasOwn(p.labelLimits, v)) throw invalid();
      p.labelLimits[v] = 1;
    });
    if (available.length) r.choice(priority, id + ".rank", "New rank", "", available, v => p.priorityLabels.push([v]));
    p.priorityLabels.forEach((tier, index) => {
      const rank = child("rank." + index, "Rank " + (index + 1), tier.join(", "));
      if (available.length) r.choice(rank, rank.id + ".add", "Add label", "", available, v => tier.push(v));
      r.sortable(rank, p.priorityLabels, index, id + ".ranks", tier.map((name, j) =>
        r.action(rank.id + ":remove:" + j, "Remove " + name, "minus.circle", () => {
          tier.splice(j, 1);
          if (!tier.length) p.priorityLabels.splice(index, 1);
        })), false);
    });
    const free = labels.filter(v => !Object.hasOwn(p.labelLimits, v)).map(v => option(v));
    if (free.length) r.choice(priority, id + ".limit", "New label limit", "", free, v => {
      p.labelLimits = { ...p.labelLimits, [v]: 1 };
    });
    Object.entries(p.labelLimits).forEach(([label, value], n) => {
      const limit = child("limit." + n, label);
      const current = () => {
        const setting = p.labelLimits[label];
        return typeof setting === "number" ? { limit: setting, mode: "running" as const } : setting;
      };
      r.choice(limit, limit.id + ".mode", "Block mode", current().mode,
        [option("full", "Full block"), option("running", "Running block")],
        v => p.labelLimits[label] = { ...current(), mode: v === "full" ? "full" : "running" }, "segment", false);
      r.slots(limit, limit.id + ".count", "Runs at once", current().limit,
        n => p.labelLimits[label] = typeof value === "number" && typeof p.labelLimits[label] === "number" ? n! : { ...current(), limit: n! });
      limit.menu.push(r.action(limit.id + ":remove", "Remove " + label + " limit", "trash", () => delete p.labelLimits[label]));
    });
    for (const [j, u] of p.upstreams.entries()) {
      const release = child("watch." + j, u.name, u.repo);
      release.menu = [link("Open repository", repoLink(u.repo)), link("Manage watched releases", "/upstream")];
    }
  });
}

function models(r: Registry, c: Config, { providers, status }: Context) {
  const group = r.tab("models", "Models");
  const enabled = providers.filter(p => p.enabled !== false && p.installed !== false && p.models.length);
  const first = enabled.find(p => p.driver === "codex") ?? enabled[0];
  type Provider = typeof providers[number];
  type Preset = Config["models"][number];
  function descriptors(model?: Provider["models"][number]) {
    return (model?.capabilities?.optionDescriptors ?? []).flatMap(value => {
      const d = select.safeParse(value).data;
      return d?.options.length ? [d] : [];
    });
  }
  function choose(m: Preset, provider: Provider, slug?: string) {
    const model = provider.models.find(x => slug ? x.slug === slug : x.isDefault) ?? provider.models[0];
    m.model = { instanceId: provider.instanceId, model: model.slug, options: descriptors(model).map(d => ({
      id: d.id, value: d.options.find(o => o.isDefault)?.id ?? d.currentValue ?? d.options[0].id,
    })) };
    if (model.slug.includes("fable")) m.quotaWindowId = "seven_day_fable";
    else delete m.quotaWindowId;
  }
  const add = group("presets", "Priority", first ? undefined : "Model catalog unavailable. Saved choices are unchanged.");
  add.actions.push(r.action("addModel", "Add model", "plus", () => {
    let n = 1;
    while (c.models.some(m => m.id === "model-" + n)) n++;
    const preset: Preset = { id: "model-" + n, name: "New model", automatic: false, maxDifficulty: "high",
      model: { instanceId: "", model: "", options: [] } };
    choose(preset, first);
    c.models.push(preset);
  }, first ? undefined : "Refresh to add a model"));
  c.models.forEach((m, i) => {
    const id = "models." + i, instance = m.model.instanceId;
    const provider = enabled.find(p => p.instanceId === instance);
    const model = provider?.models.find(x => x.slug === m.model.model);
    const stream = status.streams.find(s => s.models?.some(x => x.id === m.id) || s.quota?.factoryRouting?.modelId === m.id);
    const live = modelStatus(m, stream?.quota, stream?.models?.find(x => x.id === m.id)?.reason);
    const state = !model ? "Unavailable" : live.next ? "Next" : live.working ? "Busy" : live.text;
    const row = group(id, m.name || m.model.model, [instance, m.model.model, state].join(" · "));
    r.sortable(row, c.models, i, "models", [
      r.action(id + ":toggle", (m.automatic ? "Disable" : "Enable") + " automatic runs", "power", () => m.automatic = !m.automatic),
      r.action(id + ":remove", "Remove model", "trash", () => c.models.splice(i, 1),
        c.models.length === 1 ? "Keep at least one model" : undefined, "Remove " + m.name + " when you save?"),
    ]);
    r.text(row, id + ".name", "Name", m.name, v => m.name = v);
    r.choice(row, id + ".automatic", "Run mode", String(m.automatic),
      [option("true", "Automatic"), option("false", "Manual")], v => m.automatic = v === "true", "segment", false);
    r.choice(row, id + ".difficulty", "Hardest ticket", m.maxDifficulty, DIFFICULTIES.map(([v, text]) => option(v, text)),
      v => m.maxDifficulty = v as Preset["maxDifficulty"], "segment", false);
    r.choice(row, id + ".provider", "Provider", instance, enabled.map(p => option(p.instanceId, p.driver + " · " + p.instanceId)),
      v => choose(m, enabled.find(p => p.instanceId === v)!));
    r.choice(row, id + ".model", "Model", m.model.model, provider?.models.map(x => option(x.slug, x.name || x.slug)) ?? [],
      v => choose(m, provider!, v));
    for (const d of descriptors(model)) {
      const current = m.model.options.find(o => o.id === d.id)?.value ?? d.currentValue ?? d.options.find(o => o.isDefault)?.id;
      const options = d.options.map(o => option(String(o.id), o.label || String(o.id)));
      r.choice(row, id + ".option." + d.id, d.label || d.id, String(current ?? ""), options, v => {
        m.model.options = [...m.model.options.filter(o => o.id !== d.id), { id: d.id, value: d.options.find(o => String(o.id) === v)!.id }];
      }, options.length <= 5 ? "segment" : "picker", false);
    }
  });
}

function capacity(r: Registry, c: Config, { status, now }: Context) {
  const group = r.tab("limits", "Limits");
  const s = c.schedule;
  const schedule = group("schedule", "Schedule", "Timers change automation and queued runs together.");
  const concurrency = group("concurrency", "Runs at once");
  const timing = group("timing", "Timing and recovery", (status.jobs ?? []).filter(j => j.state === "waiting").length + " waiting");
  r.number(timing, "idleMinutes", "Idle minutes", c.idleMinutes, n => c.idleMinutes = n, 1, 180);
  r.number(timing, "pollSeconds", "Queue check in seconds", c.pollSeconds, n => c.pollSeconds = n, 15, 900, 15);
  r.number(timing, "monitoringTimeoutMinutes", "Monitor timeout in minutes", c.monitoringTimeoutMinutes,
    n => c.monitoringTimeoutMinutes = n, 5, 240, 5);
  r.number(timing, "quota.maxAgeSeconds", "Allowance age in seconds", c.quota.maxAgeSeconds, n => c.quota.maxAgeSeconds = n, 30, 1800, 30);
  r.field(timing, { id: "holdEpicTicketsUntilStarted", control: "toggle", text: "Hold Epic tickets until the Epic starts",
    value: String(c.holdEpicTicketsUntilStarted) }, v => c.holdEpicTicketsUntilStarted = v === "true");
  r.slots(timing, "maxWaitingPRs", "Waiting runs", c.maxWaitingPRs, v => c.maxWaitingPRs = v, true);
  r.slots(timing, "maxValidating", "Validating runs", c.maxValidating, v => c.maxValidating = v, true);
  const resets = new Map<string, { key: NonNullable<typeof s.offAtReset>; date: string; name: string }>();
  for (const { name, driver, concurrency: key } of PROVIDERS) {
    r.slots(concurrency, "concurrency." + key, name, c.concurrency[key], v => c.concurrency[key] = v!);
    const reading = allowance(status, driver);
    for (const [window, budget] of Object.entries(c.quota[key])) {
      const live = reading?.windows.find(w => w.name === window);
      const remaining = window === "fable" ? reading?.factoryRouting?.fableRemainingPercent ?? live?.remaining : live?.remaining;
      const id = "quota." + key + "." + window;
      const detail = [remaining == null ? "No reading" : remaining + "% remaining",
        live?.reserved != null && live.reserved + "% held", reading?.allowed === false && "Starts paused"].filter(Boolean).join(" · ");
      const row = group(id, name + " · " + WINDOW_NAMES[window as keyof typeof WINDOW_NAMES], detail);
      row.dates = [...(reading?.capturedAt ? [option(reading.capturedAt, "Read")] : []),
        ...(live?.resetsAt ? [option(live.resetsAt, "Resets")] : [])];
      r.number(row, id + ".reserve", "Reserve %", budget.reservePercent, n => budget.reservePercent = n, 0, 100);
      r.number(row, id + ".floor", "Minimum remaining %", budget.minRemainingPercent, n => budget.minRemainingPercent = n, 0, 100);
      if (window === "weekly" && live?.resetsAt && Date.parse(live.resetsAt) > now)
        resets.set(key + "@" + live.resetsAt, { key, date: live.resetsAt, name });
    }
  }
  for (const direction of ["on", "off"] as const) {
    const id = "schedule." + direction, key = direction === "off" ? "offAt" : "onAt";
    const reset = direction === "off" && s.offAtReset;
    const modes = [option("manual", "By hand"), option("at", "At a time")];
    if (direction === "off") for (const [token, entry] of resets) modes.push(option(token, entry.name + " weekly reset"));
    const mode = reset ? reset + "@" + s.offAt : s[key] ? "at" : "manual";
    r.choice(schedule, id, "Turn " + direction, mode, modes, v => {
      const selected = resets.get(v);
      if (direction === "off") s.offAtReset = selected?.key ?? null;
      s[key] = selected?.date ?? (v === "at" ? s[key] : null);
    }, modes.length > 3 ? "picker" : "segment", false);
    const when = { field: id, equals: "at" };
    const date = s[key] ?? new Date(Math.ceil((now + 1) / 3600000) * 3600000).toISOString();
    r.field(schedule, { id: id + ".date", text: "Turn " + direction + " at", control: "datetime", value: date, when },
      v => s[key] = v);
    if (reset && s.offAt) schedule.dates = [option(s.offAt, "Weekly reset")];
  }
}

type Section = ReturnType<Registry["tab"]>;
const switchTab = (text: string, target: string): Command => ({ intent: "section", target, text, symbol: "gearshape" });
const copy = (target: string): Command => ({ intent: "copyLink", target, text: "Copy link", symbol: "link" });
const runLink = (id: string, text = "Open run") => link(text, "/runs/" + encodeURIComponent(id));
const lines = (...values: (string | null | undefined | false)[]) => values.filter(Boolean).join("\n");

function recentRuns(status: Context["status"], kind: string) {
  return status.jobs?.filter(j => j.kind === kind && j.id)
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "")) ?? [];
}

function history(section: Section, status: Context["status"], kind: string, title: string) {
  const runs = recentRuns(status, kind);
  if (!runs.length) section(kind + ".history", title, "No " + title.toLowerCase() + " yet.");
  for (const job of runs) {
    const row = section(kind + ".history." + job.id, job.label || title, stateLabel(job.state));
    row.menu = [runLink(job.id!)];
    if (job.createdAt) row.dates = [option(job.createdAt, "Started")];
  }
}

function sourceSettings(r: Registry, section: Section, c: Config, { status, runtime }: Context) {
  const m = status.milestones, feeds = Object.entries(m?.feeds ?? {});
  const healthy = feeds.filter(([, f]) => !f.error && ["webhook", "polling", "streaming"].includes(f.mode)).length;
  const names: Record<string, string> = milestoneFeeds;
  const health = m?.disabled ? "Off" : feeds.length ? healthy + " of " + feeds.length + " healthy" : "Status unavailable";
  const group = section("milestones", runtime + " session milestones", lines(health,
    ...feeds.map(([id, feed]) => (names[id] ?? id) + " · " + (feed.error || feed.mode))));
  group.dates = feeds.flatMap(([id, feed]) => feed.checkedAt ? [option(feed.checkedAt, names[id] ?? id)] : []);
  const last = m?.lastEvent;
  if (last) {
    const event = section("milestone.last", "Last event", lines(last.label, (names[last.name] ?? last.name) + " · " + last.transport));
    event.dates = [option(last.receivedAt, "Received")];
    const run = runLink(last.jobId);
    event.menu = [run, copy(run.target)];
  } else if (feeds.length) section("milestone.last", "Last event", "Waiting for the first run event.");
  const triage = c.triage;
  const inbox = section("triage", "Inbox triage", triage ? undefined : "No inboxes configured.");
  if (!triage) return;
  r.text(inbox, "triage.promptFile", "Prompt file", triage.promptFile, v => triage.promptFile = v);
  c.projects.forEach((p, i) => {
    const box = p.inbox;
    if (!box) return;
    const row = section("inbox." + i, p.name, "Inbox · " + box.label + " label");
    row.menu = [link("Open inbox", projectLink(c, box.trackerProjectId))];
    r.slots(row, row.id + ".cap", "Promotions per day", box.maxPromotionsPerDay ?? null,
      n => box.maxPromotionsPerDay = n, true, 0, [0, 5, 10, 20, 40]);
  });
}

export const sourceViews = {
  triage: { id: "triage", text: "Inbox", address: "/sources" },
  discovery: { id: "discovery", text: "Discovery", address: "/sources?view=discovery" },
  upstream: { id: "upstream", text: "Upstream", address: "/sources?view=upstream" },
  sessions: { id: "sessions", text: "Sessions", address: "/sources?view=sessions" },
};

function sourceTabs(r: Registry, c: Config, ctx: Context) {
  const { status, now, runtime } = ctx;
  const inboxes = c.triage || status.triageStreams.length || status.triageReports.length;
  if (inboxes) {
    const owed = status.triageReports.filter(report => report.data.stage === "owner").length;
    const triage = r.tab("triage", "Inbox triage · " + owed, ["/sources", "/triage"]);
    triage("reports", "Inbox triage", owed + " awaiting review").actions = [
      { ...link("Open inbox triage", "/sources"), symbol: "tray" }, { ...link("Promoted reports", "/queue?origin=reports"), symbol: "checklist" },
    ];
  }
  const discovery = r.tab("discovery", "Discovery", [sourceViews.discovery.address, ...inboxes ? [] : ["/sources", "/triage"]]);
  const runs = recentRuns(status, "discovery");
  for (const [i, p] of c.projects.entries()) {
    const d = status.discovery.find(d => d.projectId === p.trackerProjectId);
    const last = runs.find(j => j.projectId === p.trackerProjectId);
    const resting = d?.nextAt && Date.parse(d.nextAt) > now;
    const row = discovery("discovery." + i, p.name, lines(!p.enabled ? "Not included in automatic work" :
      resting ? "Found nothing · cooling down" : d?.lastAt ? "Included" : "Never run", last && "Latest run · " + stateLabel(last.state)));
    row.dates = [...d?.lastAt ? [option(d.lastAt, "Last checked")] : [], ...p.enabled && resting ? [option(d!.nextAt!, "Next check")] : []];
    row.menu = [...last ? [runLink(last.id!, "Latest discovery run")] : [], link("Open project", projectLink(c, p.trackerProjectId)),
      switchTab("Discovery settings", "sources")];
  }
  const sessions = status.sessionTickets, count = sessions?.rows?.length ?? sessions?.total ?? 0;
  const sessionTab = r.tab("sessions", runtime + " sessions · " + count, [sourceViews.sessions.address]);
  const session = sessionTab("session.summary", count + (count === 1 ? " ticket" : " tickets") + " not started",
    lines(sessions?.error?.message, sessions?.at ? "Reported by " + runtime + " sessions" : "Sessions have not been read yet."));
  if (sessions?.at) session.dates = [option(sessions.at, "Sessions read")];
  session.menu = session.actions = [{ ...link("Open in Queue", "/queue?origin=sessions"), symbol: "checklist" }];

  const due = status.upstreams.filter(row => row.pending).length;
  const section = r.tab("upstream", "Upstream releases · " + due, [sourceViews.upstream.address, "/upstream"]);
  const upstream = c.upstream;
  if (!upstream) {
    section("unconfigured", "Watched releases", "Configure an upstream prompt file to enable reviews.");
    return;
  }
  const watches = c.projects.flatMap((project, i) => project.upstreams.map(watch => ({ project, i, watch })))
    .sort((a, b) => Number(!!a.watch.repo) - Number(!!b.watch.repo));
  const head = section("watches", "Watched releases", watches.length ? "Automatic reviews change immediately. Save to apply watch edits." : "No watched repositories yet.");
  head.fields.push({ id: "upstream.enabled", immediate: "upstream", text: "Automatic reviews", control: "toggle", value: String(upstream.enabled) });
  head.actions = [switchTab("Upstream settings", "sources"), r.action("addWatch", "Watch a repository", "plus", () => {
    (c.projects.find(p => p.enabled) ?? c.projects[0]).upstreams.push({ name: "", repo: "", firstBase: "", prereleases: false });
  })];
  for (const { project, i, watch: w } of watches) {
    if (!ctx.watchIds.has(w)) ctx.watchIds.set(w, "watch." + ctx.watchIds.size);
    const id = ctx.watchIds.get(w)!;
    const live = status.upstreams.find(row => row.repo === w.repo);
    const reviewed = live?.reviewed ?? w.firstBase;
    const row = section(id, w.name || "New watch", lines([w.repo, project.name + (project.enabled ? "" : " (off)"),
      w.prereleases && "Pre-releases"].filter(Boolean).join(" · "),
      live?.reviewing ? "Reviewing" : live?.pending ? "Review due" : live?.latest ? "Up to date" : "Not checked",
      reviewed && "Reviewed " + reviewed + (live?.latest ? " · Latest " + live.latest : ""), live?.checkError));
    row.editor = w.repo ? "Edit watch" : undefined;
    if (live?.checkedAt) {
      const next = Date.parse(live.checkedAt) + (w.checkMinutes ?? upstream.checkMinutes) * 60_000;
      row.dates = [option(live.checkedAt, "Checked")];
      if (next > now) row.dates.push(option(new Date(next).toISOString(), "Next check"));
      else row.detail += "\nCheck due";
    }
    if (githubRepoPattern.test(w.repo)) {
      row.menu = [link("Open repository", repoLink(w.repo))];
      if (live?.latest) row.menu.push(link("Open latest release", releaseLink(w.repo, encodeURIComponent(live.latest))));
      if (reviewed && reviewed !== live?.latest) row.menu.push(link("Open reviewed release", releaseLink(w.repo, encodeURIComponent(reviewed))));
    }
    const review = live && reviewOffer(live);
    if (review && project.enabled && ctx.savedWatches.get(w) === JSON.stringify([project.trackerProjectId, w])) {
      row.menu.push(review);
      row.actions.push(review);
    }
    if (row.editor) row.menu.push({ intent: "edit", text: row.editor, target: id, symbol: "pencil" });
    r.choice(row, id + ".project", "Reviewed for", String(i), c.projects.map((p,j) => option(String(j), p.name)), v => {
      project.upstreams.splice(project.upstreams.indexOf(w), 1);
      c.projects[Number(v)].upstreams.push(w);
    }, "picker", false);
    r.text(row, id + ".repo", "GitHub owner/repo", w.repo, v => w.repo = v.trim().toLowerCase());
    r.text(row, id + ".name", "Name", w.name, v => w.name = v.trim());
    r.text(row, id + ".firstBase", "Already reviewed up to", w.firstBase, v => w.firstBase = v.trim());
    r.field(row, { id: id + ".prereleases", text: "Include pre-releases", control: "toggle", value: String(w.prereleases) },
      v => w.prereleases = v === "true");
    r.field(row, { id: id + ".custom", text: "Own check interval", control: "toggle", value: String(w.checkMinutes != null) },
      v => { if (v === "true") w.checkMinutes ??= upstream.checkMinutes; else delete w.checkMinutes; });
    r.field(row, { id: id + ".checkMinutes", text: "Check interval in minutes", control: "range", min: 15, max: 2880, step: 15,
      value: String(w.checkMinutes ?? upstream.checkMinutes), when: { field: id + ".custom", equals: "true" } }, v => w.checkMinutes = Number(v));
    row.menu.push(r.action(id + ":remove", "Stop watching", "trash", () => project.upstreams.splice(project.upstreams.indexOf(w), 1),
      undefined, "Remove this watch when you save?"));
  }
  history(section, status, "upstream", "Reviews");
}

function repairSettings(r: Registry, c: Config, ctx: Context) {
  const section = r.tab("repair", "Repair", ["/settings/repair"]);
  const repair = section("repair", "Repair runs");
  repair.fields.push({ id: "repair.enabled", immediate: "repair", text: "CI repairs", control: "toggle", value: String(c.repair.enabled) });
  r.text(repair, "repair.promptFile", "Prompt file", c.repair.promptFile, v => c.repair.promptFile = v);
  r.number(repair, "repair.cooldownMinutes", "Cooldown in minutes", c.repair.cooldownMinutes, n => c.repair.cooldownMinutes = n, 15, 1440, 15);
  r.number(repair, "repair.checkMinutes", "Check interval in minutes", c.repair.checkMinutes, n => c.repair.checkMinutes = n, 5, 240, 5);
  if (!ctx.capabilities.includes("repair.v1")) return;
  repair.detail = "The switch takes effect immediately. Save to apply other changes.";
  for (const [i, project] of c.projects.entries()) {
    const original = ctx.original.get(project);
    const saved = ctx.savedWorkflows.get(project) ?? [];
    const choices = [...new Set([...saved, ...project.repairWorkflows])];
    const id = "repair." + i;
    const settings = section(id, project.name, lines(project.githubRepo + " · " + project.baseBranch,
      !choices.length && "No watched workflows.", project.repairPromptFile && "Project prompt · " + project.repairPromptFile));
    if (choices.length) r.choice(settings, id + ".workflows", "Watched workflows",
      project.repairWorkflows.map(encodeURIComponent).join(","), choices.map(w => option(encodeURIComponent(w), w)),
      v => project.repairWorkflows = v ? v.split(",").map(decodeURIComponent) : [], "chips", false);
    r.custom(settings, id + ".add", "Add a workflow", file => {
      if (project.repairWorkflows.includes(file)) throw invalid();
      project.repairWorkflows.push(file);
    });
    for (const workflow of choices) {
      const live = ctx.status.repairs.find(row => row.projectId === original && row.workflow === workflow);
      const target = repoLink(live?.repo ?? project.githubRepo) + "/actions/workflows/" + encodeURIComponent(workflow);
      const finished = live?.finished, following = live?.following, last = live?.lastRepair;
      const status = live?.repairing ? "Repairing" : live?.pending ? "Repair due" : undefined;
      const row = section("workflow." + JSON.stringify([original ?? i, workflow]), workflow, lines(
        (live?.project ?? project.name) + " · " + (live?.branch ?? project.baseBranch),
        !project.repairWorkflows.includes(workflow) ? "Removed on save" : !saved.includes(workflow) ? "Starts watching on save" : undefined,
        status, finished ? "Run " + finished.id + " · " + finished.conclusion + (finished.failedJobs?.length ? " · " + finished.failedJobs.join(", ") : "") : "Not checked",
        following && "Following " + following.id + " · " + following.status.replaceAll("_", " "),
        last && "Last repair · " + last.runId + (last.unrepaired.length ? " · Left " + last.unrepaired.join(", ") : ""),
        live?.hold, live?.checkError));
      row.menu = [link("Open workflow", target)];
      if (finished && safeLink(finished.url)) row.menu.push(link("Open finished run " + finished.id, safeLink(finished.url)));
      if (following && safeLink(following.url)) row.menu.push(link("Open following run " + following.id, safeLink(following.url)));
      if (last) row.menu.push(runLink(last.jobId, "Open last repair"));
      row.menu.push(copy(target));
      row.dates = [];
      if (live?.checkedAt) row.dates.push(option(live.checkedAt, "Checked"));
      if (last?.endedAt) row.dates.push(option(last.endedAt, "Last repair"));
      if (live?.cooldownEndsAt) row.dates.push(option(live.cooldownEndsAt, "Cooldown ends"));
    }
  }
  history(section, ctx.status, "repair", "Repairs");
}

function describe(c: Config, ctx: Context) {
  const r = new Registry();
  projects(r, c, ctx);
  models(r, c, ctx);
  capacity(r, c, ctx);
  const notices = r.tab("notifications", "Notifications");
  const events = c.cowtail?.events;
  const delivery = notices("cowtail", "Phone notifications", events ? DELIVERY_HINT : "Cowtail is not configured.");
  delivery.actions.push({ intent: "testNotification", target: "cowtail", text: "Send a test notification", symbol: "bell", available: !!events });
  if (events) {
    for (const key of Object.keys(events) as (keyof typeof events)[]) {
      const label = NOTIFICATIONS.find(([id]) => id === key)?.[1] ?? key;
      r.choice(delivery, "cowtail." + key, label, events[key], COWTAIL_DELIVERY.map(([v, text]) => option(v, text)),
        v => events[key] = v as typeof events[typeof key], "segment", false);
    }
  }
  const extended = ctx.capabilities.includes("sources.v1");
  const sources = r.tab("sources", extended ? "Source settings" : "Sources", ["/settings/sources"]);
  if (extended) {
    sourceSettings(r, sources, c, ctx);
    sourceTabs(r, c, ctx);
  }
  const discovery = sources("discovery", "Discovery");
  r.text(discovery, "discovery.promptFile", "Prompt file", c.discovery.promptFile, v => c.discovery.promptFile = v);
  r.number(discovery, "discovery.emptyCooldownHours", "Cooldown in hours", c.discovery.emptyCooldownHours, n => c.discovery.emptyCooldownHours = n, 1, 168);
  if (c.upstream) {
    const u = c.upstream, group = sources("upstream", "Upstream releases");
    r.text(group, "upstream.promptFile", "Prompt file", u.promptFile, v => u.promptFile = v);
    r.number(group, "upstream.checkMinutes", "Check interval in minutes", u.checkMinutes, n => u.checkMinutes = n, 15, 1440, 15);
  } else if (extended) sources("upstream", "Upstream releases", "No upstream prompt configured.");
  repairSettings(r, c, ctx);
  r.tab("tokens", "Tokens")("access", "API tokens", "Clients with no permissions can list tools but cannot call them.");
  return r;
}

function differences(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" ||
      (Array.isArray(a) && (!Array.isArray(b) || a.length !== b.length))) return 1;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].reduce((count, key) =>
    count + differences(Reflect.get(a, key), Reflect.get(b, key)), 0);
}

// Suggestions only. Do not traverse a draft path, follow a directory link,
// read workflow contents or make an unavailable checkout block manual entry.
async function workflowFiles(root: string, watched: string[]) {
  if (!isAbsolute(root)) return;
  const github = join(root, ".github"), directory = join(github, "workflows");
  try {
    for (const path of [root, github, directory]) if (!(await lstat(path)).isDirectory()) return;
    const files = await readdir(directory, { withFileTypes: true });
    return files.filter(file => file.isFile() && /^[^/\\\0\r\n]{1,240}\.ya?ml$/i.test(file.name) &&
      !watched.includes(file.name)).map(file => file.name).sort().slice(0, 100);
  } catch { return; }
}

export async function settingsDraft(client: { versions: number[]; capabilities: string[]; route: string; input?: unknown },
                              read: WebStreamOptions["readState"], catalog: Catalog) {
  if (client.route !== settings.route || !previewEnabled(settings.route) || !client.versions.includes(1) ||
      !requires.every(key => client.capabilities.includes(key))) return;
  const data = input.parse(client.input);
  if (data.edits.length && !data.base) return;
  const [projects, models] = await Promise.all([catalog("sources").catch(() => null), catalog("model-catalog").catch(() => null)]);
  const sources = sourceSchema.safeParse(projects).data;
  const providers = modelSchema.safeParse(models).data?.providers ?? [];
  const { config: current, status, now, runtimeShortName } = read();
  const base = current as Config;
  if (!base?.discovery || !base.repair) return;
  // Immediate actions are never replayed or reverted. The save still passes
  // the full freshly read base to saveSettings for its on-disk race check.
  const stamp = versioned({ ...base, upstream: base.upstream && { ...base.upstream, enabled: undefined }, repair: { ...base.repair, enabled: undefined } }).revision;
  if (data.base !== stamp && (data.base || data.edits.length)) return;
  const config = structuredClone(base);
  const ctx: Context = { capabilities: client.capabilities, runtime: typeof runtimeShortName === "string" ? runtimeShortName : "T3",
    savedWorkflows: new Map(config.projects.map(p => [p, [...p.repairWorkflows]])),
    watchIds: new Map(), savedWatches: new Map(config.projects.flatMap(p => p.upstreams.map(w => [w, JSON.stringify([p.trackerProjectId, w])] as const))),
    sources, providers, now: now ? Date.parse(now) : Date.now(), status: statusSchema.parse(status ?? {}),
    original: new Map(config.projects.map(p => [p, p.trackerProjectId])) };
  let registry = describe(config, ctx);
  for (const edit of data.edits) {
    // A dependent choice belongs to the catalog shown for its parent.
    // A workspace and the old workspace's project cannot be submitted together.
    const keys = Object.keys(edit.values);
    for (const key of keys) {
      const parent = key.slice(0, key.lastIndexOf(".") + 1);
      const condition = registry.controls.get(key)?.field.when;
      if (condition && (edit.values[condition.field] ?? registry.controls.get(condition.field)?.field.value) !== condition.equals) return;
      if (key.endsWith(".workspace") && Object.hasOwn(edit.values, parent + "tracker")) return;
      if (key.endsWith(".provider") && Object.hasOwn(edit.values, parent + "model")) return;
    }
    for (const direction of ["on", "off"]) {
      const id = "schedule." + direction;
      const mode = edit.values[id];
      if (mode === "at" && !edit.values[id + ".date"]) return;
    }
    // Apply dependencies last so adopting a project or model always initializes
    // its new path, columns and options, regardless of dictionary key order.
    const changes = Object.entries(edit.values);
    const dependent = (id: string) => Number(/^repair\.\d+\.add$/.test(id) || /\.(?:tracker|workspace|runtime|provider|model)$/.test(id));
    changes.sort(([a], [b]) => dependent(a) - dependent(b));
    for (const [key, value] of changes) {
      const write = registry.controls.get(key)?.write;
      if (!write) return;
      try { write(value); } catch { return; }
    }
    if (edit.action) {
      // Toggle, remove and reorder must use the state after pending field edits.
      if (changes.length) registry = describe(config, ctx);
      const apply = registry.resolve(edit.action);
      if (!apply) return;
      apply();
    }
    registry = describe(config, ctx);
  }
  if (client.capabilities.includes("workflow-files.v1")) {
    const groups = registry.tabs.find(tab => tab.id === "repair")?.groups ?? [];
    const saved = new Map(base.projects.map(project => [project.trackerProjectId, project]));
    await Promise.all(config.projects.map(async (project, index) => {
      const original = ctx.original.get(project);
      const source = original && saved.get(original);
      const group = groups.find(row => row.id === "repair." + index);
      if (group && source && source.repoPath === project.repoPath && source.githubRepo === project.githubRepo) {
        group.workflowFiles = await workflowFiles(source.repoPath, project.repairWorkflows);
      }
    }));
  }
  // Link actions reuse the exact destination of the corresponding row. Keep
  // immediate buttons and their long-press aliases on the same draft.
  for (const group of registry.tabs.flatMap(tab => tab.groups)) {
    const menu = [...group.menu];
    for (const item of group.actions) {
      if (!menu.some(c => c.intent === item.intent && c.target === item.target)) menu.push(item);
    }
    const destination = menu.find(c => c.intent === "external" && c.available !== false)?.target;
    if (destination) {
      if (destination.startsWith("/")) menu.push({ intent: "openNew", target: destination, text: "Open in browser", symbol: "safari" });
      if (!menu.some(c => c.intent === "copyLink")) menu.push(copy(destination));
    }
    group.menu = menu;
  }
  const screen = versioned({ version: 1, route: settings.route, presentation: "native",
    requires: [...requires, ...client.capabilities.filter(c => c === "sources.v1" || c === "repair.v1")],
    base: stamp, changes: differences(base, config), tabs: registry.tabs });
  return { screen, payload: { base, config } };
}

// Only the token list uses these descriptors. Issuance replies bypass screens.
export function tokenControls(tokens: (Token & { revision: string })[], permissions: { id: string; label: string; tools: string[] }[]) {
  return {
    create: { intent: "create", text: "Create token", symbol: "plus" },
    fields: [
      { id: "name", control: "text", text: "Name", required: true, maxLength: 100 },
      { id: "permissions", control: "chips", text: "Permissions", options: permissions.map(p => option(p.id, p.label)) },
    ],
    permissions,
    tokens: tokens.map(({ id, name, revision, permissions }) => ({
      id, name, revision, permissions,
      menu: [
        { intent: "edit", text: "Edit " + name, symbol: "pencil" },
        { intent: "regenerate", text: "Regenerate " + name, symbol: "arrow.triangle.2.circlepath", destructive: true,
          dialog: { title: "Regenerate " + name + "?", message: "Its current secret stops working at once. Clients using it need the new one.", confirm: "Regenerate" } },
        { intent: "revoke", text: "Revoke " + name, symbol: "trash", destructive: true,
          dialog: { title: "Revoke " + name + "?", message: "Clients using it are refused at once. Its name can be used again.", confirm: "Revoke" } },
      ],
    })),
  };
}
