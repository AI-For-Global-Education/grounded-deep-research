-- =============================================================================
-- Deep Research Pipeline — consolidated schema (Postgres 14+)
-- =============================================================================
-- Idempotent. Apply with:  psql "$DATABASE_URL" -f db/schema.sql
--
-- Two groups of tables:
--   1. Corpus (knowledge_*)  — the searchable source material you ingest.
--   2. Research (knowledge_research_* + research_batches) — runs, reports,
--      retrieved sources, events, and the durable batch queue.
--
-- Embeddings are stored as double precision[] and searched with the small
-- rl_cosine_similarity() helper below — no pgvector extension required. For a
-- large corpus, swap the embedding columns for pgvector + an ivfflat/hnsw index
-- and change rl_cosine_similarity(...) to the `<=>` operator in src/retrieval.ts.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;  -- gen_random_uuid()

-- Generic "touch updated_at" trigger used by several tables.
CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Cosine similarity over two double precision[] vectors of equal length.
CREATE OR REPLACE FUNCTION rl_cosine_similarity(
  a DOUBLE PRECISION[],
  b DOUBLE PRECISION[]
)
RETURNS DOUBLE PRECISION AS $$
  SELECT CASE
    WHEN sums.a_mag IS NULL OR sums.b_mag IS NULL OR sums.a_mag = 0 OR sums.b_mag = 0 THEN 0
    ELSE sums.dot / (sqrt(sums.a_mag) * sqrt(sums.b_mag))
  END
  FROM (
    SELECT
      sum(ax.x * by.y) AS dot,
      sum(ax.x * ax.x) AS a_mag,
      sum(by.y * by.y) AS b_mag
    FROM unnest(a) WITH ORDINALITY AS ax(x, i)
    JOIN unnest(b) WITH ORDINALITY AS by(y, i) USING (i)
  ) sums;
$$ LANGUAGE sql IMMUTABLE PARALLEL SAFE;

-- =============================================================================
-- CORPUS
-- =============================================================================

CREATE TABLE IF NOT EXISTS knowledge_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content_sha256 TEXT UNIQUE NOT NULL,
  source_uri TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'local_markdown'
    CHECK (source_type IN ('local_pdf', 'local_markdown', 'url', 'manual', 'blob', 'other')),
  filename TEXT NOT NULL,
  ext TEXT,
  size_bytes BIGINT,
  page_count INTEGER,
  collection TEXT NOT NULL DEFAULT 'default',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'extracted', 'chunked', 'generated', 'ingested', 'failed', 'skipped')),
  status_detail TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  extracted_at TIMESTAMPTZ,
  ingested_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_sources_collection ON knowledge_sources(collection);
CREATE INDEX IF NOT EXISTS idx_knowledge_sources_status ON knowledge_sources(status);
CREATE INDEX IF NOT EXISTS idx_knowledge_sources_metadata ON knowledge_sources USING gin(metadata);

DROP TRIGGER IF EXISTS trg_knowledge_sources_updated_at ON knowledge_sources;
CREATE TRIGGER trg_knowledge_sources_updated_at
  BEFORE UPDATE ON knowledge_sources
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- Optional "article" layer: a curated write-up over one or more sources. The
-- pipeline works fine with sources+chunks only; articles just enrich citations
-- and let you scope retrieval by `category`.
CREATE TABLE IF NOT EXISTS knowledge_articles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT UNIQUE NOT NULL CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  category TEXT,                       -- free-form slug; used as an optional retrieval filter
  content_md TEXT NOT NULL DEFAULT '',
  tags TEXT[] NOT NULL DEFAULT '{}',
  related_slugs TEXT[] NOT NULL DEFAULT '{}',
  source_ids UUID[] NOT NULL DEFAULT '{}',
  source_notes TEXT,
  collection TEXT NOT NULL DEFAULT 'default',
  visibility TEXT NOT NULL DEFAULT 'internal',
  status TEXT NOT NULL DEFAULT 'published'
    CHECK (status IN ('draft', 'review', 'published', 'archived')),
  quality_score INTEGER CHECK (quality_score BETWEEN 0 AND 100),
  quality_issues TEXT[] NOT NULL DEFAULT '{}',
  embedding DOUBLE PRECISION[],
  embedding_model TEXT,
  search_vector TSVECTOR,
  created_by UUID,                     -- plain owner id, no FK (bring your own auth)
  reviewed_by UUID,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_articles_category ON knowledge_articles(category);
CREATE INDEX IF NOT EXISTS idx_knowledge_articles_collection ON knowledge_articles(collection);
CREATE INDEX IF NOT EXISTS idx_knowledge_articles_tags ON knowledge_articles USING gin(tags);
CREATE INDEX IF NOT EXISTS idx_knowledge_articles_search ON knowledge_articles USING gin(search_vector);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id UUID REFERENCES knowledge_sources(id) ON DELETE SET NULL,
  article_id UUID REFERENCES knowledge_articles(id) ON DELETE CASCADE,
  chunk_kind TEXT NOT NULL DEFAULT 'source_excerpt'
    CHECK (chunk_kind IN ('source_excerpt', 'article_section', 'synthesis_note')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  ordinal INTEGER NOT NULL DEFAULT 0,
  page_start INTEGER,
  page_end INTEGER,
  token_count INTEGER,
  embedding DOUBLE PRECISION[],
  embedding_model TEXT,
  search_vector TSVECTOR,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_source ON knowledge_chunks(source_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_article ON knowledge_chunks(article_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_search ON knowledge_chunks USING gin(search_vector);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_metadata ON knowledge_chunks USING gin(metadata);

CREATE OR REPLACE FUNCTION knowledge_articles_search_vector_update()
RETURNS TRIGGER AS $$
BEGIN
  NEW.search_vector :=
    setweight(to_tsvector('english', coalesce(NEW.title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(NEW.summary, '')), 'B') ||
    setweight(to_tsvector('english', array_to_string(coalesce(NEW.tags, '{}'), ' ')), 'B') ||
    setweight(to_tsvector('english', coalesce(NEW.content_md, '')), 'C');
  NEW.updated_at := now();
  IF NEW.status = 'published' AND NEW.published_at IS NULL THEN
    NEW.published_at := now();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_knowledge_articles_search_vector ON knowledge_articles;
CREATE TRIGGER trg_knowledge_articles_search_vector
  BEFORE INSERT OR UPDATE ON knowledge_articles
  FOR EACH ROW EXECUTE FUNCTION knowledge_articles_search_vector_update();

CREATE OR REPLACE FUNCTION knowledge_chunks_search_vector_update()
RETURNS TRIGGER AS $$
BEGIN
  NEW.search_vector :=
    setweight(to_tsvector('english', coalesce(NEW.title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(NEW.body, '')), 'B');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_knowledge_chunks_search_vector ON knowledge_chunks;
CREATE TRIGGER trg_knowledge_chunks_search_vector
  BEFORE INSERT OR UPDATE ON knowledge_chunks
  FOR EACH ROW EXECUTE FUNCTION knowledge_chunks_search_vector_update();

-- =============================================================================
-- RESEARCH RUNS
-- =============================================================================

CREATE TABLE IF NOT EXISTS knowledge_research_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by UUID,                     -- plain owner id, no FK
  title TEXT NOT NULL DEFAULT 'Untitled research run',
  question TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'internal'
    CHECK (mode IN ('internal', 'web', 'hybrid')),
  report_type TEXT NOT NULL DEFAULT 'briefing'
    CHECK (report_type IN ('briefing', 'evidence-map', 'implementation-plan', 'literature-synthesis', 'gap-audit')),
  collection TEXT NOT NULL DEFAULT 'default',
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'planning', 'retrieving', 'synthesizing', 'critiquing', 'succeeded', 'failed', 'cancelled')),
  provider TEXT NOT NULL DEFAULT 'orchestrated',
  planner_deployment TEXT,
  synthesis_deployment TEXT,
  critic_deployment TEXT,
  optimized_prompt TEXT,
  plan JSONB NOT NULL DEFAULT '{}'::jsonb,
  retrieval_query_count INTEGER NOT NULL DEFAULT 0,
  retrieved_chunk_count INTEGER NOT NULL DEFAULT 0,
  quality_score INTEGER CHECK (quality_score BETWEEN 0 AND 100),
  quality_issues TEXT[] NOT NULL DEFAULT '{}',
  response_id TEXT,
  cost_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  error TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_research_runs_created_by
  ON knowledge_research_runs(created_by, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_knowledge_research_runs_status
  ON knowledge_research_runs(status);
CREATE INDEX IF NOT EXISTS idx_knowledge_research_runs_collection
  ON knowledge_research_runs(collection);

CREATE TABLE IF NOT EXISTS knowledge_research_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES knowledge_research_runs(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'queued', 'planning', 'retrieval', 'synthesis', 'critique',
    'completed', 'failed', 'warning'
  )),
  title TEXT NOT NULL,
  detail TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_research_events_run
  ON knowledge_research_events(run_id, created_at);

CREATE TABLE IF NOT EXISTS knowledge_research_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL UNIQUE REFERENCES knowledge_research_runs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  content_md TEXT NOT NULL,
  source_count INTEGER NOT NULL DEFAULT 0,
  citations JSONB NOT NULL DEFAULT '[]'::jsonb,
  quality_score INTEGER CHECK (quality_score BETWEEN 0 AND 100),
  quality_issues TEXT[] NOT NULL DEFAULT '{}',
  review_status TEXT NOT NULL DEFAULT 'draft'
    CHECK (review_status IN ('draft', 'review', 'reviewed', 'promoted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_research_reports_status
  ON knowledge_research_reports(review_status);

CREATE TABLE IF NOT EXISTS knowledge_research_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES knowledge_research_runs(id) ON DELETE CASCADE,
  chunk_id UUID REFERENCES knowledge_chunks(id) ON DELETE SET NULL,
  article_id UUID REFERENCES knowledge_articles(id) ON DELETE SET NULL,
  source_id UUID REFERENCES knowledge_sources(id) ON DELETE SET NULL,
  ordinal INTEGER NOT NULL,
  title TEXT NOT NULL,
  chunk_title TEXT,
  source_label TEXT,
  article_slug TEXT,
  page_start INTEGER,
  page_end INTEGER,
  score DOUBLE PRECISION,
  snippet TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(run_id, ordinal)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_research_sources_run
  ON knowledge_research_sources(run_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_knowledge_research_sources_chunk
  ON knowledge_research_sources(chunk_id);

DROP TRIGGER IF EXISTS trg_knowledge_research_runs_updated_at ON knowledge_research_runs;
CREATE TRIGGER trg_knowledge_research_runs_updated_at
  BEFORE UPDATE ON knowledge_research_runs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

DROP TRIGGER IF EXISTS trg_knowledge_research_reports_updated_at ON knowledge_research_reports;
CREATE TRIGGER trg_knowledge_research_reports_updated_at
  BEFORE UPDATE ON knowledge_research_reports
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- =============================================================================
-- BATCH QUEUE
-- =============================================================================

CREATE TABLE IF NOT EXISTS research_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by UUID,                     -- plain owner id, no FK
  title TEXT NOT NULL DEFAULT 'Untitled research batch',
  batch_type TEXT NOT NULL
    CHECK (batch_type IN ('research-rerun', 'gap-audit', 'research-access')),
  collection TEXT NOT NULL DEFAULT 'default',
  source_kind TEXT NOT NULL DEFAULT 'manual-upload'
    CHECK (source_kind IN ('manual-upload', 'research-runs', 'blob-manifest', 'local-import', 'api')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  item_count INTEGER NOT NULL DEFAULT 0,
  completed_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  input_artifact_uri TEXT,
  output_artifact_uri TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  error TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_research_batches_created_by
  ON research_batches(created_by, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_research_batches_status
  ON research_batches(status, created_at);
CREATE INDEX IF NOT EXISTS idx_research_batches_type
  ON research_batches(batch_type);

CREATE TABLE IF NOT EXISTS research_batch_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL REFERENCES research_batches(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  item_type TEXT NOT NULL DEFAULT 'research-report'
    CHECK (item_type IN ('research-question', 'research-report', 'research-access-lookup')),
  title TEXT NOT NULL DEFAULT 'Untitled item',
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  input JSONB NOT NULL DEFAULT '{}'::jsonb,
  input_artifact_uri TEXT,
  output JSONB NOT NULL DEFAULT '{}'::jsonb,
  output_artifact_uri TEXT,
  research_run_id UUID REFERENCES knowledge_research_runs(id) ON DELETE SET NULL,
  error TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  locked_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(batch_id, ordinal)
);

CREATE INDEX IF NOT EXISTS idx_research_batch_items_batch
  ON research_batch_items(batch_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_research_batch_items_status
  ON research_batch_items(status, created_at);
CREATE INDEX IF NOT EXISTS idx_research_batch_items_claim
  ON research_batch_items(status, created_at)
  WHERE status = 'queued';

DROP TRIGGER IF EXISTS trg_research_batches_updated_at ON research_batches;
CREATE TRIGGER trg_research_batches_updated_at
  BEFORE UPDATE ON research_batches
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

DROP TRIGGER IF EXISTS trg_research_batch_items_updated_at ON research_batch_items;
CREATE TRIGGER trg_research_batch_items_updated_at
  BEFORE UPDATE ON research_batch_items
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
