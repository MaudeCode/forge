import { html, useLayoutEffect } from "../lib/h.js";
import { ICONS } from "../vendor/icons.js?v=cdb3fdbf76b9";

// An inline glyph from the vendored set. With a `label` it is announced; without one it is decoration.
export const Icon = ({ name, label }) => {
  const icon = ICONS[name];
  return html`<svg class=${`icon icon-${name}`} viewBox=${`0 0 ${icon.box} ${icon.box}`} width="1em" height="1em" fill="currentColor" role=${label ? "img" : undefined} aria-label=${label} aria-hidden=${label ? undefined : "true"} data-tip=${label}><path d=${icon.d} /></svg>`;
};

// A small mark that explains its heading on hover or keyboard focus; a question mark unless another glyph is given.
export const Help = ({ text, glyph = "?", tone }) =>
  text ? html`<span class=${`help ${tone ? `help-${tone}` : ""}`} tabindex="0" role="note" aria-label=${text} data-tip=${text} onClick=${(e) => e.preventDefault()}>${glyph}</span>` : null;

// The open life of a top-layer panel anchored to a trigger: it shows, follows the trigger while the page scrolls or
// either of them resizes, and closes when a pointer or the focus lands outside both, on Escape, or with its dialog.
// Escape belongs to a popover open inside the panel first, and returns the focus to the trigger.
export function useAnchoredPopover({ open, onClose, anchorRef, panelRef, position }) {
  useLayoutEffect(() => {
    if (!open) return;
    const panel = panelRef.current, trigger = anchorRef.current, dialog = panel.closest("dialog"), viewport = window.visualViewport;
    const events = new AbortController();
    const listen = (target, names, handler, capture = false) => names.forEach((name) => target?.addEventListener(name, handler, { capture, signal: events.signal }));
    panel.showPopover();
    position();
    // Positioning can resize the panel itself; run after observer delivery to avoid a feedback loop.
    let frame;
    const observer = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(position); });
    observer.observe(trigger);
    observer.observe(panel);
    listen(document, ["pointerdown", "focusin"], (e) => { if (!panel.contains(e.target) && !trigger.contains(e.target)) onClose(); });
    listen(document, ["keydown"], (e) => {
      if (e.key !== "Escape" || panel.querySelector(":popover-open")) return;
      e.preventDefault();
      onClose();
      (trigger.querySelector("button") ?? trigger).focus({ preventScroll: true });
    });
    listen(dialog, ["close"], onClose);
    listen(panel, ["toggle"], position, true); // an opened <details> grows the content of a panel already at its height limit
    listen(window, ["scroll"], position, true);
    listen(window, ["resize"], position);
    listen(viewport, ["resize", "scroll"], position);
    return () => {
      events.abort();
      observer.disconnect();
      cancelAnimationFrame(frame);
      panel.hidePopover();
    };
  }, [open]);
}
