// Installs the newest vX.Y.Z release on this Mac. The .deploy LaunchAgent runs it every few minutes.
// The release workflow creates a tag only after its checks pass, so a new tag is ready to install.
// Each tag is tried once: after a failure, fix the cause and release the next version.
// Uses only Node's standard library: the tag's install-release replaces the runtime's node_modules under it.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [repository, checkout, tagFile] = process.argv.slice(2);
if (!repository || !checkout || !tagFile) throw new Error("Usage: deploy.ts <repository URL> <checkout> <tag file>");
// A stalled network ends the attempt instead of holding the LaunchAgent, which starts no new one while this runs.
const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, encoding: "utf8", timeout: 120_000 }).trim();

mkdirSync(dirname(tagFile), { recursive: true });
mkdirSync(checkout, { recursive: true });
if (!existsSync(join(checkout, ".git"))) git("clone", "--quiet", "--no-checkout", repository, ".");
git("fetch", "--quiet", "--force", "--prune", "--prune-tags", "--tags", "origin");
const tag = git("tag", "--list", "--sort=-v:refname", "v*").split("\n").find(name => /^v\d+\.\d+\.\d+$/.test(name));
if (!tag || tag === (existsSync(tagFile) ? readFileSync(tagFile, "utf8").trim() : "")) process.exit(0);

writeFileSync(`${tagFile}.tmp`, `${tag}\n`);
renameSync(`${tagFile}.tmp`, tagFile);
console.log(`${new Date().toISOString()} deploying ${tag}`);
git("checkout", "--quiet", "--force", "--detach", tag);
execFileSync("./install-release", { cwd: checkout, stdio: "inherit" });
console.log(`${new Date().toISOString()} deployed ${tag}`);
