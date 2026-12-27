// Form controls. Inputs with a `path` bind straight to the config signal.
import { html, useEffect, useLayoutEffect, useRef, useState, useId } from "../lib/h.js";
import { at, set } from "../lib/store.js";
import { coerce, localInput, selectPosition } from "../lib/format.js";
import { ActionRow } from "./popover.js";
import { Button, Help, Icon, Progress, useAnchoredPopover } from "./primitives.js";

export { Button, Help };

const cls = (...parts) => parts.filter(Boolean).join(" ");

// Icon-only link to a fuller page, for section headers.
export const More = ({ href, label, onClick }) => html`<a class="more" href=${href} onClick=${onClick} aria-label=${label} title=${label}><${Icon} name="arrowRight" /></a>`;

export const Switch = ({ checked, onChange, disabled, label }) =>
  html`<input
    type="checkbox"
    role="switch"
    class="switch"
    aria-label=${label}
    checked=${checked}
    disabled=${disabled}
    onChange=${onChange}
  />`;

// `group` renders a div instead of a label, for controls made of several buttons. `error` is a server's word on the value.
export const Field = ({ label, hint, children, group, error }) =>
  html`<${group ? "div" : "label"} class="field"><span class="field-label">${label}<${Help} text=${hint} /></span>${children}${error && html`<span class="field-error" role="alert">${error}</span>`}<//>`;

// Reads a bound config path, or an explicit value; writes through `set` or the given `onChange`.
const bind = (path, value, onChange) => [path ? at(path) : value, onChange ?? ((v) => set(path, v))];

// Text, number, list, or date-and-time input. `kind` decides how the value is stored; "datetime" stores an ISO time.
// A date being retyped is empty until it is whole, so an empty datetime keeps the stored one.
export function Input({ path, kind = "text", mono, value, onChange, rows, ...props }) {
  const [current, change] = bind(path, value, onChange);
  if (rows) return html`<textarea rows=${rows} value=${current ?? ""} onInput=${(e) => change(e.target.value)} ...${props}></textarea>`;
  return html`<input
    class=${mono ? "mono" : undefined}
    type=${kind === "number" || kind === "integer" ? "number" : kind === "datetime" ? "datetime-local" : "text"}
    min=${kind === "number" || kind === "integer" ? 0 : undefined}
    step=${kind === "integer" ? 1 : kind === "number" ? "any" : undefined}
    value=${kind === "list" ? (current || []).join(", ") : kind === "datetime" ? localInput(current) : (current ?? "")}
    onInput=${(e) => (kind !== "datetime" || e.target.value) && change(coerce(kind, e.target))}
    ...${props}
  />`;
}

// Slider with a live readout. `format` turns the number into words.
export function Range({ path, value, onChange, min = 0, max = 100, step = 1, format = String, label }) {
  const [current, change] = bind(path, value, onChange);
  const n = Number(current) || 0;
  return html`<div class="range">
    <input type="range" min=${Math.min(min, n)} max=${Math.max(max, n)} step=${step} value=${n} aria-label=${label} aria-valuetext=${format(n)} onInput=${(e) => change(Number(e.target.value))} />
    <output>${format(n)}</output>
  </div>`;
}

// Integer with less and more buttons. `labels` names special values; `unlimited` names null, reached past `max`.
export function Stepper({ path, value, onChange, min = 0, max = 99, labels = {}, unlimited, label }) {
  const [current, change] = bind(path, value, onChange);
  const none = current == null;
  return html`<div class="stepper" role="group" aria-label=${label}>
    <${Button} size="sm" aria-label="Less" disabled=${!none && current <= min} onClick=${() => change(none ? max : Math.max(min, current - 1))}>−<//>
    <output aria-live="polite">${none ? unlimited : (labels[current] ?? current)}</output>
    <${Button} size="sm" aria-label="More" disabled=${none || (!unlimited && current >= max)} onClick=${() => change(unlimited && current >= max ? null : Math.min(max, current + 1))}>+<//>
  </div>`;
}

// A strip of choices wider than its place scrolls sideways; the chosen one is brought into view when it changes, so a
// page opened by its address, or a limit past the quick picks, never hides the current choice off the edge.
// It also runs when the strip's own width changes, as when counts arrive after the first paint, and never otherwise:
// a strip the owner has scrolled by hand stays where they left it.
function useChosenInView(value) {
  const strip = useRef();
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const reveal = () => {
      if (el.scrollWidth <= el.clientWidth) return;
      const chosen = el.querySelector(':focus-visible') ?? el.querySelector('[aria-checked="true"]');
      if (chosen) el.scrollTo({ left: chosen.offsetLeft - (el.clientWidth - chosen.offsetWidth) / 2 });
    };
    // The first observation also reveals a new choice. Counts can resize a button without resizing the strip.
    const observer = new ResizeObserver(reveal);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  }, [value]);
  return strip;
}

// Navigate from the focused radio, which can differ from the saved choice after cancelling a custom limit.
function radioKeyDown(e) {
  const buttons = [...e.currentTarget.querySelectorAll('button[role="radio"]')];
  const index = buttons.indexOf(e.target);
  if (index < 0) return;
  let next;
  if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = buttons.length - 1;
  else if (['ArrowRight', 'ArrowDown'].includes(e.key)) next = (index + 1) % buttons.length;
  else if (['ArrowLeft', 'ArrowUp'].includes(e.key)) next = (index + buttons.length - 1) % buttons.length;
  else return;
  e.preventDefault();
  buttons[next].focus();
  buttons[next].click();
}

// Limit picker: Off, quick picks (1 to `max`, or the given `picks`), and a slot that opens a box for any other limit.
// `unit` words each slot ("at once", "per day"); `offLabel` names 0; `unlimited`, when given, names a last ∞ choice stored as null.
export function Slots({ path, running = 0, max = 6, picks, label, busyLabel = 'running now', unit = "at once", offLabel = "Off", unlimited }) {
  const value = at(path), none = !!unlimited && value == null;
  const limit = none ? Infinity : value ?? 0;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const strip = useChosenInView(value), customButton = useRef(), returnFocus = useRef(false);
  useLayoutEffect(() => {
    if (!editing && returnFocus.current) {
      returnFocus.current = false;
      customButton.current.focus();
    }
  }, [editing]);
  const radio = (checked) => ({ role: "radio", "aria-checked": checked, tabindex: checked && !editing ? 0 : -1 });
  const quick = picks ?? Array.from({ length: max }, (_, i) => i + 1), top = quick.at(-1);
  const custom = !none && limit !== 0 && !quick.includes(limit);
  const slot = (n, text = n) => html`<button key=${n} type="button" ...${radio(limit === n)} class=${cls("slot", n <= limit && "open", n <= running && "busy")}
    aria-label=${`${n} ${unit}`} title=${n <= running ? busyLabel : n <= limit && !none ? "free slot" : `allow ${n} ${unit}`} onClick=${() => set(path, n)}>${text}</button>`;
  // Invalid text never reaches the config: Enter shows the field's error and keeps the box open, leaving it restores the saved limit.
  const commit = (el) => {
    if (el.dataset.cancel) return;
    if (el.value !== "" && el.validity.valid) set(path, el.valueAsNumber);
    setEditing(false);
  };
  const onKeyDown = (e) => {
    const el = e.currentTarget;
    if (e.key !== "Enter" && e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Enter" && !el.reportValidity()) return;
    returnFocus.current = true;
    if (e.key === "Enter") commit(el);
    else { el.dataset.cancel = "1"; setEditing(false); }
  };
  return html`<div ref=${strip} class="slots" role="radiogroup" aria-label=${label} onKeyDown=${editing ? undefined : radioKeyDown}>
    <button type="button" ...${radio(limit === 0)} class="slot-off" onClick=${() => set(path, 0)}>${offLabel}</button>
    ${quick.map((n) => slot(n))}
    ${editing
      ? html`<input type="number" class="slot-custom" min="0" step="1" max=${Number.MAX_SAFE_INTEGER} required value=${draft} onInput=${(e) => setDraft(e.currentTarget.value)}
          aria-label=${`${label}, custom limit`} ref=${(el) => el && el !== document.activeElement && (el.focus(), el.select())}
          onKeyDown=${onKeyDown} onBlur=${(e) => commit(e.currentTarget)} />`
      : html`<button type="button" ref=${customButton} ...${radio(custom)} class=${cls("slot", custom && "open", custom && running > top && "busy")}
          aria-label=${custom ? `${limit} ${unit}, change` : picks ? `Another number ${unit}` : `More than ${top} ${unit}`} title=${custom ? "Change the limit" : picks ? "Set another limit" : "Set a higher limit"}
          onClick=${() => { setDraft(String(custom ? limit : top + 1)); setEditing(true); }}>${custom ? limit : picks ? "Other" : `${top + 1}+`}</button>`}
    ${unlimited && html`<button type="button" ...${radio(none)} class="slot-off" aria-label=${unlimited} title=${unlimited} onClick=${() => set(path, null)}>∞</button>`}
  </div>`;
}

// Multi-select chips. `options` is a list of [value, name]; values not in it still show so nothing saved is hidden.
// `custom` adds a box for values the catalog lacks.
export function Chips({ path, value, onChange, options = [], custom, label, disabled }) {
  const [picked, change] = bind(path, value, onChange);
  const current = picked ?? [];
  const [draft, setDraft] = useState("");
  const names = new Map(options.map(([v, name]) => [v, name]));
  const titles = new Map(options.map(([v, , title]) => [v, title]));
  const all = [...names.keys(), ...current.filter((v) => !names.has(v))];
  const toggle = (v) => change(current.includes(v) ? current.filter((x) => x !== v) : [...current, v]);
  const add = () => {
    const v = draft.trim();
    if (v && !current.includes(v)) change([...current, v]);
    setDraft("");
  };
  return html`<div class="chips" role="group" aria-label=${label}>
    ${all.map((v) => html`<button key=${v} type="button" disabled=${disabled} aria-pressed=${current.includes(v)} title=${titles.get(v)} aria-label=${titles.get(v)} onClick=${() => toggle(v)}>${names.get(v) ?? v}</button>`)}
    ${custom && html`<input class="chip-input" disabled=${disabled} placeholder=${custom} aria-label=${custom} value=${draft} onInput=${(e) => setDraft(e.target.value)} onBlur=${add} onKeyDown=${(e) => e.key === "Enter" && (e.preventDefault(), add())} />`}
  </div>`;
}

// Switch with its name and a sentence of consequence.
export const Toggle = ({ path, checked, onChange, label, hint, disabled, menu }) => {
  const value = path ? !!at(path) : checked;
  if (menu) return html`<${Button} icon=${value ? "circleSlash" : "zap"} label=${`${value ? "Disable" : "Enable"} ${label}`} disabled=${disabled} onClick=${() => set(path, !value)} />`;
  return html`<label class="toggle">
    <span><b>${label}<${Help} text=${hint} /></b></span>
    <${Switch} label=${label} checked=${value} disabled=${disabled} onChange=${onChange ?? ((e) => set(path, e.target.checked))} />
  </label>`;
};

// A live allowance bar with the two budget rules as handles on the same track.
// `reserved` is what the scheduler holds back right now; the handles set the rule at window start and the floor.
export function Budget({ label, remaining, reserved, note, reservePath, floorPath, ready }) {
  const pct = (v) => Math.max(0, Math.min(100, Number(v) || 0));
  const left = remaining == null ? 0 : pct(remaining),
    reserve = pct(at(reservePath)),
    floor = pct(at(floorPath)),
    low = remaining != null && left <= pct(reserved);
  const handle = (path, value, name, tone) =>
    html`<input type="range" class=${`thumb thumb-${tone}`} min="0" max="100" value=${value} aria-label=${`${label}: ${name}`} aria-valuetext=${`${value}%`} onInput=${(e) => set(path, Number(e.target.value))} />`;
  return html`<div class=${cls("budget", ready && "ready", low && "budget-low")}>
    <div class="budget-head"><span>${label}</span><em class=${remaining == null ? "none" : ""}>${remaining == null ? "no reading" : html`${Math.round(left)}<small>%</small>`}</em></div>
    <div class="track">
      <${Progress} label=${`${label} remaining`} value=${left} />
      ${reserved != null && html`<u style=${`left:${pct(reserved)}%`} title=${`Held back now: ${Math.round(reserved)}%`}></u>`}
      ${handle(reservePath, reserve, "reserve at window start", "reserve")}
      ${handle(floorPath, floor, "floor", "floor")}
    </div>
    <div class="budget-legend">
      <span><b class="dot-reserve"></b>Reserve ${reserve}% at window start</span>
      <span><b class="dot-floor"></b>Floor ${floor}%</span>
      ${note && html`<span class="muted">${note}</span>`}
    </div>
  </div>`;
}

// Custom dropdown. `options` is a list of [value, name]; `onChange` receives the value.
// `multiple` makes it a multi-pick: `value` is an array, the menu stays open while picking, and the
// trigger reads the placeholder (or label) until something is picked, then "A" or "A +2", or what `summary` makes of the picked names.
export function Select({ path, value, options, onChange, label, size, multiple, placeholder, disabled, summary, class: extra }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const menu = useRef(), button = useRef();
  const id = useId();
  const current = path ? at(path) : value;
  const picked = multiple ? current ?? [] : [];
  const selected = (v) => (multiple ? picked.includes(v) : v === current);
  const index = multiple ? options.findIndex(([v]) => picked.includes(v)) : options.findIndex(([v]) => v === current);
  const names = options.filter(([v]) => picked.includes(v)).map(([, name]) => name);
  const text = multiple ? (names.length ? summary?.(names) ?? `${names[0]}${names.length > 1 ? ` +${names.length - 1}` : ""}` : "") : options[index]?.[1] ?? current ?? "";
  const show = () => { setActive(Math.max(0, index)); setOpen(true); };
  const choose = (v) => {
    const change = onChange ?? ((x) => set(path, x));
    if (multiple) return change(picked.includes(v) ? picked.filter((x) => x !== v) : [...picked, v]);
    setOpen(false);
    button.current.focus({ preventScroll: true });
    if (v !== current) change(v);
  };
  const position = () => {
    const list = menu.current;
    // Measure the list unconstrained so its natural width does not depend on the width set last time.
    list.style.width = "auto";
    const p = selectPosition(button.current.getBoundingClientRect(), window.visualViewport ?? { width: innerWidth, height: innerHeight }, list.scrollHeight + 2, 280, list.offsetWidth);
    Object.assign(list.style, { left: `${p.left}px`, top: `${p.top}px`, width: `${p.width}px`, maxHeight: `${p.height}px` });
  };
  useAnchoredPopover({ open, onClose: () => setOpen(false), anchorRef: button, panelRef: menu, position });
  useLayoutEffect(() => {
    if (!open) return;
    const list = menu.current, item = list.children[active];
    if (!item) return;
    if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
  }, [open, active]);
  const onKeyDown = (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step || e.key === "Home" || e.key === "End") {
      e.preventDefault();
      setActive(e.key === "Home" ? 0 : e.key === "End" ? options.length - 1 : open ? Math.max(0, Math.min(options.length - 1, active + step)) : Math.max(0, index));
      setOpen(true);
    } else if (open && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      if (options[active]) choose(options[active][0]);
    } else if (e.key === "Tab") setOpen(false);
  };
  return html`<div class=${cls("select", size && `select-${size}`, open && "open", extra)}>
    <button
      ref=${button}
      type="button"
      role="combobox"
      aria-haspopup="listbox"
      aria-expanded=${open}
      aria-activedescendant=${open && options[active] ? `${id}-${active}` : undefined}
      aria-label=${`${label}: ${multiple ? text || placeholder || "None" : text}`}
      data-on=${multiple && picked.length > 0}
      disabled=${disabled}
      onClick=${() => open ? setOpen(false) : show()}
      onKeyDown=${onKeyDown}
    >
      <span>${multiple ? (text ? html`<b>${text}</b>` : placeholder ?? label) : text}</span>
    </button>
    ${open &&
    html`<ul ref=${menu} id=${id} popover="manual" role="listbox" aria-label=${label} aria-multiselectable=${multiple || undefined} onPointerDown=${(e) => e.preventDefault()} onClick=${(e) => e.preventDefault()}>
      ${options.map(
        ([v, name], i) =>
          html`<li key=${v} id=${`${id}-${i}`} role="option" aria-selected=${selected(v)} data-active=${i === active} onClick=${() => choose(v)}>${name}</li>`,
      )}
    </ul>`}
  </div>`;
}

export const Check = ({ path, label, checked, onChange, hint, ...props }) =>
  html`<label class="check">
    <input
      type="checkbox"
      checked=${path ? !!at(path) : checked}
      onChange=${onChange ?? ((e) => set(path, e.target.checked))}
      ...${props}
    />
    ${label && html`<span>${label}</span>`}<${Help} text=${hint} />
  </label>`;

// Exclusive filter chips. `options` is a list of [value, name, count?]. `icons` maps each value to a glyph that stands
// for its name; `named` shows the name beside the glyph where there is room for it.
// `fitCounts` gives each destination an equal column with the count below its label on narrow pages.
export const Segmented = ({ path, options, value, onChange, label, icons, named, fitCounts, disabled }) => {
  const [current, change] = bind(path, value, onChange);
  const index = Math.max(0, options.findIndex(([v]) => v === current));
  const strip = useChosenInView(current);
  return html`<div ref=${strip} class=${icons ? 'slots' : cls('segmented', fitCounts && 'counted-tabs')} role="radiogroup" aria-label=${label} onKeyDown=${disabled ? undefined : radioKeyDown}>
    ${options.map(
      ([v, name, count], i) =>
        html`<button key=${v} type="button" role="radio" disabled=${disabled} aria-checked=${v === current} tabindex=${i === index ? 0 : -1} class=${icons && cls('slot', v === current && 'chosen')}
          aria-label=${icons ? name : undefined} title=${icons ? name : undefined} onClick=${() => change(v)}>
          ${icons ? html`<${Icon} name=${icons[v]} />${named && html`<span>${name}</span>`}` : name}${count != null && html`<small>${count}</small>`}
        </button>`,
    )}
  </div>`;
};

// Drag-to-reorder list. Rows render through `render(item, index, grip)`; put `grip` on the handle.
// With onSelect, the list puts a selection button beside the grip; render supplies its contents.
// Pointer drags move neighbours out of the way; the arrow keys on a handle move one step.
export function SortableList({ items, keyOf, render, onMove, label, selected, onSelect, itemActions }) {
  const [announcement, announce] = useState("");
  const ref = useRef();
  const [drag, setDrag] = useState(null); // { from, over, height, dy }
  const rows = () => [...ref.current.querySelectorAll(":scope > [data-index]")];
  const start = (from) => (e) => {
    if (e.button) return;
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const rects = rows().map((r) => r.getBoundingClientRect());
    const y0 = e.clientY;
    let over = from;
    const move = (ev) => {
      const y = ev.clientY;
      over = rects.findIndex((r, i) => (i < from ? y < r.top + r.height / 2 : i > from ? y > r.top + r.height / 2 : false));
      if (over === -1) over = from;
      else if (over > from) {
        // crossed several rows below: take the last one whose midpoint is above the pointer
        over = rects.reduce((acc, r, i) => (i > from && y > r.top + r.height / 2 ? i : acc), from);
      }
      setDrag({ from, over, height: rects[from].height, dy: y - y0 });
    };
    const end = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", end);
      target.removeEventListener("pointercancel", end);
      setDrag(null);
      if (over !== from) onMove(from, over);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", end);
    target.addEventListener("pointercancel", end);
  };
  const shift = (i) => {
    if (!drag || i === drag.from) return "";
    if (drag.over > drag.from && i > drag.from && i <= drag.over) return `translateY(-${drag.height}px)`;
    if (drag.over < drag.from && i >= drag.over && i < drag.from) return `translateY(${drag.height}px)`;
    return "";
  };
  return html`<div class=${cls("sortable", drag && "dragging")} ref=${ref} role="list" aria-label=${label}>
    ${items.map((item, i) => {
      const move = (step, focus) => {
        onMove(i, i + step);
        announce(`${keyOf(item)} moved to position ${i + step + 1} of ${items.length}`);
        requestAnimationFrame(() => rows()[i + step]?.querySelector(focus)?.focus());
      };
      const grip = html`<button
        type="button"
        class="grip"
        aria-label=${`Reorder ${keyOf(item)}: drag, or use the arrow keys`}
        onPointerDown=${start(i)}
        onKeyDown=${(e) => {
          const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
          if (step && i + step >= 0 && i + step < items.length) {
            e.preventDefault();
            move(step, ".grip");
          }
        }}
      ></button>`;
      const focus = onSelect ? ".item" : ".grip";
      const menu = (onSelect || itemActions) && (() => html`
        ${onSelect && html`<${Button} icon="pencil" label="Edit" onClick=${() => onSelect(i)} />`}
        ${i > 0 && html`<${Button} icon="arrowUp" label="Move up" onClick=${() => move(-1, focus)} />`}
        ${i < items.length - 1 && html`<${Button} icon="arrowDown" label="Move down" onClick=${() => move(1, focus)} />`}
        ${itemActions?.(item, i)}`);
      return html`<${ActionRow} label=${keyOf(item)} menu=${menu}
        key=${keyOf(item)}
        data-index=${i}
        role="listitem"
        class=${cls("sortable-row", drag?.from === i && "lifted")}
        style=${drag?.from === i ? `transform:translateY(${drag.dy}px)` : shift(i) ? `transform:${shift(i)}` : ""}
      >
        ${onSelect ? html`${grip}<button type="button" class=${cls("item", selected === i && "current")}
          aria-current=${selected === i ? "true" : undefined} onClick=${() => onSelect(i)}>${render(item, i)}</button>` : render(item, i, grip)}
      <//>`;
    })}
  </div><span class="visually-hidden" aria-live="polite">${announcement}</span>`;
}
