import { mobileFacts } from "./web-mobile.ts";
import { basename } from "node:path";
import { z } from "zod";
import { boundedTicketKeyPattern, formatBytes, prLabel, safeLink } from "../web/lib/format.js";
import { cleanupRequestSchema, type CleanupRequest, type inspectCleanup, type readCleanupCatalog } from "./cleanup.ts";
import { groups, versioned } from "./web-native-offers.ts";

export const storage = { route: "/cleanup", text: "Worktrees", symbol: "externaldrive" } as const;
type Inventory = ReturnType<typeof readCleanupCatalog>;
type Item = Inventory["items"][number];
type Check = Awaited<ReturnType<typeof inspectCleanup>> & { reviewId?: string };
export type StorageRequest = Extract<CleanupRequest, { type: "inventory" | "inspect" | "review" }>;
export type StorageRead = (input: StorageRequest) => Promise<unknown>;

const key = z.string().regex(/^[a-f0-9]{64}$/);
const input = z.strictObject({
  address: z.string().max(4096).default(""), offset: z.string().regex(/^\d{1,6}$/).default("0").transform(Number),
  expanded: key.optional(), check: key.optional(), refresh: z.literal("yes").optional(),
  review: z.enum(["remove", "retry", "force", "selected", "unused"]).optional(),
  operations: z.string().max(4096).optional(),
  selected: z.string().max(500_000).optional(), inspectionId: z.uuid().optional(),
}).prefault({});
const label = { ready: "Unused", attention: "Blocked", retrying: "Retrying", protected: "In use", gone: "Deleted" };
const ownerIds = (item: Pick<Item, "bindings" | "jobs">) => ({
  threads: item.bindings.map(t => t.id).sort(), jobs: item.jobs.map(j => j.id).sort(),
});
const identity = (item: Item) => versioned({ project: item.projectId, path: item.path, head: item.head, branch: item.branch,
  owners: ownerIds(item) }).revision;
const selectable = (item: Item) => item.present && item.next && !["protected", "gone"].includes(item.next.group);
const command = (intent: string, text: string, symbol: string, subjectId?: string) => ({ intent, text, symbol, subjectId });
const drop = command("delete", "Delete worktree", "trash");
const force = command("force", "Delete anyway…", "exclamationmark.triangle");
const retry = command("retry", "Retry cleanup", "arrow.clockwise");
const collapse = { ...command("collapse", "Collapse section", "chevron.up"),
  alternate: { text: "Expand section", symbol: "chevron.down" } };

function describe(item: Item, expanded: boolean) {
  const id = identity(item), next = item.next!;
  const toggle = command("expand", expanded ? "Hide details" : "Show details", expanded ? "chevron.up" : "chevron.down");
  const check = { ...command("check", "Check worktree", "checklist"),
    alternate: { text: "Cancel the check", symbol: "xmark.circle" } };
  const menu: object[] = [toggle];
  const links: object[] = [];
  if (selectable(item)) menu.push({ ...command("select", "Select worktree", "checkmark"),
    alternate: { text: "Deselect worktree", symbol: "minus" } });
  const threads = new Set(item.bindings.map(t => t.id)), urls = new Set<string>(), tickets = new Set<string>();
  for (const job of item.jobs) {
    menu.push({ ...command("run", "Open run " + (job.ticketKey ?? job.id), "play.circle", job.id), target: job.id });
    if (job.ticketKey && boundedTicketKeyPattern.test(job.ticketKey)) tickets.add(job.ticketKey);
    if (job.threadId) threads.add(job.threadId);
    for (const url of job.prUrls ?? []) if (safeLink(url)) urls.add(url);
  }
  for (const key of tickets) menu.push({ ...command("ticketPanel", "Open ticket " + key, "tag", key), target: key });
  for (const thread of threads) menu.push({ ...command("thread", "Open session " + thread, "bubble.left", thread), target: String(menu.length) });
  for (const url of urls) {
    const target = "pr-" + links.length;
    links.push({ id: target, text: prLabel(url), href: url, symbol: "arrow.triangle.pull", menu: [command("copyLink", "Copy link", "link")] });
    menu.push({ ...command("external", prLabel(url), "arrow.triangle.pull"), target });
  }
  menu.push(check);
  if (selectable(item)) {
    if (next.action === "remove") menu.push(drop);
    if (next.action === "retry") menu.push(retry);
    menu.push(force);
  }
  menu.push(command("copyKey", "Copy path", "doc.on.doc"));
  return { id, [mobileFacts]: { repository: basename(item.repository), branch: item.branch, category: next.group, bytes: item.size?.bytes },
    text: basename(item.path), key: item.path, metadata: basename(item.repository) + " · " + label[next.group],
    detail: [item.branch, next.reason, item.size?.bytes != null && formatBytes(item.size.bytes)].filter(Boolean).join(" · "),
    menu, links };
}

function filters(params: URLSearchParams, data: Inventory) {
  const field = (key: string, label: string, entries: string[][], fallback?: string) => {
    const reset = fallback ? [fallback] : [];
    const value = params.get(key);
    const choices = new Map(entries.map(([id, title]) => [id, title]));
    if (value && !choices.has(value)) choices.set(value, value + " (missing)");
    const [options = [], ...optionPages] = groups([...choices].map(([id, title]) => ({ id, title })));
    return { key, label, options, optionPages, selected: value ? [value] : reset, reset, multiple: false };
  };
  return { text: params.get("query") ?? params.get("q") ?? "", searchLabel: "Find a branch or folder", maxLength: 500, fields: [
    field("view", "View", [["present", "All"], ["ready", "Unused"], ["blocked", "Blocked"], ["inuse", "In use"]], "present"),
    field("repository", "Repository", data.repositories.map(r => [r.path, basename(r.path)])),
    field("ownership", "Owner", [["factory", "Forge run"], ["t3-only", "T3 thread"], ["shared", "Shared"], ["orphan", "No owner"], ["unknown", "Unknown"]]),
    field("sort", "Sort", [["action", "Action"], ["repository", "Repository"], ["branch", "Branch"], ["path", "Path"],
      ["attempt", "Last attempt"], ["size", "Size"]], "action"),
  ] };
}

export async function storageScreen(raw: unknown, requires: string[], read: StorageRead) {
  const request = input.parse(raw), params = new URLSearchParams(request.address);
  const { check, review, inspectionId } = request;
  const filter = { query: params.get("query") ?? params.get("q") ?? "", repository: params.get("repository") ?? "",
    ownership: params.get("ownership") ?? "", view: review === "unused" ? "ready" : params.get("view") || "present", sort: params.get("sort") || "action" };
  const limit = 25;
  async function inventory(offset: number, refresh = false) {
    const options = cleanupRequestSchema.parse({ type: "inventory", ...filter, offset, limit, refresh });
    if (options.type !== "inventory") throw new Error("Invalid inventory");
    return await read(options) as Inventory;
  }
  const rescan = command("rescan", "Refresh inventory", "arrow.clockwise");
  const operations = request.operations?.split(",").filter(Boolean) ?? [];
  const running = operations.some(state => ["queued", "running"].includes(state));
  const base = { version: 1, presentation: "native", route: storage.route, layout: "list", requires, invalidateOn: ["cleanupRevision"],
    panel: { text: "Worktrees", buttons: [rescan], menu: [command("filter", "Filter worktrees", "line.3.horizontal.decrease"),
      command("selectionMode", "Select worktrees", "checkmark.circle"), command("copyLink", "Copy link", "link"), command("unused", "Review all unused", "trash"),
      ...operations.length ? [running ? command("stopQueue", "Stop queued deletions", "stop.circle") :
        command("dismissCleanup", "Dismiss cleanup results", "xmark.circle")] : []] } };
  const error = (message: string) => versioned({ ...base, state: "error", message, sections: [] });
  let offset = review ? 0 : request.offset;
  let data = await inventory(offset, !!request.refresh);
  if (offset && offset >= data.total) {
    offset = Math.max(0, Math.ceil(data.total / limit) - 1) * limit;
    data = await inventory(offset);
  }
  const rows = [...data.items];
  async function inspect(item: Item, force: boolean) {
    const detail = await read(force ? { type: "review", projectId: item.projectId, path: item.path, inspectionId }
      : { type: "inspect", projectId: item.projectId, path: item.path, inspectionId, size: false }) as Check;
    if (!detail || detail.projectId !== item.projectId || detail.path !== item.path) return;
    return detail;
  }
  if (review) {
    if (!inspectionId || check || data.refreshing || data.stalled || data.staleResults || data.errors.length) return error("Refresh the inventory before reviewing deletion.");
    while (rows.length < data.total) {
      const more = await inventory(rows.length);
      if (!more.items.length || more.total !== data.total || more.checkedAt !== data.checkedAt) return error("Inventory changed. Review again.");
      rows.push(...more.items);
    }
    const selected = new Set(request.selected?.split(",") ?? []);
    const targets = rows.filter(item => selectable(item) && (review === "unused" ? item.next?.group === "ready" : selected.has(identity(item))));
    if (!targets.length || review !== "unused" && targets.length !== selected.size ||
        !["selected", "unused"].includes(review) && targets.length !== 1)
      return error("The worktrees changed. Refresh and select them again.");
    const items = [], notices = [];
    for (const item of targets) {
      const type = review === "force" || review === "selected" && item.next?.action === "force" ? "force" : review === "retry" ? "retry" : "remove";
      const fresh = await inspect(item, type === "force");
      if (!fresh || (item.head && fresh.workspace?.head !== item.head) ||
          JSON.stringify(ownerIds(fresh)) !== JSON.stringify(ownerIds(item)))
        return error("Ownership or HEAD changed. Refresh and review again.");
      if (type === "force" && (!fresh.forceAllowed || !fresh.reviewId))
        return error(fresh.checks.filter(c => !c.override && c.state !== "pass").map(c => c.detail).join("\n") || "Deletion refused.");
      if (type === "retry" && item.next?.action !== "retry") return error("Retry is no longer available.");
      const { projectId, path } = item;
      if (type === "force") notices.push(path + " · Delete anyway. " + fresh.overridden.join(". "));
      else if (targets.length <= 10) notices.push(path);
      items.push(type === "force" ? { type, projectId, path, reviewId: fresh.reviewId }
        : { type, projectId, path, fingerprint: fresh.fingerprint });
    }
    if (notices.join("\n").length > 3800) return error("Review fewer worktrees to see every override.");
    const title = review === "retry" ? "Retry cleanup?" : "Delete " + items.length + (items.length === 1 ? " worktree?" : " worktrees?");
    return versioned({ ...base, state: "ready", sections: [], cleanup: { title, confirm: review === "retry" ? "Retry" : "Delete",
      message: [...notices, "Folders and ignored files will be deleted. Branches, reports and sessions stay. Each target is checked again."].join("\n"),
      items: items.slice(0, 100), pages: groups(items.slice(100)) } });
  }

  const sections: object[] = [];
  function section(id: string, text: string, rows: object[]) {
    groups(rows).forEach((part, index) => sections.push({ id: id + index, heading: { text, menu: [collapse] }, rows: part }));
  }
  const overview = Object.entries(data.groups).map(([key, count]) => label[key as keyof typeof label] + " " + count).join(" · ");
  const alerts = data.errors.map((e, i) => ({ id: "error-" + i, text: e.repository + " · " + e.message, kind: "notice", tone: "attention" }));
  if (data.refreshing || data.staleResults || data.stalled) alerts.unshift({ id: "scan", text: data.refreshing ? "Scanning worktrees…" : "Inventory is stale", kind: "notice", tone: "attention" });
  if (operations.length) alerts.unshift({ id: "operations", text: [...new Set(operations)]
    .map(state => operations.filter(value => value === state).length + " " + state).join(" · "), kind: "notice", tone: "neutral" });
  if (data.lastSuccessfulScan && (data.stalled || data.errors.length))
    alerts.push({ id: "last", text: "Last successful scan · " + data.lastSuccessfulScan, kind: "notice", tone: "neutral" });
  section("alerts", "Inventory", alerts);
  const expanded = check ?? request.expanded;
  const selected = rows.find(item => identity(item) === expanded);
  if (check && (!inspectionId || !selected)) return error("Worktree changed. Refresh and check again.");
  const rendered = rows.map(item => describe(item, selected === item));
  if (selected) {
    section("folder", "Worktree", rendered.filter(row => row.id === expanded));
    const info = [selected.path, selected.repository, selected.branch, selected.head, selected.ownership,
      ...selected.jobs.map(job => [job.ticketKey, job.state, job.stage, job.error].filter(Boolean).join(" · ")),
      ...selected.bindings.map(binding => binding.id + " · " + binding.status)];
    if (check && inspectionId) {
      const fresh = await inspect(selected, false);
      if (!fresh) return error("Inspection unavailable. Refresh the inventory.");
      section("checks", "Checks", fresh.checks.map((c, i) => ({ id: "check-" + i, text: c.name, detail: c.detail, status: { text: c.state, tone: c.state === "pass" ? "ok" : "attention" } })));
      if (fresh.workspace) {
        const w = fresh.workspace;
        info.push(w.head, w.branch, w.present ? "Directory present" : "Directory absent",
          w.registered ? "Registered" : "Unregistered",
          [w.tracked + " tracked changes", w.untracked + " untracked files", w.ignored + " ignored entries"].join(" · "),
          ...w.changes.map(file => file.kind + " " + file.path));
      }
      info.push(fresh.ownership, ...fresh.bindings.map(t => t.id + " · " + t.status));
      if (fresh.processCount != null) info.push("Processes · " + fresh.processCount);
      info.push(...(fresh.terminals ?? []).map(t => t.terminalId + " · " + t.status));
    }
    section("details", "Files and owners", [...new Set(info.filter(Boolean))].map((text, i) => ({ id: "info-" + i, text, kind: "metadata" })));
  }
  section("list", overview, rendered.filter(row => row.id !== expanded));
  const history = data.actions.flatMap(action => action.outcomes.map((outcome, i) => ({
    id: action.id + "-" + i, kind: "timeline", metadata: action.updatedAt, text: outcome.path,
    detail: outcome.state + " · " + outcome.message,
  })));
  section("history", "Action history", history);
  return versioned({ ...base, state: rows.length ? "ready" : "empty", message: rows.length ? undefined : "No worktrees match.",
    sections, filters: filters(params, data), selection: { matches: [rows.filter(selectable).map(identity)], menu: [
      { ...command("selectAll", "Select all", "checklist"), alternate: { text: "Clear selection", symbol: "minus.circle" } },
      command("selected", "Delete selected", "trash"), command("done", "Done selecting", "checkmark"),
    ] }, pagination: { offset, limit, total: data.total, next: offset + limit < data.total ? offset + limit : null } });
}
