import test from "node:test";
import assert from "node:assert/strict";
import { gather, shareOut } from "../src/modules";
import { exists } from "../src/modules/checks/exists";
import { retracted } from "../src/modules/checks/retracted";
import type { Evidence, SourceModule } from "../src/modules/types";
import { fakeFetch, paper, registries, stored } from "./helpers";

const REAL = { doi: "10.1000/real", title: "How students plan their work before using generative tools" };
const input = { question: "q", queries: ["q"], collection: "default", limit: 6 };
const source = (name: string, found: Evidence[] | Error): SourceModule => ({
  name,
  about: "",
  needs: [],
  search: async () => {
    if (found instanceof Error) throw found;
    return { found, warnings: [] };
  },
});
const reasons = (result: { dropped: Array<{ reason: string }> }) => result.dropped.map((drop) => drop.reason);

test("a real paper passes, by DOI and by title", async () => {
  const fake = registries([REAL]);
  const items = [paper(REAL.title, { doi: REAL.doi }), paper(REAL.title)];
  assert.deepEqual(reasons(await exists.check(items)), []);
  assert.equal(items[1].facts!.doi, REAL.doi, "a title match fills in the DOI");
  fake.restore();
});

test("a title one word away from a real one is dropped", async () => {
  const fake = registries([REAL]);
  const result = await exists.check([paper("How teachers plan their work before using generative tools")]);
  assert.deepEqual(reasons(result), ["not found in Crossref or OpenAlex"]);
  fake.restore();
});

test("a DOI that belongs to another paper is dropped", async () => {
  const fake = registries([REAL]);
  const result = await exists.check([paper("Soil bacteria in alpine lakes", { doi: REAL.doi })]);
  assert.match(reasons(result)[0], /its DOI belongs to/);
  fake.restore();
});

test("a registry that is down is reported as an error, not as a missing paper", async () => {
  const fake = registries([], { openalex: true });
  const result = await exists.check([paper("An unknown paper about five things", { doi: "10.1000/unknown" })]);
  assert.match(reasons(result)[0], /could not be checked \(OpenAlex: code 404\)/);
  fake.restore();
});

test("one registry is enough when it has the paper", async () => {
  const fake = registries([{ ...REAL, retracted: true }], { openalex: true });
  const item = paper(REAL.title, { doi: REAL.doi });
  assert.deepEqual(reasons(await exists.check([item])), []);
  assert.deepEqual(reasons(await retracted.check([item])), ["retracted"]);
  fake.restore();
});

test("a web page is kept when no registry knows it, and dropped when it is a retracted paper", async () => {
  const fake = registries([{ ...REAL, retracted: true }]);
  const report = paper("A national survey of students and their tools", { kind: "web" });
  const article = paper(`${REAL.title} - Some Publisher`, { kind: "web" });
  assert.deepEqual(reasons(await exists.check([report])), []);
  const result = await retracted.check([report, article]);
  assert.deepEqual(result.dropped.map((drop) => drop.item), [article]);
  fake.restore();
});

test("an opened paper with a junk page title is kept, and takes its registered title", async () => {
  const fake = registries([REAL]);
  const opened = paper("EDITED BY A. Person REVIEWED BY B. Person", { kind: "web", doi: REAL.doi });
  const unknown = paper("A page", { kind: "web", doi: "10.1000/not-a-doi" });
  const result = await gather({ sources: [source("web", [opened, unknown])], checks: [retracted, exists] }, input);
  fake.restore();
  assert.deepEqual(reasons(result), []);
  assert.deepEqual([opened.article_title, opened.facts!.kind], [REAL.title, "paper"]);
  assert.deepEqual([unknown.facts!.doi, unknown.facts!.kind], [null, "web"]);
});

test("a preprint that was later published counts as the published paper", async () => {
  const early = { doi: "10.48550/arxiv.2511.01234", title: REAL.title, preprint: true };
  const open = () => paper(REAL.title, { kind: "web", doi: early.doi, is_preprint: true });
  const [published, only] = [open(), open()];
  let fake = registries([early, REAL]);
  await retracted.check([published]);
  fake.restore();
  fake = registries([early]);
  await retracted.check([only]);
  fake.restore();
  assert.deepEqual([published.facts!.doi, published.facts!.is_preprint], [REAL.doi, false]);
  assert.deepEqual([only.facts!.doi, only.facts!.is_preprint], [early.doi, true]);
});

test("stored documents are never checked, and no checks means no lookups", async () => {
  const fake = fakeFetch(() => ({ status: 500, body: {} }));
  const own = await gather({ sources: [source("corpus", [stored("Mine")])], checks: [exists, retracted] }, input);
  const unchecked = await gather({ sources: [source("consensus", [paper("Any")])], checks: [] }, input);
  assert.deepEqual([own.evidence.length, unchecked.evidence.length, fake.asked.length], [1, 1, 0]);
  fake.restore();
});

test("one source failing does not stop the others", async () => {
  const result = await gather(
    { sources: [source("corpus", [stored("Mine")]), source("web", new Error("offline"))], checks: [] },
    input
  );
  assert.deepEqual(result.counts, { corpus: 1, web: 0 });
  assert.deepEqual(result.warnings, ["web failed: offline"]);
});

test("places are shared between sources, and the same paper is used once", async () => {
  const many = Array.from({ length: 20 }, (_, i) => stored(`Stored ${i}`));
  assert.deepEqual(shareOut([many, [paper("A"), paper("B")]], 6).map((item) => item.article_title), [
    "Stored 0", "A", "Stored 1", "B", "Stored 2", "Stored 3",
  ]);
  const twice = await gather(
    { sources: [source("consensus", [paper("Same Title")]), source("web", [paper("Same title.", { found_by: "web" })])], checks: [] },
    input
  );
  assert.deepEqual(twice.counts, { consensus: 1, web: 0 });
});
