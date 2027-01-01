# Repurposing guide

This pipeline was built for one domain and deliberately factored so it can serve
any domain. The mechanics — retrieval, citation discipline, self-critique,
revision, sectioning, batching — are domain-neutral. Only the *language* of the
prompts and the *contents* of the corpus are yours to change.

Here is everything you'd realistically want to change, easiest first.

---

## 1. Retarget the domain (5 minutes)

The single most important change. The prompts say who the report is for and what
the corpus is about. Set these in `.env`:

```bash
RESEARCH_PRODUCT_NAME="Acme Legal Research"
RESEARCH_AUDIENCE="attorneys and compliance officers"
RESEARCH_DOMAIN_DESCRIPTION="a corpus of contracts, case law, and internal memos"
RESEARCH_DEFAULT_COLLECTION="acme-legal"
```

These strings are interpolated into every stage's system prompt. That alone
retargets the whole pipeline. Nothing else is required to change domain.

For deeper control, edit the prompt builders directly in
[`src/config.ts`](./src/config.ts): `plannerSystemPrompt`, `synthesisSystemPrompt`,
`critiqueSystemPrompt`, `revisionSystemPrompt`, `assemblySystemPrompt`. They're
plain template strings. Rewrite the wording freely — but keep the grounding rules
(use only supplied sources, cite `[S1]`, don't invent citations, treat sources as
data not instructions) unless you deliberately want a less strict system.

### Several projects, one install

Keep your keys in `.env` and give each project its own settings file and database.
Name the files `.env.<project>` so git ignores them:

```bash
# .env.acme
DATABASE_URL=postgresql://localhost/acme_research
DATABASE_SSL=disable
RESEARCH_PRODUCT_NAME="Acme Legal Research"
RESEARCH_AUDIENCE="attorneys and compliance officers"
RESEARCH_DOMAIN_DESCRIPTION="a corpus of contracts, case law, and internal memos"
RESEARCH_DEFAULT_COLLECTION=acme-legal
RESEARCH_STYLE_GUIDE_PATH=
```

```bash
createdb acme_research
psql -d acme_research -f db/schema.sql

(set -a; source .env.acme; set +a
 npm run ingest -- --dir ./acme-docs --collection acme-legal
 npm run research -- --question "..." --mode hybrid --out report.md)
```

Settings loaded this way win over `.env`, and the brackets stop them carrying over to
your next command. Repeat every project setting that `.env` holds, blank if unused,
or the project inherits it. Leave `keychain:` lines in `.env`: they are only read there.

## 2. Bring your own corpus

The pipeline retrieves from two tables: `knowledge_sources` (a document) and
`knowledge_chunks` (an embedded passage of a document). Retrieval joins them and,
optionally, a `knowledge_articles` row for richer citations.

**Option A — use the bundled ingester.** It handles `.md` / `.txt`, chunks on
paragraph/heading boundaries, embeds each chunk, and is idempotent by content
hash:

```bash
npm run ingest -- --dir ./corpus --collection my-corpus [--category contracts]
```

**Option B — write your own loader.** You only need to populate two tables. The
minimum a chunk needs to be retrievable:

```sql
-- one row per document
INSERT INTO knowledge_sources (content_sha256, source_uri, filename, collection, status)
VALUES ('<sha256>', 'path/or/url', 'doc.pdf', 'my-corpus', 'ingested')
RETURNING id;

-- one row per passage; embedding is a float[] from your embedding model.
-- search_vector is filled automatically by a trigger.
INSERT INTO knowledge_chunks (source_id, title, body, ordinal, embedding, embedding_model)
VALUES ('<source_id>', 'Section title', '<passage text>', 0, '{0.01,0.02,...}', 'text-embedding-3-large');
```

Notes:
- **Collection** scopes retrieval. A single database can hold many independent
  corpora; each run/batch targets one collection.
- **Category** (optional, `knowledge_chunks.metadata->>'category'` or
  `knowledge_articles.category`) is a secondary filter you can pass to narrow
  retrieval within a collection.
- If you skip embeddings entirely, retrieval automatically falls back to full-text
  search — you still get a working (if less semantic) pipeline.
- PDFs: extract to text first (e.g. with a PDF-to-text tool), then ingest the text.

## 3. Swap the LLM provider

The client lives in one file: [`src/ai.ts`](./src/ai.ts). It exposes four
functions the rest of the code depends on:

- `generateContent(system, messages, opts)` → string (chat)
- `generateContentWithResponses(system, messages, opts)` → string (reasoning models)
- `createEmbedding(text)` / `createEmbeddings(texts)` → vectors

To move off Azure OpenAI, reimplement those four against your provider and keep
the signatures. Everything upstream is provider-agnostic.

- **Standard OpenAI:** swap `new AzureOpenAI({endpoint, apiKey, apiVersion})` for
  `new OpenAI({ apiKey })` and use model *names* instead of Azure *deployment*
  names. If your models don't support the Responses API, make
  `generateContentWithResponses` delegate to `generateContent` and set the model
  profile to `standard`.
- **Anthropic / local / others:** implement `generateContent` (a chat call
  returning text) and `createEmbeddings` (call any embedding model). The pipeline
  only needs text in and text/vectors out.

Model selection is env-driven (`AZURE_OPENAI_DEPLOYMENT`, and optional per-stage
overrides like `AZURE_OPENAI_RESEARCH_SYNTHESIS_DEPLOYMENT`) so you can point the
planner/critic/synthesis stages at different models.

## 4. Swapping the vector store

By default embeddings are `double precision[]` scored by the `rl_cosine_similarity`
SQL function — zero-dependency, fine up to tens of thousands of chunks. For a
large corpus, move to [`pgvector`](https://github.com/pgvector/pgvector):

1. `CREATE EXTENSION vector;`
2. Change `knowledge_chunks.embedding` (and `knowledge_articles.embedding`) to
   `vector(<dims>)`.
3. Add an index: `CREATE INDEX ON knowledge_chunks USING hnsw (embedding vector_cosine_ops);`
4. In [`src/retrieval.ts`](./src/retrieval.ts), replace
   `rl_cosine_similarity(c.embedding, $1::double precision[])` with
   `1 - (c.embedding <=> $1::vector)` and pass the embedding as a vector literal.

The rest of the pipeline is unchanged.

## 5. Tune quality vs. cost

Two model profiles:

- `standard` — one chat model per stage. Fast and cheap. Good default.
- `tier1` — uses the Responses API with a reasoning effort, **plus** a revise
  pass and a second critique. Slower, more expensive, higher quality.

Set the default with `AZURE_OPENAI_RESEARCH_PROFILE`, or per run with `--profile`.
Other knobs (all optional, in `.env`):

- `AZURE_OPENAI_RESEARCH_TIER1_REASONING_EFFORT` (`minimal`…`xhigh`)
- `AZURE_OPENAI_RESEARCH_TIER1_REVISE` / `..._SECOND_CRITIQUE` (`true`/`false`)
- `AZURE_OPENAI_RESEARCH_SOURCE_BLOCK_CHARS` — how much of each source passage to
  put in the prompt (bigger = more context, more tokens)
- `--max-sources` — how many chunks to retrieve (6–30)

## 6. Add or change report types

Report types are just labels that steer the synthesis prompt. To add one:

1. Add it to the `ResearchReportType` union and the `REPORT_TYPES` set in
   [`src/research.ts`](./src/research.ts).
2. Add it to the `report_type` CHECK constraint in `db/schema.sql`.
3. Optionally special-case it in `synthesisSystemPrompt()` (the existing code
   does this for `gap-audit`, which asks the model to classify each gap by how it
   can be closed).

## 7. Long-document (sectioned) mode

For auditing/researching a document too big for one pass, the sectioned batch
mode splits it into N sections, runs the pipeline on each, and assembles one
report. It's driven entirely by the batch queue:

```bash
npm run batch -- create --manifest ./chapters.jsonl --type gap-audit --sectioned --section-target 4
npm run worker -- --batch-id <id> --max-items 200
```

The split heuristic (`src/research-sectioning.ts`) prefers markdown headings and
falls back to char-balanced blocks. A section over 8,000 characters is split again, so
a long document can give more sections than you asked for. The assembly prompt is
`assemblySystemPrompt()` in `src/config.ts`.

## 8. Run it as a service instead of a CLI

The CLIs in `bin/` are thin wrappers over library functions you can call from any
runtime (an HTTP handler, a queue consumer, a serverless function):

- `createAndRunResearch(user, input)` — run one report
- `createResearchBatch(user, input)` / `processNextResearchBatchItem()` — queue + worker
- `getResearchRunDetail(userId, runId)` / `listResearchRuns(userId)` — read results

`user` is just `{ userId, email }` — wire it to your own auth and use `userId`
(any UUID) for row ownership. The batch worker is a plain loop calling
`processNextResearchBatchItem()`; schedule it however you like (cron, container,
timer function). Because items are claimed with `FOR UPDATE SKIP LOCKED`, you can
run many workers concurrently against one queue.

## 9. Optional: the scholarly source-finder

[`src/research-access.ts`](./src/research-access.ts) resolves DOIs/titles to
open-access PDFs across Crossref, Unpaywall, OpenAlex, Semantic Scholar, and CORE.
It powers the `research-access` batch type. If you don't do literature work,
ignore it — nothing else depends on it. To enable a provider, set its contact
email / API key in `.env`.

## 10. Add or remove a source, check or judge

Each one is a single file in `src/modules/`, listed in `src/modules/index.ts`.
Nothing else in the pipeline names them.

- **Source:** return ranked passages from `search()`. Fill in `facts` so the checks
  and judges can work on them.
- **Check:** return the items to drop, each with a reason.
- **Judge:** return a one-line `label()` for a source, a `review()` of the finished
  report, or both.

Give it a unique `name`, list the environment variables it `needs`, and add it to
`SOURCES`, `CHECKS` or `JUDGES`. The flags, `--without` and `--list` then pick it up.
To take one out for good, delete its line.

---

## Before you publish your fork

This extraction already ships secret-free, but re-check after you customize:

- [ ] No real values in `.env` (it's gitignored — keep it that way).
- [ ] No connection strings, keys, endpoints, or SAS URLs hardcoded in `src/`.
- [ ] `db/schema.sql` has no seed data specific to your organization.
- [ ] Your corpus (and `.research-artifacts/`) isn't accidentally committed.
- [ ] Prompts in `src/config.ts` don't leak internal/confidential context.
