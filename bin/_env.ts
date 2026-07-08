import fs from "fs";
import path from "path";

/**
 * Minimal .env loader (no dependency). Loads KEY=VALUE lines from the given file
 * into process.env without overriding variables already set in the real
 * environment. Surrounding single/double quotes on values are stripped.
 */
export function loadEnv(file = ".env"): void {
  const target = path.resolve(process.cwd(), file);
  if (!fs.existsSync(target)) return;
  const text = fs.readFileSync(target, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    const key = match[1];
    if (process.env[key] !== undefined) continue;
    let value = match[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

/** Stable owner id used to scope CLI-created runs/batches. Override with RESEARCH_OWNER_ID. */
export const OWNER_ID =
  process.env.RESEARCH_OWNER_ID || "00000000-0000-0000-0000-000000000000";

export function arg(name: string, fallback = ""): string {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

export function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}
