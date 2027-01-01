import type { Evidence, JudgeModule } from "../types";

const REVIEW = /review|meta-analysis/;

function smallStudy(): number {
  return Number(process.env.RESEARCH_SMALL_STUDY) || 100;
}

/** Why one source is thin support on its own, or null if it is not. */
export function weakness(item: Evidence): string | null {
  const facts = item.facts;
  if (!facts) return null;
  const reasons: string[] = [];
  if (facts.is_preprint) reasons.push("preprint status, so no peer review yet");
  if (facts.sample_size && facts.sample_size < smallStudy() && !REVIEW.test(facts.study_type || "")) {
    reasons.push(`a sample of ${facts.sample_size}`);
  }
  // null means looked up and unranked; undefined means nobody looked.
  if (facts.journal_quartile === null) reasons.push("a journal with no ranking");
  return reasons.length ? reasons.join(" and ") : null;
}

/** Source numbers in "[S1]", "[S1, S4]" or "[S2-S4]". */
export function citedIn(text: string): number[] {
  const found = new Set<number>();
  for (const [, inside] of text.matchAll(/\[(S\d+(?:\s*[,;–-]\s*S?\d+)*)\]/g)) {
    for (const part of inside.split(/[,;]/)) {
      const [from, to] = part.split(/[–-]/).map((value) => Number(value.replace(/\D/g, "")));
      for (let n = from; n <= (to || from) && n - from < 50; n++) found.add(n);
    }
  }
  return [...found];
}

function sentences(report: string): string[] {
  const body = report.split(/^#+\s*(?:sources used|references)\b.*$/im)[0];
  return body
    .split("\n")
    .filter((line) => line.trim() && !/^\s*#/.test(line))
    // A citation may come after the full stop, and still belongs to that sentence.
    .flatMap((line) => line.split(/(?<=[.!?](?:\s*\[S[^\]]*\])*)\s+(?!\[S\d)/))
    .map((sentence) => sentence.trim());
}

export const weakEvidence: JudgeModule = {
  name: "weak-evidence",
  about: "Flags claims that rest on one small, unranked or preprint study",
  needs: [],
  review(report, evidence) {
    const flags: string[] = [];
    for (const sentence of sentences(report)) {
      const cited = citedIn(sentence);
      if (cited.length !== 1) continue;
      const item = evidence[cited[0] - 1];
      const why = item && weakness(item);
      if (why) flags.push(`"${sentence.slice(0, 220)}" rests only on S${cited[0]}, which has ${why}`);
    }
    return flags;
  },
};
