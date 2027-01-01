import type { KnowledgeChunk } from "../retrieval";

/** What is known about a source that did not come from the stored documents. */
export type SourceFacts = {
  kind: "paper" | "web";
  /** Name of the source module that found it. */
  found_by: string;
  doi: string | null;
  url: string | null;
  authors: string[];
  year: number | null;
  journal: string | null;
  study_type: string | null;
  sample_size: number | null;
  /** Journal ranking: 1 (top) to 4, null for no ranking, undefined when it was never looked up. */
  journal_quartile?: number | null;
  is_preprint: boolean | null;
  /** Set by the lookup: true or false when known, null when it could not be checked. */
  retracted?: boolean | null;
};

/** One piece of evidence. Stored documents have no `facts`. */
export type Evidence = KnowledgeChunk & { facts?: SourceFacts };

export type SearchInput = {
  question: string;
  queries: string[];
  collection: string;
  limit: number;
};

export type SearchOutput = { found: Evidence[]; warnings: string[] };

type ModuleBase = {
  /** Unique across all three kinds, so `--without <name>` is never ambiguous. */
  name: string;
  about: string;
  /** Environment variables that must be set before it can run. */
  needs: string[];
};

/** Finds evidence. Results are ranked best first. */
export type SourceModule = ModuleBase & {
  search(input: SearchInput): Promise<SearchOutput>;
};

export type Dropped = { item: Evidence; reason: string };

/** Removes evidence that should not reach the writer. Never sees stored documents. */
export type CheckModule = ModuleBase & {
  check(items: Evidence[]): Promise<{ dropped: Dropped[]; warnings: string[] }>;
};

/** Helps the writer and the critic weigh the evidence. */
export type JudgeModule = ModuleBase & {
  /** One line shown with the source, or null for nothing. */
  label?(item: Evidence): string | null;
  /** Problems in the finished report, handed to the critic. */
  review?(report: string, evidence: Evidence[]): string[];
};
