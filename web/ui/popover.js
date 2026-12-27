import { html, useId, useRef, useState } from "../lib/h.js";
import { selectPosition } from "../lib/format.js";
import { message } from "../lib/store.js";
import { Button, useAnchoredPopover } from "./primitives.js";

// Small panel anchored under `anchor` (a ref to the trigger), opened and closed by `useAnchoredPopover`.
// `beside` opens the panel to the right of a trigger that sits in the sidebar, so it never covers the navigation.
// A `mounted` panel keeps its content in the page while closed, for controls other parts of the page read.
export function Popover({ open, onClose, anchor, label, width = 300, children, class: extra = "", beside, mounted, closeOnAction, point }) {
  const ref = useRef(), id = useId();
  const position = () => {
    const panel = ref.current, trigger = anchor.current;
    if (!trigger.getClientRects().length) { onClose(); return; }
    const t = trigger.getBoundingClientRect(), viewport = window.visualViewport ?? { width: innerWidth, height: innerHeight };
    const w = Math.min(width, viewport.width - 16);
    panel.style.width = `${w}px`;
    if (point) {
      const { offsetLeft = 0, offsetTop = 0 } = viewport;
      const right = offsetLeft + viewport.width - 8, bottom = offsetTop + viewport.height - 8;
      const height = Math.min(panel.scrollHeight + 2, viewport.height - 16);
      const left = point.x + w <= right ? point.x : point.x - w;
      const top = point.y + height <= bottom ? point.y : point.y - height;
      Object.assign(panel.style, {
        left: Math.max(offsetLeft + 8, Math.min(left, right - w)) + "px",
        top: Math.max(offsetTop + 8, Math.min(top, bottom - height)) + "px",
        maxHeight: viewport.height - 16 + "px",
      });
      return;
    }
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
  useAnchoredPopover({ open, onClose, anchorRef: anchor, panelRef: ref, position, focusPanel: true, closeOnAction, point });
  return (open || mounted) && html`<div ref=${ref} id=${id} tabindex="-1" class=${`popover ${extra}`} popover="manual" role=${point ? "menu" : "group"} aria-label=${label}>${children}</div>`;
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    message(`${label} copied`);
  } catch { message(`Couldn’t copy the ${label.toLowerCase()}.`, true); }
}

// A toolbar may own stateful triggers (filters, the start sheet, switches). Activate the
// mounted control so the same anchor, disabled state and handler apply in both places.
function toolbarItems(row) {
  const tools = row.querySelectorAll(".btn[aria-label], input[role=switch][aria-label]");
  return [...tools].filter(el => el.getClientRects().length && !el.closest("[popover]")).map(el => {
    const name = el.getAttribute("aria-label"), toggle = el.matches("[role=switch]");
    const checked = el.checked;
    const label = toggle ? `${checked ? "Pause" : "Resume"} ${name.replace(/^[A-Z](?=[a-z])/, c => c.toLowerCase())}` : name;
    const icon = toggle ? (checked ? "circleSlash" : "play") : el.querySelector(".icon")?.dataset.icon;
    const activate = () => {
      if (el.isConnected && !el.disabled && el.checked === checked && el.getAttribute("aria-label") === name) el.click();
    };
    return html`<${Button} icon=${icon || "arrowRight"} label=${label} title=${el.dataset.tip ?? label}
      disabled=${el.disabled} variant=${el.classList.contains("btn-danger") && "danger"} onClick=${activate} />`;
  });
}

// The row keeps its own tag and layout. Its menu mounts only while open, beside the row so
// menu clicks never activate it. Pass the very same controls as the row, including their guards.
export function ActionRow({ as = "div", label, link, openLabel = "Open", menu, copy, toolbar, elementRef, children, ...props }) {
  if (as === "a" && link === undefined) link = { href: props.href, onClick: props.onClick, target: props.target, rel: props.rel };
  const [point, setPoint] = useState(null), anchor = useRef();
  // WebKit selects a link between pointerdown and contextmenu. Only a selection the reader
  // already made should get the browser's Copy and Look Up commands.
  const selected = useRef(false);
  const rememberSelection = e => {
    const selection = getSelection();
    selected.current = !selection.isCollapsed && selection.containsNode(e.target, true);
  };
  const show = e => {
    const keys = e.type === "keydown";
    if (keys && e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey)) return;
    const row = e.currentTarget;
    if (as === "details" && !row.firstElementChild.contains(e.target)) return;
    if (e.defaultPrevented || e.target.isContentEditable || e.target.closest("input:not([role=switch]), textarea, select") ||
        e.target.closest("[popover]") !== row.closest("[popover]") ||
        (!keys && (e.shiftKey || selected.current))) return;
    const items = toolbar && toolbarItems(row);
    if (!link && !menu && !copy && !items?.length) return;
    e.preventDefault();
    const selection = getSelection();
    if (!keys && !selection.isCollapsed && selection.containsNode(e.target, true)) selection.removeAllRanges();
    const controls = "a[href], button:enabled, input:enabled, summary";
    anchor.current = e.target.closest(controls) ?? [...row.querySelectorAll(controls)].find(el => el.getClientRects().length) ?? row;
    const box = anchor.current.getBoundingClientRect();
    const position = keys || !(e.clientX || e.clientY) ? { x: box.left + 8, y: box.bottom } : { x: e.clientX, y: e.clientY };
    // A PR, tracker or release link inside a row owns its own copy and new-tab actions.
    const href = e.target.closest("a[href]")?.getAttribute("href");
    setPoint({ ...position, items, href, row });
  };
  const trigger = (menu || link || copy || toolbar) && { onPointerDown: rememberSelection, onContextMenu: show, onKeyDown: show };
  const href = point?.href || link?.href;
  const openTab = href && (href !== link?.href || link?.target !== "_blank" || link?.onClick);
  return html`<${as} ref=${elementRef} ...${props} ...${trigger}>${children}<//>
    ${point && html`<${Popover} point=${point} anchor=${anchor} open closeOnAction class="next-menu context-menu" width=${236}
      label=${label} onClose=${() => setPoint(null)}>
      ${link && html`<${Button} ...${link} icon="arrowRight" label=${openLabel} />`}
      ${point.items}
      ${typeof menu === "function" ? menu(point.row) : menu}
      ${copy && !(href && copy.label === "Link") && html`<${Button} icon="copy" label=${`Copy ${copy.label.toLowerCase()}`} onClick=${() => copyText(copy.text, copy.label)} />`}
      ${href && html`<hr />
        ${openTab && html`<${Button} icon="external" label="Open in new tab" href=${href} target="_blank" rel="noopener noreferrer" />`}
        <${Button} icon="copy" label="Copy link" onClick=${() => copyText(new URL(href, location.href).href, "Link")} />`}
    <//>`}`;
}
