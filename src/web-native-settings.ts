import { z } from "zod";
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

  number(group: Group, id: string, text: string, value: number | null, set: (n: number) => void, min: number, max: number, step = 1) {
    this.field(group, { id, text, value: String(value), control: "range", min, max, step }, v => set(Number(v)));
  }

  text(group: Group, id: string, text: string, value: string, set: (v: string) => void) {
    this.field(group, { id, text, value, control: "text", required: true }, set);
  }
}

const invalid = () => new Error("This setting changed or is no longer available.");
function describe(c: Config) {
  const r = new Registry();
  r.tab("projects", "Projects");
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

export function settingsDraft(client: { versions: number[]; capabilities: string[]; route: string; input?: unknown },
                              read: WebStreamOptions["readState"]) {
  if (client.route !== settings.route || !previewEnabled(settings.route) || !client.versions.includes(1) ||
      !requires.every(key => client.capabilities.includes(key))) return;
  const data = input.parse(client.input);
  const base = read().config as Config;
  if (!base?.discovery || !base.repair) return;
  // Immediate actions are never replayed or reverted. The save still passes
  // the full freshly read base to saveSettings for its on-disk race check.
  const stamp = versioned({ ...base, repair: { ...base.repair, enabled: undefined } }).revision;
  if (data.base !== stamp && (data.base || data.edits.length)) return;
  const config = structuredClone(base);
  let registry = describe(config);
  for (const edit of data.edits) {
    for (const [key, value] of Object.entries(edit.values)) {
      const write = registry.writes.get(key);
      if (!write) return;
      try { write(value); } catch { return; }
    }
    if (edit.action) {
      const apply = registry.actions.get(edit.action);
      if (!apply) return;
      apply();
    }
    registry = describe(config);
  }
  const screen = versioned({ version: 1, route: settings.route, presentation: "native", requires,
    base: stamp, changes: differences(base, config), tabs: registry.tabs });
  return { screen, payload: { base, config } };
}
