import { normalizeDoi } from "../../research-access";
import { sleep } from "../text";
import type { Evidence, SourceModule } from "../types";

const SEARCH_URL = "https://api.consensus.app/v1/search";
/** Self-serve plans allow one request a second. */
const PAUSE_MS = 1100;
/** Up to 100 papers cost the same as one, so this is about relevance, not usage. */
const PER_QUERY = 20;

/** An error that will repeat for every query, so the remaining ones are not sent. */
class StopSearching extends Error {}

async function searchOnce(query: string): Promise<any[]> {
  const url = new URL(SEARCH_URL);
  url.searchParams.set("query", query.slice(0, 400));
  url.searchParams.set("page_size", String(PER_QUERY));
  url.searchParams.set("exclude_preprints", "true");
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      headers: { "x-api-key": process.env.CONSENSUS_API_KEY || "" },
      signal: AbortSignal.timeout(30_000),
    });
    const body: any = await response.json().catch(() => null);
    if (response.ok) {
      if (!Array.isArray(body?.results)) throw new Error("the reply had no list of results");
      return body.results;
    }
    const said = JSON.stringify(body?.detail ?? body ?? "").slice(0, 200);
    if (response.status === 429 && /usage|limit reached|action_url/i.test(JSON.stringify(body || ""))) {
      throw new StopSearching("this month's allowance is used up");
    }
    if ([401, 402, 403].includes(response.status)) {
      throw new StopSearching(`refused with code ${response.status}: ${said}`);
    }
    if ((response.status === 429 || response.status >= 500) && attempt < 2) {
      await sleep(Math.max(1, Number(response.headers.get("retry-after")) || 2) * 1000);
      continue;
    }
    throw new Error(`code ${response.status}: ${said}`);
  }
}

export function fromConsensus(paper: any): Evidence | null {
  const title = String(paper?.title || "").trim();
  const abstract = String(paper?.abstract || "").trim();
  if (!title || !abstract) return null;
  const doi = normalizeDoi(paper.doi)?.toLowerCase() || null;
  const authors: string[] = Array.isArray(paper.authors) ? paper.authors.map(String) : [];
  const year = Number(paper.publish_year) || null;
  const excerpts: string[] = Array.isArray(paper.full_text_chunks) ? paper.full_text_chunks.map(String) : [];
  const url = doi ? `https://doi.org/${doi}` : paper.url || null;
  const who = authors.length > 2 ? `${authors[0]} et al.` : authors.join(" and ");
  return {
    id: `consensus:${paper.paper_id || doi || title}`,
    article_title: title,
    chunk_title: excerpts.length ? "Abstract and excerpts" : "Abstract",
    body: [abstract, ...excerpts].join("\n\n"),
    source_filename: [who, year ? `(${year})` : "", paper.journal_name, url].filter(Boolean).join(" "),
    source_uri: url,
    score: 0,
    facts: {
      kind: "paper",
      found_by: "consensus",
      doi,
      url,
      authors,
      year,
      journal: paper.journal_name || null,
      study_type: paper.study_type || null,
      sample_size: Number(paper.sample_size) || null,
      journal_quartile: Number(paper.sjr_best_quartile) || null,
      is_preprint: typeof paper.is_preprint === "boolean" ? paper.is_preprint : null,
    },
  };
}

export const consensus: SourceModule = {
  name: "consensus",
  about: "Peer-reviewed papers from Consensus, preprints excluded",
  needs: ["CONSENSUS_API_KEY"],
  async search({ queries, limit }) {
    const byId = new Map<string, Evidence>();
    const warnings: string[] = [];
    for (let i = 0; i < queries.length; i++) {
      if (i) await sleep(PAUSE_MS);
      try {
        const papers = await searchOnce(queries[i]);
        papers.forEach((paper, rank) => {
          const item = fromConsensus(paper);
          if (!item) return;
          const kept = byId.get(item.id) || item;
          // A paper found high up, or by several queries, ranks first.
          kept.score += 1 / (10 + rank);
          byId.set(item.id, kept);
        });
      } catch (err: any) {
        const message = String(err?.message || err).slice(0, 240);
        if (err instanceof StopSearching) {
          warnings.push(`Consensus: ${message}. ${queries.length - i} of ${queries.length} searches were not run.`);
          break;
        }
        warnings.push(`Consensus search failed for "${queries[i].slice(0, 100)}": ${message}`);
      }
    }
    return {
      found: [...byId.values()].sort((a, b) => b.score - a.score).slice(0, limit),
      warnings,
    };
  },
};
