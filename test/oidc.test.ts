import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { request, IncomingMessage, ServerResponse } from "node:http";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as client from "openid-client";
import { setEnv } from "./test-env.ts";
import { createOidc, oidcSchema } from "../src/oidc.ts";
import { createFactoryWeb, webSettings, webConfigSchema } from "../src/web.ts";

const issuer = "https://id.example.test",
  origin = "https://factory.example.test";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = {
  ...keys.publicKey.export({ format: "jwk" }),
  kid: "test",
  alg: "RS256",
  use: "sig",
};

// The control server signed in through a scripted identity provider; `restart` reopens its saved sessions.
async function ssoFixture(t: TestContext, jobs: object[] = []) {
  const config = new client.Configuration(
    {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      userinfo_endpoint: `${issuer}/userinfo`,
      jwks_uri: `${issuer}/jwks`,
      id_token_signing_alg_values_supported: ["RS256"],
    },
    "factory",
    "secret",
  );
  client.enableNonRepudiationChecks(config);
  let flow: URL;
  // What the identity provider answers next, the clock, and what reached Forge.
  const f = {
    groups: ["factory-admins"] as unknown, time: Date.now(), refreshed: 0, commands: 0,
    invalidClaim: undefined as "nonce" | "aud" | "iss" | "signature" | "sub" | undefined,
    userInfoAvailable: true, refreshAvailable: true, refreshRevoked: false,
  };
  const response = (value: unknown) =>
    new Response(JSON.stringify(value), {
      headers: { "Content-Type": "application/json" },
    });
  config[client.customFetch] = async (url, options) => {
    if (String(url).endsWith("/jwks")) return response({ keys: [jwk] });
    if (String(url).endsWith("/userinfo")) {
      if (!f.userInfoAvailable) return new Response(null, { status: 503 });
      return response({
        sub: f.invalidClaim === "sub" ? "other-user" : "user",
        groups: f.groups,
      });
    }
    assert.equal(String(url), `${issuer}/token`);
    const body = new URLSearchParams(options?.body as string);
    if (body.get("grant_type") === "refresh_token") {
      if (!f.refreshAvailable) return new Response(null, { status: 503 });
      if (f.refreshRevoked)
        return new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      f.refreshed++;
      return response({
        access_token: "refreshed",
        refresh_token: "next-refresh",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    assert.equal(body.get("redirect_uri"), `${origin}/auth/callback`);
    assert.equal(
      await client.calculatePKCECodeChallenge(body.get("code_verifier")!),
      flow.searchParams.get("code_challenge"),
    );
    const claims = {
      iss: issuer,
      sub: "user",
      aud: "factory",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      nonce: flow.searchParams.get("nonce"),
    };
    if (f.invalidClaim && ["nonce", "aud", "iss"].includes(f.invalidClaim))
      (claims as any)[f.invalidClaim] = "incorrect";
    const encode = (v: unknown) =>
      Buffer.from(JSON.stringify(v)).toString("base64url");
    const payload = `${encode({ alg: "RS256", kid: "test" })}.${encode(claims)}`;
    const signature = sign("RSA-SHA256", Buffer.from(payload), keys.privateKey);
    if (f.invalidClaim === "signature") signature[0] ^= 1;
    return response({
      access_token: "access",
      refresh_token: "refresh",
      token_type: "Bearer",
      expires_in: 3600,
      id_token: `${payload}.${signature.toString("base64url")}`,
    });
  };
  const dir = mkdtempSync(join(tmpdir(), "factory-oidc-"));
  const sessionFile = join(dir, "web-sessions.json");
  const settings = oidcSchema.parse({
    issuer,
    clientId: "factory",
    clientSecret: "secret",
    requiredGroup: "factory-admins",
  });
  const auth = await createOidc(
    settings,
    `${origin}/`,
    config,
    () => f.time,
    sessionFile,
  );
  const restart = async (next = settings) =>
    Object.assign(
      auth,
      await createOidc(next, origin, config, () => f.time, sessionFile),
    );
  const server = createFactoryWeb({
    config: webConfigSchema.parse({ publicOrigin: origin }),
    secret: "old-pair-key",
    oidc: auth,
    now: () => f.time,
    dataDir: dir,
    readState: () => ({ ok: true, status: { jobs } }),
    run: async () => {
      f.commands++;
      return { code: 0, data: {} };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const req = (
    path: string,
    method = "GET",
    cookie = "",
    extra: Record<string, string> = {},
    payload: unknown = {},
  ) =>
    new Promise<{
      status: number;
      headers: IncomingMessage["headers"];
      data: string;
    }>((resolve, reject) => {
      const r = request(
        {
          hostname: "127.0.0.1",
          port: address.port,
          path,
          method,
          headers: {
            Host: new URL(origin).host,
            Origin: origin,
            Cookie: cookie,
            "Content-Type": "application/json",
            ...extra,
          },
        },
        (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () =>
            resolve({ status: res.statusCode!, headers: res.headers, data }),
          );
        },
      );
      r.on("error", reject);
      r.end(method === "POST" ? JSON.stringify(payload) : undefined);
    });
  const login = async (destination = "", nativeChallenge?: string) => {
    const query = new URLSearchParams({ returnTo: destination });
    if (nativeChallenge) query.set("native_challenge", nativeChallenge);
    const start = await req("/auth/login?" + query);
    assert.equal(start.status, 302);
    flow = new URL(start.headers.location!);
    assert.equal(flow.searchParams.get("code_challenge_method"), "S256");
    assert.ok(flow.searchParams.get("nonce"));
    assert.ok(flow.searchParams.get("state"));
    return {
      transaction: start.headers["set-cookie"]![0].split(";")[0],
      callback: `/auth/callback?code=code&state=${flow.searchParams.get("state")}`,
    };
  };
  const signIn = async () => {
    const f = await login();
    return req(f.callback, "GET", f.transaction);
  };
  const signInCookie = async () => cookieOf(await signIn()).split(";")[0];
  const state = async (cookie: string) => (await req("/api/state", "GET", cookie)).status;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  return Object.assign(f, { req, login, signIn, signInCookie, state, restart, settings, sessionFile, auth });
}
const cookieOf = (response: { headers: IncomingMessage["headers"] }) =>
  response.headers["set-cookie"]!.find((v) => v.startsWith("__Host-factory_session="))!;

test("every control endpoint refuses a request without an SSO session, and pairing stays off", async (t) => {
  const f = await ssoFixture(t), { req } = f;
  const capabilities = JSON.parse((await req("/api/auth")).data);
  assert.equal(capabilities.mode, "oidc");
  assert.equal(capabilities.nativeHandoff, true);
  for (const [path, method] of [
    ["/api/state", "GET"],
    ["/api/models", "GET"],
    ["/api/config", "POST"],
    ["/api/enabled", "POST"],
    ["/api/dispatch", "POST"],
    ["/api/operations/abc", "GET"],
  ])
    assert.equal(
      (await req(path, method, "factory_session=old.pair.cookie")).status,
      401,
    );
  assert.equal(
    (
      await req("/api/pair", "POST", "", {
        Authorization: "Bearer old-pair-key",
      })
    ).status,
    403,
  );
  assert.equal((await req("/api/session", "POST")).status, 403);
  assert.equal(f.commands, 0);
});

test("a callback that does not complete its own sign-in is denied", async (t) => {
  const f = await ssoFixture(t), { req, login } = f;
  const wrongState = await login();
  assert.equal(
    (
      await req(
        wrongState.callback.replace(/state=.*/, "state=wrong"),
        "GET",
        wrongState.transaction,
      )
    ).headers.location,
    "/?auth_error=denied",
  );
  assert.equal(
    (await req(wrongState.callback, "GET", wrongState.transaction)).headers
      .location,
    "/?auth_error=denied",
  );
  // Cancelling at the provider returns an error instead of a code; the page shows its manual retry.
  const cancelled = await login();
  assert.equal(
    (
      await req(
        cancelled.callback.replace("code=code", "error=access_denied"),
        "GET",
        cancelled.transaction,
      )
    ).headers.location,
    "/?auth_error=denied",
  );
  const missingCookie = await login();
  assert.equal(
    (await req(missingCookie.callback)).headers.location,
    "/?auth_error=denied",
  );
  const expired = await login();
  f.time += 601_000;
  assert.equal(
    (await req(expired.callback, "GET", expired.transaction)).headers
      .location,
    "/?auth_error=denied",
  );
});

test("an invalid identity token or a missing group is denied", async (t) => {
  const f = await ssoFixture(t), { signIn } = f;
  for (f.invalidClaim of ["nonce", "aud", "iss", "signature", "sub"] as const)
    assert.equal(
      (await signIn()).headers.location,
      "/?auth_error=denied",
      f.invalidClaim,
    );
  f.invalidClaim = undefined;
  for (f.groups of [undefined, "factory-admins", [], ["factory-admins-extra"]])
    assert.equal((await signIn()).headers.location, "/?auth_error=denied");
});

test("sign-in returns to the address it started from, and never to another site", async (t) => {
  const { req, login } = await ssoFixture(t);
  const destination = '/start?ticket=APP-123';
  const launch = await login(destination);
  const returned = await req(launch.callback + '&returnTo=https://evil.example', 'GET', launch.transaction);
  assert.equal(returned.headers.location, destination, 'SSO must return to the transaction-bound launch URL');
  for (const unsafe of ['https://evil.example/start', '//evil.example', '/.//evil.example', '/a/..//evil.example', '/..//evil.example', '//factory.example.test/start', '/\\evil.example', 'javascript:alert(1)', 'http://[']) {
    const attempt = await login(unsafe);
    assert.equal((await req(attempt.callback, 'GET', attempt.transaction)).headers.location, '/');
  }
});

test("login rejects multiple native challenges before issuing a transaction", async (t) => {
  const { req } = await ssoFixture(t);
  const query = new URLSearchParams();
  for (let i = 0; i < 2; i++) query.append("native_challenge", client.randomPKCECodeVerifier());
  const result = await req("/auth/login?" + query);
  assert.equal(result.status, 400);
  assert.equal(result.headers["set-cookie"], undefined);
});

test("native exchanges limit failed proofs per client", async (t) => {
  const { req } = await ssoFixture(t);
  const proof = { code: client.randomState(), verifier: client.randomPKCECodeVerifier() };
  const attempt = async (ip: string) =>
    (await req("/api/auth/native/exchange", "POST", "", { "X-Forwarded-For": ip }, proof)).status;
  for (let i = 0; i < 10; i++) assert.equal(await attempt("192.0.2.1"), 403);
  assert.equal(await attempt("192.0.2.1"), 429);
  assert.equal(await attempt("192.0.2.2"), 403);
});

test("only the app that began a native sign-in can claim its session, once and in time", async (t) => {
  const f = await ssoFixture(t), { req, login, state } = f;
  const destination = '/start?ticket=APP-123';
  // The system browser completes Pocket ID. Only the app that began the flow can claim its session.
  const verifier = client.randomPKCECodeVerifier();
  const challenge = await client.calculatePKCECodeChallenge(verifier);
  const native = async () => {
    const f = await login(destination, challenge);
    const response = await req(f.callback, "GET", f.transaction);
    const redirect = new URL(response.headers.location!);
    assert.equal(redirect.protocol, "house.thezoo.t3factory:");
    assert.equal(redirect.host, "sign-in");
    assert.equal(redirect.searchParams.get("state"), challenge);
    assert.ok(!response.headers["set-cookie"]?.some(c => c.startsWith("__Host-factory_session=")));
    return redirect.searchParams;
  };
  const exchange = (code: string, proof = verifier) =>
    req("/api/auth/native/exchange", "POST", "", {}, { code, verifier: proof });
  f.groups = [];
  assert.equal((await native()).get("error"), "denied");
  f.groups = ["factory-admins"];
  const failed = (await native()).get("code")!;
  assert.equal((await exchange(failed, client.randomPKCECodeVerifier())).status, 403);
  assert.equal((await exchange(failed)).status, 403, "a failed proof consumes the code");
  const malformed = (await native()).get("code")!;
  assert.equal((await exchange(malformed, "short")).status, 400);
  assert.equal((await exchange(malformed)).status, 403);
  const nativeCode = (await native()).get("code")!;
  const foreign = await req("/api/auth/native/exchange", "POST", "", { Origin: "https://other.example" },
    { code: nativeCode, verifier });
  assert.equal(foreign.status, 403);
  const redeemed = await exchange(nativeCode);
  assert.equal(redeemed.status, 200);
  assert.equal(JSON.parse(redeemed.data).returnTo, destination);
  const nativeCookie = redeemed.headers["set-cookie"]![0].split(";")[0];
  assert.equal(await state(nativeCookie), 200);
  assert.equal((await exchange(nativeCode)).status, 403);
  const staleCode = (await native()).get("code")!;
  f.time += 61_000;
  assert.equal((await exchange(staleCode)).status, 403);
});

test("a session is private to the browser, survives a restart and refreshes its tokens", async (t) => {
  const f = await ssoFixture(t), { req, signIn, state, restart, sessionFile } = f;
  const success = await signIn();
  assert.equal(success.headers.location, "/");
  const sessionHeader = cookieOf(success);
  assert.match(sessionHeader, /HttpOnly; Secure; SameSite=Lax; Path=\//);
  assert.match(sessionHeader, /Max-Age=2592000/);
  assert.equal(statSync(sessionFile).mode & 0o777, 0o600);
  const session = sessionHeader.split(";")[0];
  await restart();
  assert.equal(await state(session), 200);
  assert.equal(
    (
      await req("/api/enabled", "POST", session, {
        Origin: "https://evil.example",
      })
    ).status,
    403,
  );
  f.time += 3_600_000;
  assert.equal(await state(session), 200);
  assert.equal(f.refreshed, 1);
  assert.equal(
    JSON.parse(readFileSync(sessionFile, "utf8")).sessions.find(([id]: [string]) => session.endsWith(id))[1].refresh,
    "next-refresh",
  );
  await restart();
  assert.equal(await state(session), 200);
  assert.equal(f.commands, 0);
});

test("native action cannot cross sessions or survive group revocation", async t => {
  const route = "/runs/:id", subjectId = "run-1";
  setEnv(t, "FORGE_NATIVE_PREVIEW", route);
  const f = await ssoFixture(t, [{ id: subjectId, label: "APP-1", state: "running", threadId: "thread", createdAt: "2026-01-01T00:00:00Z" }]);
  const session = await f.signInCookie(), other = await f.signInCookie();
  const page = await f.req("/api/native/screen", "POST", session, {}, {
    versions: [1], route, input: { id: subjectId }, capabilities: ["rail", "controls", "lists", "runDetail", "actions"],
  });
  const action = JSON.parse(page.data).head.buttons?.[0];
  assert.equal(action?.intent, "stopJob");
  const send = (cookie: string, confirmation?: object) => f.req("/api/native/action", "POST", cookie,
    { "Idempotency-Key": "00000000-0000-4000-8000-000000000042" },
    { route, subjectId, intent: action.intent, revision: action.revision, parameters: {}, confirmation });
  const { confirmation } = JSON.parse((await send(session)).data);
  assert.ok(confirmation.token);
  assert.equal((await send(other, confirmation)).status, 409);
  f.groups = [];
  f.time += 60_000;
  assert.ok(f.time < Date.parse(confirmation.expiresAt));
  assert.equal((await send(session, confirmation)).status, 401);
  assert.equal(f.commands, 0);
});

test("losing the required group ends a session for good", async (t) => {
  const f = await ssoFixture(t), { signInCookie, state, restart } = f;
  const session = await signInCookie();
  f.groups = [];
  f.time += 60_000;
  assert.equal(await state(session), 401);
  await restart();
  assert.equal(await state(session), 401);
});

test("a provider outage pauses a session, and only a revoked refresh ends it", async (t) => {
  const f = await ssoFixture(t), { signInCookie, state, restart } = f;
  const session = await signInCookie();
  f.userInfoAvailable = false;
  f.time += 60_000;
  assert.equal(await state(session), 503);
  await restart();
  assert.equal(await state(session), 503);
  f.userInfoAvailable = true;
  assert.equal(await state(session), 200);
  f.refreshAvailable = false;
  f.time += 3_600_000;
  assert.equal(await state(session), 503);
  f.refreshAvailable = true;
  assert.equal(await state(session), 200);
  f.refreshRevoked = true;
  f.time += 3_600_000;
  assert.equal(await state(session), 401);
  await restart();
  assert.equal(await state(session), 401);
});

test("overlapping logouts publish private session snapshots asynchronously in order", async t => {
  const { auth, signInCookie, sessionFile } = await ssoFixture(t);
  const cookies = [await signInCookie(), await signInCookie()];
  const { writeFile, rename } = fs, steps: string[] = [];
  const write = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof writeFile>) => {
    steps.push("write");
    await writeFile(...args);
  });
  const move = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (args[1] === sessionFile) steps.push("published");
  });
  syncBuiltinESMExports();
  try {
    const pending = cookies.map(cookie => {
      const req = new IncomingMessage(new Socket());
      req.headers.cookie = cookie;
      return auth.logout(req, new ServerResponse(req));
    });
    const before = JSON.parse(readFileSync(sessionFile, "utf8")).sessions.length;
    await Promise.all(pending);
    assert.equal(before, 2, "logout must yield before writing to disk");
    assert.deepEqual(steps, ["write", "published", "write", "published"]);
    assert.deepEqual(JSON.parse(readFileSync(sessionFile, "utf8")).sessions, []);
  } finally {
    write.mock.restore();
    move.mock.restore();
    syncBuiltinESMExports();
  }
});

test("signing out ends a session, also after a restart", async (t) => {
  const { req, signInCookie, state, restart } = await ssoFixture(t);
  const session = await signInCookie();
  assert.equal((await req("/api/session", "DELETE", session)).status, 200);
  await restart();
  assert.equal(await state(session), 401);
});

test("a session ends after thirty days", async (t) => {
  const f = await ssoFixture(t), { signInCookie, state } = f;
  const session = await signInCookie();
  f.time += 30 * 86_400_000;
  assert.equal(await state(session), 401);
});

test("restored sessions recheck membership, and a changed group invalidates them for good", async (t) => {
  const f = await ssoFixture(t), { signInCookie, state, restart, settings } = f;
  const revokedOnRestart = await signInCookie();
  f.groups = [];
  await restart();
  assert.equal(await state(revokedOnRestart), 401, "restored sessions must recheck membership immediately");
  f.groups = ["factory-admins"];
  const session = await signInCookie();
  await restart({ ...settings, requiredGroup: "other-group" });
  assert.equal(await state(session), 401);
  await restart();
  assert.equal(
    await state(session),
    401,
    "restoring settings must not resurrect invalidated sessions",
  );
});

test("an unreadable session file stops the start instead of signing everyone out", async (t) => {
  const { restart, sessionFile } = await ssoFixture(t);
  writeFileSync(sessionFile, "invalid json");
  await assert.rejects(restart(), /Stored SSO sessions are invalid/);
});

test("auth configuration is explicit and fails closed without leaking deployment values", () => {
  assert.throws(() => webSettings({}));
  assert.throws(() => webSettings({ FORGE_AUTH_MODE: "oidc" }));
  assert.throws(() => webSettings({ FORGE_AUTH_MODE: "pairing" }));
  assert.equal(
    webSettings({
      FORGE_AUTH_MODE: "pairing",
      FORGE_WEB_SESSION_SECRET: "a".repeat(32),
    }).oidc,
    undefined,
  );
});
