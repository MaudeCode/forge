import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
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

export function createStaticHandler(assets = fileURLToPath(new URL("../web/", import.meta.url))) {
  // Static files by name, refreshed when their mtime or size changes on disk.
  const staticFiles = new Map<string, { mtime: number; size: number; body: Buffer; etag: string }>();
  const staticFile = (file: string) => {
    const stat = statSync(join(assets, file), { throwIfNoEntry: false });
    if (!stat?.isFile()) return undefined;
    let cached = staticFiles.get(file);
    if (cached?.mtime !== stat.mtimeMs || cached.size !== stat.size) {
      const body = readFileSync(join(assets, file));
      cached = { mtime: stat.mtimeMs, size: stat.size, body, etag: `"${createHash("sha256").update(body).digest("base64url")}"` };
      staticFiles.set(file, cached);
    }
    return cached;
  };

  return (req: IncomingMessage, res: ServerResponse, path: string) => {
    // Static files come only from the web directory, by a strict relative name.
    // Extensionless paths are app routes and load the page shell.
    const file = path === "/" || !extname(path) ? "index.html" : path.slice(1);
    const type = staticTypes[extname(file)];
    let cached = type && /^[\w-]+(\/[\w-]+)*\.\w+$/.test(file) ? staticFile(file) : undefined;
    if (!cached) return false;
    // The page names its stylesheet by content, so a browser that kept an old stylesheet cannot pair it with newer
    // scripts: a changed stylesheet is a new address. iOS home-screen apps were seen doing exactly that.
    const sheet = file === "index.html" ? staticFile("style.css") : undefined;
    if (sheet) {
      const body = Buffer.from(cached.body.toString().replace('href="/style.css"', `href="/style.css?v=${sheet.etag.slice(1, 13)}"`));
      cached = { ...cached, body, etag: `"${createHash("sha256").update(body).digest("base64url")}"` };
    }
    // If-None-Match compares weakly (RFC 9110), so a proxy that weakens the tag still gets a 304.
    const fresh = (req.headers["if-none-match"] ?? "").split(",").some((tag) => tag.trim().replace(/^W\//, "") === cached.etag);
    res.writeHead(fresh ? 304 : 200, {
      "Content-Type": type,
      "Cache-Control": file.startsWith("vendor/") || file.startsWith("fonts/") ? "max-age=86400" : "no-cache",
      ETag: cached.etag,
    });
    res.end(fresh ? undefined : cached.body);
    return true;
  };
}
