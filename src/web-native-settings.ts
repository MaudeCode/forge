import { z } from "zod";
import { isOpen, projectLink, repoLink } from "../web/lib/format.js";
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
  actions: Command[]; order?: string; parent?: string; head?: Command[];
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
const statusSchema = z.object({
  jobs: z.array(z.object({ projectId: z.string().nullish(), state: z.string(), historyOnly: z.boolean().optional() })).optional(),
  discovery: z.array(z.object({ projectId: z.string(), nextAt: z.string().nullish(), lastAt: z.string().nullish() })).catch([]),
});
type Project = Config["projects"][number];
type Context = { sources?: z.infer<typeof sourceSchema>; status: z.infer<typeof statusSchema>; original: Map<Project, string> };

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

function describe(c: Config, ctx: Context) {
  const r = new Registry();
  projects(r, c, ctx);
  r.tab("models", "Models");
  r.tab("limits", "Limits");
  r.tab("notifications", "Notifications");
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
  r.tab("tokens", "Tokens");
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
  const sources = sourceSchema.safeParse(await catalog("sources").catch(() => null)).data;
  const { config: current, status } = read();
  const base = current as Config;
  if (!base?.discovery || !base.repair) return;
  // Immediate actions are never replayed or reverted. The save still passes
  // the full freshly read base to saveSettings for its on-disk race check.
  const stamp = versioned({ ...base, repair: { ...base.repair, enabled: undefined } }).revision;
  if (data.base !== stamp && (data.base || data.edits.length)) return;
  const config = structuredClone(base);
  const ctx: Context = { sources, status: statusSchema.parse(status ?? {}),
    original: new Map(config.projects.map(p => [p, p.trackerProjectId])) };
  let registry = describe(config, ctx);
  for (const edit of data.edits) {
    // A dependent choice belongs to the catalog shown for its parent.
    // A workspace and the old workspace's project cannot be submitted together.
    const keys = Object.keys(edit.values);
    if (keys.some(k => k.endsWith(".workspace") && Object.hasOwn(edit.values, k.slice(0, -9) + "tracker"))) return;
    for (const [key, value] of Object.entries(edit.values)) {
      const write = registry.writes.get(key);
      if (!write) return;
      try { write(value); } catch { return; }
    }
    if (edit.action) {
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
