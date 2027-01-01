import type { Evidence, SourceFacts } from "../src/modules/types";

export function paper(title: string, facts: Partial<SourceFacts> = {}): Evidence {
  return {
    id: `consensus:${title}`,
    article_title: title,
    chunk_title: "Abstract",
    body: "An abstract.",
    score: 1,
    facts: {
      kind: "paper",
      found_by: "consensus",
      doi: null,
      url: null,
      authors: [],
      year: 2025,
      journal: "A Journal",
      study_type: null,
      sample_size: null,
      journal_quartile: 1,
      is_preprint: false,
      ...facts,
    },
  };
}

export function stored(title: string): Evidence {
  return { id: title, article_title: title, chunk_title: title, body: "Stored text.", score: 1 };
}

type Reply = { status?: number; body: any };

/** Replaces fetch for one test and returns the list of addresses it was asked for. */
export function fakeFetch(reply: (url: URL) => Reply): { asked: URL[]; restore: () => void } {
  const real = globalThis.fetch;
  const asked: URL[] = [];
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input));
    asked.push(url);
    const { status = 200, body } = reply(url);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { asked, restore: () => void (globalThis.fetch = real) };
}

/** A pretend Crossref and OpenAlex holding these papers. */
export function registries(
  papers: Array<{ doi: string; title: string; retracted?: boolean; preprint?: boolean }>,
  down: { crossref?: boolean; openalex?: boolean } = {}
) {
  return fakeFetch((url) => {
    const isCrossref = url.hostname.includes("crossref");
    if (isCrossref ? down.crossref : down.openalex) return { status: 404, body: {} };
    const query = decodeURIComponent(url.search).toLowerCase();
    const byDoi = query.includes("doi:10.");
    const hits = papers.filter((item) => !byDoi || query.includes(item.doi));
    return isCrossref
      ? { body: { message: { items: hits.map((hit) => ({ DOI: hit.doi, title: [hit.title], type: hit.preprint ? "posted-content" : "journal-article", "updated-by": hit.retracted ? [{ type: "retraction" }] : [] })) } } }
      : { body: { results: hits.map((hit) => ({ doi: `https://doi.org/${hit.doi}`, title: hit.title, type: hit.preprint ? "preprint" : "article", is_retracted: !!hit.retracted })) } };
  });
}
