// Read-only display pieces: gauges, tags, tables, timelines.
import { Skyline } from "./skyline.js";
import { markdown } from "../lib/markdown.js";
import { html, Component, useEffect, useState } from "../lib/h.js";
import { clockTime, dayLabel, stateLabel, toneOf, prLabel, formatBytes, ago, brief, duration, until } from "../lib/format.js";
import { serverNow, config } from "../lib/store.js";
import { ActionRow } from "./popover.js";
import { Button, Help, Icon, Progress } from "./primitives.js";

export { Icon };

const pct = (value) => Math.max(0, Math.min(100, Number(value) || 0));

// False on the first frame, true afterwards, so gauges transition in from empty.
export function useReady() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  return ready;
}

// Remaining allowance. `marker` draws the reserve line; `note` sits under the value.
export const Meter = ({ label, value, marker, note, lowBelow }) => {
  const n = pct(value),
    low = n < (lowBelow ?? marker ?? 20);
  return html`<div class=${`meter ${low ? "meter-low" : ""}`}>
    <span class="meter-label">${label}</span>
    <${Progress} label=${label} value=${n}>
      ${marker != null && html`<u style=${`left:${pct(marker)}%`} title=${`Reserve ${Math.round(marker)}%`}></u>`}
    <//>
    <em>${Math.round(n)}<small>%</small></em>
    <span class="meter-note">${note}</span>
  </div>`;
};

// A time said relative to now: `at` in one `form`, "ago" ("3 min ago"), "age" ("3m", one unit), "for" ("2 h 5 min") or "in" ("in 5 min").
// It reads the one-second clock itself, so a tick re-renders this text and not the page or row around it. `text`, a
// function of the current server time, replaces the form for text that names several times or changes its words
// with the time; `title` is a string or such a function. Without `class` or `title` it is bare text.
export const RelativeTime = ({ at, form = "ago", compact, text, title, class: extra }) => {
  const now = serverNow();
  const shown = text ? text(now) : form === "for" ? duration(at, now) : form === "in" ? until(at, now) : form === "age" ? brief((now - Date.parse(at)) / 1000) : ago(at, now, compact);
  return extra || title ? html`<span class=${extra} title=${typeof title === "function" ? title(now) : title}>${shown}</span>` : shown;
};

// Four-stop track of a run; the first `n` stops are lit.
export const Stops = ({ n, tone, label }) =>
  html`<span class=${`stops ${tone ? `stops-${tone}` : ""}`} data-n=${n} role="img" aria-label=${label} title=${label}><i></i><i></i><i></i><i></i></span>`;

// The mark that leads a row: a turning ring while a run works, a solid dot when it needs the owner, a filled disc
// when it is done, a hollow ring otherwise. With `progress` (0 to 100) it is a ring filled that far, for an Epic.
export const Mark = ({ tone, progress, label }) =>
  html`<span class=${`mark ${tone ? `mark-${tone}` : ""}${progress != null ? " mark-progress" : ""}`} style=${progress != null ? `--p:${progress}` : undefined} role="img" aria-label=${label} title=${label}></span>`;

// With `href` the tag is itself the link, opening in a new tab like `Link`.
export const Tag = ({ tone, state, children, title, href, onClick, wrap = false, class: extra }) => {
  const cls = `tag${wrap ? " tag-wrap" : ""}${extra ? ` ${extra}` : ""} ${(tone ?? toneOf(state)) ? `tag-${tone ?? toneOf(state)}` : ""}`, label = children ?? stateLabel(state);
  return href ? html`<a class=${`${cls} tag-link`} href=${href} title=${title} target="_blank" rel="noopener noreferrer" onClick=${onClick}>${label}</a>` : html`<span class=${cls} title=${title}>${label}</span>`;
};

// A project's icon as its runtime shows it, or its initials, found by the name Forge gives the project. `label` names it
// where no text beside it does. A project Forge does not have shows nothing.
export const ProjectIcon = ({ name, label, class: extra }) => {
  const id = config.value?.projects.find((p) => p.name === name)?.trackerProjectId;
  return id ? html`<img class=${`project-icon ${extra ?? ""}`} src=${`/api/projects/${encodeURIComponent(id)}/icon`} alt=${label ? name : ""} title=${label ? name : undefined} width="16" height="16" />` : null;
};

export const Empty = ({ children }) => html`<p class="empty">${children}</p>`;
// Ticket and Epic content share the same inert Markdown renderer and empty state.
export const Text = ({ children }) => children?.trim() ? html`<div class="ticket-text">${markdown(children)}</div>` : html`<${Empty}>None written.<//>`;

// Facets of a ticket or run on one line. Priority carries an arrow and difficulty three bars, so "low" is never
// ambiguous; `labels` are the tracker's tags, those in `highlight` (priority labels) are lit.
// `difficulty: false` marks a ticket that still needs classifying.
// A label that repeats the difficulty tag is dropped (`difficultyTitle` says what the difficulty is of when it is not a ticket's), priority labels lead, and past `LABELS` the rest fold into a count.
const LABELS = 3, SAME_LEVEL = { med: "medium", medium: "med" };
const PRIORITY_ICONS = { urgent: "alert", high: "arrowUp", low: "arrowDown" };
// Difficulty as three bars with the first `n` lit: one lit bar still reads as a level, where a lone glyph read as a full stop.
export const Bars = ({ level }) => html`<span class="bars" data-n=${{ low: 1, med: 2, medium: 2, high: 3 }[level] ?? 2} aria-hidden="true"><i></i><i></i><i></i></span>`;
// A row leaves out the ordinary priority, medium, so the ones that differ stand out; `all`, for a ticket's own page, shows it.
export const Meta = ({ project, kind, model, priority, difficulty, difficultyTitle, automationReady, labels: every = [], highlight = [], class: extra, children, all }) => {
  const listed = every.filter((l) => !(difficulty && (l === difficulty || l === SAME_LEVEL[difficulty]))).sort((a, b) => highlight.includes(b) - highlight.includes(a));
  const labels = listed.slice(0, LABELS), rest = listed.slice(LABELS);
  const more = `More labels: ${rest.join(", ")}`;
  return html`<span class=${`meta ${extra ?? ""}`}>
  ${project && html`<span class="meta-project" title=${project}><${ProjectIcon} name=${project} /><span class="meta-project-name">${project}</span></span>`}
  ${children}
  ${automationReady === true && html`<${Tag} tone="ok" class="meta-ready" title="Automation ready"><${Icon} name="zap" label="Automation ready" /><//>`}
  ${model}
  ${kind && html`<${Tag} title="Kind of run">${kind}<//>`}
  ${priority && priority !== "none" && (all || priority !== "medium") && html`<${Tag} class=${`facet${priority === "urgent" ? " tag-attention" : ""}`} title=${`Priority: ${priority}`}>${PRIORITY_ICONS[priority] && html`<${Icon} name=${PRIORITY_ICONS[priority]} />`}<span class="visually-hidden">Priority: </span>${priority}<//>`}
  ${difficulty ? html`<${Tag} class="facet" title=${difficultyTitle ?? `Difficulty: ${difficulty}`}><${Bars} level=${difficulty} /><span class="meta-level"><span class="visually-hidden">Difficulty: </span>${difficulty}</span><//>` : difficulty === false ? html`<${Tag} tone="attention" title="Needs a difficulty label before it can run">no difficulty<//>` : null}
  ${labels.map((l) => html`<${Tag} key=${l} class="label" tone=${highlight.includes(l) ? "on" : "label"} title=${highlight.includes(l) ? "Priority label: moves the ticket up the queue" : "Label"}>${l}<//>`)}
  ${rest.length > 0 && html`<${Tag} class="more-labels" title=${more}><span class="visually-hidden">${more}</span><span aria-hidden="true">+${rest.length}</span><//>`}
</span>`;
};

// Title and detail line of a list row. A wide list keeps both to one line, so its rows are one height; a narrow one
// wraps the title in full. `tip` is the whole title, for a pointer; the row itself opens the thing it names.
export const RowBody = ({ title, children, tip }) => html`<span class="row-body"><span title=${tip}>${title}</span>${children && html`<small>${children}</small>`}</span>`;

// Titled block of a page. `aside` sits on the title line; `hint` explains the block from a question mark beside
// the title; `count` follows the title. A `collapsible` block is a closed disclosure unless `open` says otherwise.
export const Section = ({ title, hint, count, aside, children, class: extra, collapsible = false, open, onToggle }) =>
  collapsible ? html`<${ActionRow} as="details" class=${`section disclosure ${extra ?? ""}`} open=${open} onToggle=${onToggle}
    label="Section actions" menu=${row => html`<${Button} icon=${row.open ? "arrowUp" : "arrowDown"} label=${row.open ? "Collapse section" : "Expand section"} onClick=${() => row.querySelector("summary").click()} />`}>
    <summary>${title}${count != null && html`<small>${count}</small>`}<${Help} text=${hint} /></summary><div>${children}</div>
  <//>` : html`<section class=${`section ${extra ?? ""}`}>
    ${title && html`<${ActionRow} as="header" toolbar=${!!aside} label="Section actions"><h2>${title}${count != null && html`<small>${count}</small>`}<${Help} text=${hint} /></h2>${aside && html`<div class="section-aside">${aside}</div>`}<//>`}
    ${children}
  </section>`;

// An error while drawing stops here. Without a boundary Preact loses track of what is on screen and draws the whole
// app again beside it, with the native toolbar's taps going to either copy. Another address (`at`) tries again.
export class Contain extends Component {
  componentDidCatch(error) {
    console.error(error);
    this.setState({ failedAt: this.props.at });
  }
  render({ at, fallback, children }, { failedAt }) { return failedAt === at ? fallback : children; }
}

// Page frame: title, optional explanation, then the controls that set how the page behaves (`actions`)
// and the icon buttons that act on it (`tools`). Desktop shows all of them on the title line; phones keep
// the tools beside the title and give the actions one scrolling strip underneath. Lists with
// view tabs can put their filter beside the tabs, leaving selection and start controls in the head. `pinned` puts
// the head and the tabs in one block, for a page that keeps both on top of its list.
export const Page = ({ title, count, hint, lead, actions, tools, tabs, filter, narrow, pinned, class: extra, children }) => {
  const top = html`${title && html`<${ActionRow} class="page-head" toolbar label="Page actions" copy=${{ label: "Page link", text: location.href }}><div><h1>${title}${(count != null || hint) && html`<span class="title-meta">${count != null && html`<small>${count}</small>`}<${Help} text=${hint} /></span>`}</h1>${lead && html`<p>${lead}</p>`}</div>${typeof title === "string" && html`<${Skyline} scene=${title} />`}${actions && html`<div class="page-actions">${actions}</div>`}${tools && html`<div class="page-tools">${tools}</div>`}<//>`}
    ${(tabs || filter) && html`<${ActionRow} class="view-bar" toolbar label="View actions">${tabs}${filter}<//>`}`;
  return html`<div data-view=${typeof title === "string" ? title : undefined} class=${`page ${narrow ? "narrow" : ""} ${extra ?? ""}`}>
    ${pinned ? html`<div class="page-top">${top}</div>` : top}
    ${children}
  </div>`;
};

// `head` is a list of column labels; `rows` is a list of cell arrays (strings or nodes).
export const Table = ({ head, rows, stack = true }) =>
  html`<table class=${`table ${stack ? "stack" : ""}`}>
    <thead><tr>${head.map((h) => html`<th>${h}</th>`)}</tr></thead>
    <tbody>
      ${rows.map(
        (cells, i) =>
          html`<tr key=${i}>${cells.map((cell, j) => html`<td data-label=${j ? head[j] : undefined}>${cell}</td>`)}</tr>`,
      )}
    </tbody>
  </table>`;

export const Link = ({ href, children, class: extra, title, compactPR }) => {
  if (!href) return null;
  const label = compactPR ? prLabel(href) : undefined;
  return html`<a class=${extra} href=${href} title=${label ?? title} aria-label=${label ?? title} target="_blank" rel="noopener noreferrer">${children}${label && html`<span>${label.replace(/^PR /, "")}</span>`}</a>`;
};

// Label and value pairs as a property list: the label in a quiet column, the value beside it.
export const Facts = ({ items }) =>
  html`<dl class="facts">
    ${items.filter(([, v]) => v != null && v !== "").map(([k, v]) => html`<div key=${k}><dt>${k}</dt><dd>${v}</dd></div>`)}
  </dl>`;

const TONES = { "job.state": (e) => ({ waiting: "attention", complete: "ok", dismissed: "" })[e.data.state] ?? "on", "job.created": () => "on", "job.pr": () => "ok", "job.stop": () => "attention", decision: (e) => (e.data.reason === "error" ? "attention" : "") };

// Journal entries grouped by day, newest first.
export const Timeline = ({ events = [], actions, eventLink, heading = "h3" }) => {
  if (actions) events = actions.map(a => ({ id: a.id, time: a.updatedAt, kind: "cleanup." + a.state, data: a, text: `${a.state} · ${a.operator} · ${a.reason}. ${a.outcomes.map(o => `${o.path}: ${o.message}${o.freeSpaceChange == null ? "" : `; measured free-space change ${formatBytes(o.freeSpaceChange)}`}`).join("; ")}` }));
  const groups = [];
  for (const e of events) {
    const day = dayLabel(e.time);
    if (groups.at(-1)?.day !== day) groups.push({ day, items: [] });
    groups.at(-1).items.push(e);
  }
  if (!events.length) return html`<${Empty}>No actions recorded.<//>`;
  return html`<div class="timeline">
    ${groups.map(
      (g) => html`<section key=${g.day}>
        <${heading}>${g.day}<//>
        ${g.items.map(
          (e) => {
            const link = eventLink?.(e);
            return html`<${ActionRow} class="event" key=${e.id} label="Log entry" link=${link} openLabel="Open run" copy=${{ label: "Entry", text: e.text }}>
              <time datetime=${e.time}>${clockTime(e.time)}</time>
              <i class=${`dot ${TONES[e.kind]?.(e) ?? ""}`}></i>
              <span>${link ? html`<a ...${link}>${e.text}</a>` : e.text}</span>
            <//>`;
          },
        )}
      </section>`,
    )}
  </div>`;
};
