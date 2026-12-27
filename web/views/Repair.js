// The Settings area's Repair tab: the switch, how runs are read, each project's watched workflows and what they last did.
import { html } from "../lib/h.js";
import { follow } from "../lib/router.js";
import { config, statusSection, jobs } from "../lib/store.js";
import { byNewest, repoLink, safeLink, minutesSpan } from "../lib/format.js";
import { ActionRow, Button, Field, Input, Range, Chips, Tag, Empty, Link, Section, Page, RowBody, RelativeTime } from "../ui/index.js";
import { RunGroup } from "../components/Rows.js";
import { SectionSwitch } from "../components/StartControls.js";

const runLink = (run) => html`<${Link} href=${safeLink(run.url)} class="mono">${run.id}<//>`;

// One watched workflow, in the upstream release row's layout.
function WorkflowRow({ row: r }) {
  const failed = r.finished && r.finished.conclusion !== "success";
  const state = r.repairing ? html`<${Tag} tone="on">repairing<//>`
    : r.pending ? html`<${Tag} tone="attention">repair due<//>`
    : failed ? html`<${Tag} tone="attention">failing<//>`
    : r.finished ? html`<${Tag} tone="ok">passing<//>` : html`<${Tag}>not checked<//>`;
  const href = `${repoLink(r.repo)}/actions/workflows/${encodeURIComponent(r.workflow)}`;
  const menu = html`${[r.finished, r.following].map(run => safeLink(run?.url) && html`<${Button} icon="external" label=${`Open run ${run.id}`} href=${safeLink(run.url)} target="_blank" rel="noopener noreferrer" />`)}
    ${r.lastRepair && html`<${Button} icon="sync" label="Open last repair" href=${`/runs/${r.lastRepair.jobId}`} onClick=${follow} />`}`;
  return html`<${ActionRow} class="release" label=${r.workflow} link=${{ href, target: "_blank", rel: "noopener noreferrer" }} openLabel="Open workflow" menu=${menu}>
    <span><${RowBody} title=${html`<b>${r.workflow}</b>`}><${Link} href=${href}>${r.repo}<//>, ${r.branch}, ${r.project}<//></span>
    <span class="release-state row-actions">${state}</span>
    <span class="release-versions">
      <span><small>result</small>${r.finished ? html`${runLink(r.finished)} ${r.finished.conclusion}${failed && r.finished.failedJobs?.length ? `: ${r.finished.failedJobs.join(", ")}` : ""}` : html`<span class="muted">none yet</span>`}</span>
      <span><small>following</small>${r.following ? html`${runLink(r.following)} ${r.following.status.replaceAll("_", " ")}` : html`<span class="muted">nothing running</span>`}</span>
      <span><small>last repair</small>${r.lastRepair ? html`<a href=${`/runs/${r.lastRepair.jobId}`} onClick=${follow}>run ${r.lastRepair.runId}</a>${r.lastRepair.endedAt ? html`, <${RelativeTime} at=${r.lastRepair.endedAt} />` : ", running"}${r.lastRepair.unrepaired.length ? html`<em class="muted">, left ${r.lastRepair.unrepaired.join(", ")}</em>` : ""}` : html`<span class="muted">never</span>`}</span>
      <span><small>checked</small>${r.checkedAt ? html`<${RelativeTime} at=${r.checkedAt} />` : html`<span class="muted">not yet</span>`}${r.cooldownEndsAt && html`<em class="muted">, cooldown ends <${RelativeTime} at=${r.cooldownEndsAt} form="in" /></em>`}</span>
      ${failed && !r.pending && !r.repairing && !r.cooldownEndsAt && r.hold && html`<span class="muted">${r.hold}</span>`}
      ${r.checkError && html`<span class="tone-attention">${r.checkError}</span>`}
    </span>
  <//>`;
}

export function Repair({ lead } = {}) {
  const c = config.value;
  const rows = statusSection("repairs").value || [];
  const repairs = jobs.value.filter((j) => j.kind === "repair").sort(byNewest);
  return html`<${Page} class="settings-page" title="Settings" hint="A failed run of a watched workflow on a project's base branch starts one repair run. Pull request checks are left to the run that owns the pull request."
    actions=${html`<${SectionSwitch} kind="repair" label="CI repairs" on="Repairs on" off="Repairs paused" />`}>
    ${lead}
    <${Section} title="Repair runs">
      <${Field} label="Prompt file on your Mac" hint="A project can set its own."><${Input} mono path=${["repair", "promptFile"]} /><//>
      <${Field} label="After a repair, wait" hint="A failure inside this wait starts nothing; the newest result decides when it ends."><${Range} label="Cooldown" path=${["repair", "cooldownMinutes"]} min="15" max="1440" step="15" format=${minutesSpan} /><//>
      <${Field} label="Look for runs every" hint="A running run is followed on every pass, and a merge by Forge is checked on the next."><${Range} label="Check interval" path=${["repair", "checkMinutes"]} min="5" max="240" step="5" format=${minutesSpan} /><//>
    <//>
    <${Section} title="Watched workflows">
      ${c.projects.map((p, i) => html`<${Field} group key=${p.trackerProjectId || i} label=${p.name}><${Chips} label=${`${p.name} workflows`} path=${["projects", String(i), "repairWorkflows"]} custom="Add a workflow" /><//>`)}
      ${rows.length ? rows.map((r) => html`<${WorkflowRow} key=${`${r.projectId}:${r.workflow}`} row=${r} />`) : html`<${Empty}>No workflow is watched yet.<//>`}
    <//>
    <${RunGroup} title="Repairs" list=${repairs} empty="No repairs yet." />
  <//>`;
}
