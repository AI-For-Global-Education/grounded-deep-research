# Grounded Deep Research

A source-grounded, multi-stage research pipeline that produces cited reports over
**your own document corpus**. Peer-reviewed papers and the open web can be switched
on as extra sources. Give it a question; it plans
retrieval queries, pulls the most relevant passages, writes a
report that cites every substantive claim with `[S1]`-style ids, then critiques
and revises its own draft before saving.

It is built to be **repurposed**. All the domain-specific language lives in one
config file; the retrieval, citation discipline, critique, and revision logic is
domain-neutral. Point it at legal documents, product docs, a literature corpus,
internal wikis, support tickets — anything you can turn into text.

> Extracted and open-sourced from a production system. Wired to **Azure OpenAI**
> and **PostgreSQL**. See [REPURPOSING.md](./REPURPOSING.md) to adapt it.

## How it works, in plain terms

You give it a folder of your own documents and a question. It retrieves the
passages that match the question, writes a report from those passages only, and
cites the source passage for every substantive claim, so you can check each one.
A second model call then scores the report and lists any claim the documents do
not support.

## Who it’s for and what you need

Use it on any set of your own documents where answers must be traced to a source:
policies, research literature, product docs, internal wikis, legal papers.

You need:
- Node.js 18 or later
- A PostgreSQL 14+ database
- An Azure OpenAI resource with a chat model and an embedding model
- Your documents as .md or .txt files

## New to Azure?

The pipeline needs two models from Azure OpenAI: one that writes, and an
embedding model, which turns text into numbers so passages can be searched by
meaning. If you have never used Azure:

1. Get an Azure subscription.
2. Create an Azure OpenAI resource and deploy one chat model and one embedding
   model. Microsoft’s guide covers both:
   [Create and deploy an Azure OpenAI resource](https://learn.microsoft.com/en-us/azure/foundry-classic/openai/how-to/create-resource).
3. Copy the resource’s endpoint and key, and the name you gave each deployment,
   into `.env`.

The database can be PostgreSQL on your own computer or a managed one such as
[Azure Database for PostgreSQL](https://learn.microsoft.com/en-us/azure/postgresql/configure-maintain/quickstart-create-server).
Not using Azure? Another provider means changing four functions in `src/ai.ts`;
see [REPURPOSING.md](./REPURPOSING.md).

## The easy way: ask your AI coding assistant

Open this folder in Claude Code, GitHub Copilot, Cursor or Codex and say:

> Read AGENTS.md, then set this project up for my documents in ./my-docs
> and answer: "<your question>"

## Doing it yourself

Follow the Quickstart below. Writing a book? [BOOKS.md](./BOOKS.md) has the steps for
storing your sources and checking chapters against them.

Writing an academic paper? [integrations/paper-orchestra](./integrations/paper-orchestra/README.md)
runs Google's PaperOrchestra on Claude.

---

## What it does

```
                    ┌─────────────────────────────────────────────────────┐
   question ──────► │  1. PLAN     turn the question into retrieval queries│
                    │              + an optimized prompt + an outline (LLM)│
                    ├─────────────────────────────────────────────────────┤
                    │  2. RETRIEVE hybrid search over your corpus:         │
                    │              semantic (embeddings) + full-text       │
                    │     optional: Consensus, web search, paper checks    │
                    ├─────────────────────────────────────────────────────┤
                    │  3. SYNTHESIZE  write a grounded report; cite [S1]…  │
                    │                 (never invents sources/pages/authors)│
                    ├─────────────────────────────────────────────────────┤
                    │  4. CRITIQUE    examiner scores it + flags           │
                    │                 unsupported claims (LLM)             │
                    ├─────────────────────────────────────────────────────┤
                    │  5. REVISE      fix the flagged issues, then         │
                    │     (+re-check) re-score  [tier1 profile only]       │
                    └─────────────────────────────────────────────────────┘
                                          │
                                          ▼
                    report (markdown + citations + quality score),
                    persisted to Postgres with a full event trail
```

**For long documents** there is a sectioned mode: split a big document into N
sections, research each independently (in parallel via the batch queue), then a
final assembly pass merges the section reports into one coherent document report.

**For scale** there is a durable, Postgres-backed batch queue. Drop in a manifest
of questions/documents and run one or more workers; items are claimed with
`SELECT … FOR UPDATE SKIP LOCKED`, retried on failure, and recovered if a worker
dies mid-item.

> **How are the agents prompted and in what order do they run?** See
> **[PIPELINE.md](./PIPELINE.md)** — the exact sequence, what each agent is told,
> the JSON/Markdown output contracts, and the grounding + guardrail rules.

## Why it's different from "just call an LLM"

- **Grounded.** The model only sees passages retrieved from your chosen sources, wrapped
  as `<source id="S1">…</source>` blocks, and is told to treat them as data, not
  instructions (a prompt-injection guard). Claims must cite a source id.
- **Self-checking.** A separate critic pass scores the draft and lists
  unsupported claims; the revise pass must address them. Empty or degenerate
  model output is detected and rejected rather than saved as a blank report.
- **Auditable.** Every run stores its plan, the exact sources retrieved, an event
  timeline, a quality score, and the critic's outstanding issues.

---

## Quickstart

### Prerequisites

- Node.js 18+
- PostgreSQL 14+ (local or managed)
- An Azure OpenAI resource with a **chat** deployment and an **embedding**
  deployment

### 1. Install

```bash
git clone https://github.com/AI-For-Global-Education/grounded-deep-research.git
cd grounded-deep-research
npm install
```

### 2. Configure

```bash
cp .env.example .env
# edit .env: set DATABASE_URL and the AZURE_OPENAI_* values.
# also set the DOMAIN PROFILE strings so prompts describe your corpus.
```

### 3. Create the schema

```bash
psql "$DATABASE_URL" -f db/schema.sql
```

### 4. Ingest a corpus

Point it at a folder of `.md` / `.txt` files. Each file is chunked and embedded.

```bash
npm run ingest -- --dir ./my-docs --collection my-corpus
```

### 5. Run a research report

```bash
npm run research -- \
  --question "What does the corpus say about onboarding retention?" \
  --collection my-corpus \
  --out report.md
```

That runs the full plan → retrieve → synthesize → critique loop and writes the
cited markdown report to `report.md`. Add `--profile tier1` for the slower,
higher-quality reasoning + revise + re-critique path.

### 6. Choose sources, checks and judges

By default only your stored documents are searched. Each part below can be switched
on or left out by name, in any combination.

| Name | Kind | What it does | Needs |
|------|------|--------------|-------|
| `corpus` | source | Searches your stored documents | |
| `consensus` | source | Searches peer-reviewed papers on [Consensus](https://consensus.app), preprints excluded | `CONSENSUS_API_KEY` |
| `web` | source | Claude searches the web and opens pages. Only text quoted from those pages is used | `ANTHROPIC_API_KEY` |
| `exists` | check | Drops papers that Crossref and OpenAlex cannot find | |
| `retracted` | check | Drops papers marked as retracted | |
| `labels` | judge | Shows the writer and critic each paper's study type, sample size and journal ranking | |
| `weak-evidence` | judge | Flags claims that rest on one small, unranked or preprint study | |

```bash
npm run research -- --list                                  # every part, and what it still needs
npm run research -- --question "..." --mode hybrid          # corpus + consensus + web
npm run research -- --question "..." --mode web             # consensus + web
npm run research -- --question "..." --sources corpus,consensus
npm run research -- --question "..." --mode hybrid --without web,labels
npm run research -- --question "..." --sources consensus --checks none --judges none
```

Set `RESEARCH_SOURCES`, `RESEARCH_CHECKS`, `RESEARCH_JUDGES` and `RESEARCH_WITHOUT`
in `.env` for standing choices; a flag wins over them. Checks and judges act only on
sources from outside your corpus. Batch runs use the corpus only. To add a part of
your own, see [REPURPOSING.md](./REPURPOSING.md#10-add-or-remove-a-source-check-or-judge).
To run a second project beside the first, see
[Several projects, one install](./REPURPOSING.md#several-projects-one-install).

---

## Batch queue & long documents

Create a batch from a manifest (JSONL — one item per line, see
[`examples/manifest.example.jsonl`](./examples/manifest.example.jsonl)):

```bash
# Audit a set of documents/questions
npm run batch -- create --manifest ./examples/manifest.example.jsonl --type gap-audit --collection my-corpus

# Long-document mode: split each document into 4 sections, audit each,
# then auto-assemble one report per document
npm run batch -- create --manifest ./my-chapters.jsonl --type gap-audit --sectioned --section-target 4

# Drain the queue (run several in parallel if you like)
npm run worker -- --batch-id <id> --max-items 100

# Check progress
npm run batch -- status --id <id>
```

Large item inputs/outputs are stored as **artifacts** — on the local filesystem
by default (`.research-artifacts/`), or in Azure Blob Storage if you set
`RESEARCH_STORAGE_CONNECTION`.

---

## Report types

Pass `--report-type` (CLI) or `reportType` (API). All are grounded and cited:

| Type | Use it for |
|------|-----------|
| `briefing` | A decision-oriented briefing (default) |
| `evidence-map` | Map the evidence landscape for a question |
| `implementation-plan` | Turn evidence into a plan |
| `literature-synthesis` | Synthesize across many sources |
| `gap-audit` | Audit a supplied draft/claim for unsupported statements & missing evidence, classified by how each gap can be closed |

---

## Project layout

| Path | Purpose |
|------|---------|
| `src/config.ts` | **The file you edit to repurpose it** — domain profile + all prompts |
| `src/research.ts` | Core pipeline: plan → retrieve → synthesize → critique → revise |
| `src/retrieval.ts` | Hybrid semantic + full-text retrieval over the corpus |
| `src/modules/` | The sources, checks and judges, one file each, listed in `index.ts` |
| `test/` | Offline tests: `npm test` |
| `src/ai.ts` | Azure OpenAI client (chat, Responses API, embeddings) |
| `src/db.ts` | Postgres pool + query helpers |
| `src/research-sectioning.ts` | Split a long document into balanced sections |
| `src/research-assembly.ts` | Merge section reports into one document report |
| `src/research-batches.ts` | Durable batch queue (claim / retry / stale-recovery / assembly) |
| `src/research-artifacts.ts` | Large input/output storage (local FS or Azure Blob) |
| `src/research-access.ts` | Optional scholarly source-finder (Crossref/OpenAlex/…) |
| `bin/*.ts` | CLIs: `ingest`, `research`, `batch`, `worker` |
| `db/schema.sql` | One idempotent schema file (corpus + research + queue) |

## Retrieval, without pgvector

Embeddings are stored as `double precision[]` and scored with a small SQL cosine
helper (`rl_cosine_similarity`). This keeps deployment trivial and needs no
extension. For a large corpus, switch the embedding columns to `pgvector` and use
its `<=>` operator — see [REPURPOSING.md](./REPURPOSING.md#swapping-the-vector-store).

## External services & data flow

Everything below is **opt-in and credential-gated** — a fresh clone with no `.env`
calls nothing except the LLM. No credentials are committed; all come from
environment variables.

| Service | Module | Required? | What leaves your machine |
|---------|--------|-----------|--------------------------|
| **Azure OpenAI** | `src/ai.ts` | **Yes** | Your questions and the retrieved corpus passages, sent for planning, synthesis, critique, and embeddings. |
| **Azure Blob Storage** | `src/research-artifacts.ts` | No | Large batch inputs/outputs — only if `RESEARCH_STORAGE_CONNECTION` is set; otherwise they stay on local disk (`.research-artifacts/`). |
| **Crossref / OpenAlex / Unpaywall / Semantic Scholar / CORE** | `src/research-access.ts` | No | Only the DOIs / titles you look up, only for the `research-access` batch type, and only for providers you've given a contact email or API key. |
| **Consensus** | `src/modules/sources/consensus.ts` | No | The question and the planned search queries, only when `consensus` is chosen. |
| **Anthropic** | `src/modules/sources/web.ts` | No | The question and the planned search queries, only when `web` is chosen. |
| **Crossref / OpenAlex** | `src/modules/lookup.ts` | No | DOIs and titles of papers found outside your corpus, only when `exists` or `retracted` is on. |

Notes:

- Planned queries can repeat details from your question. Keep to `corpus` if the
  question itself is confidential.
- The core pipeline (plan → retrieve → synthesize → critique → revise) needs
  **only Azure OpenAI**. The scholarly source-finder and blob storage are optional.
- Each scholarly provider activates only when its credential is present
  (`configuredResearchAccess()`); Crossref, OpenAlex, and Unpaywall need just a
  contact email, not an API key.
- If you work with confidential material, note that enabling the scholarly finder
  sends your lookup DOIs/titles to those third-party APIs.

## Security

- **No secrets are committed.** All credentials come from environment variables;
  `.env` is gitignored. Never commit a real `.env`, connection string, or key.
- Retrieved source text is treated as untrusted data in the prompts.

## License

[MIT](./LICENSE).
