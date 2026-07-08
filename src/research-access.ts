/**
 * Optional "find the source" enrichment. Given a DOI or a title, it queries a
 * set of open scholarly APIs (Crossref, Unpaywall, OpenAlex, Semantic Scholar,
 * CORE) and returns candidate records with open-access PDF links where known.
 * Each provider only activates when its credential / contact email is present.
 *
 * This is used by the "research-access" batch type. If you don't do scholarly
 * work, you can ignore this module entirely.
 */

export type ResearchAccessProvider =
  | "crossref"
  | "unpaywall"
  | "openalex"
  | "semantic-scholar"
  | "core";

export type ResearchAccessQuery = {
  doi?: string | null;
  title?: string | null;
  year?: number | null;
  limit?: number | null;
};

export type ResearchCandidate = {
  provider: ResearchAccessProvider;
  provider_id: string | null;
  doi: string | null;
  title: string;
  year: number | null;
  authors: string[];
  venue: string | null;
  url: string | null;
  pdf_url: string | null;
  is_open_access: boolean | null;
  cited_by_count: number | null;
  reference_count: number | null;
  confidence: "high" | "medium" | "low";
  notes: string[];
};

export type ResearchAccessResult = {
  configured: Record<ResearchAccessProvider, boolean>;
  query: {
    doi: string | null;
    title: string | null;
    year: number | null;
    limit: number;
  };
  candidates: ResearchCandidate[];
  provider_errors: Array<{ provider: ResearchAccessProvider; error: string }>;
};

const DEFAULT_LIMIT = 5;
const CROSSREF_BASE = "https://api.crossref.org";
const UNPAYWALL_BASE = "https://api.unpaywall.org/v2";
const OPENALEX_BASE = "https://api.openalex.org";
const SEMANTIC_SCHOLAR_BASE = "https://api.semanticscholar.org/graph/v1";
const CORE_BASE = "https://api.core.ac.uk/v3";

let lastSemanticScholarAt = 0;
let lastSemanticScholarUnauthenticatedAt = 0;
let semanticScholarKeyRejected = false;

function env(name: string): string | null {
  const value = process.env[name]?.trim();
  return value || null;
}

function contactEmail(): string | null {
  return env("RESEARCH_CONTACT_EMAIL") || env("CROSSREF_MAILTO") || env("UNPAYWALL_EMAIL");
}

function semanticScholarApiKey(): string | null {
  if (env("SEMANTIC_SCHOLAR_DISABLE_KEY") === "1") return null;
  return env("SEMANTIC_SCHOLAR_API_KEY");
}

function semanticScholarAllowsUnauthenticated(): boolean {
  return env("SEMANTIC_SCHOLAR_ALLOW_UNAUTHENTICATED") === "1";
}

function semanticScholarAllowsUnauthenticatedSearch(): boolean {
  return env("SEMANTIC_SCHOLAR_ALLOW_UNAUTHENTICATED_SEARCH") === "1";
}

export function configuredResearchAccess(): Record<ResearchAccessProvider, boolean> {
  return {
    crossref: Boolean(contactEmail()),
    unpaywall: Boolean(env("UNPAYWALL_EMAIL") || contactEmail()),
    openalex: Boolean(env("OPENALEX_API_KEY") || contactEmail()),
    "semantic-scholar": Boolean(semanticScholarApiKey()) || semanticScholarAllowsUnauthenticated(),
    core: Boolean(env("CORE_API_KEY")),
  };
}

export function normalizeDoi(value: string | null | undefined): string | null {
  if (!value) return null;
  const clean = value
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "")
    .replace(/\s+/g, "");
  return /^10\.\d{4,9}\/\S+$/i.test(clean) ? clean : null;
}

function normalizeTitle(value: string | null | undefined): string | null {
  const clean = String(value || "").replace(/\s+/g, " ").trim();
  return clean.length >= 4 ? clean.slice(0, 300) : null;
}

function clampLimit(value: number | null | undefined): number {
  if (!Number.isFinite(value || NaN)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(10, Math.floor(Number(value))));
}

function intValue(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function doiFromExternalIds(value: any): string | null {
  return normalizeDoi(value?.DOI || value?.doi || value?.externalIds?.DOI);
}

function uniqueStrings(values: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const clean = value.replace(/\s+/g, " ").trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
  }
  return out.slice(0, 12);
}

function crossrefAuthors(work: any): string[] {
  if (!Array.isArray(work?.author)) return [];
  return uniqueStrings(
    work.author.map((author: any) =>
      [author.given, author.family].filter(Boolean).join(" ").trim()
    )
  );
}

function crossrefYear(work: any): number | null {
  const parts =
    work?.published?.["date-parts"] ||
    work?.["published-print"]?.["date-parts"] ||
    work?.["published-online"]?.["date-parts"] ||
    work?.issued?.["date-parts"];
  return intValue(parts?.[0]?.[0]);
}

function addParams(url: URL, params: Record<string, string | null | undefined>) {
  for (const [key, value] of Object.entries(params)) {
    if (value) url.searchParams.set(key, value);
  }
}

async function fetchJson(url: URL, options: RequestInit = {}, timeoutMs = 20000): Promise<any> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        ...(options.headers || {}),
      },
    });
    if (!response.ok) {
      throw new Error(`${response.status} ${response.statusText}`.trim());
    }
    return response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchJsonWithRetryAfter(
  url: URL,
  options: RequestInit = {},
  timeoutMs = 20000,
  retryAfterMs = 0
): Promise<any> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        ...(options.headers || {}),
      },
    });
    if (response.ok) return response.json();
    if (response.status === 429 && retryAfterMs > 0) {
      const retryAfter = Number(response.headers.get("retry-after"));
      clearTimeout(timeout);
      const delayMs = Number.isFinite(retryAfter)
        ? Math.max(retryAfterMs, retryAfter * 1000)
        : retryAfterMs;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return fetchJson(url, options, timeoutMs);
    }
    throw new Error(`${response.status} ${response.statusText}`.trim());
  } finally {
    clearTimeout(timeout);
  }
}

async function semanticScholarThrottle() {
  const delayMs = Math.max(1100, Number(env("SEMANTIC_SCHOLAR_RATE_LIMIT_MS") || 1200));
  const elapsed = Date.now() - lastSemanticScholarAt;
  if (elapsed < delayMs) {
    await new Promise((resolve) => setTimeout(resolve, delayMs - elapsed));
  }
  lastSemanticScholarAt = Date.now();
}

async function semanticScholarUnauthenticatedThrottle() {
  const delayMs = Math.max(3500, Number(env("SEMANTIC_SCHOLAR_UNAUTH_RATE_LIMIT_MS") || 4000));
  const elapsed = Date.now() - lastSemanticScholarUnauthenticatedAt;
  if (elapsed < delayMs) {
    await new Promise((resolve) => setTimeout(resolve, delayMs - elapsed));
  }
  lastSemanticScholarUnauthenticatedAt = Date.now();
}

async function fetchSemanticScholarJson(
  url: URL,
  apiKey: string | null,
  options: { allowUnauthenticatedFallback?: boolean } = {}
): Promise<any> {
  const retryAfterMs = Math.max(0, Number(env("SEMANTIC_SCHOLAR_RETRY_AFTER_MS") || 65000));
  const allowUnauthenticatedFallback = options.allowUnauthenticatedFallback !== false;
  if (!apiKey) {
    await semanticScholarUnauthenticatedThrottle();
    return fetchJsonWithRetryAfter(url, {}, 20000, retryAfterMs);
  }
  if (semanticScholarKeyRejected) {
    if (!allowUnauthenticatedFallback) {
      throw new Error("403 Semantic Scholar API key rejected");
    }
    await semanticScholarUnauthenticatedThrottle();
    return fetchJsonWithRetryAfter(url, {}, 20000, retryAfterMs);
  }
  try {
    return await fetchJsonWithRetryAfter(url, { headers: { "x-api-key": apiKey } }, 20000, retryAfterMs);
  } catch (err: any) {
    const message = String(err?.message || err);
    if (!/^403\b/.test(message)) throw err;
    semanticScholarKeyRejected = true;
    if (!allowUnauthenticatedFallback) throw err;
    await semanticScholarUnauthenticatedThrottle();
    return fetchJsonWithRetryAfter(url, {}, 20000, retryAfterMs);
  }
}

function fromCrossref(work: any, confidence: ResearchCandidate["confidence"]): ResearchCandidate {
  const title = firstString(work?.title?.[0], work?.["container-title"]?.[0], "Untitled Crossref record")!;
  const doi = normalizeDoi(work?.DOI);
  return {
    provider: "crossref",
    provider_id: doi,
    doi,
    title,
    year: crossrefYear(work),
    authors: crossrefAuthors(work),
    venue: firstString(work?.["container-title"]?.[0], work?.publisher),
    url: firstString(work?.URL, doi ? `https://doi.org/${doi}` : null),
    pdf_url: null,
    is_open_access: null,
    cited_by_count: intValue(work?.["is-referenced-by-count"]),
    reference_count: Array.isArray(work?.reference) ? work.reference.length : null,
    confidence,
    notes: ["Crossref canonical metadata"],
  };
}

function fromUnpaywall(work: any): ResearchCandidate {
  const best = work?.best_oa_location || {};
  const doi = normalizeDoi(work?.doi);
  return {
    provider: "unpaywall",
    provider_id: doi,
    doi,
    title: firstString(work?.title, "Untitled Unpaywall record")!,
    year: intValue(work?.year),
    authors: uniqueStrings((work?.z_authors || []).map((author: any) => [author.given, author.family].filter(Boolean).join(" "))),
    venue: firstString(work?.journal_name, work?.publisher),
    url: firstString(best?.url_for_landing_page, best?.url, doi ? `https://doi.org/${doi}` : null),
    pdf_url: firstString(best?.url_for_pdf),
    is_open_access: typeof work?.is_oa === "boolean" ? work.is_oa : null,
    cited_by_count: null,
    reference_count: null,
    confidence: "high",
    notes: [best?.host_type ? `OA host: ${best.host_type}` : "Open-access lookup"],
  };
}

function fromOpenAlex(work: any, confidence: ResearchCandidate["confidence"]): ResearchCandidate {
  const doi = normalizeDoi(work?.doi);
  return {
    provider: "openalex",
    provider_id: firstString(work?.id),
    doi,
    title: firstString(work?.title, work?.display_name, "Untitled OpenAlex record")!,
    year: intValue(work?.publication_year),
    authors: uniqueStrings(
      (work?.authorships || []).map((authorship: any) => authorship?.author?.display_name)
    ),
    venue: firstString(work?.primary_location?.source?.display_name, work?.host_venue?.display_name),
    url: firstString(work?.primary_location?.landing_page_url, work?.doi, work?.id),
    pdf_url: firstString(work?.best_oa_location?.pdf_url, work?.primary_location?.pdf_url),
    is_open_access: typeof work?.open_access?.is_oa === "boolean" ? work.open_access.is_oa : null,
    cited_by_count: intValue(work?.cited_by_count),
    reference_count: Array.isArray(work?.referenced_works) ? work.referenced_works.length : null,
    confidence,
    notes: ["OpenAlex scholarly graph"],
  };
}

function fromSemanticScholar(paper: any, confidence: ResearchCandidate["confidence"]): ResearchCandidate {
  const doi = doiFromExternalIds(paper);
  return {
    provider: "semantic-scholar",
    provider_id: firstString(paper?.paperId),
    doi,
    title: firstString(paper?.title, "Untitled Semantic Scholar record")!,
    year: intValue(paper?.year),
    authors: uniqueStrings((paper?.authors || []).map((author: any) => author?.name)),
    venue: firstString(paper?.venue, paper?.publicationVenue?.name),
    url: firstString(paper?.url, doi ? `https://doi.org/${doi}` : null),
    pdf_url: firstString(paper?.openAccessPdf?.url),
    is_open_access: typeof paper?.isOpenAccess === "boolean" ? paper.isOpenAccess : null,
    cited_by_count: intValue(paper?.citationCount),
    reference_count: intValue(paper?.referenceCount),
    confidence,
    notes: ["Semantic Scholar graph"],
  };
}

function fromCore(work: any): ResearchCandidate {
  const doi = normalizeDoi(work?.doi || work?.identifiers?.doi);
  const authors = Array.isArray(work?.authors)
    ? work.authors.map((author: any) => (typeof author === "string" ? author : author?.name))
    : [];
  return {
    provider: "core",
    provider_id: firstString(work?.id, work?.coreId),
    doi,
    title: firstString(work?.title, "Untitled CORE record")!,
    year: intValue(work?.yearPublished || work?.publishedDate?.slice?.(0, 4)),
    authors: uniqueStrings(authors),
    venue: firstString(work?.journal?.title, work?.publisher),
    url: firstString(work?.downloadUrl, work?.urls?.[0], work?.sourceFulltextUrls?.[0]),
    pdf_url: firstString(work?.downloadUrl),
    is_open_access: work?.downloadUrl ? true : null,
    cited_by_count: intValue(work?.citationCount),
    reference_count: null,
    confidence: "medium",
    notes: ["CORE repository discovery"],
  };
}

async function crossrefCandidates(doi: string | null, title: string | null, limit: number): Promise<ResearchCandidate[]> {
  const mailto = contactEmail();
  if (!mailto) return [];
  if (doi) {
    const url = new URL(`${CROSSREF_BASE}/works/${encodeURIComponent(doi)}`);
    addParams(url, { mailto });
    const data = await fetchJson(url);
    return data?.message ? [fromCrossref(data.message, "high")] : [];
  }
  if (!title) return [];
  const url = new URL(`${CROSSREF_BASE}/works`);
  addParams(url, {
    mailto,
    rows: String(limit),
    "query.bibliographic": title,
  });
  const data = await fetchJson(url);
  return (data?.message?.items || []).slice(0, limit).map((work: any) => fromCrossref(work, "medium"));
}

async function unpaywallCandidates(doi: string | null): Promise<ResearchCandidate[]> {
  const email = env("UNPAYWALL_EMAIL") || contactEmail();
  if (!doi || !email) return [];
  const url = new URL(`${UNPAYWALL_BASE}/${encodeURIComponent(doi)}`);
  addParams(url, { email });
  const data = await fetchJson(url);
  return data ? [fromUnpaywall(data)] : [];
}

async function openAlexCandidates(doi: string | null, title: string | null, limit: number): Promise<ResearchCandidate[]> {
  const apiKey = env("OPENALEX_API_KEY");
  const mailto = contactEmail();
  if (!apiKey && !mailto) return [];
  if (doi) {
    const url = new URL(`${OPENALEX_BASE}/works/https://doi.org/${encodeURIComponent(doi)}`);
    addParams(url, { api_key: apiKey, mailto });
    const data = await fetchJson(url);
    return data ? [fromOpenAlex(data, "high")] : [];
  }
  if (!title) return [];
  const url = new URL(`${OPENALEX_BASE}/works`);
  addParams(url, {
    api_key: apiKey,
    mailto,
    search: title,
    "per-page": String(limit),
  });
  const data = await fetchJson(url);
  return (data?.results || []).slice(0, limit).map((work: any) => fromOpenAlex(work, "medium"));
}

async function semanticScholarCandidates(
  doi: string | null,
  title: string | null,
  limit: number
): Promise<ResearchCandidate[]> {
  const apiKey = semanticScholarApiKey();
  const allowUnauthenticated = semanticScholarAllowsUnauthenticated();
  const authenticated = Boolean(apiKey);
  if (!authenticated && !allowUnauthenticated) return [];
  await semanticScholarThrottle();

  const fields = [
    "paperId",
    "title",
    "year",
    "authors",
    "venue",
    "publicationVenue",
    "url",
    "externalIds",
    "abstract",
    "citationCount",
    "referenceCount",
    "isOpenAccess",
    "openAccessPdf",
  ].join(",");

  if (doi) {
    const url = new URL(`${SEMANTIC_SCHOLAR_BASE}/paper/DOI:${encodeURIComponent(doi)}`);
    addParams(url, { fields });
    const data = await fetchSemanticScholarJson(url, apiKey, {
      allowUnauthenticatedFallback: allowUnauthenticated,
    });
    return data ? [fromSemanticScholar(data, "high")] : [];
  }
  if (!title) return [];
  if (!authenticated && !semanticScholarAllowsUnauthenticatedSearch()) {
    return [];
  }
  const url = new URL(`${SEMANTIC_SCHOLAR_BASE}/paper/search`);
  addParams(url, { query: title, limit: String(limit), fields });
  const data = await fetchSemanticScholarJson(url, apiKey, {
    allowUnauthenticatedFallback: semanticScholarAllowsUnauthenticatedSearch(),
  });
  return (data?.data || []).slice(0, limit).map((paper: any) => fromSemanticScholar(paper, "medium"));
}

async function coreCandidates(doi: string | null, title: string | null, limit: number): Promise<ResearchCandidate[]> {
  const apiKey = env("CORE_API_KEY");
  const q = doi || title;
  if (!apiKey || !q) return [];
  const url = new URL(`${CORE_BASE}/search/works`);
  const data = await fetchJson(
    url,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ q, limit }),
    },
    25000
  );
  return (data?.results || []).slice(0, limit).map((work: any) => fromCore(work));
}

async function runProvider(
  provider: ResearchAccessProvider,
  fn: () => Promise<ResearchCandidate[]>
): Promise<{ candidates: ResearchCandidate[]; error: string | null }> {
  try {
    return { candidates: await fn(), error: null };
  } catch (err: any) {
    return { candidates: [], error: String(err?.message || err).slice(0, 300) };
  }
}

export async function enrichResearchAccess(input: ResearchAccessQuery): Promise<ResearchAccessResult> {
  const doi = normalizeDoi(input.doi);
  const title = normalizeTitle(input.title);
  const year = intValue(input.year);
  const limit = clampLimit(input.limit);
  if (!doi && !title) {
    throw new Error("Provide a DOI or title to enrich");
  }

  const configured = configuredResearchAccess();
  const providers: Array<[ResearchAccessProvider, () => Promise<ResearchCandidate[]>]> = [
    ["crossref", () => crossrefCandidates(doi, title, limit)],
    ["unpaywall", () => unpaywallCandidates(doi)],
    ["openalex", () => openAlexCandidates(doi, title, limit)],
    ["semantic-scholar", () => semanticScholarCandidates(doi, title, limit)],
    ["core", () => coreCandidates(doi, title, limit)],
  ];

  const candidates: ResearchCandidate[] = [];
  const provider_errors: Array<{ provider: ResearchAccessProvider; error: string }> = [];

  for (const [provider, fn] of providers) {
    if (!configured[provider]) continue;
    const result = await runProvider(provider, fn);
    candidates.push(...result.candidates);
    if (result.error) provider_errors.push({ provider, error: result.error });
  }

  return {
    configured,
    query: { doi, title, year, limit },
    candidates,
    provider_errors,
  };
}
