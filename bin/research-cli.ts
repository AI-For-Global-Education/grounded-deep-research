#!/usr/bin/env node
/**
 * Run a single research report end-to-end and print the result.
 *
 * Usage:
 *   npm run research -- --question "What does the corpus say about X?" \
 *     [--collection my-corpus] [--report-type gap-audit] [--profile tier1] \
 *     [--max-sources 18] [--out report.md]
 *
 * report-type: briefing | evidence-map | implementation-plan | literature-synthesis | gap-audit
 * profile:     standard (fast) | tier1 (reasoning + revise + re-critique)
 */
import { loadEnv, arg, OWNER_ID } from "./_env";
loadEnv();

import fs from "fs";
import { createAndRunResearch } from "../src/research";
import { closePool } from "../src/db";

async function main() {
  const question = arg("--question");
  if (!question) throw new Error('Provide --question "..."');

  const detail = await createAndRunResearch(
    { userId: OWNER_ID, email: "cli@localhost" },
    {
      question,
      collection: arg("--collection", "") || null,
      reportType: arg("--report-type", "") || null,
      modelProfile: arg("--profile", "") || null,
      maxSources: arg("--max-sources") ? Number(arg("--max-sources")) : null,
    }
  );

  const run = detail?.run;
  const report = detail?.report;
  const sources = detail?.sources || [];

  console.log(`\n=== ${report?.title || run?.title || "Report"} ===`);
  console.log(`run id: ${run?.id}`);
  console.log(`status: ${run?.status}   quality: ${run?.quality_score ?? "n/a"}   sources: ${sources.length}\n`);

  if (report?.content_md) {
    const outFile = arg("--out");
    if (outFile) {
      fs.writeFileSync(outFile, report.content_md, "utf8");
      console.log(`Report written to ${outFile}`);
    } else {
      console.log(report.content_md);
    }
  } else {
    console.log("(no report produced — see run status/error above)");
  }

  if (run?.quality_issues?.length) {
    console.log("\nQuality issues:");
    for (const issue of run.quality_issues) console.log(`  - ${issue}`);
  }
}

main()
  .catch((err) => {
    console.error("\nResearch run failed:", err?.message || err);
    process.exitCode = 1;
  })
  .finally(() => closePool());
