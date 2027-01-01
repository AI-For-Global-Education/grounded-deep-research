# AGENTS.md

## What this is
A TypeScript (Node.js 18+) pipeline. It loads documents into PostgreSQL, then answers a
question with a cited report: plan, retrieve, write, critique, revise. The CLIs are in bin/.

## Set it up for a user
1. Check `node --version` is 18 or later. Ask the user for a PostgreSQL 14+ connection string
   and an Azure OpenAI chat deployment and embedding deployment. Never invent these values.
   If they have no Azure OpenAI resource yet, take them through Microsoft's guide one step at
   a time and say what each value is for as you ask for it:
   https://learn.microsoft.com/en-us/azure/foundry-classic/openai/how-to/create-resource
2. `npm install`
3. `cp .env.example .env`, then fill in DATABASE_URL, AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY,
   AZURE_OPENAI_DEPLOYMENT and AZURE_OPENAI_EMBEDDING_DEPLOYMENT. Set the RESEARCH_* lines to
   describe the user's documents.
4. `psql "$DATABASE_URL" -f db/schema.sql`
5. `npm run ingest -- --dir <folder> --collection <name>` (reads .md, .markdown, .txt)
6. `npm run research -- --question "<question>" --collection <name> --out report.md`

## Rules
- Never commit .env or any key, connection string or token.
- Domain wording belongs in src/config.ts or the RESEARCH_* variables, not in the pipeline code.
- For a provider other than Azure OpenAI, change only src/ai.ts and keep its function signatures.
- The paper finder (batch type research-access) sends DOIs and titles to Crossref, OpenAlex,
  Unpaywall, Semantic Scholar and CORE. Turn it on only if the user wants that.
- Sources, checks and judges live in src/modules, one file each. `npm run research -- --list`
  shows them. Turn on `consensus` or `web` only if the user wants questions sent to those services.
- Check every change with `npm run typecheck` and `npm test`.
