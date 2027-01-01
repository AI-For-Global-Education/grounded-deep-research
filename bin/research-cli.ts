#!/usr/bin/env node
/**
 * Run a single research report end-to-end and print the result.
 *
 * Usage:
 *   npm run research -- --question "What does the corpus say about X?" \
 *     [--collection my-corpus] [--report-type gap-audit] [--profile tier1] \
 *     [--max-sources 18] [--out report.md] \
 *     [--mode hybrid] [--sources corpus,consensus] [--checks none] \
 *     [--judges labels] [--without web]
 *   npm run research -- --list
 *
 * mode:        internal (stored documents) | web (outside sources) | hybrid (both)
 * --list:      show every module and whether it is ready to use
 * report-type: briefing | evidence-map | implementation-plan | literature-synthesis | gap-audit
 * profile:     standard (fast) | tier1 (reasoning + revise + re-critique)
 */
import { loadEnv, arg, hasFlag, OWNER_ID } from "./_env";
loadEnv();

import fs from "fs";
import { createAndRunResearch } from "../src/research";
import { closePool } from "../src/db";
import { CHECKS, JUDGES, missingKeys, MODE_SOURCES, SOURCES } from "../src/modules";

function listModules() {
  for (const [kind, modules] of Object.entries({ sources: SOURCES, checks: CHECKS, judges: JUDGES })) {
    console.log(`\n${kind}`);
    for (const module of modules) {
      const missing = missingKeys(module);
      console.log(`  ${module.name.padEnd(14)} ${module.about}${missing.length ? ` [needs ${missing.join(", ")}]` : ""}`);
    }
  }
  console.log("\nmodes");
  for (const [mode, sources] of Object.entries(MODE_SOURCES)) console.log(`  ${mode.padEnd(14)} ${sources.join(", ")}`);
}

async function main() {
  if (hasFlag("--list")) return listModules();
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
      mode: arg("--mode"),
      sources: arg("--sources"),
      checks: arg("--checks"),
      judges: arg("--judges"),
      without: arg("--without"),
    }
  );

  const run = detail?.run;
  const report = detail?.report;
  const sources = detail?.sources || [];

  console.log(`\n=== ${report?.title || run?.title || "Report"} ===`);
  console.log(`run id: ${run?.id}`);
  console.log(`status: ${run?.status}   quality: ${run?.quality_score ?? "n/a"}   sources: ${sources.length}`);
  for (const event of detail?.events || []) {
    if (event.title === "Modules selected") console.log(event.detail);
    if (event.title === "Sources chosen") {
      console.log(`found by ${event.detail}`);
      for (const drop of event.metadata.dropped) console.log(`dropped: ${drop.title} (${drop.reason})`);
    }
    if (event.event_type === "warning") console.log(`warning: ${event.detail}`);
  }
  console.log("");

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
