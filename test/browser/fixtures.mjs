// What both fixture runners share: the static server, the browsers, and running a table of cases.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { availableParallelism } from "node:os";
import { extname } from "node:path";

// PLAYWRIGHT_MODULE optionally names another Playwright installation.
const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
// FIXTURE_BROWSER runs one browser, chromium or webkit, as each CI job does.
const only = process.env.FIXTURE_BROWSER?.toLowerCase();
export const engines = [["Chromium", chromium], ["WebKit", webkit]].filter(([name]) => !only || name.toLowerCase() === only);
if (!engines.length) throw new Error(`FIXTURE_BROWSER is ${only}, not chromium or webkit`);

const root = new URL("../../", import.meta.url);
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
// Serves the repository root on a free loopback port until it is disposed. An `external` origin is used as it is.
export async function serveFixtures(external) {
  if (external) return { origin: external, async [Symbol.asyncDispose]() {} };
  const files = new Map();
  const server = createServer(async (req, res) => {
    // Forge draws a project's icon on the server, so a page here gets a plain one.
    if (/^\/api\/projects\/[^/]+\/icon$/.test(req.url)) return res.writeHead(200, { "content-type": types[".svg"] }).end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="#4338ca"/></svg>');
    // URL parsing resolves every "..", so a path cannot leave the root.
    const file = new URL("." + new URL(req.url, "http://fixtures").pathname, root);
    // Share even the first read across simultaneous pages. Each page still has
    // its own HTTP responses, DOM, modules and browser storage.
    if (!files.has(file.href)) files.set(file.href, readFile(file).catch(() => {
      files.delete(file.href);
      return null;
    }));
    const body = await files.get(file.href);
    res.writeHead(body ? 200 : 404, { "content-type": types[extname(file.pathname)] ?? "application/octet-stream", "cache-control": "no-store" }).end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    async [Symbol.asyncDispose]() { server.close(); server.closeAllConnections(); await once(server, "close"); },
  };
}

// A fixture names its checks before it draws its first page, so wait for the whole module, not for the name.
export const ready = (page, fixture) => page.evaluate(path => import(path).then(() => {}), `/test/browser/${fixture}.js`);

// Pages open at once in each browser. The browsers run together, and a page without a core to itself stalls for seconds.
const PAGES = Math.min(4, Math.ceil(availableParallelism() / engines.length));
export async function runBrowsers(run) {
  await Promise.all(engines.map(async ([name, engine]) => {
    const browser = await engine.launch();
    try { await run(browser, name); }
    finally { await browser.close(); }
  }));
}

// On PRs finish the in-flight pages, but don't start more after a failure.
// FIXTURE_TEST runs only the cases whose name contains it, to rerun one failure.
export async function runCases(browser, name, origin, cases) {
  const queue = cases.filter(({ test }) => test.includes(process.env.FIXTURE_TEST ?? ""));
  await Promise.all(Array.from({ length: PAGES }, async () => {
    for (let next; (next = queue.shift());) {
      const { test, fixture, width, height, hasTouch, run } = next;
      const page = await browser.newPage({ viewport: { width, height }, hasTouch });
      const result = { browser: name, test, width, height, passed: true };
      try {
        await page.goto(`${origin}/test/browser/${fixture}.html`);
        await ready(page, fixture);
        assert.equal(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), hasTouch, "touch emulation must match pointer: coarse");
        await run(page);
      } catch (error) {
        Object.assign(result, { passed: false, error: error.message });
        process.exitCode = 1;
        if (process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_EVENT_NAME === "pull_request") queue.length = 0;
      } finally { await page.close(); }
      console.log(JSON.stringify(result));
    }
  }));
}
