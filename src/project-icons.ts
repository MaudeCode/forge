// The icon of each configured project, as its runtime shows it. The page always gets an image: a project without one,
// or one the runtime cannot be asked about, is drawn as its initials.
import { createRequire } from 'node:module';
import type { Config } from './config.ts';
import type { RuntimeProjectIcon } from './runtime.ts';

const KEEP_MS = 600_000, RETRY_MS = 60_000;
// The runtime's colour names in its own order, which decides the colour of a project the owner chose none for.
const COLORS: Record<string, string> = { gray: '#374151', red: '#b91c1c', orange: '#c2410c', amber: '#b45309', yellow: '#a16207', lime: '#4d7c0f', green: '#15803d', emerald: '#047857', teal: '#0f766e', cyan: '#0e7490', sky: '#0369a1', blue: '#1d4ed8', indigo: '#4338ca', violet: '#6d28d9', purple: '#7e22ce', fuchsia: '#a21caf', pink: '#be185d', rose: '#be123c' };
const escape = (text: string) => text.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);

function initials(name: string) {
  const words = name.normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? ['PR'], first = [...words[0]];
  const second = first.slice(1).find(c => /\p{N}/u.test(c)) ?? (words.length > 1 ? [...words.at(-1)!][0] : first.at(-1)!);
  return (first[0] + second).toUpperCase();
}
function colorOf(name: string) {
  let index = 0;
  const all = Object.values(COLORS);
  for (const c of name.normalize('NFKC').trim().toLowerCase()) index = (index * 31 + c.codePointAt(0)!) % all.length;
  return all[index];
}
// Lucide's drawings, read when the first project uses one. Older names lead to the drawing that replaced them.
type Lucide = { icons: Record<string, { body: string }>; aliases: Record<string, { parent: string }> };
let lucide: Lucide | undefined;
function symbolBody(name: string) {
  lucide ??= createRequire(import.meta.url)('@iconify-json/lucide/icons.json') as Lucide;
  const own = <T>(set: Record<string, T>, key: string) => Object.hasOwn(set, key) ? set[key] : undefined;
  return own(lucide.icons, own(lucide.aliases, name)?.parent ?? name)?.body;
}
function drawn({ title, text = initials(title), emoji, symbol, color = '' }: RuntimeProjectIcon) {
  const body = symbol && symbolBody(symbol), fill = COLORS[color] ?? colorOf(title);
  // The mix lightens the colour enough to read on a dark page and a light one.
  const mark = body ? `<g transform="scale(${2 / 3})" style="color: color-mix(in oklab, ${fill}, white 25%)">${body}</g>`
    : emoji ? `<text x="8" y="8" font-size="13" text-anchor="middle" dominant-baseline="central">${escape(emoji)}</text>`
    : `<rect width="16" height="16" rx="4" fill="${fill}"/><text x="8" y="10.9" font-size="8.25" font-weight="700" font-family="ui-monospace, Menlo, monospace" text-anchor="middle" fill="#fff" textLength="${[...text].length === 1 ? 6 : 11}" lengthAdjust="spacingAndGlyphs">${escape(text)}</text>`;
  return { type: 'image/svg+xml', body: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${mark}</svg>`) };
}

// All icons are read together, on the first request and again once they are old. Until a new read ends, the last ones serve.
export function createProjectIcons(projects: () => Pick<Config['projects'][number], 'name' | 'trackerProjectId' | 'runtimeProjectId'>[], read: (ids: string[]) => Promise<Map<string, RuntimeProjectIcon>>, now = Date.now) {
  let icons = new Map<string, RuntimeProjectIcon>(), due = 0, known = '', pending: Promise<void> | undefined;
  return async (id: string) => {
    const list = projects(), project = list.find(p => p.trackerProjectId === id);
    if (!project) return undefined;
    const ids = list.map(p => p.runtimeProjectId), key = ids.join();
    if (now() >= due || key !== known) pending ??= read(ids).then(next => { icons = next; due = now() + KEEP_MS; }, () => { due = now() + RETRY_MS; })
      .finally(() => { known = key; pending = undefined; });
    if (!icons.has(project.runtimeProjectId)) await pending;
    const icon = icons.get(project.runtimeProjectId) ?? { title: project.name };
    return icon.image ?? drawn(icon);
  };
}
