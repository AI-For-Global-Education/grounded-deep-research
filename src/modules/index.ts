import { corpus } from "./sources/corpus";
import { consensus } from "./sources/consensus";
import { web } from "./sources/web";
import { exists } from "./checks/exists";
import { retracted } from "./checks/retracted";
import { labels } from "./judges/labels";
import { weakEvidence } from "./judges/weak-evidence";
import { normalTitle } from "./text";
import type { CheckModule, Dropped, Evidence, JudgeModule, SearchInput, SourceModule } from "./types";

/**
 * Every module. To add one, write a file next to these and list it here; to remove
 * one for good, delete its line. Nothing else in the pipeline names a module.
 * Order matters for sources only: when two find the same paper, the first keeps it.
 */
export const SOURCES: SourceModule[] = [corpus, consensus, web];
export const CHECKS: CheckModule[] = [exists, retracted];
export const JUDGES: JudgeModule[] = [labels, weakEvidence];

export type ResearchMode = "internal" | "web" | "hybrid";

/** A mode is a ready-made choice of sources. */
export const MODE_SOURCES: Record<ResearchMode, string[]> = {
  internal: ["corpus"],
  web: ["consensus", "web"],
  hybrid: ["corpus", "consensus", "web"],
};

export type ModuleChoice = {
  mode?: string | null;
  sources?: string | null;
  checks?: string | null;
  judges?: string | null;
  without?: string | null;
};

export type Selection = {
  mode: ResearchMode;
  sources: SourceModule[];
  checks: CheckModule[];
  judges: JudgeModule[];
  warnings: string[];
};

export class ModuleChoiceError extends Error {}

const names = (modules: Array<{ name: string }>) => modules.map((module) => module.name);

function list(value: string | null | undefined): string[] | null {
  if (!value?.trim()) return null;
  return value.split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
}

function pick<T extends { name: string }>(kind: string, all: T[], wanted: string[]): T[] {
  if (wanted.length === 1 && wanted[0] === "none") return [];
  const unknown = wanted.filter((name) => !names(all).includes(name));
  if (unknown.length) {
    throw new ModuleChoiceError(`Unknown ${kind}: ${unknown.join(", ")}. Choose from: ${names(all).join(", ")}, none.`);
  }
  return all.filter((module) => wanted.includes(module.name));
}

export function missingKeys(module: { needs: string[] }): string[] {
  return module.needs.filter((name) => !process.env[name]?.trim());
}

/**
 * Works out which modules run. A flag wins over an environment variable, and
 * `without` is applied last. A source asked for by name must be ready; one that
 * only came from a mode is skipped with a warning.
 */
export function selectModules(choice: ModuleChoice = {}): Selection {
  const env = process.env;
  const warnings: string[] = [];
  const mode = choice.mode?.trim().toLowerCase() || null;
  if (mode && !(mode in MODE_SOURCES)) {
    throw new ModuleChoiceError(`Unknown mode: ${mode}. Choose from: ${Object.keys(MODE_SOURCES).join(", ")}.`);
  }
  const named = list(choice.sources) || (mode ? null : list(env.RESEARCH_SOURCES));
  const without = list(choice.without) || list(env.RESEARCH_WITHOUT) || [];
  const everyName = names([...SOURCES, ...CHECKS, ...JUDGES]);
  const unknown = without.filter((name) => !everyName.includes(name));
  if (unknown.length) {
    throw new ModuleChoiceError(`Cannot leave out ${unknown.join(", ")}. Choose from: ${everyName.join(", ")}.`);
  }
  const keep = <T extends { name: string }>(modules: T[]) => modules.filter((module) => !without.includes(module.name));

  let sources = keep(pick("source", SOURCES, named || MODE_SOURCES[(mode as ResearchMode) || "internal"]));
  sources = sources.filter((module) => {
    const missing = missingKeys(module);
    if (!missing.length) return true;
    const message = `${module.name} needs ${missing.join(" and ")}`;
    if (named) throw new ModuleChoiceError(`${message}.`);
    warnings.push(`${message}, so it was skipped.`);
    return false;
  });
  if (!sources.length) {
    throw new ModuleChoiceError(["No source is left to search.", ...warnings].join(" "));
  }
  const inside = sources.some((module) => module.name === "corpus");
  return {
    mode: !inside ? "web" : sources.length > 1 ? "hybrid" : "internal",
    sources,
    checks: keep(pick("check", CHECKS, list(choice.checks) || list(env.RESEARCH_CHECKS) || names(CHECKS))),
    judges: keep(pick("judge", JUDGES, list(choice.judges) || list(env.RESEARCH_JUDGES) || names(JUDGES))),
    warnings,
  };
}

/** Takes one from each source in turn, so none can crowd out the others. */
export function shareOut(groups: Evidence[][], limit: number): Evidence[] {
  const out: Evidence[] = [];
  for (let rank = 0; out.length < limit && groups.some((group) => rank < group.length); rank++) {
    for (const group of groups) if (rank < group.length && out.length < limit) out.push(group[rank]);
  }
  return out;
}

function withoutRepeats(groups: Evidence[][]): Evidence[][] {
  const seen = new Set<string>();
  return groups.map((group) =>
    group.filter((item) => {
      if (!item.facts) return true;
      const keys = [item.facts.doi && `doi:${item.facts.doi.toLowerCase()}`, `title:${normalTitle(item.article_title)}`];
      const repeat = keys.some((key) => key && seen.has(key));
      for (const key of keys) if (key) seen.add(key);
      return !repeat;
    })
  );
}

export type Gathered = {
  evidence: Evidence[];
  /** How many of the kept pieces each source supplied. */
  counts: Record<string, number>;
  dropped: Dropped[];
  warnings: string[];
};

/** Searches every chosen source at once, runs the checks, then shares out the places. */
export async function gather(
  selection: Pick<Selection, "sources" | "checks">,
  input: SearchInput
): Promise<Gathered> {
  const warnings: string[] = [];
  let groups = await Promise.all(
    selection.sources.map(async (source) => {
      try {
        const result = await source.search(input);
        warnings.push(...result.warnings);
        return result.found;
      } catch (err: any) {
        warnings.push(`${source.name} failed: ${String(err?.message || err).slice(0, 300)}`);
        return [];
      }
    })
  );
  const dropped: Dropped[] = [];
  for (const check of selection.checks) {
    const outside = groups.flat().filter((item) => item.facts);
    if (!outside.length) break;
    const result = await check.check(outside);
    dropped.push(...result.dropped);
    warnings.push(...result.warnings);
    const gone = new Set(result.dropped.map((drop) => drop.item));
    groups = groups.map((group) => group.filter((item) => !gone.has(item)));
  }
  const evidence = shareOut(withoutRepeats(groups), input.limit);
  const counts: Record<string, number> = {};
  for (const source of selection.sources) counts[source.name] = 0;
  for (const item of evidence) counts[item.facts?.found_by || "corpus"]++;
  return { evidence, counts, dropped, warnings };
}

export function labelFor(judges: JudgeModule[], item: Evidence): string | null {
  const parts = judges.map((judge) => judge.label?.(item)).filter(Boolean);
  return parts.length ? parts.join("; ") : null;
}

export function reviewReport(judges: JudgeModule[], report: string, evidence: Evidence[]): string[] {
  return judges.flatMap((judge) => judge.review?.(report, evidence) || []);
}
