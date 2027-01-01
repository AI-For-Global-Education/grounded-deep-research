import { lookUp } from "../lookup";
import type { CheckModule, Dropped } from "../types";

export const retracted: CheckModule = {
  name: "retracted",
  about: "Drops papers that Crossref or OpenAlex marks as retracted",
  needs: [],
  async check(items) {
    const results = await lookUp(items);
    const dropped: Dropped[] = [];
    let unknown = 0;
    for (const [item, result] of results) {
      if (result.status === "found" && result.record.retracted) dropped.push({ item, reason: "retracted" });
      if (result.status === "error") unknown++;
    }
    const warnings = unknown ? [`${unknown} sources could not be checked for retraction.`] : [];
    return { dropped, warnings };
  },
};
