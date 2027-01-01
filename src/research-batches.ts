import { query, queryOne, transaction } from "./db";
import type { AuthUser } from "./types";
import { normalizeKnowledgeCollection, DEFAULT_KNOWLEDGE_COLLECTION } from "./retrieval";
import { BATCH_WORKER_EMAIL } from "./config";
import { assembleChapterAuditMarkdown } from "./research-assembly";
import { createAndRunResearch } from "./research";
import { enrichResearchAccess, type ResearchAccessResult } from "./research-access";
import { readResearchArtifact, writeResearchArtifact } from "./research-artifacts";
import { splitMarkdownIntoAuditSections } from "./research-sectioning";

export type ResearchBatchType = "research-rerun" | "gap-audit" | "research-access";
export type ResearchBatchStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export type ResearchBatch = {
  id: string;
  created_by: string | null;
  title: string;
  batch_type: ResearchBatchType;
  collection: string;
  source_kind: string;
  status: ResearchBatchStatus;
  item_count: number;
  completed_count: number;
  failed_count: number;
  input_artifact_uri: string | null;
  output_artifact_uri: string | null;
  metadata: any;
  error: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
};

export type ResearchBatchItem = {
  id: string;
  batch_id: string;
  ordinal: number;
  item_type: string;
  title: string;
  status: ResearchBatchStatus;
  input: any;
  input_artifact_uri: string | null;
  output: any;
  output_artifact_uri: string | null;
  research_run_id: string | null;
  error: string | null;
  attempt_count: number;
  locked_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
};

type BatchItemInput = {
  title?: unknown;
  question?: unknown;
  reportText?: unknown;
  inputArtifactUri?: unknown;
  queries?: unknown;
  classification?: unknown;
  metadata?: unknown;
  researchRunId?: unknown;
};

type CreateResearchBatchInput = {
  title?: unknown;
  batchType?: unknown;
  collection?: unknown;
  sourceKind?: unknown;
  items?: unknown;
  sourceRunIds?: unknown;
  manifestText?: unknown;
  manifestArtifactUri?: unknown;
  modelProfile?: unknown;
  maxSources?: unknown;
  sectionedChapters?: unknown;
  sectionTargetCount?: unknown;
  autoAssemble?: unknown;
};

type BatchArtifactKind = "input" | "output";

type ClaimedItem = ResearchBatchItem & {
  batch_title: string;
  batch_type: ResearchBatchType;
  batch_collection: string;
  batch_created_by: string;
  batch_metadata: any;
};

type NormalizedIncomingBatchItem = {
  ordinal: number;
  itemType: "research-question" | "research-report" | "research-access-lookup";
  title: string;
  input: Record<string, any>;
  inputArtifactUri: string | null;
};

type ArtifactIo = {
  read: (uri: string) => Promise<string>;
  write: (
    name: string,
    content: string | Buffer,
    contentType?: string
  ) => Promise<string>;
};

type SectionAssemblyGroup = {
  chapterKey: string;
  items: ResearchBatchItem[];
};

const BATCH_TYPES = new Set<ResearchBatchType>(["research-rerun", "gap-audit", "research-access"]);
const SOURCE_KINDS = new Set(["manual-upload", "research-runs", "blob-manifest", "local-import", "api"]);
const MAX_ITEMS_PER_BATCH = 250;

function cleanString(value: unknown, fallback = ""): string {
  const clean = String(value || "").replace(/\s+/g, " ").trim();
  return clean || fallback;
}

function normalizeBatchType(value: unknown): ResearchBatchType {
  const clean = String(value || "").trim();
  return BATCH_TYPES.has(clean as ResearchBatchType) ? (clean as ResearchBatchType) : "research-access";
}

function normalizeSourceKind(value: unknown): string {
  const clean = String(value || "manual-upload").trim();
  return SOURCE_KINDS.has(clean) ? clean : "manual-upload";
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  return clampNumber(process.env[name], fallback, min, max);
}

function boolInput(value: unknown, fallback = false): boolean {
  if (typeof value === "boolean") return value;
  const clean = String(value || "").trim().toLowerCase();
  if (!clean) return fallback;
  return ["1", "true", "yes", "on"].includes(clean);
}

function clipped(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, max - 80).trimEnd() + "\n\n[truncated for research batch input]";
}

function titleFromText(value: string, fallback: string): string {
  const heading = value.match(/^#\s+(.+)$/m)?.[1];
  return cleanString(heading || value.split(/\r?\n/).find(Boolean), fallback).slice(0, 180);
}

function claimSurfaceExcerpt(value: string, max = 8500): string {
  const text = value.trim();
  if (text.length <= max) return text;
  const headLength = Math.floor(max * 0.6);
  const tailLength = max - headLength;
  return `${text.slice(0, headLength).trimEnd()}

[middle of supplied report/document omitted from direct prompt; full text remains stored as the batch input artifact and should also be retrieved from the corpus where applicable]

${text.slice(-tailLength).trimStart()}`;
}

function meaningfulQueriesFromReport(reportText: string): string[] {
  const queries: string[] = [];
  const sections = [
    "Suggested query families:",
    "Minimum search targets:",
    "Recommended replacement:",
    "Recommended replacement for the flagged bullet:",
    "Claim under audit:",
    "Flagged claim:",
    "Reconstructed local claim:",
    "Reconstructed claim:",
  ];

  for (const heading of sections) {
    const idx = reportText.indexOf(heading);
    if (idx < 0) continue;
    const tail = reportText.slice(idx + heading.length).split(/\r?\n/).slice(0, 12);
    for (const line of tail) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^#{1,3}\s+/.test(trimmed)) break;
      const clean = trimmed.replace(/^[-*]\s+/, "").replace(/^>\s?/, "").trim();
      if (clean.length >= 12 && !/^[-_=]{3,}$/.test(clean)) queries.push(clean);
    }
  }

  const citations = reportText.match(
    /[A-Z][A-Za-z'&.-]+(?:,\s*[A-Z][A-Za-z'&.-]+)*(?:\s+et al\.)?\s*\(\d{4}\)/g
  );
  if (citations) queries.push(...citations);

  const dois = reportText.match(/\b10\.\d{4,9}\/[^\s<>"')]+/g);
  if (dois) queries.push(...dois);

  const seen = new Set<string>();
  return queries
    .map((query) => query.replace(/^["'`]+|["'`]+$/g, "").replace(/\s+/g, " ").trim().slice(0, 240))
    .filter((query) => query.length >= 12 && !/^https?:\/\//i.test(query))
    .filter((query) => {
      const key = query.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 10);
}

function questionFromReportItem(item: ClaimedItem, reportText: string): string {
  const explicit = cleanString(item.input?.question, "");

  const inputQueries = Array.isArray(item.input?.queries)
    ? (item.input.queries as unknown[]).map(String).map((q: string) => q.trim()).filter(Boolean)
    : [];
  const queries = (inputQueries.length ? inputQueries : meaningfulQueriesFromReport(reportText)).slice(0, 8);
  const classification = cleanString(item.input?.classification, "");
  if (!reportText && queries.length) {
    return clipped(queries.join("\n"), 12000);
  }
  if (!reportText) return "";

  const instruction =
    explicit.length >= 12
      ? explicit
      : item.batch_type === "gap-audit"
      ? "Audit the following research gap report. Find stronger evidence, candidate sources, and unresolved citation or extraction risks."
      : "Rerun and refresh the research represented by the following produced report. Prioritise updated evidence and unresolved source gaps.";
  const queryBlock = queries.length ? `\nPriority queries:\n${queries.map((q) => `- ${q}`).join("\n")}\n` : "";
  const classificationBlock = classification ? `\nClassification: ${classification}\n` : "";
  return clipped(
    `${instruction}\n\nTitle: ${item.title}${classificationBlock}${queryBlock}\nSupplied report/document claim surface:\n${claimSurfaceExcerpt(reportText)}`,
    12000
  );
}

async function normalizeIncomingItems(
  batchId: string,
  batchType: ResearchBatchType,
  rawItems: BatchItemInput[]
): Promise<NormalizedIncomingBatchItem[]> {
  const items = rawItems.slice(0, MAX_ITEMS_PER_BATCH);
  const out: NormalizedIncomingBatchItem[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {};
    const reportText = typeof item.reportText === "string" ? item.reportText.trim() : "";
    const artifactUri = typeof item.inputArtifactUri === "string" ? item.inputArtifactUri.trim() : "";
    const question = typeof item.question === "string" ? item.question.trim() : "";
    const explicitQueries = Array.isArray(item.queries)
      ? item.queries.map(String).map((q) => q.trim()).filter(Boolean).slice(0, 10)
      : [];
    const title = cleanString(
      item.title,
      reportText ? titleFromText(reportText, `Batch item ${i + 1}`) : question || `Batch item ${i + 1}`
    ).slice(0, 180);

    let inputArtifactUri: string | null = null;
    if (reportText) {
      inputArtifactUri = await writeResearchArtifact(
        `batches/${batchId}/inputs/${String(i + 1).padStart(4, "0")}.md`,
        reportText
      );
    } else if (artifactUri) {
      inputArtifactUri = artifactUri;
    }

    out.push({
      ordinal: i + 1,
      itemType: batchType === "research-access" ? "research-report" : "research-question",
      title,
      input: {
        question: question || null,
        queries: explicitQueries.length ? explicitQueries : null,
        classification: cleanString(item.classification, "") || null,
        metadata: item.metadata && typeof item.metadata === "object" ? item.metadata : {},
        researchRunId: cleanString(item.researchRunId, "") || null,
      },
      inputArtifactUri,
    });
  }

  return out;
}

export function parseManifestItems(raw: string): BatchItemInput[] {
  const text = raw.trim();
  if (!text) return [];
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      const items = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).items)
        ? (parsed as Record<string, unknown>).items
        : parsed && typeof parsed === "object"
        ? [parsed]
        : null;
      if (!items) throw new ResearchBatchInputError("Manifest JSON must be an array or an object with an items array");
      return items as BatchItemInput[];
    } catch (err) {
      if (!text.includes("\n")) throw err;
    }
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      try {
        return JSON.parse(line) as BatchItemInput;
      } catch {
        throw new ResearchBatchInputError(`Manifest JSONL line ${index + 1} is not valid JSON`);
      }
    });
}

async function itemsFromManifest(
  batchId: string,
  batchType: ResearchBatchType,
  input: CreateResearchBatchInput
) {
  const manifestText =
    typeof input.manifestText === "string" && input.manifestText.trim()
      ? input.manifestText
      : typeof input.manifestArtifactUri === "string" && input.manifestArtifactUri.trim()
      ? await readResearchArtifact(input.manifestArtifactUri.trim())
      : "";
  if (!manifestText) return [];
  return normalizeIncomingItems(batchId, batchType, parseManifestItems(manifestText));
}

async function itemsFromResearchRuns(
  userId: string,
  batchId: string,
  sourceRunIds: unknown
): Promise<NormalizedIncomingBatchItem[]> {
  if (!Array.isArray(sourceRunIds) || !sourceRunIds.length) return [];
  const ids = sourceRunIds.map(String).filter(Boolean).slice(0, MAX_ITEMS_PER_BATCH);
  const rows = await query<{
    run_id: string;
    title: string;
    question: string;
    content_md: string;
  }>(
    `SELECT r.id AS run_id, rep.title, r.question, rep.content_md
       FROM knowledge_research_runs r
       JOIN knowledge_research_reports rep ON rep.run_id = r.id
      WHERE r.created_by = $1::uuid
        AND r.id = ANY($2::uuid[])
      ORDER BY r.created_at DESC`,
    [userId, ids]
  );

  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const uri = await writeResearchArtifact(
      `batches/${batchId}/inputs/${String(i + 1).padStart(4, "0")}-${row.run_id}.md`,
      row.content_md
    );
    out.push({
      ordinal: i + 1,
      itemType: "research-report" as const,
      title: row.title || row.question || `Research run ${i + 1}`,
      input: {
        question: row.question,
        queries: null,
        classification: null,
        metadata: {},
        researchRunId: row.run_id,
      },
      inputArtifactUri: uri,
    });
  }
  return out;
}

async function expandSectionedChapterItems(
  batchId: string,
  items: NormalizedIncomingBatchItem[],
  targetCount: number,
  artifactIo: ArtifactIo = {
    read: readResearchArtifact,
    write: writeResearchArtifact,
  }
): Promise<NormalizedIncomingBatchItem[]> {
  const expanded: NormalizedIncomingBatchItem[] = [];

  for (const item of items) {
    const fullText = item.inputArtifactUri ? await artifactIo.read(item.inputArtifactUri) : "";
    if (!fullText.trim()) {
      expanded.push({ ...item, ordinal: expanded.length + 1 });
      continue;
    }

    const chapterKey = String(item.ordinal).padStart(3, "0");
    const originalArtifactUri = await artifactIo.write(
      `batches/${batchId}/chapters/${chapterKey}/original.md`,
      fullText
    );
    const sections = splitMarkdownIntoAuditSections({
      title: item.title,
      markdown: fullText,
      targetCount,
    });

    for (const section of sections) {
      const sectionArtifactUri = await artifactIo.write(
        `batches/${batchId}/chapters/${chapterKey}/sections/${section.sectionId}.md`,
        section.markdown
      );
      expanded.push({
        ...item,
        ordinal: expanded.length + 1,
        title: section.title,
        inputArtifactUri: sectionArtifactUri,
        input: {
          ...item.input,
          question: `Run a deep evidence, citation, and gap audit for ${section.title}. Treat this as section ${section.sectionOrdinal} of ${section.sectionCount} from ${item.title}.`,
          metadata: {
            ...(item.input.metadata || {}),
            sectionedChapter: true,
            chapterKey,
            originalTitle: item.title,
            originalArtifactUri,
            sectionId: section.sectionId,
            sectionOrdinal: section.sectionOrdinal,
            sectionCount: section.sectionCount,
            sectionHeading: section.heading,
          },
        },
      });
    }
  }

  return expanded;
}

function sectionAssemblyGroupsForItems(items: ResearchBatchItem[]): SectionAssemblyGroup[] {
  const groups = new Map<string, ResearchBatchItem[]>();
  for (const item of items) {
    const metadata = item.input?.metadata || {};
    if (!metadata.sectionedChapter) continue;
    const chapterKey = String(metadata.chapterKey || "chapter");
    groups.set(chapterKey, [...(groups.get(chapterKey) || []), item]);
  }
  return Array.from(groups.entries())
    .map(([chapterKey, groupItems]) => ({
      chapterKey,
      items: groupItems.sort((a, b) => {
        const aOrdinal = Number(a.input?.metadata?.sectionOrdinal || a.ordinal || 0);
        const bOrdinal = Number(b.input?.metadata?.sectionOrdinal || b.ordinal || 0);
        return aOrdinal - bOrdinal;
      }),
    }))
    .sort((a, b) => a.chapterKey.localeCompare(b.chapterKey));
}

async function refreshBatchCounts(batchId: string): Promise<void> {
  await query(
    `WITH counts AS (
       SELECT count(*)::int AS total,
              count(*) FILTER (WHERE status = 'succeeded')::int AS completed,
              count(*) FILTER (WHERE status = 'failed')::int AS failed,
              count(*) FILTER (WHERE status = 'running')::int AS running,
              count(*) FILTER (WHERE status IN ('queued', 'running'))::int AS active
         FROM research_batch_items
        WHERE batch_id = $1::uuid
     )
     UPDATE research_batches b
        SET item_count = counts.total,
            completed_count = counts.completed,
            failed_count = counts.failed,
            status = CASE
              WHEN b.status = 'cancelled' THEN b.status
              WHEN counts.total = 0 THEN 'failed'
              WHEN counts.running > 0 THEN 'running'
              WHEN counts.active > 0 AND (counts.completed > 0 OR counts.failed > 0) THEN 'running'
              WHEN counts.active > 0 THEN 'queued'
              WHEN counts.failed > 0 THEN 'failed'
              ELSE 'succeeded'
            END,
            completed_at = CASE
              WHEN counts.active = 0 AND b.completed_at IS NULL THEN now()
              ELSE b.completed_at
            END
       FROM counts
      WHERE b.id = $1::uuid`,
    [batchId]
  );
}

export async function createResearchBatch(user: AuthUser, input: CreateResearchBatchInput) {
  const batchType = normalizeBatchType(input.batchType);
  const collection = normalizeKnowledgeCollection(input.collection as string || DEFAULT_KNOWLEDGE_COLLECTION);
  const sourceKind = normalizeSourceKind(input.sourceKind);
  const title = cleanString(input.title, `Research ${batchType} batch`).slice(0, 180);
  const maxSources = clampNumber(input.maxSources, 12, 6, 30);
  const modelProfile = cleanString(input.modelProfile, "");
  const manifestArtifactUri = cleanString(input.manifestArtifactUri, "");
  const sectionedChapters = boolInput(input.sectionedChapters, false);
  const sectionTargetCount = clampNumber(input.sectionTargetCount, 4, 2, 6);
  const autoAssemble = boolInput(input.autoAssemble, sectionedChapters);

  const batch = await queryOne<ResearchBatch>(
    `INSERT INTO research_batches (
       created_by, title, batch_type, collection, source_kind, status, started_at, input_artifact_uri, metadata
     )
     VALUES ($1::uuid, $2, $3, $4, $5, 'queued', NULL, $6, $7::jsonb)
     RETURNING *`,
    [
      user.userId,
      title,
      batchType,
      collection,
      sourceKind,
      manifestArtifactUri || null,
      JSON.stringify({
        maxSources,
        modelProfile: modelProfile || null,
        sectionedChapters,
        sectionTargetCount,
        autoAssemble,
      }),
    ]
  );
  if (!batch) throw new Error("Failed to create research batch");

  try {
    const rawItems = Array.isArray(input.items) ? (input.items as BatchItemInput[]) : [];
    const incoming = await normalizeIncomingItems(batch.id, batchType, rawItems);
    const fromManifest = await itemsFromManifest(batch.id, batchType, input);
    const fromRuns = await itemsFromResearchRuns(user.userId, batch.id, input.sourceRunIds);
    const baseItems = [...incoming, ...fromManifest, ...fromRuns].slice(0, MAX_ITEMS_PER_BATCH);
    const items = sectionedChapters
      ? (await expandSectionedChapterItems(batch.id, baseItems, sectionTargetCount)).slice(
          0,
          MAX_ITEMS_PER_BATCH
        )
      : baseItems;
    if (!items.length) {
      throw new Error("Batch requires at least one item or source research run");
    }

    for (let i = 0; i < items.length; i++) {
      const item = { ...items[i], ordinal: i + 1 };
      await query(
        `INSERT INTO research_batch_items (
           batch_id, ordinal, item_type, title, input, input_artifact_uri
         )
         VALUES ($1::uuid, $2, $3, $4, $5::jsonb, $6)`,
        [
          batch.id,
          item.ordinal,
          item.itemType,
          item.title,
          JSON.stringify(item.input),
          item.inputArtifactUri,
        ]
      );
    }
  } catch (err: any) {
    const message = String(err?.message || err).slice(0, 1500);
    await query(
      "UPDATE research_batches SET status = 'failed', error = $2, completed_at = now() WHERE id = $1::uuid",
      [batch.id, message]
    );
    throw err;
  }
  await refreshBatchCounts(batch.id);
  return getResearchBatchDetail(user.userId, batch.id);
}

export async function listResearchBatches(userId: string): Promise<ResearchBatch[]> {
  return query<ResearchBatch>(
    `SELECT * FROM research_batches
      WHERE created_by = $1::uuid
      ORDER BY created_at DESC
      LIMIT 50`,
    [userId]
  );
}

export async function getResearchBatchDetail(userId: string, batchId: string) {
  const batch = await queryOne<ResearchBatch>(
    `SELECT * FROM research_batches WHERE id = $1::uuid AND created_by = $2::uuid`,
    [batchId, userId]
  );
  if (!batch) return null;
  const items = await query<ResearchBatchItem>(
    `SELECT * FROM research_batch_items WHERE batch_id = $1::uuid ORDER BY ordinal`,
    [batchId]
  );
  return { batch, items };
}

export async function retryFailedResearchBatch(userId: string, batchId: string) {
  const batch = await queryOne<ResearchBatch>(
    "SELECT * FROM research_batches WHERE id = $1::uuid AND created_by = $2::uuid",
    [batchId, userId]
  );
  if (!batch) return null;
  await query(
    `UPDATE research_batch_items
        SET status = 'queued',
            error = NULL,
            locked_at = NULL,
            started_at = NULL,
            completed_at = NULL
      WHERE batch_id = $1::uuid
        AND status = 'failed'`,
    [batchId]
  );
  await query(
    `UPDATE research_batches
        SET status = 'queued',
            error = NULL,
            completed_at = NULL
      WHERE id = $1::uuid`,
    [batchId]
  );
  await refreshBatchCounts(batchId);
  return getResearchBatchDetail(userId, batchId);
}

async function recoverStaleRunningItems(): Promise<void> {
  const staleMinutes = envInt("RESEARCH_BATCH_STALE_LOCK_MINUTES", 45, 5, 240);
  const maxAttempts = envInt("RESEARCH_BATCH_MAX_ATTEMPTS", 3, 1, 8);
  const rows = await query<{ batch_id: string }>(
    `WITH stale AS (
       UPDATE research_batch_items
          SET status = CASE
                WHEN attempt_count >= $2 THEN 'failed'
                ELSE 'queued'
              END,
              error = CASE
                WHEN attempt_count >= $2
                  THEN 'Research batch item exceeded retry limit after a stale cloud worker lock'
                ELSE NULL
              END,
              locked_at = NULL,
              completed_at = CASE WHEN attempt_count >= $2 THEN now() ELSE NULL END
        WHERE status = 'running'
          AND locked_at IS NOT NULL
          AND locked_at < now() - make_interval(mins => $1::int)
        RETURNING batch_id
     )
     SELECT DISTINCT batch_id::text FROM stale`,
    [staleMinutes, maxAttempts]
  );
  for (const row of rows) {
    await refreshBatchCounts(row.batch_id);
  }
}

async function claimNextItem(batchId?: string): Promise<ClaimedItem | null> {
  return transaction(async (client) => {
    const params: unknown[] = [];
    const batchFilter = batchId ? "AND b.id = $1::uuid" : "";
    if (batchId) params.push(batchId);
    const result = await client.query<ClaimedItem>(
      `SELECT i.*,
              b.title AS batch_title,
              b.batch_type,
              b.collection AS batch_collection,
              b.created_by AS batch_created_by,
              b.metadata AS batch_metadata
         FROM research_batch_items i
         JOIN research_batches b ON b.id = i.batch_id
        WHERE i.status = 'queued'
          AND b.status IN ('queued', 'running')
          ${batchFilter}
        ORDER BY b.created_at ASC, i.ordinal ASC
        FOR UPDATE OF i SKIP LOCKED
        LIMIT 1`,
      params
    );
    const item = result.rows[0];
    if (!item) return null;
    await client.query(
      `UPDATE research_batches
          SET status = 'running',
              started_at = COALESCE(started_at, now())
        WHERE id = $1::uuid`,
      [item.batch_id]
    );
    await client.query(
      `UPDATE research_batch_items
          SET status = 'running',
              started_at = COALESCE(started_at, now()),
              locked_at = now(),
              attempt_count = attempt_count + 1
        WHERE id = $1::uuid`,
      [item.id]
    );
    return item;
  });
}

async function reportTextFor(item: ResearchBatchItem): Promise<string> {
  if (item.input_artifact_uri) return readResearchArtifact(item.input_artifact_uri);
  return typeof item.input?.reportText === "string" ? item.input.reportText : "";
}

async function processResearchAccessItem(item: ClaimedItem) {
  const reportText = await reportTextFor(item);
  const inputQueries = Array.isArray(item.input?.queries)
    ? item.input.queries.map(String).filter(Boolean)
    : [];
  const queries = (inputQueries.length ? inputQueries : meaningfulQueriesFromReport(reportText)).slice(0, 10);
  if (!queries.length) {
    throw new Error("No lookup queries could be extracted from this report");
  }

  const results: ResearchAccessResult[] = [];
  for (const q of queries) {
    const doi = q.match(/\b10\.\d{4,9}\/[^\s<>"')]+/)?.[0];
    results.push(await enrichResearchAccess(doi ? { doi, limit: 5 } : { title: q, limit: 5 }));
  }
  const candidateCount = results.reduce((sum, result) => sum + result.candidates.length, 0);
  const output = {
    itemId: item.id,
    title: item.title,
    queries,
    candidateCount,
    results,
    completedAt: new Date().toISOString(),
  };
  const uri = await writeResearchArtifact(
    `batches/${item.batch_id}/outputs/${String(item.ordinal).padStart(4, "0")}.research-access.json`,
    JSON.stringify(output, null, 2),
    "application/json"
  );
  return {
    output: { queries, candidateCount },
    outputArtifactUri: uri,
    researchRunId: null,
  };
}

async function processResearchRunItem(item: ClaimedItem) {
  const reportText = await reportTextFor(item);
  const question = questionFromReportItem(item, reportText);
  if (question.length < 12) throw new Error("Research batch item question is too short");
  const metadata = item.batch_metadata || {};
  const detail = await createAndRunResearch(
    { userId: item.batch_created_by, email: BATCH_WORKER_EMAIL },
    {
      question,
      mode: "internal",
      reportType: item.batch_type === "gap-audit" ? "gap-audit" : "briefing",
      collection: item.batch_collection,
      maxSources: metadata.maxSources,
      modelProfile: metadata.modelProfile,
    }
  );
  const uri = await writeResearchArtifact(
    `batches/${item.batch_id}/outputs/${String(item.ordinal).padStart(4, "0")}.research-run.json`,
    JSON.stringify(detail, null, 2),
    "application/json"
  );
  return {
    output: {
      runId: detail?.run?.id || null,
      status: detail?.run?.status || null,
      sourceCount: detail?.sources?.length || 0,
    },
    outputArtifactUri: uri,
    researchRunId: detail?.run?.id || null,
  };
}

async function maybeAssembleSectionedBatch(batchId: string): Promise<void> {
  const batch = await queryOne<ResearchBatch>(
    "SELECT * FROM research_batches WHERE id = $1::uuid",
    [batchId]
  );
  if (!batch?.metadata?.sectionedChapters || !batch.metadata?.autoAssemble) return;
  if (batch.metadata?.sectionAssembly?.completedAt) return;

  const items = await query<ResearchBatchItem>(
    "SELECT * FROM research_batch_items WHERE batch_id = $1::uuid ORDER BY ordinal",
    [batchId]
  );
  if (!items.length || items.some((item) => item.status !== "succeeded")) return;

  const groups = sectionAssemblyGroupsForItems(items);
  if (!groups.length) return;

  const assemblyIndex = [];
  for (const group of groups) {
    const first = group.items[0];
    const metadata = first?.input?.metadata || {};
    const originalArtifactUri = String(metadata.originalArtifactUri || "");
    if (!originalArtifactUri) {
      throw new Error(`Sectioned document ${group.chapterKey} is missing original artifact URI`);
    }

    const originalChapterText = await readResearchArtifact(originalArtifactUri);
    const sectionReports = [];
    for (const item of group.items) {
      if (!item.research_run_id) {
        throw new Error(`Section item ${item.id} is missing research_run_id`);
      }
      const report = await queryOne<{ content_md: string }>(
        "SELECT content_md FROM knowledge_research_reports WHERE run_id = $1::uuid",
        [item.research_run_id]
      );
      if (!report) {
        throw new Error(`Section item ${item.id} has no stored report`);
      }
      sectionReports.push({
        sectionOrdinal: Number(item.input?.metadata?.sectionOrdinal || item.ordinal),
        sectionCount: Number(item.input?.metadata?.sectionCount || group.items.length),
        sectionTitle: item.title,
        researchRunId: item.research_run_id,
        reportMarkdown: report.content_md,
      });
    }

    const markdown = await assembleChapterAuditMarkdown({
      chapterTitle: metadata.originalTitle || first.title,
      originalChapterText,
      sectionReports,
    });
    const artifactUri = await writeResearchArtifact(
      `batches/${batchId}/assembly/${group.chapterKey}.md`,
      markdown
    );
    assemblyIndex.push({
      chapterKey: group.chapterKey,
      title: metadata.originalTitle || first.title,
      artifactUri,
      sectionRunIds: group.items.map((item) => item.research_run_id),
      completedAt: new Date().toISOString(),
    });
  }

  const indexUri = await writeResearchArtifact(
    `batches/${batchId}/assembly/index.json`,
    JSON.stringify(assemblyIndex, null, 2),
    "application/json"
  );
  await query(
    `UPDATE research_batches
        SET output_artifact_uri = $2,
            metadata = jsonb_set(metadata, '{sectionAssembly}', $3::jsonb, true)
      WHERE id = $1::uuid`,
    [
      batchId,
      indexUri,
      JSON.stringify({
        completedAt: new Date().toISOString(),
        chapters: assemblyIndex,
      }),
    ]
  );
}

async function markItemSucceeded(
  item: ClaimedItem,
  result: { output: any; outputArtifactUri: string; researchRunId: string | null }
) {
  await query(
    `UPDATE research_batch_items
        SET status = 'succeeded',
            output = $2::jsonb,
            output_artifact_uri = $3,
            research_run_id = $4::uuid,
            error = NULL,
            completed_at = now(),
            locked_at = NULL
      WHERE id = $1::uuid`,
    [item.id, JSON.stringify(result.output), result.outputArtifactUri, result.researchRunId]
  );
  await refreshBatchCounts(item.batch_id);
  try {
    await maybeAssembleSectionedBatch(item.batch_id);
  } catch (err: any) {
    const message = `Section assembly failed: ${String(err?.message || err).slice(0, 1400)}`;
    await query(
      "UPDATE research_batches SET status = 'failed', error = $2, completed_at = now() WHERE id = $1::uuid",
      [item.batch_id, message]
    );
  }
}

async function markItemFailed(item: ClaimedItem, err: any) {
  const message = String(err?.message || err).slice(0, 1500);
  await query(
    `UPDATE research_batch_items
        SET status = 'failed',
            error = $2,
            completed_at = now(),
            locked_at = NULL
      WHERE id = $1::uuid`,
    [item.id, message]
  );
  await query(
    `UPDATE research_batches
        SET error = COALESCE(error, $2)
      WHERE id = $1::uuid`,
    [item.batch_id, message]
  );
  await refreshBatchCounts(item.batch_id);
}

export async function processNextResearchBatchItem(options: { batchId?: string } = {}): Promise<{
  processed: boolean;
  itemId?: string;
  batchId?: string;
  status?: "succeeded" | "failed";
  error?: string;
}> {
  await recoverStaleRunningItems();
  const item = await claimNextItem(options.batchId);
  if (!item) return { processed: false };
  try {
    const result =
      item.batch_type === "research-access"
        ? await processResearchAccessItem(item)
        : await processResearchRunItem(item);
    await markItemSucceeded(item, result);
    return { processed: true, itemId: item.id, batchId: item.batch_id, status: "succeeded" };
  } catch (err: any) {
    await markItemFailed(item, err);
    return {
      processed: true,
      itemId: item.id,
      batchId: item.batch_id,
      status: "failed",
      error: String(err?.message || err).slice(0, 500),
    };
  }
}

function artifactContentType(uri: string): string {
  if (uri.endsWith(".json")) return "application/json";
  if (uri.endsWith(".md")) return "text/markdown; charset=utf-8";
  return "text/plain; charset=utf-8";
}

function artifactFilename(item: ResearchBatchItem, kind: BatchArtifactKind, uri: string): string {
  const suffix = uri.endsWith(".json") ? ".json" : uri.endsWith(".md") ? ".md" : ".txt";
  const title = item.title
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || `item-${item.ordinal}`;
  return `${String(item.ordinal).padStart(4, "0")}-${title}-${kind}${suffix}`;
}

export async function getResearchBatchItemArtifact(
  userId: string,
  batchId: string,
  itemId: string,
  kind: BatchArtifactKind
) {
  const item = await queryOne<ResearchBatchItem>(
    `SELECT i.*
       FROM research_batch_items i
       JOIN research_batches b ON b.id = i.batch_id
      WHERE b.id = $1::uuid
        AND b.created_by = $2::uuid
        AND i.id = $3::uuid`,
    [batchId, userId, itemId]
  );
  if (!item) return null;
  const uri = kind === "input" ? item.input_artifact_uri : item.output_artifact_uri;
  if (!uri) {
    throw new ResearchBatchInputError(`No ${kind} artifact is available for this batch item`);
  }
  const content = await readResearchArtifact(uri);
  return {
    itemId: item.id,
    kind,
    filename: artifactFilename(item, kind, uri),
    contentType: artifactContentType(uri),
    content,
  };
}

export class ResearchBatchInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResearchBatchInputError";
  }
}

export const __researchBatchTestInternals = {
  expandSectionedChapterItems,
  sectionAssemblyGroupsForItems,
};
