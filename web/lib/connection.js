import { signal, batch } from "./h.js";
import { api, post } from "./api.js";
import { restoreOperation } from "./operations.js";
import {
  applyState, authenticated, clock, connection, load, requestedSections, resetHistory, setSectionHandler, stateReadSignal, unavailable,
} from "./state.js";

export const auth = signal({ mode: "pairing", loginUrl: "" });
export const loginError = signal("");
export const reconnecting = signal(false); // Retry connection was pressed and its read has not settled.

function signedOut() {
  batch(() => {
    resetHistory();
    reconnecting.value = false;
    unavailable.value = false;
    authenticated.value = false;
  });
}
api.onUnauthorized = signedOut;

export async function connect(code) {
  const match = code.match(/[#&]pair=([^&]+)/);
  await post("/api/session", { code: match ? decodeURIComponent(match[1]) : code.trim() });
  globalThis.history.replaceState(null, "", location.pathname + location.search);
  await load(true);
  restoreOperation();
}
// In OIDC mode the page's first session check starts sign-in by itself. Once a tab has started a sign-in or signed
// out, it waits for the button until a sign-in succeeds, so cancel, denial and refresh cannot loop back to the provider.
const MANUAL_SIGN_IN = "factoryManualSignIn";
const tabStorage = globalThis.sessionStorage;
let firstCheck = true;
const holdSignIn = () => { try { tabStorage?.setItem(MANUAL_SIGN_IN, "1"); } catch { /* storage disabled */ } };
const manualSignIn = () => { try { return tabStorage?.getItem(MANUAL_SIGN_IN) === "1"; } catch { return true; } };
export function signIn() {
  holdSignIn();
  location.assign(auth.value.loginUrl + "?returnTo=" + encodeURIComponent(location.pathname + location.search));
}

export async function logout() {
  await api("/api/session", { method: "DELETE" });
  holdSignIn();
  signedOut();
}

let starting, startingSignal;
export function initialize(signal) {
  // A replaced recovery read starts its own check instead of joining the aborted one.
  if (!starting || startingSignal?.aborted) {
    startingSignal = signal;
    const run = starting = initializeOnce(signal).finally(() => { if (starting === run) starting = undefined; });
  }
  return starting;
}
async function initializeOnce(signal) {
  const first = firstCheck;
  firstCheck = false;
  try {
    auth.value = await api("/api/auth", { signal: stateReadSignal(signal) });
    const sso = auth.value.mode === "oidc";
    if (new URLSearchParams(location.search).has("auth_error")) {
      loginError.value = "Sign-in was not completed or your account does not have access.";
      holdSignIn();
      globalThis.history.replaceState(null, "", "/");
    }
    const pair = new URLSearchParams(location.hash.slice(1)).get("pair");
    if (pair) globalThis.history.replaceState(null, "", location.pathname + location.search);
    if (pair && !sso) await connect(pair);
    else {
      await load(true, { signal });
      if (signal?.aborted) return;
      try { tabStorage?.removeItem(MANUAL_SIGN_IN); } catch { /* storage disabled */ }
      restoreOperation();
    }
  } catch (error) {
    if (signal?.aborted) return;
    if (error.status && error.status < 500) {
      signedOut();
      if (error.status !== 401) loginError.value = error.message;
      else if (first && auth.value.mode === "oidc" && !manualSignIn()) signIn();
    } else {
      unavailable.value = true;
      authenticated.value = null;
    }
  }
}

// Own stream retries so a proxy response that permanently closes EventSource also recovers.
// Background reads share one abortable request and never create action notifications.
let reconnect;
export const retryConnection = () => reconnect?.();
export function subscribe() {
  let source = null, pending = null, stopped = false, widening = false;
  let offline = globalThis.navigator?.onLine === false;
  let lastEvent = 0, nextStream = 0, nextRead = Date.now() + 15000;
  let streamDelay = 1000, readDelay = 1000;
  const close = () => {
    source?.close();
    source = null;
  };
  const refresh = async () => {
    if (pending) return;
    const controller = new AbortController();
    pending = controller;
    try {
      if (authenticated.peek() === null) {
        await initialize(controller.signal);
        if (unavailable.peek()) throw new Error("Forge is unreachable");
      } else await load(false, { quiet: true, signal: controller.signal });
      readDelay = 1000;
      nextRead = Date.now() + 15000;
      if (typeof EventSource === "undefined" && !controller.signal.aborted) connection.value = "polling";
    } catch {
      // A replaced or stopped read leaves the backoff to its successor.
      if (controller.signal.aborted) return;
      nextRead = Date.now() + readDelay;
      readDelay = Math.min(readDelay * 2, 30000);
      if (!authenticated.value) close();
    } finally {
      if (pending === controller) {
        pending = null;
        reconnecting.value = false;
      }
    }
  };
  const open = () => {
    if (source || typeof EventSource === "undefined" || Date.now() < nextStream) return;
    const sections = requestedSections();
    const current = source = new EventSource(`/api/events?with=${sections}${sections.includes("sessionTickets") ? "&sessionMeta=1" : ""}`);
    current.addEventListener("heartbeat", () => {
      if (source === current) lastEvent = Date.now();
    });
    current.addEventListener("state", (e) => {
      if (stopped || source !== current || !authenticated.value) return;
      lastEvent = Date.now();
      const data = JSON.parse(e.data);
      pending?.abort();
      widening = false;
      connection.value = "live";
      applyState(data);
      streamDelay = readDelay = 1000;
      nextRead = Date.now() + 15000;
    });
    current.onerror = () => {
      if (stopped || source !== current) return;
      const wasLive = connection.value === "live";
      close();
      connection.value = "retrying";
      nextStream = Date.now() + streamDelay;
      streamDelay = Math.min(streamDelay * 2, 30000);
      // Check for an expired session promptly, without overlapping reads or bypassing backoff.
      if (wasLive || readDelay === 1000) nextRead = Math.min(nextRead, Date.now());
    };
  };
  const tick = () => {
    if (stopped) return;
    // A hidden tab keeps its clock still, so nothing re-renders in the background; `resume` sets it on return.
    if (!document.hidden) clock.value = Date.now();
    if (!authenticated.value) {
      close();
      if (authenticated.peek() === false) pending?.abort();
      if (authenticated.peek() === null && unavailable.peek() && !document.hidden && !offline && Date.now() >= nextRead) void refresh();
      return;
    }
    if (offline) { unavailable.value = true; connection.value = "retrying"; return; }
    if (document.hidden) return;
    // Wi-Fi can stay online when the private route disappears. Probe after two missed server heartbeats.
    if (connection.peek() === "live" && Date.now() - lastEvent >= 60000) {
      close();
      connection.value = "retrying";
      nextStream = nextRead = 0;
    }
    open();
    if ((widening || connection.value !== "live") && Date.now() >= nextRead) void refresh();
  };
  const disconnect = () => {
    if (stopped) return;
    offline = true;
    unavailable.value = true;
    if (authenticated.peek() === false) authenticated.value = null;
    close();
    pending?.abort();
    if (authenticated.value) connection.value = "retrying";
  };
  const resume = (event) => {
    if (event.type === "online") offline = false;
    if (document.hidden || stopped) return;
    clock.value = Date.now();
    if (offline) return;
    // Returning or a new route starts recovery afresh: failures and a read stuck on the old route say nothing about it.
    nextStream = nextRead = 0;
    streamDelay = readDelay = 1000;
    if (authenticated.value) connection.value = "retrying";
    close();
    pending?.abort();
    pending = null;
    tick();
    return pending !== null;
  };
  // An owner's retry always tries: a web view can keep reporting offline after its network is back.
  reconnect = () => {
    reconnecting.value = !!resume({ type: "online" });
  };
  setSectionHandler(() => {
    if (stopped || offline || !authenticated.peek() || typeof EventSource === "undefined") return false;
    close();
    open();
    if (!source) return false;
    // A heartbeat alone cannot satisfy the new subscription. Keep the fallback armed until a state frame.
    widening = true;
    pending?.abort();
    nextRead = Date.now() + 1000;
    return true;
  });
  if (offline) disconnect();
  const timer = setInterval(tick, 1000);
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("online", resume);
  window.addEventListener("offline", disconnect);
  return () => {
    stopped = true;
    reconnecting.value = false;
    reconnect = undefined;
    setSectionHandler(undefined);
    clearInterval(timer);
    close();
    pending?.abort();
    document.removeEventListener("visibilitychange", resume);
    window.removeEventListener("online", resume);
    window.removeEventListener("offline", disconnect);
  };
}
