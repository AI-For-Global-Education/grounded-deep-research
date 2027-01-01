# Using it on your own computer for a book

Ask questions of your sources, and check a chapter against them. These steps are for a
Mac. Your files, the database and the reports stay on your computer. Passages and chapter
text are sent to your Azure OpenAI models. See
[what leaves your machine](./README.md#external-services--data-flow).

## Once per computer

```bash
brew install node postgresql@18 pandoc poppler
brew services start postgresql@18
```

Follow steps 1 and 2 of the [Quickstart](./README.md#quickstart) and put your keys in `.env`.

## Once per book

1. Make a folder for the book, outside this one:

   ```bash
   mkdir -p ~/"Documents/My Book"/{originals,sources,chapters,reports}
   ```

2. Save these settings in this folder as `.env.mybook`. Git ignores the file.

   ```bash
   BOOK="$HOME/Documents/My Book"
   DATABASE_URL=postgresql://localhost/mybook
   DATABASE_SSL=disable
   RESEARCH_PRODUCT_NAME="My Book Research"
   RESEARCH_AUDIENCE="the author of a book on public libraries"
   RESEARCH_DOMAIN_DESCRIPTION="sources on the history of public libraries"
   RESEARCH_DEFAULT_COLLECTION=mybook
   RESEARCH_STYLE_GUIDE_PATH=
   RESEARCH_ARTIFACT_LOCAL_ROOT="$BOOK/reports"
   ```

   To have reports follow a style guide, put the path of a Markdown file in
   `RESEARCH_STYLE_GUIDE_PATH`.

3. Make the database:

   ```bash
   createdb mybook
   psql -d mybook -f db/schema.sql
   ```

## Every time you start

Open a new Terminal window for each book, go to this folder and load its settings:

```bash
set -a; source .env.mybook; set +a
```

The rest of this page uses that window.

## Add your sources

Put Word and PDF files in `originals`, then convert and store them:

```bash
for f in "$BOOK"/originals/*; do
  name=$(basename "$f")
  case "$f" in
    *.docx) pandoc "$f" -t gfm --wrap=none -o "$BOOK/sources/${name%.*}.md" ;;
    *.pdf)  pdftotext "$f" "$BOOK/sources/${name%.*}.txt" ;;
  esac
done
wc -w "$BOOK"/sources/*
npm run ingest -- --dir "$BOOK/sources" --collection mybook
```

- A PDF with almost no words in that count is a scan. Run text recognition on it first.
- Keep your own chapters out of `sources`. Otherwise reports cite your draft as evidence.
- Running the last line again adds new files and skips unchanged ones.

**If you change a source,** remove the stored copy before you store it again. Otherwise
both versions are searched:

```bash
psql "$DATABASE_URL" -v f="Harbour trial.md" <<'SQL'
DELETE FROM knowledge_chunks WHERE source_id IN
  (SELECT id FROM knowledge_sources WHERE source_uri = :'f');
DELETE FROM knowledge_sources WHERE source_uri = :'f';
SQL
```

## Ask a question

From your sources only:

```bash
npm run research -- --question "..." --out "$BOOK/reports/answer.md"
```

From your sources, peer-reviewed papers and the web:

```bash
npm run research -- --question "..." --mode hybrid --out "$BOOK/reports/answer.md"
```

With `--mode hybrid`, your question and the search queries also go to Consensus and
Anthropic. Leave unpublished details out of the question.
Other combinations are in [Choose sources, checks and judges](./README.md#6-choose-sources-checks-and-judges).

## Check a chapter against your sources

Put the Word files in `chapters`. Convert them and list them for checking:

```bash
for f in "$BOOK"/chapters/*.docx; do pandoc "$f" -t gfm --wrap=none -o "${f%.docx}.md"; done

node -e '
const fs = require("fs"), path = require("path");
const [out, ...files] = process.argv.slice(1);
fs.writeFileSync(out, JSON.stringify(files.map((f) => ({
  title: path.basename(f, ".md"), reportText: fs.readFileSync(f, "utf8") }))));
' "$BOOK/chapters.json" "$BOOK"/chapters/*.md

npm run batch -- create --manifest "$BOOK/chapters.json" --type gap-audit \
  --collection mybook --sectioned
```

The last command prints a `npm run worker` line. Run it to do the checking. To go faster,
run the same line in a second window with the same settings loaded. Keep every window open
until its command ends, because the last one to finish writes the chapter report.

The finished reports are in `reports/batches/<batch id>/assembly`, one per chapter. They
list the claims your sources do not support, and how each gap could be closed. Chapters
are checked against your stored sources only, never Consensus or the web.
