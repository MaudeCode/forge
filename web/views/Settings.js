// Everything that is configured rather than operated: projects, models, limits, phone notifications, the sources' own settings, and API tokens.
// One tab each, in the address. Edits are bound to the config and survive a change of tab until saved or discarded.
import { html } from "../lib/h.js";
import { config, statusSection, milestoneFeeds, runtimeShortName } from "../lib/store.js";
import { navigate, follow } from "../lib/router.js";
import { span, minutesSpan, moment, projectLink } from "../lib/format.js";
import { ActionRow, Segmented, Field, Input, Slots, Link, Range, Page, Section, Empty, Facts, Tag } from "../ui/index.js";
import { Projects } from "./Projects.js";
import { Models } from "./Models.js";
import { Capacity } from "./Capacity.js";
import { Notifications } from "./Notifications.js";
import { Repair } from "./Repair.js";
import { Tokens } from "./Tokens.js";

const TABS = [["projects", "Projects"], ["models", "Models"], ["limits", "Limits"], ["notifications", "Notifications"], ["sources", "Sources"], ["repair", "Repair"], ["tokens", "Tokens"]];

// Triage's settings, for the Settings area: each inbox's daily promotion limit and the prompt file.
export function TriageSettings() {
  const c = config.value, rows = statusSection("triageStreams").value || [];
  return html`${rows.map((row) => {
      const index = c.projects.findIndex((p) => p.trackerProjectId === row.projectId && p.inbox?.trackerProjectId === row.inboxId);
      const href = projectLink(c, row.inboxId);
      return html`<${ActionRow} class="triage-inbox-settings" key=${row.inboxId} label=${row.project} openLabel="Open inbox"
        link=${{ href, target: "_blank", rel: "noopener noreferrer" }}>
        <h3>${row.project} <span class="muted"><${Link} href=${href}>Inbox<//>, ${row.label} label</span></h3>
        ${index >= 0 && html`<${Field} group label="Promotions per day" hint="Paused stops promotion; eligible reports wait and promote oldest first once allowed.">
          <${Slots} label=${`${row.project} promotions per day`} path=${["projects", index, "inbox", "maxPromotionsPerDay"]} picks=${[5, 10, 20, 40]} unit="per day" offLabel="Paused" unlimited="Unlimited" /><//>`}
      <//>`;
    })}
    <${Field} label="Prompt file on your Mac" hint="Read for each triage run. The project name, scopes, ticket key and report are filled in."><${Input} mono path=${["triage", "promptFile"]} /><//>`;
}

// What each source reads and how often: the prompt files, intervals and promotion limits, in one place.
function SourceSettings({ lead }) {
  const c = config.value;
  const milestones = statusSection("milestones").value;
  const feeds = Object.entries(milestones?.feeds ?? {});
  const connected = feeds.filter(([, f]) => !f.error && ["webhook", "streaming", "polling"].includes(f.mode)).length;
  const last = milestones?.lastEvent;
  const modes = { starting: "Connecting", webhook: "Webhook", streaming: "Streaming", polling: "Polling", retrying: "Retrying" };
  return html`<${Page} class="settings-page" title="Settings" hint="How each source of new tickets is read. Switching a source on or off is on the Sources page.">
    ${lead}
    <${Section} title=${`${runtimeShortName()} session milestones`} aside=${html`<${Tag} tone=${feeds.length && connected === feeds.length ? "ok" : feeds.some(([, f]) => f.error) ? "attention" : ""}>${milestones?.disabled ? "Off" : feeds.length ? connected + " of " + feeds.length + " healthy" : "Status unavailable"}<//>`}>
      ${feeds.length > 0 && html`<${Facts} items=${[
        ...feeds.map(([name, f]) => [milestoneFeeds[name], [modes[f.mode], f.error ?? (f.checkedAt && moment(f.checkedAt))].filter(Boolean).join(" · ")]),
        ["Last event received", last ? html`<span><${ActionRow} as="a" openLabel="Open run" label=${last.label} href=${"/runs/" + encodeURIComponent(last.jobId)} onClick=${follow}>${last.label}<//> · ${milestoneFeeds[last.name]} · ${modes[last.transport]} · ${moment(last.receivedAt)}</span>` : "Waiting for the first Forge run event"],
      ]} />`}
    <//>
    <${Section} title="Inbox triage">
      ${c.triage ? html`<${TriageSettings} />` : html`<${Empty}>No inboxes. Add <code>inbox</code> and <code>scopes</code> to a project and a <code>triage</code> section to the config file to turn triage on.<//>`}
    <//>
    <${Section} title="Discovery">
      ${c.discovery
        ? html`<${Field} label="Prompt file on your Mac" hint="Read for each discovery run."><${Input} mono path=${["discovery", "promptFile"]} /><//>
            <${Field} label="After finding nothing, leave a project alone for"><${Range} label="Discovery cooldown" path=${["discovery", "emptyCooldownHours"]} min="1" max="168" step="1" format=${(h) => span(h * 3600)} /><//>`
        : html`<${Empty}>Add <code>discovery</code> with a prompt file to the config file to turn discovery on.<//>`}
    <//>
    <${Section} title="Upstream releases">
      ${c.upstream
        ? html`<${Field} label="Prompt file on your Mac" hint="Read for each review run."><${Input} mono path=${["upstream", "promptFile"]} /><//>
            <${Field} label="Check for releases every" hint="A repository can set its own interval."><${Range} label="Check interval" path=${["upstream", "checkMinutes"]} min="15" max="1440" step="15" format=${minutesSpan} /><//>`
        : html`<${Empty}>No watched repositories. Add <code>upstream</code> with a prompt file to the config file to turn reviews on.<//>`}
    <//>
  <//>`;
}

export function Settings({ id: tab = "projects" } = {}) {
  const lead = html`<${Segmented} label="Settings" value=${tab} onChange=${(v) => navigate(`/settings/${v}`)} options=${TABS} />`;
  const View = { projects: Projects, models: Models, limits: Capacity, notifications: Notifications, sources: SourceSettings, repair: Repair, tokens: Tokens }[tab] ?? Projects;
  return html`<${View} lead=${lead} />`;
}
