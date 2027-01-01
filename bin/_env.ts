import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";

/**
 * Minimal .env loader (no dependency). Loads KEY=VALUE lines from the given file
 * into process.env without overriding variables already set in the real
 * environment. Surrounding single/double quotes on values are stripped.
 *
 * On a Mac, KEY=keychain:<item name> reads the value from the login Keychain, so
 * the secret itself never has to be in the file.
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
    if (value.startsWith("keychain:")) {
      const secret = fromKeychain(value.slice("keychain:".length).trim());
      if (secret) process.env[key] = secret;
      else console.error(`${key}: no Keychain item called "${value.slice("keychain:".length).trim()}"`);
      continue;
    }
    process.env[key] = value;
  }
}

function fromKeychain(item: string): string | null {
  try {
    return execFileSync("security", ["find-generic-password", "-s", item, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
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
