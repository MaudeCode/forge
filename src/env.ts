import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { adoptOldSettings, envFile } from "./names.ts";

const chosen = envFile();
export const envPath = chosen ?? resolve(import.meta.dirname, "../.env");
export function loadEnvironment() {
  if (chosen || existsSync(envPath)) process.loadEnvFile(envPath);
  adoptOldSettings();
}
