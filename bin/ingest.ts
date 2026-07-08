#!/usr/bin/env node
/**
 * Ingest a folder of documents into the corpus: chunk each file, embed each
 * chunk, and insert into knowledge_sources + knowledge_chunks. Idempotent by
 * content hash — re-running skips files whose content is unchanged.
 *
 * Usage:
 *   npm run ingest -- --dir ./docs [--collection my-corpus] [--category policy]
 *
 * Supported file types: .md, .markdown, .txt
 */
import { loadEnv, arg } from "./_env";
loadEnv();

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { query, queryOne, closePool } from "../src/db";
import { createEmbedding } from "../src/ai";
import { normalizeKnowledgeCollection } from "../src/retrieval";

const EXTS = new Set([".md", ".markdown", ".txt"]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (EXTS.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

/** Split into ~targetChars chunks on paragraph/heading boundaries. */
function chunkDocument(
  text: string,
  fileLabel: string,
  targetChars = 1400
): Array<{ title: string; body: string }> {
  const blocks = text.split(/\n{2,}/);
  const chunks: Array<{ title: string; body: string }> = [];
  let buf: string[] = [];
  let bufLen = 0;
  let heading = fileLabel;

  const flush = () => {
    const body = buf.join("\n\n").trim();
    if (body) chunks.push({ title: heading.slice(0, 180), body });
    buf = [];
    bufLen = 0;
  };

  for (const raw of blocks) {
    const block = raw.trim();
    if (!block) continue;
    const h = block.match(/^#{1,6}\s+(.+)$/);
    if (h) {
      if (bufLen > 0) flush();
      heading = h[1].trim() || fileLabel;
    }
    buf.push(block);
    bufLen += block.length;
    if (bufLen >= targetChars) flush();
  }
  flush();
  return chunks;
}

function sourceTypeFor(ext: string): string {
  return ext === ".md" || ext === ".markdown" ? "local_markdown" : "other";
}

async function main() {
  const dir = arg("--dir");
  if (!dir) throw new Error("Provide --dir <folder> of documents to ingest");
  const root = path.resolve(dir);
  if (!fs.existsSync(root)) throw new Error(`Directory not found: ${root}`);

  const collection = normalizeKnowledgeCollection(arg("--collection", "default"));
  const category = arg("--category", "").trim() || null;

  const files = walk(root);
  console.log(`Ingesting ${files.length} file(s) into collection "${collection}"`);

  let ingested = 0;
  let skipped = 0;
  let chunkTotal = 0;

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8").trim();
    if (!text) continue;
    const rel = path.relative(root, file);
    const filename = path.basename(file);
    const ext = path.extname(file).toLowerCase();
    const sha = crypto.createHash("sha256").update(`${collection}:${text}`).digest("hex");

    const source = await queryOne<{ id: string }>(
      `INSERT INTO knowledge_sources
         (content_sha256, source_uri, source_type, filename, ext, size_bytes, collection, status, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'ingested', $8::jsonb)
       ON CONFLICT (content_sha256) DO NOTHING
       RETURNING id`,
      [
        sha,
        rel,
        sourceTypeFor(ext),
        filename,
        ext.replace(/^\./, ""),
        Buffer.byteLength(text, "utf8"),
        collection,
        JSON.stringify(category ? { category } : {}),
      ]
    );

    if (!source) {
      skipped++;
      console.log(`  = ${rel} (unchanged, skipped)`);
      continue;
    }

    const chunks = chunkDocument(text, filename.replace(/\.[^.]+$/, ""));
    for (let i = 0; i < chunks.length; i++) {
      const { embedding, model } = await createEmbedding(chunks[i].body);
      await query(
        `INSERT INTO knowledge_chunks
           (source_id, chunk_kind, title, body, ordinal, embedding, embedding_model, metadata)
         VALUES ($1::uuid, 'source_excerpt', $2, $3, $4, $5::double precision[], $6, $7::jsonb)`,
        [
          source.id,
          chunks[i].title,
          chunks[i].body,
          i,
          embedding,
          model,
          JSON.stringify(category ? { category } : {}),
        ]
      );
    }
    ingested++;
    chunkTotal += chunks.length;
    console.log(`  + ${rel} (${chunks.length} chunks)`);
  }

  console.log(
    `\nDone. ${ingested} ingested, ${skipped} skipped, ${chunkTotal} chunks embedded.`
  );
}

main()
  .catch((err) => {
    console.error("Ingest failed:", err?.message || err);
    process.exitCode = 1;
  })
  .finally(() => closePool());
