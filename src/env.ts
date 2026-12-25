import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { refuseOldInstallation } from "./names.ts";

const chosen = process.env.FORGE_ENV;
export const envPath = chosen ?? resolve(import.meta.dirname, "../.env");
// Every command and installer starts here, before it reads or writes anything.
export function loadEnvironment() {
  refuseOldInstallation();
  if (chosen || existsSync(envPath)) process.loadEnvFile(envPath);
}

// The first executable called `name` on PATH: where PATH finds it, the file behind any links, and that file's details.
export function commandOnPath(name: string) {
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(isAbsolute)) {
    try {
      const path = join(dir, name), real = realpathSync(path);
      accessSync(real, constants.X_OK);
      const stat = statSync(real);
      if (stat.isFile()) return { path, real, stat };
    } catch { /* Try the next PATH entry. */ }
  }
}
