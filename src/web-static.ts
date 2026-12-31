import { createHash } from "node:crypto";
import { globSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";

const staticTypes: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

const contentTag = (body: Buffer) => `"${createHash("sha256").update(body).digest("base64url")}"`;

// If-None-Match compares weakly (RFC 9110), so a proxy that weakens the tag still gets a 304.
export function sendTagged(req: IncomingMessage, res: ServerResponse, { type, body, etag = contentTag(body) }: { type: string; body: Buffer; etag?: string }, cache: string) {
  const fresh = (req.headers["if-none-match"] ?? "").split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
  res.writeHead(fresh ? 304 : 200, { "Content-Type": type, "Cache-Control": cache, ETag: etag });
  res.end(fresh ? undefined : body);
}

export function createStaticHandler(assets = fileURLToPath(new URL("../web/", import.meta.url))) {
  // Static files by name, refreshed when their mtime or size changes on disk.
  const staticFiles = new Map<string, { mtime: number; size: number; body: Buffer; etag: string }>();
  let page: { key: string; body: Buffer; etag: string } | undefined;
  const staticFile = (file: string) => {
    const stat = statSync(join(assets, file), { throwIfNoEntry: false });
    if (!stat?.isFile()) return undefined;
    let cached = staticFiles.get(file);
    if (cached?.mtime !== stat.mtimeMs || cached.size !== stat.size) {
      const body = readFileSync(join(assets, file));
      cached = { mtime: stat.mtimeMs, size: stat.size, body, etag: contentTag(body) };
      staticFiles.set(file, cached);
    }
    return cached;
  };

  return (req: IncomingMessage, res: ServerResponse, path: string) => {
    // Static files come only from the web directory, by a strict relative name.
    // Extensionless paths are app routes and load the page shell.
    const file = path === "/" || !extname(path) ? "index.html" : path.slice(1);
    const type = staticTypes[extname(file)];
    const cached = type && /^[\w-]+(\/[\w-]+)*\.\w+$/.test(file) ? staticFile(file) : undefined;
    if (!cached) return false;
    // The page names its stylesheet by content, so a browser that kept an old stylesheet cannot pair it with newer
    // scripts: a changed stylesheet is a new address. iOS home-screen apps were seen doing exactly that.
    let content: { body: Buffer; etag: string } = cached;
    const sheet = file === "index.html" ? staticFile("style.css") : undefined;
    if (sheet) {
      // Reuse the cached content hashes. Each import still has its own HTTP validator.
      const styles = [sheet.etag];
      for (const name of globSync("styles/*.css", { cwd: assets }).sort()) {
        const part = staticFile(name);
        if (part) styles.push(name, part.etag);
      }
      const key = cached.etag + styles.join("\0");
      if (page?.key !== key) {
        const hash = createHash("sha256");
        for (const part of styles) hash.update(part);
        const version = hash.digest("base64url").slice(0, 12);
        const body = Buffer.from(cached.body.toString().replace('href="/style.css"', `href="/style.css?v=${version}"`));
        page = { key, body, etag: contentTag(body) };
      }
      content = page;
    }
    sendTagged(req, res, { type, ...content }, file.startsWith("vendor/") || file.startsWith("fonts/") ? "max-age=86400" : "no-cache");
    return true;
  };
}
