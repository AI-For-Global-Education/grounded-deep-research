import type { JudgeModule } from "../types";

export const labels: JudgeModule = {
  name: "labels",
  about: "Shows the writer and critic each paper's study type, size and journal ranking",
  needs: [],
  label(item) {
    const facts = item.facts;
    if (!facts) return null;
    if (facts.kind === "web" && !facts.is_preprint) return "web page or report; peer review not known";
    const parts: string[] = [];
    if (facts.is_preprint) parts.push("preprint, not peer reviewed");
    if (facts.study_type && facts.study_type !== "other") parts.push(facts.study_type);
    if (facts.sample_size) parts.push(`sample size ${facts.sample_size}`);
    if (facts.journal_quartile) parts.push(`journal in quartile ${facts.journal_quartile} of 4`);
    if (facts.journal_quartile === null) parts.push("journal has no ranking");
    return parts.length ? parts.join("; ") : "paper; study details not known";
  },
};
