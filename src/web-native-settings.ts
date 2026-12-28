import { z } from "zod";
import { COWTAIL_DELIVERY, DELIVERY_HINT, NOTIFICATIONS, DIFFICULTIES, PROVIDERS, WINDOW_NAMES, isOpen, modelStatus, projectLink, repoLink } from "../web/lib/format.js";
import type { Token } from "./tokens.ts";
import type { Config } from "./config.ts";
import { previewEnabled, versioned } from "./web-native-offers.ts";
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
  id: string; text: string; detail?: string; fields: Field[]; menu: Command[];
  actions: Command[]; dates?: Option[]; order?: string; parent?: string; head?: Command[];
};
type Tab = { id: string; text: string; groups: Group[] };

// The only writable keys are controls offered on this exact draft. The client
// never gets a config object, an arbitrary path setter or a command endpoint.
class Registry {
  tabs: Tab[] = [];
  writes = new Map<string, (value: string) => void>();
  actions = new Map<string, () => void>();

  tab(id: string, text: string) {
    const tab: Tab = { id, text, groups: [] };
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
    this.writes.set(descriptor.id, value => {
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
    });
  }

  choice(group: Group, id: string, text: string, value: string, options: Option[], write: (v: string) => void,
         control = "picker", refresh = true) {
    const choices = options.length ? options : [option("unavailable", value || "Unavailable")];
    this.field(group, { id, text, value, control, options: choices, refresh, available: options.length > 0 }, write);
  }

  slots(group: Group, id: string, text: string, value: number | null, write: (v: number | null) => void, unlimited = false) {
    const min = unlimited ? 1 : 0;
    this.field(group, { id, text, value: String(value ?? "unlimited"), control: "slots", min, max: 1000000,
      options: [0, 1, 2, 3, 5, 10, 20].filter(n => n >= min).map(n => option(String(n), n ? String(n) : "Off")), unlimited },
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
const statusSchema = z.object({
  streams: z.array(z.object({ driver: z.string(), quota: quota.nullish(),
    models: z.array(z.object({ id: z.string(), reason: z.string().optional() })).optional() })).catch([]),
  decision: z.object({ quota: quota.nullish() }).nullish().catch(null),
  jobs: z.array(z.object({ projectId: z.string().nullish(), state: z.string(), historyOnly: z.boolean().optional() })).optional(),
  discovery: z.array(z.object({ projectId: z.string(), nextAt: z.string().nullish(), lastAt: z.string().nullish() })).catch([]),
});
type Project = Config["projects"][number];
type Context = { providers: z.infer<typeof modelSchema>["providers"]; now: number; sources?: z.infer<typeof sourceSchema>; status: z.infer<typeof statusSchema>; original: Map<Project, string> };

function projects(r: Registry, c: Config, { sources, status, original }: Context) {
  const group = r.tab("projects", "Projects"), tracker = sources?.tracker;
  const add = group("setup", "Setup", sources ? undefined : "Catalog unavailable. Saved mappings are unchanged.");
  add.actions.push(r.action("addProject", "Add project", "plus", () => c.projects.push({
    name: "New project", enabled: false, trackerProjectId: "", runtimeProjectId: "", key: "", repoPath: "",
    githubRepo: "", baseBranch: "main", readyStatuses: ["todo"], doneStatuses: ["done"],
    priorityLabels: [], labelLimits: {}, upstreams: [], phoneValidation: false, repairWorkflows: [],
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
    const custom = (suffix: string, text: string, add: (label: string) => void) =>
      r.field(priority, { id: id + "." + suffix, text, control: "text", value: "" }, v => {
        const label = v.trim();
        if (!label || ["__proto__", "constructor", "prototype"].includes(label)) throw invalid();
        add(label);
      });
    custom("customRank", "New rank with custom label", v => {
      if (ranked.has(v)) throw invalid();
      p.priorityLabels.push([v]);
    });
    custom("customLimit", "Limit a custom label", v => {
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
    const direct = status.decision?.quota;
    const reading = [status.streams.find(x => x.driver === driver)?.quota, direct?.driver === driver ? direct : null]
      .filter(x => !!x).sort((a, b) => (Date.parse(b!.capturedAt ?? "") || 0) - (Date.parse(a!.capturedAt ?? "") || 0))[0];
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
  const sources = r.tab("sources", "Sources");
  const discovery = sources("discovery", "Discovery");
  r.text(discovery, "discovery.promptFile", "Prompt file", c.discovery.promptFile, v => c.discovery.promptFile = v);
  r.number(discovery, "discovery.emptyCooldownHours", "Cooldown in hours", c.discovery.emptyCooldownHours, n => c.discovery.emptyCooldownHours = n, 1, 168);
  if (c.upstream) {
    const u = c.upstream, group = sources("upstream", "Upstream releases");
    r.text(group, "upstream.promptFile", "Prompt file", u.promptFile, v => u.promptFile = v);
    r.number(group, "upstream.checkMinutes", "Check interval in minutes", u.checkMinutes, n => u.checkMinutes = n, 15, 1440, 15);
  }
  const repair = r.tab("repair", "Repair")("repair", "Repair runs");
  repair.fields.push({ id: "repair.enabled", immediate: "repair", text: "CI repairs", control: "toggle", value: String(c.repair.enabled) });
  r.text(repair, "repair.promptFile", "Prompt file", c.repair.promptFile, v => c.repair.promptFile = v);
  r.number(repair, "repair.cooldownMinutes", "Cooldown in minutes", c.repair.cooldownMinutes, n => c.repair.cooldownMinutes = n, 15, 1440, 15);
  r.number(repair, "repair.checkMinutes", "Check interval in minutes", c.repair.checkMinutes, n => c.repair.checkMinutes = n, 5, 240, 5);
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

export async function settingsDraft(client: { versions: number[]; capabilities: string[]; route: string; input?: unknown },
                              read: WebStreamOptions["readState"], catalog: Catalog) {
  if (client.route !== settings.route || !previewEnabled(settings.route) || !client.versions.includes(1) ||
      !requires.every(key => client.capabilities.includes(key))) return;
  const data = input.parse(client.input);
  if (data.edits.length && !data.base) return;
  const [projects, models] = await Promise.all([catalog("sources").catch(() => null), catalog("model-catalog").catch(() => null)]);
  const sources = sourceSchema.safeParse(projects).data;
  const providers = modelSchema.safeParse(models).data?.providers ?? [];
  const { config: current, status, now } = read();
  const base = current as Config;
  if (!base?.discovery || !base.repair) return;
  // Immediate actions are never replayed or reverted. The save still passes
  // the full freshly read base to saveSettings for its on-disk race check.
  const stamp = versioned({ ...base, repair: { ...base.repair, enabled: undefined } }).revision;
  if (data.base !== stamp && (data.base || data.edits.length)) return;
  const config = structuredClone(base);
  const ctx: Context = { sources, providers, now: now ? Date.parse(now) : Date.now(), status: statusSchema.parse(status ?? {}),
    original: new Map(config.projects.map(p => [p, p.trackerProjectId])) };
  let registry = describe(config, ctx);
  for (const edit of data.edits) {
    // A dependent choice belongs to the catalog shown for its parent.
    // A workspace and the old workspace's project cannot be submitted together.
    const keys = Object.keys(edit.values);
    for (const key of keys) {
      const parent = key.slice(0, key.lastIndexOf(".") + 1);
      if (key.endsWith(".workspace") && Object.hasOwn(edit.values, parent + "tracker")) return;
      if (key.endsWith(".provider") && Object.hasOwn(edit.values, parent + "model")) return;
    }
    for (const direction of ["on", "off"]) {
      const id = "schedule." + direction;
      const mode = edit.values[id];
      if (mode === "at" && !edit.values[id + ".date"]) return;
      if (edit.values[id + ".date"] && (mode ? mode !== "at" :
        direction === "on" ? !config.schedule.onAt : !config.schedule.offAt || config.schedule.offAtReset)) return;
    }
    // Apply dependencies last so adopting a project or model always initializes
    // its new path, columns and options, regardless of dictionary key order.
    const changes = Object.entries(edit.values);
    const dependent = (id: string) => Number(/\.(?:tracker|workspace|runtime|provider|model)$/.test(id));
    changes.sort(([a], [b]) => dependent(a) - dependent(b));
    for (const [key, value] of changes) {
      const write = registry.writes.get(key);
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
  const screen = versioned({ version: 1, route: settings.route, presentation: "native", requires,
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
