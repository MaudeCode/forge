import { isIP } from "node:net";
import { randomBytes, createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readBoundedBody } from "./http-body.ts";
import { z } from "zod";
import type { Store } from "./store.ts";
import type { Config } from "./config.ts";
import { runtimeMilestones } from "./runtimes.ts";
import { cookie, equalSecret, oidcSchema, type createOidc } from "./oidc.ts";
import { handleHttpMcp, permissionCatalog } from "./mcp.ts";
import { isTokenBearer, TokenChanged, TokenError, type Tokens } from "./tokens.ts";
import { settings, tokenControls } from "./web-native-settings.ts";
import { previewEnabled } from "./web-native-offers.ts";
import { storage } from "./web-native-storage.ts";
import { dashboardAccents } from "./web-native-dashboard.ts";
import { dashboardTabs, dashboardEntries, queueEntry, composer, ticketPanel, detail, summary, runList, destinations } from "./web-native.ts";

const privateAddress = (host: string) =>
  /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host) &&
  /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) &&
  host.split(".").every((n) => Number(n) <= 255);
export const webConfigSchema = z
  .object({
    host: z
      .string()
      .refine(privateAddress, "Bind to a loopback or private LAN address")
      .default("127.0.0.1"),
    port: z.number().int().min(1024).max(65535).default(3848),
    publicOrigin: z.url().default("http://127.0.0.1:3848"),
  })
  .strict()
  .refine((c) => {
    const url = new URL(c.publicOrigin);
    return (
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          (privateAddress(url.hostname) ||
            ["localhost", "[::1]"].includes(url.hostname))))
    );
  }, "The address must be HTTPS, or HTTP on your private network");
type WebConfig = z.infer<typeof webConfigSchema>;

export function webSettings(env = process.env) {
  const config = webConfigSchema.parse({
    host: env.FORGE_WEB_HOST,
    port: env.FORGE_WEB_PORT ? Number(env.FORGE_WEB_PORT) : undefined,
    publicOrigin: env.FORGE_PUBLIC_ORIGIN,
  });
  const mode = z.enum(["oidc", "pairing"]).parse(env.FORGE_AUTH_MODE);
  const oidc =
    mode === "oidc"
      ? oidcSchema.parse({
          issuer: env.OIDC_ISSUER,
          clientId: env.OIDC_CLIENT_ID,
          clientSecret: env.OIDC_CLIENT_SECRET,
          requiredGroup: env.OIDC_REQUIRED_GROUP,
          sessionHours: env.OIDC_SESSION_HOURS,
          recheckSeconds: env.OIDC_RECHECK_SECONDS,
        })
      : undefined;
  if (oidc && !config.publicOrigin.startsWith("https:"))
    throw new Error("SSO requires HTTPS");
  const secret = env.FORGE_WEB_SESSION_SECRET ?? "";
  if (!oidc && secret.length < 32)
    throw new Error(
      "Set FORGE_WEB_SESSION_SECRET to at least 32 random characters",
    );
  // Remote MCP clients send a bearer token, so /mcp is served only over HTTPS or on loopback.
  const origin = new URL(config.publicOrigin);
  const mcp = origin.protocol === "https:" ||
    (config.host.startsWith("127.") && /^(?:127\.|localhost$|\[::1\]$)/.test(origin.hostname));
  return { config, secret, oidc, mcp };
}

export type WebAuthOptions = {
  config: WebConfig;
  secret: string;
  // Served only where the public origin is HTTPS or loopback; `tokens` authenticate its clients.
  mcp?: { config: () => Config; store?: Store };
  tokens?: Tokens;
  milestone?: NonNullable<ReturnType<typeof runtimeMilestones.open>>["receive"];
  oidc?: Awaited<ReturnType<typeof createOidc>>;
  dataDir: string;
  now?: () => number;
};

function signInClient(req: IncomingMessage) {
  const peer = req.socket.remoteAddress ?? "unknown";
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer)) return peer;
  // Only the final address was appended by the local proxy.
  const forwarded = req.headers["x-forwarded-for"]?.toString().split(",").at(-1)?.trim();
  return forwarded && isIP(forwarded) ? forwarded : peer;
}
const hasJsonBody = (req: IncomingMessage) =>
  req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() === "application/json";
export const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};
const rawBody = async (req: IncomingMessage) => {
  if (!hasJsonBody(req))
    throw new Error("Expected application/json");
  const bytes = await readBoundedBody(req, 512_000);
  if (!bytes) throw new Error("Request is too large");
  return bytes;
};
const parseBody = (bytes: Buffer) => JSON.parse(bytes.toString() || "{}");
export const body = async (req: IncomingMessage) => parseBody(await rawBody(req));

export function createWebAuth(options: WebAuthOptions) {
  const { config, secret, dataDir, now = Date.now } = options;
  const origin = new URL(config.publicOrigin).origin,
    localOrigin = `http://127.0.0.1:${config.port}`;
  const allowedOrigins = [
    ...new Set([
      origin,
      localOrigin,
      `http://${config.host}:${config.port}`,
      `http://localhost:${config.port}`,
    ]),
  ];
  const pairs = new Map<string, number>();
  // The global cap bounds this rolling window even if a local caller varies its forwarded address.
  let failures: { client: string; at: number }[] = [];
  const sign = (value: string) =>
    createHmac("sha256", secret).update(value).digest("base64url");
  const authenticated = (req: IncomingMessage) => {
    const session = cookie(req, "factory_session");
    if (!session || session.length > 300) return false;
    const [expires, nonce, signature] = session.split(".");
    return (
      !!signature &&
      /^\d+$/.test(expires) &&
      Number(expires) > now() &&
      Number(expires) <= now() + 31 * 86_400_000 &&
      equalSecret(sign(`${expires}.${nonce}`), signature)
    );
  };

  const signedIn = (req: IncomingMessage) => options.oidc ? options.oidc.authenticated(req) : authenticated(req);
  const requireSession = async (req: IncomingMessage, res: ServerResponse) => {
    if (await signedIn(req)) return true;
    json(res, 401, { message: options.oidc ? "Sign in to control Forge" : "Pair this device to control Forge" });
    return false;
  };

  // Only a request that can proceed to the router returns its address.
  const authorize = async (req: IncomingMessage, res: ServerResponse): Promise<URL | void> => {
    const host = req.headers.host ?? "";
    if (!allowedOrigins.some((value) => new URL(value).host === host))
      return json(res, 403, { message: "Host is not allowed" });
    const address = new URL(req.url ?? "/", localOrigin), path = address.pathname;
    const admin =
      !options.oidc &&
      equalSecret(req.headers.authorization ?? "", `Bearer ${secret}`);
    const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (path === "/mcp") {
      if (!options.mcp || !options.tokens) return json(res, 404, { message: "Not found" });
      if (req.headers.origin !== undefined && !allowedOrigins.includes(req.headers.origin))
        return json(res, 403, { message: "Origin is not allowed" });
      const token = bearer && options.tokens.authenticate(bearer);
      if (!token) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="forge-mcp"');
        return json(res, 401, { message: "A Forge API token is required" });
      }
      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        return json(res, 405, { message: "Use POST for Forge MCP" });
      }
      if (!hasJsonBody(req))
        return json(res, 415, { message: "Expected application/json" });
      const reply = await handleHttpMcp(dataDir, req.headers, (await rawBody(req)).toString(), options.mcp.config, token.permissions, options.mcp.store);
      if (reply.status === 202) {
        res.writeHead(202);
        return void res.end();
      }
      return json(res, reply.status, reply.body);
    }
    // An API token works only at /mcp: it opens no session, page or owner API, so it cannot manage tokens.
    if (bearer && isTokenBearer(bearer))
      return json(res, 403, { message: "Forge API tokens work only at /mcp" });
    if (path === runtimeMilestones.path && req.method === "POST" && options.milestone) {
      const reply = options.milestone(req.headers, await rawBody(req));
      return json(res, reply.status, reply.body);
    }
    if (path === "/api/auth" && req.method === "GET")
      return json(res, 200, {
        mode: options.oidc ? "oidc" : "pairing",
        loginUrl: `${origin}/auth/login`,
        nativeHandoff: Boolean(options.oidc),
        ...(req.headers["x-forge-native"] === "session" && previewEnabled("shell/session")
          ? { signedIn: await signedIn(req), screen: previewEnabled(summary.route) ? summary : undefined,
            ...req.headers["x-forge-dashboard"] === "1" && { tabs: dashboardTabs(), accents: dashboardAccents },
            settings: previewEnabled(settings.route) ? settings : undefined,
            dashboard: dashboardEntries.filter(entry => previewEnabled(entry.route)),
            controls: previewEnabled(destinations.route) ? destinations : undefined,
            queue: previewEnabled(queueEntry.route) ? queueEntry : undefined,
            list: previewEnabled(runList.route) ? runList : undefined,
            storage: previewEnabled(storage.route) ? storage : undefined,
            ticket: previewEnabled(ticketPanel.route) ? ticketPanel : undefined,
            detail: previewEnabled(detail.route) ? detail : undefined,
            starts: composer.filter(entry => previewEnabled(entry.route)) } : {}),
      });
    if (options.oidc && path === "/auth/login" && req.method === "GET")
      return await options.oidc.login(req, res);
    if (options.oidc && path === "/auth/callback" && req.method === "GET") {
      try {
        await options.oidc.callback(req, res);
      } catch {
        res.writeHead(302, { Location: "/?auth_error=denied" });
        res.end();
      }
      return;
    }
    if (
      options.oidc &&
      (path === "/api/pair" ||
        (path === "/api/session" && req.method === "POST"))
    )
      return json(res, 403, {
        message: "Pairing is disabled. Sign in with SSO.",
      });
    if (
      req.method === "POST" &&
      !admin &&
      !allowedOrigins.includes(req.headers.origin ?? "")
    )
      return json(res, 403, { message: "Origin is not allowed" });
    if (path === "/api/pair" && req.method === "POST") {
      if (!admin)
        return json(res, 401, {
          message: "Pairing must be started from the Mac",
        });
      for (const [code, expiry] of pairs)
        if (expiry <= now()) pairs.delete(code);
      if (pairs.size >= 10)
        return json(res, 429, { message: "Too many pending pairing links" });
      const code = randomBytes(24).toString("base64url");
      pairs.set(code, now() + 10 * 60_000);
      return json(res, 200, {
        url: `${origin}/#pair=${code}`,
        expiresInSeconds: 600,
      });
    }
    if (req.method === "POST" && path === (options.oidc ? "/api/auth/native/exchange" : "/api/session")) {
      if (options.oidc && (req.headers.origin !== origin || host !== new URL(origin).host))
        return json(res, 403, { message: "App sign-in expired or invalid. Sign in again." });
      // Finish reading before checking the limits so concurrent requests cannot race the count.
      const bytes = await rawBody(req);
      const client = signInClient(req), at = now();
      failures = failures.filter(f => f.at > at - 60_000);
      if (failures.length >= 60 || failures.filter(f => f.client === client).length >= 10)
        return json(res, 429, {
          message: "Too many attempts. Try again in a minute.",
        });
      // Reserve a slot before parsing. Other exchanges can finish while this session is being saved.
      const attempt = { client, at };
      failures.push(attempt);
      const input = parseBody(bytes);
      if (options.oidc) {
        if (!await options.oidc.exchange(input, res))
          return json(res, 403, { message: "App sign-in expired or invalid. Sign in again." });
        failures = failures.filter(entry => entry !== attempt);
        return;
      }
      const { code } = z.object({ code: z.string().max(100) }).strict().parse(input);
      const expiry = pairs.get(code);
      pairs.delete(code);
      if (!expiry || expiry <= at)
        return json(res, 401, {
          message:
            "Pairing link is invalid or expired. Create another from your Mac.",
        });
      failures.pop();
      const value = `${now() + 30 * 86_400_000}.${randomBytes(18).toString("base64url")}`;
      const secure = req.headers.origin?.startsWith("https:")
        ? "; Secure"
        : "";
      res.setHeader(
        "Set-Cookie",
        `factory_session=${value}.${sign(value)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure}`,
      );
      return json(res, 200, { ok: true });
    }
    if (path.startsWith("/api/")) {
      const tokenPath = options.tokens && path.match(/^\/api\/tokens(?:\/([\w-]{1,64})(\/regenerate)?)?$/);
      if (!(tokenPath && admin) && !await requireSession(req, res)) return;
      if (path === "/api/session" && req.method === "DELETE") {
        if (!allowedOrigins.includes(req.headers.origin ?? ""))
          return json(res, 403, { message: "Origin is not allowed" });
        res.setHeader(
          "Set-Cookie",
          "factory_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
        );
        await options.oidc?.logout(req, res);
        return json(res, 200, { ok: true });
      }
      // Only the owner manages tokens: a signed-in session or, in pairing mode, the admin bearer.
      if (tokenPath && options.tokens) {
        const [, id, regenerate] = tokenPath, tokens = options.tokens;
        if (req.method !== "GET" && !admin && !allowedOrigins.includes(req.headers.origin ?? ""))
          return json(res, 403, { message: "Origin is not allowed" });
        try {
          const native = req.headers["x-forge-native"] === "settings.v1";
          if (native && !previewEnabled(settings.route)) return json(res, 404, { message: "Settings disabled" });
          const match = native ? req.headers["if-match"] ?? "" : undefined;
          if (!id && req.method === "GET") return json(res, 200, native
            ? tokenControls(tokens.reviewed(), permissionCatalog())
            : { tokens: tokens.list(), permissions: permissionCatalog() });
          if (!id && req.method === "POST") return json(res, 201, tokens.create(await body(req)));
          const missing = () => json(res, 404, { message: "Token not found" });
          if (id && regenerate && req.method === "POST") { const made = tokens.regenerate(id, match); return made ? json(res, 200, made) : missing(); }
          if (id && !regenerate && req.method === "PUT") { const token = tokens.update(id, await body(req), match); return token ? json(res, 200, { token }) : missing(); }
          if (id && !regenerate && req.method === "DELETE") {
            if (!tokens.revoke(id, match)) return missing();
            res.writeHead(204);
            return void res.end();
          }
        } catch (error) {
          if (error instanceof TokenChanged) return json(res, 409, { message: "Token changed. Refresh before trying again." });
          if (error instanceof TokenError) return json(res, 400, { message: error.message, fields: error.fields });
          throw error;
        }
        return json(res, 405, { message: "Method not allowed" });
      }
    }
    return address;
  };
  const operator = (req: IncomingMessage) => `web-session:${sign(req.headers.cookie ?? "").slice(0, 16)}`;
  return { authorize, operator, requireSession, signedIn };
}
