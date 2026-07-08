#!/usr/bin/env node
/**
 * Create and inspect research batches.
 *
 * Create a batch from a manifest (JSONL, one item per line — see
 * examples/manifest.example.jsonl):
 *   npm run batch -- create --manifest ./examples/manifest.example.jsonl \
 *     --type gap-audit [--collection my-corpus] [--profile tier1] [--max-sources 18] \
 *     [--sectioned --section-target 4]
 *
 * Check status:
 *   npm run batch -- status --id <batchId>
 *
 * After creating a batch, run the worker to process its queued items:
 *   npm run worker -- --batch-id <batchId> --max-items 100
 */
import { loadEnv, arg, hasFlag, OWNER_ID } from "./_env";
loadEnv();

import fs from "fs";
import { createResearchBatch, getResearchBatchDetail } from "../src/research-batches";
import { closePool } from "../src/db";

const USER = { userId: OWNER_ID, email: "cli@localhost" };

async function create() {
  const manifestPath = arg("--manifest");
  if (!manifestPath) throw new Error("Provide --manifest <path> (JSON or JSONL)");
  const manifestText = fs.readFileSync(manifestPath, "utf8");

  const detail = await createResearchBatch(USER, {
    title: arg("--title", "") || undefined,
    batchType: arg("--type", "gap-audit"),
    collection: arg("--collection", "") || undefined,
    sourceKind: "manual-upload",
    manifestText,
    modelProfile: arg("--profile", "") || undefined,
    maxSources: arg("--max-sources") ? Number(arg("--max-sources")) : undefined,
    sectionedChapters: hasFlag("--sectioned"),
    sectionTargetCount: arg("--section-target") ? Number(arg("--section-target")) : undefined,
    autoAssemble: hasFlag("--sectioned"),
  });

  const batch = detail?.batch;
  console.log(`Created batch ${batch?.id}`);
  console.log(`  type:  ${batch?.batch_type}`);
  console.log(`  items: ${batch?.item_count}`);
  console.log(`  status:${batch?.status}`);
  console.log(`\nProcess it with:\n  npm run worker -- --batch-id ${batch?.id} --max-items ${batch?.item_count}`);
}

async function status() {
  const id = arg("--id");
  if (!id) throw new Error("Provide --id <batchId>");
  const detail = await getResearchBatchDetail(OWNER_ID, id);
  if (!detail) {
    console.log("Batch not found (check the id and RESEARCH_OWNER_ID).");
    return;
  }
  const { batch, items } = detail;
  console.log(`Batch ${batch.id} — ${batch.title}`);
  console.log(`status: ${batch.status}   ${batch.completed_count}/${batch.item_count} done   failed: ${batch.failed_count}`);
  if (batch.output_artifact_uri) console.log(`output: ${batch.output_artifact_uri}`);
  if (batch.error) console.log(`error:  ${batch.error}`);
  console.log("");
  for (const item of items) {
    console.log(
      `  #${String(item.ordinal).padStart(3, "0")} [${item.status}] ${item.title}` +
        (item.error ? `  -- ${item.error.slice(0, 120)}` : "")
    );
  }
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === "create") return create();
  if (cmd === "status") return status();
  console.log("Usage: npm run batch -- <create|status> [options]  (see file header)");
}

main()
  .catch((err) => {
    console.error("Batch command failed:", err?.message || err);
    process.exitCode = 1;
  })
  .finally(() => closePool());
