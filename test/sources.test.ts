import test from "node:test";
import assert from "node:assert/strict";
import { consensus } from "../src/modules/sources/consensus";
import { evidenceFromReply } from "../src/modules/sources/web";
import { fakeFetch } from "./helpers";

const RESULT = { paper_id: "w:1", title: "A study", abstract: "What it found.", doi: "10.1000/A", publish_year: 2025, study_type: "rct", sample_size: 40, sjr_best_quartile: null, is_preprint: false, full_text_chunks: ["Section: Results | More."] };
const input = (queries: string[]) => ({ question: "q", queries, collection: "default", limit: 10 });

test("Consensus papers keep their study facts, and preprints are excluded", async () => {
  const fake = fakeFetch(() => ({ body: { results: [RESULT, { title: "No abstract" }] } }));
  const { found } = await consensus.search(input(["one"]));
  fake.restore();
  assert.equal(found.length, 1);
  assert.equal(found[0].body, "What it found.\n\nSection: Results | More.");
  assert.equal(found[0].facts!.sample_size, 40);
  assert.equal(found[0].facts!.journal_quartile, null);
  assert.equal(fake.asked[0].searchParams.get("exclude_preprints"), "true");
});

test("a used-up allowance stops the search and says so", async () => {
  const fake = fakeFetch(() => ({ status: 429, body: { detail: "Monthly usage limit reached", action_url: "x" } }));
  const { found, warnings } = await consensus.search(input(["one", "two", "three"]));
  fake.restore();
  assert.equal(found.length, 0);
  assert.equal(fake.asked.length, 1);
  assert.match(warnings[0], /allowance is used up. 3 of 3 searches were not run/);
});

const page = (url: string, text: string | null) => ({
  type: "web_fetch_tool_result",
  content: { type: "web_fetch_result", url, content: { title: null, source: text === null ? { type: "base64" } : { type: "text", data: text } } },
});

test("only words copied from an opened page become evidence", () => {
  const found = evidenceFromReply([
    { type: "web_search_tool_result", content: [{ url: "https://a.org/r", title: "The Report" }] },
    { type: "web_fetch_tool_result", content: { type: "web_fetch_tool_result_error", error_code: "url_not_accessible" } },
    page("https://a.org/r", "Most staff had no training."),
    page("https://b.org/file.pdf", null),
    {
      type: "text",
      text: "Claude's own summary.",
      citations: [
        { type: "char_location", document_index: 0, cited_text: "Most staff had no training." },
        { type: "char_location", document_index: 0, cited_text: "Words that are not on the page." },
        { type: "char_location", document_index: 1, cited_text: "Most staff had no training." },
        { type: "page_location", document_index: 1, cited_text: "Policies vary.", start_page_number: 7 },
      ],
    },
  ]);
  const [arxiv] = evidenceFromReply([
    page("https://arxiv.org/pdf/2511.01234v2", "A finding."),
    { type: "text", text: "", citations: [{ type: "char_location", document_index: 0, cited_text: "A finding." }] },
  ]);
  assert.deepEqual([arxiv.facts!.doi, arxiv.facts!.is_preprint], ["10.48550/arxiv.2511.01234", true]);
  assert.deepEqual(found.map((item) => [item.article_title, item.body]), [
    ["The Report", "Most staff had no training."],
    ["https://b.org/file.pdf", "[p. 7] Policies vary."],
  ]);
});
