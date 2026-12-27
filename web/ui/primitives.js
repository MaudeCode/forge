import { html, useLayoutEffect } from "../lib/h.js";
import { ICONS } from "../vendor/icons.js?v=93cb4ad681eb";

// An inline glyph from the vendored set. With a `label` it is announced; without one it is decoration.
export const Icon = ({ name, label }) => {
  const icon = ICONS[name];
  return html`<svg data-icon=${name} class=${`icon icon-${name}`} viewBox=${`0 0 ${icon.box} ${icon.box}`} width="1em" height="1em" fill="currentColor" role=${label ? "img" : undefined} aria-label=${label} aria-hidden=${label ? undefined : "true"} data-tip=${label}><path d=${icon.d} /></svg>`;
};

// A numeric count keeps the compact icon treatment. The label supplies the name and tooltip.
export const Button = ({ variant, size, icon, label, class: extra, type = "button", href, children, ...props }) =>
  html`<${href ? "a" : "button"}
    href=${href}
    type=${href ? undefined : type}
    class=${["btn", variant && `btn-${variant}`, size && `btn-${size}`, icon && (icon === true || !children || typeof children === "number") && "btn-icon", extra].filter(Boolean).join(" ")}
    aria-label=${props["aria-label"] ?? label}
    title=${props.title ?? label}
    ...${props}
  >${typeof icon === "string" && html`<${Icon} name=${icon} />`}${children}<//>`;

// Both allowance controls draw a percentage track. A meter can also show its reserve marker.
export const Progress = ({ label, value, children }) => html`<i style=${`--p:${value}%`} role="progressbar"
  aria-label=${label} aria-valuemin="0" aria-valuemax="100" aria-valuenow=${Math.round(value)}>${children}</i>`;

// A small mark that explains its heading on hover or keyboard focus; a question mark unless another glyph is given.
export const Help = ({ text, glyph = "?", tone }) =>
  text ? html`<span class=${`help ${tone ? `help-${tone}` : ""}`} tabindex="0" role="note" aria-label=${text} data-tip=${text} onClick=${(e) => e.preventDefault()}>${glyph}</span>` : null;

// The open life of a top-layer panel anchored to a trigger: it shows, follows the trigger while the page scrolls or
// either of them resizes, and closes when a pointer or the focus lands outside both, on Escape, or with its dialog.
// Escape belongs to a popover open inside the panel first, and returns the focus to the trigger.
export function useAnchoredPopover({ open, onClose, anchorRef, panelRef, position, focusPanel, closeOnAction, point }) {
  useLayoutEffect(() => {
    if (!open) return;
    const panel = panelRef.current, trigger = anchorRef.current, dialog = panel.closest("dialog"), viewport = window.visualViewport;
    const events = new AbortController();
    const listen = (target, names, handler, capture = false) => names.forEach((name) => target?.addEventListener(name, handler, { capture, signal: events.signal }));
    const button = point ? trigger : trigger.querySelector("button") ?? trigger;
    const finish = () => { onClose(); button.focus({ preventScroll: true }); };
    button.setAttribute("aria-controls", panel.id);
    panel.showPopover();
    position();
    if (point) {
      const items = () => [...panel.querySelectorAll("button:enabled, a[href]")];
      const mark = () => {
        for (const el of panel.querySelectorAll("button, a[href]")) {
          el.setAttribute("role", "menuitem");
          el.tabIndex = -1;
        }
      };
      mark();
      const updates = new MutationObserver(mark);
      updates.observe(panel, { childList: true, subtree: true });
      events.signal.addEventListener("abort", () => updates.disconnect());
      (items()[0] ?? panel).focus({ preventScroll: true });
      listen(panel, ["keydown"], e => {
        const list = items(), i = list.indexOf(document.activeElement);
        if (e.key === "Tab") return finish();
        if (e.key === " " && document.activeElement.matches("a")) {
          e.preventDefault();
          document.activeElement.click();
          return;
        }
        const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: list.length - 1 }[e.key];
        if (next == null || !list.length) return;
        e.preventDefault();
        list[(next + list.length) % list.length].focus();
      });
    }
    // Select keeps focus on its combobox. Other panels take focus, respecting native autofocus.
    if (!point && focusPanel && !panel.contains(document.activeElement)) {
      const first = [...panel.querySelectorAll('button:enabled, a[href], input:enabled, select:enabled, textarea:enabled, summary, [tabindex="0"]')]
        .find(el => el.tabIndex >= 0 && el.getClientRects().length);
      (first ?? panel).focus({ preventScroll: true });
    }
    if (closeOnAction) listen(panel, ["click"], (e) => { if (e.target.closest("button:enabled, a[href]")) finish(); }, true);
    // Positioning can resize the panel itself; run after observer delivery to avoid a feedback loop.
    let frame;
    const observer = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(position); });
    observer.observe(trigger);
    observer.observe(panel);
    // WebKit can focus the surrounding main on mousedown, closing the panel before
    // the trigger's click toggles it open again. Keep focus on the closing button.
    if (!point && button.matches("button")) listen(button, ["mousedown"], e => {
      if (e.button !== 0) return;
      e.preventDefault();
      button.focus({ preventScroll: true });
    });
    listen(document, ["pointerdown", "focusin"], (e) => { if (!panel.contains(e.target) && (point || !trigger.contains(e.target))) onClose(); });
    listen(document, ["keydown"], (e) => {
      if (e.key !== "Escape" || panel.querySelector(":popover-open")) return;
      e.preventDefault();
      finish();
    });
    listen(dialog, ["close"], onClose);
    listen(panel, ["toggle"], position, true); // an opened <details> grows the content of a panel already at its height limit
    listen(window, ["scroll"], point ? e => { if (!panel.contains(e.target)) onClose(); } : position, true);
    listen(window, ["resize"], position);
    listen(viewport, ["resize", "scroll"], position);
    return () => {
      events.abort();
      observer.disconnect();
      cancelAnimationFrame(frame);
      button.removeAttribute("aria-controls");
      panel.hidePopover();
    };
  }, [open, point]);
}
