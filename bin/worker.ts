#!/usr/bin/env node
/**
 * Batch worker. Claims and processes queued batch items one at a time using
 * SELECT ... FOR UPDATE SKIP LOCKED, so you can run several workers in parallel
 * against the same queue without double-processing. Also recovers stale locks
 * from crashed workers.
 *
 * Usage:
 *   npm run worker -- [--batch-id <id>] [--max-items 100] [--delay-ms 0]
 *
 * Run it on a loop / cron / container to drain the queue continuously.
 */
import { loadEnv, arg } from "./_env";
loadEnv();

import { processNextResearchBatchItem } from "../src/research-batches";
import { closePool } from "../src/db";

function intArg(name: string, fallback: number, min: number, max: number): number {
  const n = Number(arg(name, ""));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

async function main() {
  const batchId = arg("--batch-id", "");
  const maxItems = intArg("--max-items", 1, 1, 1000);
  const delayMs = intArg("--delay-ms", 0, 0, 600000);

  console.log(
    JSON.stringify({
      event: "worker-start",
      batchId: batchId || null,
      maxItems,
      delayMs,
      startedAt: new Date().toISOString(),
    })
  );

  let processed = 0;
  for (let i = 0; i < maxItems; i++) {
    const result = await processNextResearchBatchItem(batchId ? { batchId } : {});
    console.log(JSON.stringify({ event: "worker-result", ...result }));
    if (!result.processed) break;
    processed += 1;
    if (delayMs > 0 && i < maxItems - 1) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  console.log(
    JSON.stringify({
      event: "worker-complete",
      batchId: batchId || null,
      processed,
      completedAt: new Date().toISOString(),
    })
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closePool());
