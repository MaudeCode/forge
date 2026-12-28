import type { IncomingMessage, ServerResponse } from "node:http";

export type WebStreamOptions = {
  readState: () => { status?: object; config?: object; now?: string; version?: unknown; [key: string]: unknown };
  watch?: (notify: () => void) => () => void;
};

// Status sections a page gets only once it asks: in `with=` on the stream and the state read, or alone in `fields=`.
export const ON_DEMAND = ["epics", "upNext", "sessionTickets"];
export const sectionSet = (value: string | null) => {
  const names = value ? value.split(",") : [];
  return names.every(name => ON_DEMAND.includes(name)) ? new Set(names) : undefined;
};
// Session tickets without their rows: enough for the shell's problem list and the Sources count.
const light = (section: unknown) => {
  const s = section as { at?: unknown; error?: unknown; rows?: unknown[] } | null | undefined;
  return s ? { at: s.at ?? null, error: s.error ?? null, total: s.rows?.length ?? 0 } : null;
};
// A status, or a delta of one, as a page holding `held` sees it.
function narrow(status: Record<string, unknown>, held: Set<string>) {
  const part = { ...status };
  for (const name of ON_DEMAND) {
    if (held.has(name) || !Object.hasOwn(part, name)) continue;
    if (name === "sessionTickets") part[name] = light(part[name]);
    else delete part[name];
  }
  return part;
}
export function shown<T extends { status?: object }>(state: T, held: Set<string>) {
  return state.status ? { ...state, status: narrow(state.status as Record<string, unknown>, held) } : state;
}

export function createWebStream(options: WebStreamOptions & { signedIn?: (req: IncomingMessage) => boolean | Promise<boolean> }) {
  // Subscribers share a baseline, including joiners; the next publish brings all clients forward.
  // Each stream holds the on-demand sections its page asked for; the rest of the status goes to every page.
  const streams = new Map<(data?: string) => void, Set<string>>();
  const metaStreams = new WeakSet<Set<string>>();
  let previous: ReturnType<typeof options.readState> | undefined;
  let pushTimer: NodeJS.Timeout | undefined, stopWatching: (() => void) | undefined;
  const readState = () => { try { return options.readState(); } catch { return undefined; } };
  const changed = (before: unknown, after: unknown) => before !== after && JSON.stringify(before) !== JSON.stringify(after);
  const publish = (state: ReturnType<typeof options.readState>) => {
    const before = previous;
    previous = state;
    if (!before) {
      for (const [push, held] of streams) push(JSON.stringify(shown(state, held)));
      return;
    }
    const old = (before.status ?? {}) as Record<string, unknown>, next = (state.status ?? {}) as Record<string, unknown>;
    const prior = old.sessionTickets as { rows?: unknown[] } | undefined;
    const current = next.sessionTickets as { rows?: unknown[] } | undefined;
    const sameRows = !!prior?.rows && !!current?.rows && !changed(prior.rows, current.rows);
    const status = Object.fromEntries([...new Set([...Object.keys(old), ...Object.keys(next)])]
      .filter(key => key !== "at" && (key === "sessionTickets" && sameRows
        ? changed(light(prior), light(current)) : changed(old[key], next[key]))).map(key => [key, next[key] ?? null]));
    const config = changed(before.config, state.config) ? state.config : undefined;
    const version = before.version !== state.version ? state.version : undefined;
    if (!Object.keys(status).length && !config && version === undefined) return;
    // One frame per set of held sections, shared by every stream that holds that set.
    const frames = new Map<string, string | undefined>();
    for (const [push, held] of streams) {
      const compact = sameRows && metaStreams.has(held) && Object.hasOwn(status, "sessionTickets");
      const key = [...held].sort().join() + (compact ? ":meta" : "");
      if (!frames.has(key)) {
        const part = narrow(status, held);
        if (!held.has("sessionTickets") && Object.hasOwn(part, "sessionTickets") && !changed(light(old.sessionTickets), part.sessionTickets)) delete part.sessionTickets;
        const sessionMeta = compact ? light(current) : undefined;
        if (compact) delete part.sessionTickets;
        frames.set(key, sessionMeta || Object.keys(part).length || config || version !== undefined ? JSON.stringify({ delta: true, status: part, sessionMeta, config, version, now: state.now }) : undefined);
      }
      push(frames.get(key));
    }
  };
  const notify = () => {
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = undefined;
      const state = streams.size ? readState() : undefined;
      if (state) publish(state);
    }, 150);
  };
  const subscribe = (req: IncomingMessage, res: ServerResponse, held: Set<string>, sessionMeta: boolean) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
    const closeStream = () => {
      clearInterval(heartbeat);
      if (!streams.delete(push) || streams.size) return;
      stopWatching?.();
      stopWatching = undefined;
      clearTimeout(pushTimer);
      pushTimer = undefined;
      previous = undefined;
    };
    const native = req.headers["x-forge-native"] === "liveState";
    let revision = 0;
    const disconnect = () => { closeStream(); res.destroy(); };
    const write = (frame: string) => {
      // Don't queue deltas behind a stalled transport. Rejoining starts with a complete snapshot.
      if (native && res.writableNeedDrain) return disconnect();
      try { res.write(frame); } catch { closeStream(); }
    };
    // Number delivered states, not publishes. Different subscriptions can skip different sections.
    const id = () => native ? `id: ${revision}\n` : "";
    const push = (data?: string) => {
      if (!data) return;
      revision++;
      write(`event: state\n${id()}data: ${data}\n\n`);
    };
    const heartbeat = setInterval(async () => {
      try {
        if (native && options.signedIn && !await options.signedIn(req)) return disconnect();
        if (streams.has(push)) write(`event: heartbeat\n${id()}data: {}\n\n`);
      } catch { disconnect(); }
    }, 25_000);
    req.once("close", closeStream);
    res.on("error", closeStream);
    if (held.has("sessionTickets") && sessionMeta) metaStreams.add(held);
    streams.set(push, held);
    stopWatching ??= options.watch?.(notify);
    const state = previous ?? readState();
    if (state) { previous = state; push(JSON.stringify(shown(state, held))); }
  };
  return { subscribe, notify, close: () => stopWatching?.() };
}
