// Phone notifications: each Forge event type's Cowtail delivery, saved as `cowtail.events`.
import { html } from "../lib/h.js";
import { config, busy, actions } from "../lib/store.js";
import { COWTAIL_DELIVERY, NOTIFICATIONS, DELIVERY_HINT } from "../lib/format.js";
import { Button, Field, Section, Segmented, Page } from "../ui/index.js";

// The Settings area's Notifications tab; `lead` is its tab strip.
export function Notifications({ lead } = {}) {
  const on = !!config.value.cowtail;
  return html`<${Page} class="settings-page" title="Settings">
    ${lead}
    <${Section} title="Phone notifications"
      hint=${on ? DELIVERY_HINT : undefined}
      aside=${html`<${Button} size="sm" icon="bell" label="Send a test notification" disabled=${busy.value} onClick=${actions.testNotification} />`}>
      ${on
        ? NOTIFICATIONS.map(([key, label, hint]) => html`<${Field} group key=${key} label=${label} hint=${hint}><${Segmented} label=${label} path=${["cowtail", "events", key]} options=${COWTAIL_DELIVERY} /><//>`)
        : html`<p class="hint">Off. Set <code>cowtail.url</code> in config.jsonc and <code>COWTAIL_TOKEN</code> in the Forge .env to send them to Cowtail.</p>`}
    <//>
  <//>`;
}
