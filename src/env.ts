import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { refuseOldInstallation } from "./names.ts";

const chosen = process.env.FORGE_ENV;
export const envPath = chosen ?? resolve(import.meta.dirname, "../.env");
// Every command and installer starts here, before it reads or writes anything.
export function loadEnvironment() {
  refuseOldInstallation();
  if (chosen || existsSync(envPath)) process.loadEnvFile(envPath);
}
