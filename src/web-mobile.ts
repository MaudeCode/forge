// Project the same authorized read and revision into records. Never re-read
// state here: a second read could pair newer data with an older action offer.
// Symbol keys survive object spreads, but JSON serialization skips them. This
// keeps the installed v1 response and its revision byte-for-byte compatible.
export const mobileFacts = Symbol("mobileFacts");
type Data = Record<string, unknown> & { [mobileFacts]?: Record<string, unknown> };
const object = (value: unknown): Data => value && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
const list = (value: unknown): Data[] => Array.isArray(value) ? value.map(object) : [];

const types = new Map([
  ["toggle", "boolean"], ["switch", "boolean"], ["picker", "choice"], ["segment", "choice"],
  ["chips", "set"], ["slots", "capacity"], ["range", "integer"], ["stepper", "integer"],
  ["text", "string"], ["search", "query"], ["datetime", "instant"],
]);

function parameters(value: unknown) {
  return list(value).map(({ control, ...field }) => {
    const type = types.get(String(control)) ?? "unsupported";
    return { ...field, type };
  });
}

function actions(value: unknown) {
  const { buttons, menu } = object(value);
  return { buttons, menu };
}

function record(item: Data) {
  const facts = item[mobileFacts];
  // `projects` names the tracker projects whose icons a row shows, the main one first.
  return facts ? { ...item, facts: { ...facts, projects: Array.isArray(facts.projects) ? facts.projects.filter(Boolean) : undefined } } : item;
}

function collection(group: Data) {
  const { rows, rowPages, heading, when } = group;
  return { items: list(rows).map(record), more: Array.isArray(rowPages) ? rowPages.map(page => list(page).map(record)) : undefined,
    when, ...actions(heading) };
}

export function mobileData(value: unknown) {
  const result = project(value);
  // Supplementary facts can duplicate long titles on a large queue. Keep the
  // exact original offers via the compatible reader rather than dropping work.
  return result !== value && Buffer.byteLength(JSON.stringify(result)) > 512 * 1024 ? value : result;
}

function project(value: unknown) {
  const data = object(value);
  // Includes disabled routes, unknown client capabilities and explicit rollback.
  if (data.presentation !== "native") return value;
  const { route, version, requires } = data;
  const common = { contract: "forge.data.v1", route, version, requires };
  if (route === "/settings") {
    const domains = list(data.tabs).map(({ id, paths, groups }) => ({
      id, paths, records: list(groups).map(({ fields, ...record }) => ({ ...record, parameters: parameters(fields) })),
    }));
    return { ...common, base: data.base, changes: data.changes, domains };
  }
  const { revision, state, message, badges, invalidateOn, decision, numbering, hold, cleanup, filters,
    selection, pagination, views } = data;
  const form = object(data.form);
  const collections = Object.fromEntries(list(data.sections).map(group => [String(group.id), collection(group)]));
  return { ...common, revision, state, message, badges, invalidateOn, decision, numbering, hold, cleanup,
    filters, selection, pagination, origins: views, subject: data.head ? record(object(data.head)) : undefined, collections,
    name: route === "/ticket" || form.id === "plan" || Object.hasOwn(collections, "members") ? object(data.panel).text : undefined,
    actions: actions(data.panel),
    input: data.form ? { id: form.id, parameters: parameters(form.fields), actions: form.buttons } : undefined };
}
