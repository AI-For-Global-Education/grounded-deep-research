import { doiIn, normalTitle } from "./text";
import type { Evidence } from "./types";

/**
 * Looks sources up in Crossref and OpenAlex. Both are free and need no key.
 * A failed request is reported as "error", never as "missing": a registry being
 * down must not look like a paper that does not exist.
 */
export type PaperRecord = { doi: string; title: string; retracted: boolean; preprint: boolean };
export type Lookup =
  | { status: "found"; record: PaperRecord }
  | { status: "missing" }
  | { status: "error"; message: string };

type Answer = { records: PaperRecord[]; error: string | null };
const BATCH = 40;
const done = new WeakMap<Evidence, Lookup>();

async function getJson(url: URL): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      headers: { "User-Agent": "grounded-deep-research/0.1" },
      signal: AbortSignal.timeout(30_000),
    });
    if (response.ok) return response.json();
    if ((response.status === 429 || response.status >= 500) && attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
      continue;
    }
    throw new Error(`code ${response.status}`);
  }
}

async function ask(name: string, url: URL, read: (body: any) => PaperRecord[]): Promise<Answer> {
  try {
    return { records: read(await getJson(url)), error: null };
  } catch (err: any) {
    return { records: [], error: `${name}: ${String(err?.message || err).slice(0, 120)}` };
  }
}

function crossref(params: Record<string, string>): Promise<Answer> {
  const url = new URL("https://api.crossref.org/works");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return ask("Crossref", url, (body) =>
    body.message.items.map((work: any) => ({
      doi: String(work.DOI || "").toLowerCase(),
      title: String(work.title?.[0] || ""),
      retracted: (work["updated-by"] || []).some((update: any) => update.type === "retraction"),
      preprint: work.type === "posted-content",
    }))
  );
}

function openAlex(filter: string): Promise<Answer> {
  const url = new URL("https://api.openalex.org/works");
  url.searchParams.set("filter", filter);
  url.searchParams.set("per-page", "50");
  url.searchParams.set("select", "doi,title,type,is_retracted");
  if (process.env.OPENALEX_API_KEY) url.searchParams.set("api_key", process.env.OPENALEX_API_KEY);
  return ask("OpenAlex", url, (body) =>
    body.results.map((work: any) => ({
      doi: doiIn(work.doi) || "",
      title: String(work.title || ""),
      retracted: work.is_retracted === true,
      preprint: work.type === "preprint",
    }))
  );
}

function combine(answers: Answer[], matches: (record: PaperRecord) => boolean): Lookup {
  const hits = answers.flatMap((answer) => answer.records).filter(matches);
  if (hits.length) {
    // The same paper can be registered as a preprint and as a journal article: prefer the article.
    const preprints = new Set(hits.filter((hit) => hit.preprint).map((hit) => hit.doi));
    const best = hits.find((hit) => !preprints.has(hit.doi)) || hits[0];
    return {
      status: "found",
      record: { ...best, preprint: preprints.has(best.doi), retracted: hits.some((hit) => hit.retracted) },
    };
  }
  const errors = answers.map((answer) => answer.error).filter(Boolean);
  return errors.length ? { status: "error", message: errors.join("; ") } : { status: "missing" };
}

const plainTitle = (title: string) => normalTitle(title).replace(/^retracted( article)? /, "");

/** A page title often ends with the site's name: "Title - Publisher" or "Title | Journal". */
function titleVariants(title: string): string[] {
  const parts = [title, title.split(" | ")[0], title.replace(/ [-–—] [^-–—]+$/, "")].map(plainTitle);
  // Short titles are too common to identify a paper.
  return [...new Set(parts)].filter((part) => part.split(" ").length >= 5);
}

async function byTitle(item: Evidence): Promise<Lookup> {
  const variants = titleVariants(item.article_title || "");
  if (!variants.length) return { status: "missing" };
  const words = variants[variants.length - 1];
  const answers = await Promise.all([
    crossref({ "query.bibliographic": words, rows: "5" }),
    openAlex(`title.search:${words}`),
  ]);
  return combine(answers, (record) => variants.includes(plainTitle(record.title)));
}

/** Looks up every item once. A match also fills in the DOI, preprint and retraction facts. */
export async function lookUp(items: Evidence[]): Promise<Map<Evidence, Lookup>> {
  const todo = items.filter((item) => item.facts && !done.has(item));
  // A comma or bar inside a DOI would split the batch filter, so those go by title.
  const withDoi = todo.filter((item) => item.facts!.doi && !/[,|]/.test(item.facts!.doi));
  for (let i = 0; i < withDoi.length; i += BATCH) {
    const batch = withDoi.slice(i, i + BATCH);
    const dois = [...new Set(batch.map((item) => item.facts!.doi!.toLowerCase()))];
    const answers = await Promise.all([
      crossref({ filter: dois.map((doi) => `doi:${doi}`).join(","), rows: "100" }),
      openAlex(`doi:${dois.join("|")}`),
    ]);
    for (const item of batch) {
      done.set(item, combine(answers, (record) => record.doi === item.facts!.doi!.toLowerCase()));
    }
  }
  // Crossref refuses parallel searches, so titles go one at a time.
  for (const item of todo) {
    const sofar = done.get(item);
    if (!sofar || (sofar.status === "missing" && item.facts!.kind === "web")) {
      done.set(item, await byTitle(item));
    } else if (sofar.status === "found" && sofar.record.preprint) {
      const published = await byTitle({ ...item, article_title: sofar.record.title });
      if (published.status === "found" && !published.record.preprint) done.set(item, published);
    }
  }
  for (const item of todo) {
    const result = done.get(item)!;
    if (result.status === "missing" && item.facts!.kind === "web") item.facts = { ...item.facts!, doi: null };
    if (result.status !== "found") continue;
    // A page's own title can be anything, so an opened paper takes the registered one.
    if (item.facts!.kind === "web" && result.record.title) item.article_title = result.record.title;
    item.facts = {
      ...item.facts!,
      kind: "paper",
      doi: result.record.doi || item.facts!.doi,
      is_preprint: result.record.preprint,
      retracted: result.record.retracted,
    };
  }
  return new Map(items.filter((item) => done.has(item)).map((item) => [item, done.get(item)!]));
}
