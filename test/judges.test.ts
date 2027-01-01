import test from "node:test";
import assert from "node:assert/strict";
import { labelFor, reviewReport } from "../src/modules";
import { labels } from "../src/modules/judges/labels";
import { citedIn, weakEvidence, weakness } from "../src/modules/judges/weak-evidence";
import { __researchTestInternals } from "../src/research";
import { paper, stored } from "./helpers";

test("labels describe outside sources and leave stored documents alone", () => {
  const study = paper("A", { study_type: "interview study", sample_size: 18, journal_quartile: null });
  assert.equal(labelFor([labels], study), "interview study; sample size 18; journal has no ranking");
  const { buildResearchSourceBlocks } = __researchTestInternals;
  assert.match(buildResearchSourceBlocks([study], [labels]), /\nEvidence: interview study/);
  assert.doesNotMatch(buildResearchSourceBlocks([study], []), /Evidence:/);
  assert.doesNotMatch(buildResearchSourceBlocks([stored("Mine")], [labels]), /Evidence:/);
});

test("small, unranked and preprint studies are weak on their own; reviews and unknowns are not", () => {
  assert.match(weakness(paper("A", { sample_size: 18 }))!, /sample of 18/);
  assert.match(weakness(paper("A", { journal_quartile: null }))!, /no ranking/);
  assert.match(weakness(paper("A", { is_preprint: true }))!, /preprint/);
  assert.equal(weakness(paper("A", { sample_size: 18, study_type: "systematic review" })), null);
  assert.equal(weakness(paper("A", { journal_quartile: undefined })), null);
  assert.equal(weakness(paper("A", { sample_size: 100 })), null);
  assert.equal(weakness(stored("Mine")), null);
  const page = { kind: "web" as const, journal_quartile: undefined, is_preprint: null };
  assert.equal(weakness(paper("A", page)), null);
  assert.match(weakness(paper("A", { ...page, is_preprint: true }))!, /preprint/);
  assert.equal(labelFor([labels], paper("A", page)), "web page or report; peer review not known");
  assert.equal(labelFor([labels], paper("A", { ...page, is_preprint: true })), "preprint, not peer reviewed");
});

test("citation forms are all read", () => {
  assert.deepEqual(citedIn("a [S1] b [S2, S4] c [S6-S8]"), [1, 2, 4, 6, 7, 8]);
  assert.deepEqual(citedIn("no citation [1] here"), []);
});

test("only claims resting on one weak source are flagged", () => {
  const evidence = [paper("Weak", { sample_size: 12 }), paper("Strong", { sample_size: 900 })];
  const report = [
    "# Findings [S1]",
    "Students plan less. [S1] Staff disagree [S2].",
    "Both agree on this [S1][S2].",
    "- Planning helps [S1].",
    "## Sources Used",
    "- [S1] Weak",
  ].join("\n");
  const flags = reviewReport([weakEvidence], report, evidence);
  assert.equal(flags.length, 2, flags.join("\n"));
  assert.match(flags[0], /"Students plan less. \[S1\]" rests only on S1, which has a sample of 12/);
  assert.match(flags[1], /Planning helps/);
  assert.deepEqual(reviewReport([labels], report, evidence), []);
  const { flagSection } = __researchTestInternals;
  assert.equal(flagSection([]), "");
  assert.match(flagSection(flags), /Students plan less/);
});
