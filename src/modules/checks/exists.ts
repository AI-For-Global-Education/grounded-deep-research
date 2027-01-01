import { lookUp } from "../lookup";
import { titleOverlap } from "../text";
import type { CheckModule, Dropped } from "../types";

/** A web page is not dropped here: its text was quoted from a page that was opened. */
export const exists: CheckModule = {
  name: "exists",
  about: "Drops papers that Crossref and OpenAlex cannot find",
  needs: [],
  async check(items) {
    const papers = items.filter((item) => item.facts?.kind === "paper");
    const results = await lookUp(papers);
    const dropped: Dropped[] = [];
    for (const item of papers) {
      const result = results.get(item)!;
      if (result.status === "missing") {
        dropped.push({ item, reason: "not found in Crossref or OpenAlex" });
      } else if (result.status === "error") {
        dropped.push({ item, reason: `could not be checked (${result.message})` });
      } else if (result.record.title && titleOverlap(result.record.title, item.article_title || "") < 0.6) {
        dropped.push({ item, reason: `its DOI belongs to "${result.record.title.slice(0, 100)}"` });
      }
    }
    return { dropped, warnings: [] };
  },
};
