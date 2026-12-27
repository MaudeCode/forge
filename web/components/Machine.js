import { html } from "../lib/h.js";
import { providerOf, isActive, WINDOW_NAMES, streamReason, QUOTA_HOLDS, modelStatus, providerIcon, ago, until } from "../lib/format.js";
import { statusSection, jobs, live, quotaFor, config, busy } from "../lib/store.js";
import { ActionRow, Icon, RelativeTime, Button, Meter, Tag } from "../ui/index.js";
import { follow } from "../lib/router.js";
import { requestStart } from "./StartControls.js";

export function Machine({ provider }) {
  const stream = (statusSection("streams").value || []).find((s) => s.driver === provider.driver) || {};
  const active = jobs.value.filter((j) => providerOf(j) === provider.driver && isActive(j)).length;
  const limit = live.value.concurrency?.[provider.concurrency] ?? 1;
  const quota = quotaFor(provider.driver);
  const windows = (quota?.windows || []).map((w) => ({ label: WINDOW_NAMES[w.name] || w.name, value: w.remaining, marker: w.reserved, reset: w.resetsAt }));
  const fable = quota?.factoryRouting?.fableRemainingPercent;
  if (fable != null) windows.push({ label: "Fable", value: fable, marker: config.value.quota?.claude?.fable?.minRemainingPercent });
  const reason = !live.value.enabled && !active ? "paused" : streamReason(stream.reason);
  // Held back by its allowance: say so beside the name and offer the one way past it.
  const held = live.value.enabled && QUOTA_HOLDS.includes(stream.reason);
  const anyway = { model: "auto", provider: provider.driver, overrideLimits: true };
  const models = (stream.models || []).flatMap((entry) => {
    const preset = config.value.models.find((m) => m.id === entry.id);
    return preset ? [{ id: preset.id, name: preset.name, ...modelStatus(preset, quota, entry.reason) }] : [];
  });
  const start = held && html`<${Button} size="sm" icon="play" label=${`Start the next eligible ticket on ${provider.name} anyway, overriding its limits`} disabled=${busy.value} onClick=${() => requestStart(anyway)} />`;
  return html`<${ActionRow} as="section" class="machine ready" label=${provider.name}
    menu=${html`<${Button} icon="meter" label="Provider limits" href="/settings/limits" onClick=${follow} />
      <${Button} icon="gear" label="Models" href="/settings/models" onClick=${follow} />${start}`}>
    <header>
      <h3><${Icon} name=${providerIcon(provider.driver)} /> ${provider.name} <span class="load" title="Running now of the automatic limit"><span class="pips" aria-hidden="true">${Array.from({ length: Math.min(limit || 0, 12) }, (_, i) => html`<i class=${i < active ? "on" : ""}></i>`)}</span><b>${active}</b>${limit ? ` of ${limit}` : ""} ${limit === 1 ? "slot" : "slots"}</span></h3>
      <span class=${`reason${held ? " tone-attention" : ""}`}>${reason}${quota?.capturedAt && html`<${RelativeTime} class="muted" text=${(now) => ` · ${ago(quota.capturedAt, now)}`} title=${(now) => `Allowance read ${ago(quota.capturedAt, now)}`} />`}</span>
      ${start}
    </header>
    ${windows.length
      ? windows.map((w) => html`<${Meter} key=${w.label} label=${w.label} value=${w.value} marker=${w.marker} note=${w.reset ? html`<${RelativeTime} at=${w.reset} form="in" title=${(now) => `Resets ${until(w.reset, now)}`} />` : ""} />`)
      : html`<p class="muted small">${stream.quotaError ? `Allowance unavailable: ${stream.quotaError}` : "No allowance reading yet."}</p>`}
    ${models.length > 0 &&
    html`<p class="model-reasons">
      ${models.map((m) => html`<span key=${m.id}><b>${m.name}</b>${m.next && html`<${Tag} tone="on" title="The next automatic run uses this model">next<//>`} ${m.text}</span>`)}
    </p>`}
  <//>`;
}
