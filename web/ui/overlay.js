// Dialog and toast. Both stay mounted so open and close can animate.
import { html, useEffect, useId, useLayoutEffect, useRef, useState } from "../lib/h.js";
import { isBackdropClick, selectPosition } from "../lib/format.js";
import { useAnchoredPopover } from "./primitives.js";
import { Button, Input, Segmented } from "./controls.js";
import { chooseConfirmation, confirmation, confirmationUnanswered, finishConfirmation } from "../lib/confirmation.js";

// Small panel anchored under `anchor` (a ref to the trigger), opened and closed by `useAnchoredPopover`.
// `beside` opens the panel to the right of a trigger that sits in the sidebar, so it never covers the navigation.
// A `mounted` panel keeps its content in the page while closed, for controls other parts of the page read.
export function Popover({ open, onClose, anchor, label, width = 300, children, class: extra = "", beside, mounted, closeOnAction }) {
  const ref = useRef(), id = useId();
  const position = () => {
    const panel = ref.current, trigger = anchor.current;
    if (!trigger.getClientRects().length) { onClose(); return; }
    const t = trigger.getBoundingClientRect(), viewport = window.visualViewport ?? { width: innerWidth, height: innerHeight };
    const w = Math.min(width, viewport.width - 16);
    panel.style.width = `${w}px`;
    if (beside && t.right + 8 + w <= viewport.width - 8) {
      const height = Math.min(panel.scrollHeight + 2, viewport.height - 16);
      Object.assign(panel.style, { left: `${t.right + 8}px`, top: `${Math.max(8, Math.min(t.top, viewport.height - 8 - height))}px`, bottom: "auto", maxHeight: `${viewport.height - 16}px` });
      return;
    }
    const height = panel.scrollHeight + 2;
    const p = selectPosition({ left: t.right - w, top: t.top, bottom: t.bottom, width: w }, viewport, height, Infinity);
    // A cap at the initial content height hides growth from ResizeObserver. Pin the edge next to the trigger.
    const above = p.top < t.top;
    Object.assign(panel.style, {
      left: `${p.left}px`, top: above ? "auto" : `${p.top}px`,
      bottom: above ? `${document.documentElement.clientHeight - p.top - p.height}px` : "auto",
      maxHeight: p.height < height ? `${p.height}px` : "",
    });
  };
  useAnchoredPopover({ open, onClose, anchorRef: anchor, panelRef: ref, position, focusPanel: true, closeOnAction });
  return (open || mounted) && html`<div ref=${ref} id=${id} tabindex="-1" class=${`popover ${extra}`} popover="manual" role="group" aria-label=${label}>${children}</div>`;
}

const CONTROLS = "a, button, input, select, textarea, label, summary, [role=button], [role=switch], [tabindex], dialog, [popover], .toast";
// Native <dialog>; closes on Escape, backdrop click, or its Close button. With `modal` false it opens beside the page
// instead of over it, and the page stays in use; a tap on the page outside any control closes it. An open dialog follows changes in modal presentation. `head` sits between the title and Close. A dialog without `actions` opens with its body
// focused, so it scrolls from the keyboard and no button wears a focus ring nobody asked for.
// Every way out goes through `leave`: the `closing` class plays the exit while the dialog is still open and holds what
// it showed, then the dialog closes. Safari hides a closed dialog at once, so a transition on `display` is no exit.
// Content stays mounted for as long as the element is open, so a close that arrives through `open` never remounts it.
export function Dialog({ open, onClose, title, children, actions, descriptionId, class: extra, modal = true, dismissible = true, head }) {
  const ref = useRef(), timer = useRef(), last = useRef({}), previousFocus = useRef();
  const [leaving, setLeaving] = useState(false), [, redraw] = useState(0);
  const view = open ? { title, head, children, actions } : last.current;
  if (open) last.current = view;
  const stay = () => { clearTimeout(timer.current); timer.current = null; setLeaving(false); };
  const leave = () => {
    const d = ref.current;
    if (!d.open || timer.current) return;
    const ms = parseFloat(getComputedStyle(d).transitionDuration) * 1000; // 0 where motion is off
    if (!ms) return d.close();
    setLeaving(true);
    timer.current = setTimeout(() => d.close(), ms);
  };
  // Escape belongs to a popover open inside the dialog before it belongs to the dialog.
  const escape = (e) => { e.preventDefault(); if (dismissible && !ref.current.querySelector(":popover-open")) leave(); };
  // Reopened, or showing something else, while it was leaving: it stays.
  useLayoutEffect(() => {
    const d = ref.current;
    if (!open) return void (d.open && leave());
    if (timer.current) stay();
    if (d.open && modal !== d.matches(":modal")) {
      const focus = d.contains(document.activeElement) ? document.activeElement : null;
      const body = d.querySelector(".dialog-body"), top = body?.scrollTop;
      d.close();
      modal ? d.showModal() : d.show();
      focus?.focus({ preventScroll: true });
      if (body) body.scrollTop = top;
    } else if (!d.open) {
      previousFocus.current = document.activeElement;
      modal ? d.showModal() : d.show();
    }
  }, [open, title, modal]);
  useEffect(() => () => clearTimeout(timer.current), []);
  // Beside the page there is no backdrop to tap, so a tap on the page behind closes the panel. A control there keeps
  // its own meaning (a row opens its own ticket in the panel), and a scroll or drag is not a click.
  useEffect(() => {
    const d = ref.current;
    if (!open) return;
    const outside = (e) => dismissible && d.open && !d.matches(":modal") && !d.contains(e.target) && !e.target.closest?.(CONTROLS) && leave();
    const keydown = (e) => {
      if (e.key === "Escape" && !e.defaultPrevented && d.open && !document.querySelector(":modal, :popover-open")) escape(e);
    };
    document.addEventListener("click", outside);
    if (!modal) document.addEventListener("keydown", keydown);
    return () => {
      document.removeEventListener("click", outside);
      document.removeEventListener("keydown", keydown);
    };
  }, [open, dismissible, modal]);
  return html`<dialog
    ref=${ref}
    class=${`${extra ?? ""}${leaving ? " closing" : ""}`}
    onClose=${() => {
      if (ref.current?.open) return;
      if (!modal) previousFocus.current?.focus({ preventScroll: true });
      stay(); redraw((n) => n + 1); onClose?.();
    }}
    onCancel=${escape}
    onClick=${(e) => dismissible && isBackdropClick(e, ref.current) && leave()}
    aria-label=${view.title}
    aria-describedby=${descriptionId}
  >
    ${(open || leaving || ref.current?.open) &&
    html`<div class="dialog-head">
        <h2>${view.title}</h2>${view.head}
        ${!view.actions && html`<${Button} variant="ghost" size="sm" icon="x" label="Close" class="dialog-close" onClick=${leave} />`}
      </div>
      <div class="dialog-body" tabindex=${view.actions ? undefined : -1} autofocus=${!view.actions}>${view.children}</div>
      ${view.actions && html`<div class="dialog-actions">${view.actions}</div>`}`}
  </dialog>`;
}

export function Confirmation() {
  const prompt = confirmation.value, input = prompt?.input, typed = prompt?.choice?.length ?? 0, field = useRef();
  // Ready to type, with what the answer replies to still showing from its start (Safari scrolls to a field focused before the dialog is drawn). On a touch screen the keyboard would cover it, so typing starts with a tap.
  useEffect(() => { if (input && !matchMedia("(pointer: coarse)").matches) field.current.querySelector("textarea").focus({ preventScroll: true }); }, [!!input]);
  useEffect(() => () => finishConfirmation(), []);
  return html`<${Dialog}
    open=${!!prompt}
    onClose=${() => finishConfirmation()}
    title=${prompt?.title ?? "Confirm"}
    descriptionId=${prompt?.message || prompt?.quote ? "confirmation-message" : undefined}
    actions=${html`<${Button} variant="ghost" autofocus onClick=${() => finishConfirmation()}>Cancel<//>
      <${Button} variant=${input ? "primary" : "danger"} disabled=${confirmationUnanswered(prompt)} onClick=${() => finishConfirmation(true)}>${prompt?.label}<//>`}
  >
    <div id="confirmation-message">${prompt?.quote && html`<blockquote>${prompt.quote}</blockquote>`}${prompt?.message && html`<p>${prompt.message}</p>`}</div>
    ${input && html`<label class="field" ref=${field}><span class="field-label">${input.label}</span>
      <${Input} rows=${4} value=${prompt.choice} onChange=${chooseConfirmation} maxLength=${input.maxLength} required=${input.required} aria-describedby="confirmation-hint" /></label>
      <p id="confirmation-hint" class="hint">${input.hint}${typed > input.maxLength * 0.9 ? ` ${typed} of ${input.maxLength} characters.` : ""}</p>`}
    ${prompt?.choices && html`<${Segmented} label=${prompt.choices.label} options=${prompt.choices.options} value=${prompt.choice} onChange=${chooseConfirmation} />`}
  <//>`;
}

export function SaveBar({ count, busy, onDiscard, onSave }) {
  const ref = useRef();
  useEffect(() => {
    let frame;
    const measure = () => {
      const style = document.documentElement.style, height = `${ref.current.getBoundingClientRect().height}px`;
      if (style.getPropertyValue("--save-bar-height") !== height) style.setProperty("--save-bar-height", height);
    };
    // The height changes page padding; apply it outside observer delivery to avoid a resize feedback loop.
    const observer = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(measure); });
    measure();
    observer.observe(ref.current);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); document.documentElement.style.removeProperty("--save-bar-height"); };
  }, []);
  return html`<div ref=${ref} class="save-bar" role="region" aria-label="Unsaved changes">
  <span>${count} unsaved ${count === 1 ? "change" : "changes"}</span>
  <${Button} variant="ghost" icon="x" label="Discard changes" disabled=${busy} onClick=${onDiscard} />
  <${Button} variant="primary" icon="check" label="Save changes" disabled=${busy} onClick=${onSave} />
</div>`;
}

export function Toast({ notice, onDone, ttl = 4000 }) {
  useEffect(() => {
    if (!notice || notice.error) return;
    const t = setTimeout(onDone, ttl);
    return () => clearTimeout(t);
  }, [notice, ttl]);
  if (!notice) return null;
  return html`<div key=${notice.at} class=${`toast ${notice.error ? "toast-error" : ""}`} role=${notice.error ? "alert" : "status"}>
    <div class="toast-content" tabindex="0" role="region" aria-label="Notification text">${notice.text}</div>
    <${Button} variant="ghost" icon="x" label="Dismiss" class="toast-dismiss" onClick=${onDone} />
  </div>`;
}

// One floating hint follows the active control across live updates, dialogs and
// popovers. Delegate from the document so a long list needs no per-row listeners.
export function useTooltips() {
  useEffect(() => {
    const tip = document.createElement("div");
    tip.id = "factory-tooltip";
    tip.setAttribute("role", "tooltip");
    tip.popover = "manual";
    let owner, timer, frame;
    const events = new AbortController();
    const listen = (node, name, handler) => node.addEventListener(name, handler, { capture: true, signal: events.signal });
    const clear = () => {
      clearTimeout(timer);
      changes.disconnect();
      cancelAnimationFrame(frame);
      frame = undefined;
      if (!owner) return;
      const ids = owner.getAttribute("aria-describedby")?.split(/\s+/).filter(id => id !== tip.id);
      if (ids?.length) owner.setAttribute("aria-describedby", ids.join(" "));
      else owner.removeAttribute("aria-describedby");
      tip.remove();
      owner = null;
    };
    const show = () => {
      if (!owner?.isConnected) return clear();
      const rect = owner.getClientRects()[0], text = owner.dataset.tip;
      if (!rect || !text) return clear();
      if (tip.textContent !== text) tip.textContent = text;
      if (!tip.isConnected) {
        (owner.closest("dialog[open]") ?? document.body).append(tip);
        tip.showPopover();
        if (owner.getAttribute("aria-label") !== text) {
          const other = owner.getAttribute("aria-describedby");
          owner.setAttribute("aria-describedby", other ? other + " " + tip.id : tip.id);
        }
        changes.observe(owner, { attributes: true, attributeFilter: ["data-tip"] });
        changes.observe(document.body, { childList: true, subtree: true });
      }
      const { width, height } = tip.getBoundingClientRect();
      const beside = owner.closest(".side") && rect.right + width + 16 < innerWidth;
      const left = beside ? rect.right + 8 : rect.left + (rect.width - width) / 2;
      const top = beside ? rect.top + (rect.height - height) / 2 : rect.top >= height + 16 ? rect.top - height - 8 : rect.bottom + 8;
      tip.style.left = Math.max(8, Math.min(left, innerWidth - width - 8)) + "px";
      tip.style.top = Math.max(8, Math.min(top, innerHeight - height - 8)) + "px";
    };
    const changes = new MutationObserver(() => {
      if (!owner?.isConnected) return clear();
      frame ??= requestAnimationFrame(() => {
        frame = undefined;
        if (!owner?.isConnected) return clear();
        if (owner.dataset.tip !== tip.textContent) show();
        else if (!owner.getClientRects().length) clear();
      });
    });
    const enter = e => {
      if (e.pointerType === "touch" || (e.type === "focusin" && !e.target.matches(":focus-visible"))) return;
      const target = e.target.closest?.("[data-tip]");
      if (e.target === tip || (!target && tip.isConnected && e.type === "pointerover")) return;
      if (target === owner && tip.isConnected) { clearTimeout(timer); return; }
      clear();
      if (!target) return;
      owner = target;
      if (e.type === "focusin") show();
      else timer = setTimeout(show, 320);
    };
    listen(document, "pointerover", enter);
    listen(document, "focusin", enter);
    listen(document, "focusout", e => { if (owner?.contains(e.target)) clear(); });
    listen(document, "click", e => {
      const help = e.target.closest?.(".help[data-tip]");
      if (!help) return;
      clear();
      owner = help;
      show();
    });
    listen(document, "pointerout", e => {
      if (!owner || owner.contains(e.relatedTarget) || e.relatedTarget === tip) return;
      if (!tip.isConnected) return clear();
      clearTimeout(timer);
      timer = setTimeout(clear, 100);
    });
    listen(tip, "pointerenter", () => clearTimeout(timer));
    listen(document, "keydown", e => {
      if (e.key !== "Escape") return;
      // A hint on the focused menu action must not consume the panel's Escape.
      if (tip.isConnected && !owner?.closest(":popover-open")) { e.preventDefault(); e.stopPropagation(); }
      clear();
    });
    for (const name of ["pointerdown", "scroll", "resize", "blur"]) listen(window, name, e => {
      if (e.target !== tip && (e.type !== "blur" || e.target === window)) clear();
    });
    return () => { events.abort(); clear(); };
  }, []);
}
