import { query } from "./db";
import { createEmbedding } from "./ai";
import { DOMAIN } from "./config";

/**
 * A retrieved passage. Chunks live in `knowledge_chunks`; they may optionally
 * link to a parent `knowledge_articles` row and/or a `knowledge_sources` row,
 * which are joined in only to enrich the citation (title / filename / slug).
 * A corpus made only of sources+chunks works fine — the article fields are null.
 */
export type KnowledgeChunk = {
  id: string;
  article_id?: string | null;
  source_id?: string | null;
  article_slug?: string | null;
  article_title?: string | null;
  collection?: string | null;
  chunk_title: string;
  body: string;
  page_start?: number | null;
  page_end?: number | null;
  source_filename?: string | null;
  source_uri?: string | null;
  score: number;
};

export const DEFAULT_KNOWLEDGE_COLLECTION = DOMAIN.defaultCollection;

/** Collections are simple slugs; invalid values fall back to the default. */
export function normalizeKnowledgeCollection(value: string | null | undefined): string {
  const clean = String(value || DEFAULT_KNOWLEDGE_COLLECTION).trim().toLowerCase();
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(clean)) return clean.slice(0, 100);
  return DEFAULT_KNOWLEDGE_COLLECTION;
}

/** Optional free-form category filter (a slug); anything else means "no filter". */
export function normalizeKnowledgeCategory(value: string | null | undefined): string | null {
  if (!value) return null;
  const clean = value.trim().toLowerCase();
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(clean) ? clean.slice(0, 100) : null;
}

async function semanticChunks(
  q: string,
  category: string | null,
  collection: string,
  limit: number
): Promise<KnowledgeChunk[]> {
  const { embedding } = await createEmbedding(q);
  return query<KnowledgeChunk>(
    `SELECT c.id,
            c.article_id,
            c.source_id,
            a.slug AS article_slug,
            a.title AS article_title,
            COALESCE(a.collection, s.collection, $3) AS collection,
            c.title AS chunk_title,
            c.body,
            c.page_start,
            c.page_end,
            s.filename AS source_filename,
            s.source_uri,
            rl_cosine_similarity(c.embedding, $1::double precision[]) AS score
       FROM knowledge_chunks c
       LEFT JOIN knowledge_articles a ON a.id = c.article_id
       LEFT JOIN knowledge_sources s ON s.id = c.source_id
      WHERE c.embedding IS NOT NULL
        AND ($2::text IS NULL OR a.category = $2 OR c.metadata->>'category' = $2)
        AND COALESCE(a.collection, s.collection, $3) = $3
      ORDER BY score DESC
      LIMIT $4`,
    [embedding, category, collection, limit]
  );
}

async function fullTextChunks(
  q: string,
  category: string | null,
  collection: string,
  limit: number
): Promise<KnowledgeChunk[]> {
  return query<KnowledgeChunk>(
    `WITH tsq AS (SELECT websearch_to_tsquery('english', $1) AS query)
     SELECT c.id,
            c.article_id,
            c.source_id,
            a.slug AS article_slug,
            a.title AS article_title,
            COALESCE(a.collection, s.collection, $3) AS collection,
            c.title AS chunk_title,
            c.body,
            c.page_start,
            c.page_end,
            s.filename AS source_filename,
            s.source_uri,
            ts_rank_cd(c.search_vector, tsq.query) AS score
       FROM knowledge_chunks c
       LEFT JOIN knowledge_articles a ON a.id = c.article_id
       LEFT JOIN knowledge_sources s ON s.id = c.source_id,
            tsq
      WHERE ($2::text IS NULL OR a.category = $2 OR c.metadata->>'category' = $2)
        AND COALESCE(a.collection, s.collection, $3) = $3
        AND (
          c.search_vector @@ tsq.query
          OR c.title ILIKE '%' || $1 || '%'
          OR c.body ILIKE '%' || $1 || '%'
        )
      ORDER BY score DESC, c.created_at DESC
      LIMIT $4`,
    [q, category, collection, limit]
  );
}

/**
 * Hybrid retrieval: semantic (embedding + cosine) merged with full-text.
 * Semantic is the fallback path — if embeddings have not been provisioned or the
 * embedding call fails, full-text still returns results.
 */
export async function findRelevantKnowledgeChunks(opts: {
  q: string;
  category?: string | null;
  collection?: string | null;
  limit?: number;
}): Promise<KnowledgeChunk[]> {
  const q = opts.q.trim();
  const category = normalizeKnowledgeCategory(opts.category);
  const collection = normalizeKnowledgeCollection(opts.collection);
  const limit = opts.limit ?? 8;
  const merged = new Map<string, KnowledgeChunk>();

  try {
    const semantic = await semanticChunks(q, category, collection, limit);
    for (const chunk of semantic) merged.set(chunk.id, chunk);
  } catch {
    // Full-text is an intentional fallback when embeddings are unavailable.
  }

  const fullText = await fullTextChunks(q, category, collection, limit);
  for (const chunk of fullText) {
    if (!merged.has(chunk.id)) merged.set(chunk.id, chunk);
  }

  return Array.from(merged.values()).slice(0, limit);
}
