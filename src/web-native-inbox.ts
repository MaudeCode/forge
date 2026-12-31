import { mobileFacts } from "./web-mobile.ts";
import { z } from "zod";
import { boundedTicketKeyPattern, matchesRunFilters, outcomeText, projectLink, providerName, reportDecisions,
  streamReason } from "../web/lib/format.js";
import { command, copyKey, filterFields, pagedSection, previewEnabled, section, ticketLink, versioned } from "./web-native-offers.ts";
import type { Context } from "./web-native-start.ts";
import type { MatchedTicket } from "./triage.ts";
import type { CloseReason } from "./tracker.ts";
import type { ControlCommand } from "./control.ts";

const id = z.string().regex(/^\w[\w-]{0,63}$/);
const key = z.string().regex(boundedTicketKeyPattern);
const report = z.object({
  time: z.string().optional(), text: z.string(), data: z.object({
    ticketId: id, ticket: key, inboxId: id, project: z.string(), projectId: z.string().optional(),
    stage: z.enum(["owner", "working"]), outcome: z.string(), verdict: z.string().optional(), provider: z.string().optional(),
    feedback: z.boolean().optional(), checking: z.boolean().optional(), unconfirmed: z.string().optional(),
    waitsOn: key.optional(), duplicateOf: key.nullish(), confirmation: z.object({ targetId: id, version: z.int().positive() }).optional(),
  }),
});
type Report = z.infer<typeof report>;
type State = Pick<Context["status"], "triageReports" | "triageMatches" | "triageDecision" | "triageStreams" | "triageResults">;
type Choice = Extract<ControlCommand, { type: "triage-run" | "triage-report" }>;
const open = command("open", "Open report", "arrow.right");
const settings = command("navigate", "Triage settings", "gear", { route: "/settings/sources" });

export function currentReports(status: State) {
  return (status.triageReports ?? []).flatMap((raw: unknown) => {
    const event = report.safeParse(raw).data;
    return event ? [event] : [];
  }) as Report[];
}

// Bind the displayed consequences and the server's command together. A client
// can return a choice identifier but cannot supply a tracker target or version.
function offer(route: string, binding: object, change: Choice, text: string, symbol: string,
               dialog?: { title: string; message: string; confirm: string }) {
  const revision = versioned([route, binding, change, text, dialog]).revision;
  const values = { action: "report", route, revision, ticket: change.ticketId ?? "" };
  return { change, button: { ...command("operate", text, symbol, values), target: revision, dialog,
    destructive: change.type === "triage-report" && change.action === "close" } };
}

function options(event: Report, route: string, reserve = false) {
  const d = event.data, { ticketId, ticket } = d;
  const actions = [];
  if (d.stage === "owner" || d.checking) {
    for (const choice of reportDecisions(d)) {
      const { id: action, label, confirmation, dialog } = choice;
      const reasons: readonly (readonly [CloseReason | undefined, string])[] =
        dialog?.choices?.options ?? [[choice.reason, ""]];
      for (const [reason, title] of reasons) {
        const override = reserve && action !== "close";
        const change = { type: "triage-report" as const, ticketId, action, ...confirmation ? { confirmation } :
          reason ? { reason } : override ? { override: true as const } : {} };
        const text = title ? label + " · " + title : label;
        const message = [dialog?.message, title && "Reason · " + title, override && "Bypass the pause and quota reserve."].filter(Boolean).join("\n");
        actions.push(offer(route, event, change, text, { retry: "arrow.clockwise", close: "xmark", promote: "plus" }[action],
          dialog || override ? { title: dialog?.title ?? text + "?", message, confirm: dialog?.label ?? label } : undefined));
      }
    }
  }
  if (d.stage === "working" && d.outcome !== "triaging" && !d.waitsOn) {
    actions.push(offer(route, event, { type: "triage-run", ticketId }, "Run " + ticket + " now", "play.fill",
      { title: "Triage " + ticket + " now?", message: "Bypass the triage pause, quota reserve and daily limit for this report.", confirm: "Run now" }));
  }
  return actions;
}

function undo(match: MatchedTicket, r: MatchedTicket["reports"][number], route: string) {
  return !r.confirmedBy ? [] : [offer(route, [match.ticketId, match.key, r],
    { type: "triage-report", action: "promote", ticketId: r.ticketId }, "Undo " + r.key, "arrow.uturn.backward",
    { title: r.key + " is not a duplicate of " + match.key + "?", confirm: "Not a duplicate",
      message: "Reopen " + r.key + " for triage. Remove its link and comment from " + match.key + "." })];
}

function waiting(status: State, events: Report[]) {
  const streams = status.triageStreams ?? [];
  if (streams.some(s => s.running) || !(streams.some(s => s.untriaged) ||
      events.some(e => e.data.checking || e.data.outcome === "awaiting-promotion"))) return;
  return offer("/sources", [events.map(e => e.data.ticketId), streams.map(s => [s.inboxId, s.untriaged])],
    { type: "triage-run" }, "Triage waiting reports now", "play.fill",
    { title: "Triage waiting reports?", message: "Bypass the pause and quota reserve for this pass.", confirm: "Triage now" });
}

export const inboxMutation = z.strictObject({ action: z.literal("report"), revision: z.string().length(64),
  route: z.enum(["/", "/queue", "/sources", "/ticket"]), ticket: z.union([id, z.literal("")]) });

export function inboxChange(ctx: Context, request: z.infer<typeof inboxMutation>) {
  const { route, revision, ticket } = request;
  if (!previewEnabled(route)) return;
  const events = currentReports(ctx.status);
  if (!ticket) {
    const run = route === "/sources" && waiting(ctx.status, events);
    return run && run.button.target === revision ? run.change : undefined;
  }
  const current = events.filter(e => e.data.ticketId === ticket);
  if (current.length > 1) return;
  if (route === "/" && current[0]?.data.stage !== "owner") return;
  const choices = current.length ? (route === "/sources" ? [false, true] : [false]).flatMap(reserve => options(current[0], route, reserve))
    : matches(ctx.status).flatMap(m => m.reports.flatMap(r => r.ticketId === ticket ? undo(m, r, route) : []));
  return choices.find(item => item.button.target === revision)?.change;
}

const matches = (state: State): MatchedTicket[] => state.triageMatches ?? [];
export function reportRow(status: State, event: Report, route: string, reserve = false) {
  const d = event.data, actions = options(event, route, reserve).map(option => option.button);
  const waits = (status.triageDecision?.results ?? []) as { ticket?: string; reason?: string; outcome: string; admission?: boolean }[];
  const held = waits.find(w => w.outcome === "waiting" && w.ticket === d.ticket)
    ?? waits.find(w => w.outcome === "waiting" && w.admission);
  const target = d.waitsOn || d.duplicateOf;
  const detail = [d.project, d.provider && providerName(d.provider),
    d.stage === "working" && !d.waitsOn && d.outcome !== "triaging" && held?.reason && streamReason(held.reason)].filter(Boolean).join(" · ");
  return { id: "report-" + d.ticketId, key: d.ticket, [mobileFacts]: { projects: [d.projectId] }, text: (d.ticket + " · " + outcomeText(event)).slice(0, 4096), detail: detail.slice(0, 4096),
    link: ticketLink(d.ticket), status: d.checking || d.stage === "owner" ? { text: d.checking ? "Checking match" : "Needs review", tone: "attention" } : undefined,
    menu: [open, ...actions, ...target ? [{ ...command("ticketPanel", "Open " + target, "tag"), subjectId: target }] : [], copyKey],
    buttons: actions.slice(0, 1) };
}

export function relatedReport(status: State, ticketId: string, route: string) {
  const active = currentReports(status).find(e => e.data.ticketId === ticketId);
  if (active) return reportRow(status, active, route);
  const match = matches(status).find(m => m.reports.some(r => r.ticketId === ticketId));
  const report = match?.reports.find(r => r.ticketId === ticketId);
  if (!match || !report) return;
  const actions = undo(match, report, route).map(o => o.button);
  return { id: "report-" + ticketId, key: report.key, [mobileFacts]: { projects: [match.projectId] }, text: report.key, detail: "Linked to " + match.key,
    link: ticketLink(report.key), menu: [open, ...actions, copyKey], buttons: actions };
}

export function inboxScreen(ctx: Context, params: URLSearchParams, queue: boolean, toggle?: object) {
  const status = ctx.status, events = currentReports(status), streams = status.triageStreams ?? [];
  const route = queue ? "/queue" : "/sources", reserve = !queue && params.get("reserve") === "yes";
  const { fields, field } = filterFields(params);
  const projects = field("projects", "Project", ctx.config.projects.map(p => [p.trackerProjectId, p.name ?? p.key]).filter(p => p[0]));
  const q = params.get("q") ?? "";
  const visible = (projectId: string | undefined, key: string, title: string) => matchesRunFilters({ projectId, key, title }, { projects }, q);
  const active = events.filter(e => visible(e.data.projectId, e.data.ticket, e.text));
  const rows = (stage: string) => active.filter(e => e.data.stage === stage)
    .map(event => reportRow(status, event, route, reserve));
  const working = rows("working"), attention = rows("owner");
  const inboxes: object[] = streams.map(s => {
    const href = s.inboxId && ctx.config.tracker && projectLink(ctx.config, s.inboxId);
    const owed = events.filter(e => e.data.inboxId === s.inboxId && e.data.stage === "owner").length;
    return { id: s.inboxId, text: s.project, [mobileFacts]: { projects: [ctx.config.projects.find(p => p.name === s.project)?.trackerProjectId] }, detail: [s.running ? "Triaging" : !s.synchronized ? "Not synchronized" : (s.untriaged ?? 0) + " waiting",
      owed + (owed === 1 ? " needs you" : " need you"), s.limit != null && s.limit + " promotions per day"].filter(Boolean).join(" · "),
      links: href ? [{ id: "inbox", text: "Open inbox", href, symbol: "tray", menu: [command("copyLink", "Copy link", "link")] }] : [],
      menu: [...href ? [{ ...command("external", "Open inbox", "tray"), target: "inbox" }] : [], settings] };
  });
  for (const { provider, reason } of status.triageDecision?.providers ?? [])
    inboxes.push({ id: "provider-" + provider, text: providerName(provider), detail: reason === "selected" ? "Selected on the last pass" : streamReason(reason) });
  const matched = matches(status).filter(m => visible(m.projectId, m.key, [m.title, ...m.reports.map(r => r.key)].join(" ")))
    .flatMap(m => m.reports.map(r => {
      const actions = undo(m, r, route).map(c => c.button);
      return { id: "match-" + r.ticketId, key: r.key, [mobileFacts]: { projects: [m.projectId] }, text: m.key + " · " + r.key,
        detail: [m.title, r.confirmedBy && "Confirmed by " + (r.confirmedBy === "forge" ? "Forge" : "you")].filter(Boolean).join(" · "),
        link: ticketLink(m.key), menu: [command("open", "Open ticket", "arrow.right"),
          { ...command("ticketPanel", "Open " + r.key, "tray"), subjectId: r.key }, ...actions, copyKey], buttons: actions };
    }));
  const history = (status.triageResults ?? []).flatMap(e => {
    const { ticket, projectId } = e.data;
    if (typeof ticket !== "string" || !visible(String(projectId ?? ""), ticket, e.text)) return [];
    return [{ id: "history-" + e.id, [mobileFacts]: { projects: [projectId] }, text: e.text, key: ticket, kind: "timeline", metadata: e.time,
      link: ticketLink(ticket), menu: [open, copyKey] }];
  });
  const run = waiting(status, events);
  const parts = [section("working", "In progress", working)];
  if (!queue) {
    parts.unshift(section("inboxes", "Inboxes", inboxes, streams.length), section("needs", "Needs you", attention));
    parts.push(section("matched", "Matched tickets", matched), section("history", "History", history));
  }
  const empty = parts.every(s => !s.rows.length);
  return { state: empty ? "empty" : "ready",
    message: empty ? q || projects.length ? "No matching reports." : "No reports waiting for triage." : undefined,
    filters: { fields, text: q, searchLabel: "Find a report", maxLength: 120 },
    panel: { text: queue ? "Inbox" : "Sources", menu: [command("filter", "Filter reports", "line.3.horizontal.decrease"), command("refresh", "Refresh", "arrow.clockwise")],
      buttons: queue ? [] : [settings, ...run ? [run.button] : []] },
    ...!queue && toggle ? { head: toggle } : {}, sections: parts.map(pagedSection) };
}
