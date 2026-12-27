import { html, useState } from "../lib/h.js";
import { config, statusSection, jobs, actions, operations, pendingReview } from "../lib/store.js";
import { until, byNewest, githubRepoPattern, repoLink, releaseLink, minutesSpan } from "../lib/format.js";
import { ActionRow, Button, Field, Input, Select, Toggle, Range, Tag, Empty, Link, Dialog, Section, Page, RowBody, Icon, RelativeTime } from "../ui/index.js";
import { RunGroup, Operations } from "../components/Rows.js";
import { requestStart, SectionSwitch } from "../components/StartControls.js";
import { follow } from "../lib/router.js";

const nextCheck = (checkedAt, every, now) => {
  const at = Date.parse(checkedAt) + every * 60_000;
  return at > now ? until(at, now) : "due";
};
const blank = { name: "", repo: "", firstBase: "", prereleases: false, checkMinutes: undefined };

// One watched repository, new or existing. Edits land in the config only on Save.
function WatchDialog({ edit, onClose }) {
  const c = config.value;
  const [project, setProject] = useState(edit?.project ?? Math.max(0, c.projects.findIndex((p) => p.enabled)));
  const [entry, setEntry] = useState(edit?.entry ?? blank);
  const patch = (k) => (v) => setEntry((e) => ({ ...e, [k]: v }));
  const custom = entry.checkMinutes != null;
  const valid = entry.name.trim() && githubRepoPattern.test(entry.repo.trim()) && entry.firstBase.trim();
  const save = () => {
    const next = { ...entry, name: entry.name.trim(), repo: entry.repo.trim().toLowerCase(), firstBase: entry.firstBase.trim() };
    if (!custom) delete next.checkMinutes;
    if (edit?.entry && project === edit.project) actions.setUpstream(edit.project, edit.index, next);
    else {
      if (edit?.entry) actions.removeUpstream(edit.project, edit.index);
      actions.addUpstream(project, next);
    }
    onClose();
  };
  return html`<${Dialog} open=${!!edit} onClose=${onClose} title=${edit?.entry ? `Watching ${edit.entry.name}` : "Watch a repository"}
    actions=${html`${edit?.entry && html`<${Button} variant="danger" onClick=${() => (actions.removeUpstream(edit.project, edit.index), onClose())}>Stop watching<//>`}
      <span style="flex:1"></span>
      <${Button} variant="ghost" onClick=${onClose}>Cancel<//>
      <${Button} variant="primary" disabled=${!valid} onClick=${save}>${edit?.entry ? "Apply" : "Watch"}<//>`}>
    ${edit && html`
      <${Field} label="Reviewed for" hint="Reviews file tickets in this project."><${Select} label="Project" value=${project} options=${c.projects.map((p, i) => [i, p.name])} onChange=${setProject} /><//>
      <div class="grid-2">
        <${Field} label="GitHub owner/repo"><${Input} mono value=${entry.repo} onChange=${patch("repo")} placeholder="owner/repo" /><//>
        <${Field} label="Name"><${Input} value=${entry.name} onChange=${patch("name")} /><//>
      </div>
      <${Field} label="Already reviewed up to" hint="The release tag the project is current with. Anything newer gets a review."><${Input} mono value=${entry.firstBase} onChange=${patch("firstBase")} placeholder="v1.2.0" /><//>
      <${Toggle} label="Include pre-releases" checked=${entry.prereleases} onChange=${(e) => patch("prereleases")(e.target.checked)} />
      <${Toggle} label="Own check interval" hint=${custom ? "For a repository that publishes too often to review every release." : `Checked every ${minutesSpan(c.upstream?.checkMinutes ?? 360)} with the others.`} checked=${custom} onChange=${(e) => patch("checkMinutes")(e.target.checked ? c.upstream?.checkMinutes ?? 360 : undefined)} />
      ${custom && html`<${Field} label="Check every"><${Range} label="Check interval" value=${entry.checkMinutes} onChange=${patch("checkMinutes")} min="15" max="2880" step="15" format=${minutesSpan} /><//>`}
    `}
  <//>`;
}

// The Sources page's Upstream releases view; `lead` is its view switch.
export function Upstream({ lead } = {}) {
  const [edit, setEdit] = useState(null);
  const c = config.value;
  if (!c.upstream)
    return html`<${Page} narrow title="Sources">
      ${lead}
      <${Empty}>No watched repositories. Add <code>upstream</code> with a prompt file to the config file to turn reviews on.<//>
    <//>`;
  const byRepo = Object.fromEntries((statusSection("upstreams").value || []).map((r) => [r.repo, r]));
  const watched = c.projects.flatMap((p, project) => p.upstreams.map((u, index) => ({ project, index, entry: u, projectName: p.name, enabled: p.enabled, live: byRepo[u.repo] })));
  const requests = operations.value.filter(op => op.input.upstream);
  const reviews = jobs.value.filter((j) => j.kind === "upstream").sort(byNewest),
    minutesDefault = c.upstream.checkMinutes;
  return html`<${Page} title="Sources" hint="Each new release of a watched repository gets a review run that files tickets for anything worth adopting."
    actions=${html`<${SectionSwitch} kind="upstream" label="Upstream reviews" on="Reviews on" off="Reviews paused" />`}>
    ${lead}
    <${WatchDialog} key=${edit ? `${edit.project}-${edit.index ?? "new"}` : "closed"} edit=${edit} onClose=${() => setEdit(null)} />
    ${requests.length > 0 && html`<${Section}><${Operations} list=${requests} /><//>`}
    <div>
      <div>
        <${Section} title="Watched releases" aside=${html`<a class="btn btn-sm btn-icon" href="/settings/sources" onClick=${follow} aria-label="Upstream settings" title="Upstream settings"><${Icon} name="gear" /></a><${Button} size="sm" icon="plus" label="Watch a repository" onClick=${() => setEdit({ project: Math.max(0, c.projects.findIndex((p) => p.enabled)), index: -1 })} />`}>
          ${watched.length
            ? watched.map(
                ({ entry: u, live: r, ...w }) => {
                  const reviewed = releaseLink(u.repo, r?.reviewed ?? u.firstBase), latest = releaseLink(u.repo, r?.latest);
                  const commands = html`
                    ${r?.pending && html`<${Button} size="sm" icon="play" data-menu-label="Review now" label=${`Review ${u.name} now`} disabled=${pendingReview(u.repo)} onClick=${() => requestStart({ upstream: u.repo, model: "auto", overrideLimits: true })} />`}
                    <${Button} size="sm" icon="gear" data-menu-label="Edit watch" label=${`Edit ${u.name} watch`} onClick=${() => setEdit({ ...w, entry: u })} />`;
                  return html`<${ActionRow} class="release" key=${u.repo} label=${u.name}
                    menu=${html`${latest && html`<${Button} icon="versions" label="Open latest release" href=${latest} target="_blank" rel="noopener noreferrer" />`}
                      ${reviewed && reviewed !== latest && html`<${Button} icon="clock" label="Open reviewed release" href=${reviewed} target="_blank" rel="noopener noreferrer" />`}${commands}`}
                    link=${{ href: repoLink(u.repo), target: "_blank", rel: "noopener noreferrer" }} openLabel="Open repository">
                    <span><${RowBody} title=${html`<b>${u.name}</b>`}><${Link} href=${repoLink(u.repo)}>${u.repo}<//>${u.prereleases ? ", pre-releases" : ""}, ${w.projectName}${w.enabled ? "" : " (off)"}<//></span>
                    <span class="release-state row-actions">
                      ${r?.reviewing ? html`<${Tag} tone="on">reviewing<//>` : r?.pending ? html`<${Tag} tone="attention">review due<//>` : r?.latest ? html`<${Tag} tone="ok">up to date<//>` : html`<${Tag}>new<//>`}
                      ${commands}
                    </span>
                    <span class="release-versions">
                      <span><small>reviewed</small><${Link} href=${reviewed} class="mono">${r?.reviewed ?? u.firstBase}<//></span>
                      <span><small>latest</small>${r?.latest ? html`<${Link} href=${latest} class="mono">${r.latest}<//>` : html`<span class="muted">not checked</span>`}</span>
                      <span><small>checked</small>${r?.checkedAt ? html`<${RelativeTime} at=${r.checkedAt} /><em class="muted">, next <${RelativeTime} text=${(now) => nextCheck(r.checkedAt, u.checkMinutes ?? minutesDefault, now)} /></em>` : html`<span class="muted">not yet</span>`}</span>
                      ${r?.checkError && html`<span class="tone-attention">${r.checkError}</span>`}
                    </span>
                  <//>`;
                },
              )
            : html`<${Empty}>No watched repositories yet.<//>`}

        <//>
        <${RunGroup} title="Reviews" list=${reviews} empty="No reviews yet." />
      </div>
    </div>
  <//>`;
}
