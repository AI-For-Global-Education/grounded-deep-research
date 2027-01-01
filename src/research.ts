import { query, queryOne } from "./db";
import { generateContent, generateContentWithResponses } from "./ai";
import { DEFAULT_KNOWLEDGE_COLLECTION, normalizeKnowledgeCollection } from "./retrieval";
import {
  gather,
  labelFor,
  ModuleChoiceError,
  reviewReport,
  selectModules,
  type ModuleChoice,
  type ResearchMode,
  type Selection,
} from "./modules";
import type { Evidence, JudgeModule } from "./modules/types";
import {
  DEFAULT_OUTLINE,
  plannerSystemPrompt,
  synthesisSystemPrompt,
  critiqueSystemPrompt,
  revisionSystemPrompt,
} from "./config";
import type { AuthUser } from "./types";

export type { ResearchMode };
export type ResearchReportType =
  | "briefing"
  | "evidence-map"
  | "implementation-plan"
  | "literature-synthesis"
  | "gap-audit";

export type ResearchRun = {
  id: string;
  created_by: string | null;
  title: string;
  question: string;
  mode: ResearchMode;
  report_type: ResearchReportType;
  collection: string;
  status: string;
  provider: string;
  planner_deployment: string | null;
  synthesis_deployment: string | null;
  critic_deployment: string | null;
  optimized_prompt: string | null;
  plan: any;
  retrieval_query_count: number;
  retrieved_chunk_count: number;
  quality_score: number | null;
  quality_issues: string[];
  error: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
};

export type ResearchReport = {
  id: string;
  run_id: string;
  title: string;
  summary: string;
  content_md: string;
  source_count: number;
  citations: any[];
  quality_score: number | null;
  quality_issues: string[];
  review_status: string;
  created_at: string;
  updated_at: string;
};

export type ResearchSource = {
  id: string;
  run_id: string;
  chunk_id: string | null;
  article_id: string | null;
  source_id: string | null;
  ordinal: number;
  title: string;
  chunk_title: string | null;
  source_label: string | null;
  article_slug: string | null;
  page_start: number | null;
  page_end: number | null;
  score: number | null;
  snippet: string;
  metadata: any;
  created_at: string;
};

export type ResearchEvent = {
  id: string;
  run_id: string;
  event_type: string;
  title: string;
  detail: string | null;
  metadata: any;
  created_at: string;
};

type ResearchPlan = {
  title: string;
  optimized_prompt: string;
  research_questions: string[];
  search_queries: string[];
  outline: string[];
};

type Critique = {
  quality_score: number | null;
  quality_issues: string[];
  unsupported_claims: string[];
  next_questions: string[];
};

/** `mode`, `sources`, `checks`, `judges` and `without` choose the modules: see src/modules. */
type CreateResearchInput = ModuleChoice & {
  question: string;
  reportType?: string | null;
  collection?: string | null;
  maxSources?: number | null;
  modelProfile?: string | null;
};

type ResearchModelProfile = "standard" | "tier1";
type ResearchReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh";

type ResearchStageOptions = {
  deployment?: string;
  useResponses?: boolean;
  timeoutMs: number;
  maxTokens?: number;
  reasoningEffort?: ResearchReasoningEffort;
  textVerbosity?: "low" | "medium" | "high";
};

const REPORT_TYPES = new Set<ResearchReportType>([
  "briefing",
  "evidence-map",
  "implementation-plan",
  "literature-synthesis",
  "gap-audit",
]);

function deploymentFromEnv(...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = process.env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function envFlag(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  return ["1", "true", "yes", "on"].includes(value);
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function tier1StageTimeoutMs(stage: string, fallback: number): number {
  return envInt(`AZURE_OPENAI_RESEARCH_TIER1_${stage}_TIMEOUT_MS`, fallback, 60_000, 3_600_000);
}

function sourceBlockChars(): number {
  return envInt("AZURE_OPENAI_RESEARCH_SOURCE_BLOCK_CHARS", 2800, 400, 2800);
}

function tier1SynthesisMaxTokens(): number {
  return envInt("AZURE_OPENAI_RESEARCH_TIER1_SYNTHESIS_MAX_TOKENS", 24000, 1000, 48000);
}

function normalizeReportType(value: string | null | undefined): ResearchReportType {
  return REPORT_TYPES.has(value as ResearchReportType)
    ? (value as ResearchReportType)
    : "briefing";
}

function normalizeModelProfile(value: string | null | undefined): ResearchModelProfile {
  const clean = String(value || process.env.AZURE_OPENAI_RESEARCH_PROFILE || "standard")
    .trim()
    .toLowerCase();
  return clean === "tier1" || clean === "premium" || clean === "strongest" ? "tier1" : "standard";
}

function deploymentNeedsResponses(deployment: string | undefined): boolean {
  const name = String(deployment || "").toLowerCase();
  return name.endsWith("-pro") || name === "o3-pro";
}

function shouldUseResponses(profile: ResearchModelProfile, deployment: string | undefined): boolean {
  return profile === "tier1" || deploymentNeedsResponses(deployment);
}

function tier1ReasoningEffort(): ResearchReasoningEffort {
  const value = String(process.env.AZURE_OPENAI_RESEARCH_TIER1_REASONING_EFFORT || "xhigh")
    .trim()
    .toLowerCase();
  return ["minimal", "low", "medium", "high", "xhigh"].includes(value)
    ? (value as ResearchReasoningEffort)
    : "xhigh";
}

async function generateResearchStage(
  systemPrompt: string,
  messages: Array<{ role: string; content: string }>,
  options: ResearchStageOptions
): Promise<string> {
  if (options.useResponses) {
    return generateContentWithResponses(systemPrompt, messages, {
      deployment: options.deployment,
      timeoutMs: options.timeoutMs,
      maxOutputTokens: options.maxTokens,
      reasoningEffort: options.reasoningEffort,
      reasoningSummary: options.reasoningEffort ? "auto" : undefined,
      textVerbosity: options.textVerbosity,
    });
  }
  return generateContent(systemPrompt, messages, {
    deployment: options.deployment,
    timeoutMs: options.timeoutMs,
    maxCompletionTokens: options.maxTokens,
  });
}

function clampSourceLimit(value: number | null | undefined): number {
  if (!Number.isFinite(value || NaN)) return 18;
  return Math.max(6, Math.min(30, Math.floor(Number(value))));
}

function safeJson<T>(raw: string, fallback: T): T {
  const text = raw.trim().replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  const candidate = start >= 0 && end > start ? text.slice(start, end + 1) : text;
  try {
    return JSON.parse(candidate) as T;
  } catch {
    return fallback;
  }
}

function shortTitle(question: string): string {
  const clean = question.replace(/\s+/g, " ").trim();
  if (clean.length <= 84) return clean;
  return `${clean.slice(0, 81).trim()}...`;
}

function normalisePlan(raw: Partial<ResearchPlan>, question: string): ResearchPlan {
  const searchQueries = Array.isArray(raw.search_queries)
    ? raw.search_queries.map(String).map((q) => q.trim()).filter(Boolean)
    : [];
  const researchQuestions = Array.isArray(raw.research_questions)
    ? raw.research_questions.map(String).map((q) => q.trim()).filter(Boolean)
    : [];
  const outline = Array.isArray(raw.outline)
    ? raw.outline.map(String).map((q) => q.trim()).filter(Boolean)
    : [];
  return {
    title: String(raw.title || shortTitle(question)).trim().slice(0, 180),
    optimized_prompt: String(raw.optimized_prompt || question).trim(),
    research_questions: researchQuestions.length ? researchQuestions.slice(0, 8) : [question],
    search_queries: Array.from(new Set([question, ...searchQueries])).slice(0, 8),
    outline: outline.length ? outline.slice(0, 10) : DEFAULT_OUTLINE,
  };
}

function chunkTitle(chunk: Evidence, ordinal: number): string {
  return chunk.article_title || chunk.chunk_title || chunk.source_filename || `Source ${ordinal}`;
}

function pageLabel(chunk: Evidence): string {
  if (!chunk.page_start) return "pages not specified";
  if (chunk.page_end && chunk.page_end !== chunk.page_start) {
    return `pp. ${chunk.page_start}-${chunk.page_end}`;
  }
  return `p. ${chunk.page_start}`;
}

function snippet(text: string, max = 420): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 3).trim()}...` : clean;
}

function buildResearchSourceBlocks(chunks: Evidence[], judges: JudgeModule[] = []): string {
  const maxBodyChars = sourceBlockChars();
  return chunks
    .map((chunk, index) => {
      const id = `S${index + 1}`;
      const source = chunk.source_filename || chunk.source_uri || "Internal corpus";
      const label = labelFor(judges, chunk);
      const body = chunk.body.slice(0, maxBodyChars).replace(/<\/source>/gi, "</ source>");
      return `<source id="${id}">
Title: ${chunkTitle(chunk, index + 1)}
Chunk: ${chunk.chunk_title}
Source: ${source}
Location: ${pageLabel(chunk)}${label ? `\nEvidence: ${label}` : ""}
Excerpt:
${body}
</source>`;
    })
    .join("\n\n");
}

function citationsFor(chunks: Evidence[], judges: JudgeModule[]) {
  return chunks.map((chunk, index) => ({
    id: `S${index + 1}`,
    title: chunkTitle(chunk, index + 1),
    chunkTitle: chunk.chunk_title,
    source: chunk.source_filename || chunk.source_uri || "Internal corpus",
    slug: chunk.article_slug || null,
    pageStart: chunk.page_start || null,
    pageEnd: chunk.page_end || null,
    score: Number(chunk.score || 0),
    ...(chunk.facts && {
      foundBy: chunk.facts.found_by,
      url: chunk.facts.url,
      doi: chunk.facts.doi,
      evidence: labelFor(judges, chunk),
    }),
  }));
}

function summaryFromMarkdown(markdown: string): string {
  const firstParagraph = markdown
    .split(/\n{2,}/)
    .map((p) => p.replace(/^#+\s+/, "").trim())
    .find((p) => p && !p.startsWith("|"));
  const clean = (firstParagraph || markdown).replace(/\s+/g, " ").trim();
  return clean.length > 420 ? `${clean.slice(0, 417).trim()}...` : clean;
}

function assertSubstantiveMarkdown(markdown: string, stage: string, minChars = 1000): void {
  const clean = markdown.replace(/\s+/g, " ").trim();
  if (clean.length < minChars) {
    throw new Error(`${stage} returned too little Markdown (${clean.length} chars)`);
  }
  if (/no substantive draft supplied/i.test(clean)) {
    throw new Error(`${stage} returned a non-substantive missing-draft response`);
  }
}

function isSubstantiveRevision(revised: string, draft: string): boolean {
  const clean = revised.replace(/\s+/g, " ").trim();
  if (clean.length < 1000) return false;
  if (/no substantive draft supplied/i.test(clean)) return false;
  const draftLength = draft.replace(/\s+/g, " ").trim().length;
  return clean.length >= Math.max(1000, Math.floor(draftLength * 0.25));
}

async function updateRun(id: string, fields: Record<string, any>): Promise<ResearchRun> {
  const keys = Object.keys(fields);
  const assignments = keys.map((key, idx) => `${key} = $${idx + 2}`);
  const values = keys.map((key) => fields[key]);
  return queryOne<ResearchRun>(
    `UPDATE knowledge_research_runs
        SET ${assignments.join(", ")}
      WHERE id = $1::uuid
      RETURNING *`,
    [id, ...values]
  ).then((run) => {
    if (!run) throw new Error("Research run not found");
    return run;
  });
}

async function addEvent(
  runId: string,
  eventType: ResearchEvent["event_type"],
  title: string,
  detail?: string,
  metadata: any = {}
) {
  await query(
    `INSERT INTO knowledge_research_events (run_id, event_type, title, detail, metadata)
     VALUES ($1::uuid, $2, $3, $4, $5::jsonb)`,
    [runId, eventType, title, detail || null, JSON.stringify(metadata)]
  );
}

async function planResearch(
  question: string,
  mode: ResearchMode,
  reportType: ResearchReportType,
  collection: string,
  deployment: string | undefined,
  profile: ResearchModelProfile
): Promise<ResearchPlan> {
  const raw = await generateResearchStage(
    plannerSystemPrompt(),
    [
      {
        role: "user",
        content: `Mode: ${mode}
Report type: ${reportType}
Collection: ${collection}
Question:
${question}`,
      },
    ],
    {
      timeoutMs: profile === "tier1" ? tier1StageTimeoutMs("PLANNER", 240000) : 45000,
      deployment,
      useResponses: shouldUseResponses(profile, deployment),
      maxTokens: profile === "tier1" ? 8000 : 3500,
      reasoningEffort: profile === "tier1" ? tier1ReasoningEffort() : undefined,
      textVerbosity: "low",
    }
  );
  return normalisePlan(safeJson<Partial<ResearchPlan>>(raw, {}), question);
}

async function writeSources(runId: string, chunks: Evidence[]) {
  await query("DELETE FROM knowledge_research_sources WHERE run_id = $1::uuid", [runId]);
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    await query(
      `INSERT INTO knowledge_research_sources (
         run_id, chunk_id, article_id, source_id, ordinal, title, chunk_title,
         source_label, article_slug, page_start, page_end, score, snippet, metadata
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7,
         $8, $9, $10, $11, $12, $13, $14::jsonb
       )`,
      [
        runId,
        // Only stored documents have a row to point at.
        chunk.facts ? null : chunk.id,
        chunk.article_id || null,
        chunk.source_id || null,
        i + 1,
        chunkTitle(chunk, i + 1),
        chunk.chunk_title || null,
        chunk.source_filename || chunk.source_uri || "Internal corpus",
        chunk.article_slug || null,
        chunk.page_start || null,
        chunk.page_end || null,
        Number(chunk.score || 0),
        snippet(chunk.body),
        JSON.stringify({ citationId: `S${i + 1}`, ...chunk.facts }),
      ]
    );
  }
}

async function synthesizeReport(
  plan: ResearchPlan,
  question: string,
  mode: ResearchMode,
  reportType: ResearchReportType,
  collection: string,
  chunks: Evidence[],
  judges: JudgeModule[],
  deployment: string | undefined,
  profile: ResearchModelProfile
): Promise<string> {
  const user = `Original question:
${question}

Mode: ${mode}
Report type: ${reportType}
Collection: ${collection}
Optimized prompt:
${plan.optimized_prompt}

Research questions:
${plan.research_questions.map((q) => `- ${q}`).join("\n")}

Preferred outline:
${plan.outline.map((s) => `- ${s}`).join("\n")}

Source blocks:
${buildResearchSourceBlocks(chunks, judges)}`;

  return generateResearchStage(synthesisSystemPrompt(), [{ role: "user", content: user }], {
    timeoutMs: profile === "tier1" ? tier1StageTimeoutMs("SYNTHESIS", 480000) : 120000,
    deployment,
    useResponses: shouldUseResponses(profile, deployment),
    maxTokens: profile === "tier1" ? tier1SynthesisMaxTokens() : undefined,
    reasoningEffort: profile === "tier1" ? tier1ReasoningEffort() : undefined,
    textVerbosity: profile === "tier1" ? "high" : "medium",
  });
}

function flagSection(flags: string[]): string {
  if (!flags.length) return "";
  return `
Claims a fixed rule found resting on one weak study:
${flags.slice(0, 15).map((flag) => `- ${flag}`).join("\n")}
List each one under unsupported_claims unless the report already states that limit.
`;
}

async function critiqueReport(
  report: string,
  citations: any[],
  flags: string[],
  deployment: string | undefined,
  profile: ResearchModelProfile
): Promise<Critique> {
  const raw = await generateResearchStage(
    critiqueSystemPrompt(),
    [
      {
        role: "user",
        content: `Available citations:
${JSON.stringify(citations)}
${flagSection(flags)}
Report:
${report.slice(0, 45000)}`,
      },
    ],
    {
      timeoutMs: profile === "tier1" ? tier1StageTimeoutMs("CRITIQUE", 480000) : 60000,
      deployment,
      useResponses: shouldUseResponses(profile, deployment),
      maxTokens: profile === "tier1" ? 12000 : undefined,
      reasoningEffort: profile === "tier1" ? tier1ReasoningEffort() : undefined,
      textVerbosity: "low",
    }
  );
  const parsed = safeJson<Partial<Critique>>(raw, {});
  const score = Number(parsed.quality_score);
  return {
    quality_score: Number.isFinite(score) ? Math.max(0, Math.min(100, Math.round(score))) : null,
    quality_issues: Array.isArray(parsed.quality_issues)
      ? parsed.quality_issues.map(String).filter(Boolean).slice(0, 12)
      : [],
    unsupported_claims: Array.isArray(parsed.unsupported_claims)
      ? parsed.unsupported_claims.map(String).filter(Boolean).slice(0, 12)
      : [],
    next_questions: Array.isArray(parsed.next_questions)
      ? parsed.next_questions.map(String).filter(Boolean).slice(0, 8)
      : [],
  };
}

async function reviseReportFromCritique(
  draft: string,
  critique: Critique,
  chunks: Evidence[],
  judges: JudgeModule[],
  deployment: string | undefined,
  profile: ResearchModelProfile
): Promise<string> {
  const issues = [
    ...critique.quality_issues,
    ...critique.unsupported_claims.map((claim) => `Unsupported or thinly supported: ${claim}`),
  ].filter(Boolean);
  if (!issues.length) return draft;

  const user = `Critique to address:
${issues.map((issue) => `- ${issue}`).join("\n")}

Available source blocks:
${buildResearchSourceBlocks(chunks, judges)}

Draft report:
${draft.slice(0, 70000)}`;

  return generateResearchStage(revisionSystemPrompt(), [{ role: "user", content: user }], {
    timeoutMs: profile === "tier1" ? tier1StageTimeoutMs("REVISION", 480000) : 120000,
    deployment,
    useResponses: shouldUseResponses(profile, deployment),
    maxTokens: profile === "tier1" ? 40000 : undefined,
    reasoningEffort: profile === "tier1" ? tier1ReasoningEffort() : undefined,
    textVerbosity: profile === "tier1" ? "high" : "medium",
  });
}

export async function listResearchRuns(userId: string): Promise<Array<ResearchRun & {
  report_summary: string | null;
  report_source_count: number | null;
}>> {
  return query(
    `SELECT r.*,
            rep.summary AS report_summary,
            rep.source_count AS report_source_count
       FROM knowledge_research_runs r
       LEFT JOIN knowledge_research_reports rep ON rep.run_id = r.id
      WHERE r.created_by = $1::uuid
      ORDER BY r.created_at DESC
      LIMIT 40`,
    [userId]
  );
}

export async function getResearchRunDetail(userId: string, runId: string) {
  const run = await queryOne<ResearchRun>(
    `SELECT * FROM knowledge_research_runs
      WHERE id = $1::uuid AND created_by = $2::uuid`,
    [runId, userId]
  );
  if (!run) return null;

  const [report, sources, events] = await Promise.all([
    queryOne<ResearchReport>(
      "SELECT * FROM knowledge_research_reports WHERE run_id = $1::uuid",
      [runId]
    ),
    query<ResearchSource>(
      "SELECT * FROM knowledge_research_sources WHERE run_id = $1::uuid ORDER BY ordinal",
      [runId]
    ),
    query<ResearchEvent>(
      "SELECT * FROM knowledge_research_events WHERE run_id = $1::uuid ORDER BY created_at",
      [runId]
    ),
  ]);

  return { run, report, sources, events };
}

export async function createAndRunResearch(user: AuthUser, input: CreateResearchInput) {
  const question = String(input.question || "").trim();
  if (question.length < 12) {
    throw new ResearchInputError("Research question is too short");
  }
  if (question.length > 12000) {
    throw new ResearchInputError("Research question is too long");
  }

  let selection: Selection;
  try {
    selection = selectModules(input);
  } catch (err: any) {
    throw err instanceof ModuleChoiceError ? new ResearchInputError(err.message) : err;
  }
  const { mode, sources, checks, judges } = selection;
  const moduleNames = {
    sources: sources.map((module) => module.name),
    checks: checks.map((module) => module.name),
    judges: judges.map((module) => module.name),
  };
  const reportType = normalizeReportType(input.reportType);
  const collection = normalizeKnowledgeCollection(input.collection || DEFAULT_KNOWLEDGE_COLLECTION);
  const maxSources = clampSourceLimit(input.maxSources);
  const modelProfile = normalizeModelProfile(input.modelProfile);
  const plannerDeployment =
    modelProfile === "tier1"
      ? deploymentFromEnv(
          "AZURE_OPENAI_RESEARCH_TIER1_PLANNER_DEPLOYMENT",
          "AZURE_OPENAI_RESEARCH_PLANNER_DEPLOYMENT",
          "AZURE_OPENAI_RESEARCH_FAST_DEPLOYMENT"
        )
      : deploymentFromEnv(
          "AZURE_OPENAI_RESEARCH_PLANNER_DEPLOYMENT",
          "AZURE_OPENAI_RESEARCH_FAST_DEPLOYMENT"
        );
  const synthesisDeployment =
    modelProfile === "tier1"
      ? deploymentFromEnv(
          "AZURE_OPENAI_RESEARCH_TIER1_SYNTHESIS_DEPLOYMENT",
          "AZURE_OPENAI_RESEARCH_SYNTHESIS_DEPLOYMENT",
          "AZURE_OPENAI_RESEARCH_MODEL"
        )
      : deploymentFromEnv(
          "AZURE_OPENAI_RESEARCH_SYNTHESIS_DEPLOYMENT",
          "AZURE_OPENAI_RESEARCH_MODEL"
        );
  const criticDeployment =
    modelProfile === "tier1"
      ? deploymentFromEnv(
          "AZURE_OPENAI_RESEARCH_TIER1_CRITIC_DEPLOYMENT",
          "AZURE_OPENAI_RESEARCH_CRITIC_DEPLOYMENT",
          "AZURE_OPENAI_RESEARCH_REASONING_DEPLOYMENT"
        )
      : deploymentFromEnv(
          "AZURE_OPENAI_RESEARCH_CRITIC_DEPLOYMENT",
          "AZURE_OPENAI_RESEARCH_REASONING_DEPLOYMENT"
        );
  const finalDeployment =
    modelProfile === "tier1"
      ? deploymentFromEnv(
          "AZURE_OPENAI_RESEARCH_TIER1_FINAL_DEPLOYMENT",
          "AZURE_OPENAI_RESEARCH_TIER1_SYNTHESIS_DEPLOYMENT",
          "AZURE_OPENAI_RESEARCH_SYNTHESIS_DEPLOYMENT",
          "AZURE_OPENAI_RESEARCH_MODEL"
        )
      : synthesisDeployment;

  const run = await queryOne<ResearchRun>(
    `INSERT INTO knowledge_research_runs (
       created_by, title, question, mode, report_type, collection, status, started_at,
       planner_deployment, synthesis_deployment, critic_deployment
     )
     VALUES ($1::uuid, $2, $3, $4, $5, $6, 'queued', now(), $7, $8, $9)
     RETURNING *`,
    [
      user.userId,
      shortTitle(question),
      question,
      mode,
      reportType,
      collection,
      plannerDeployment || null,
      synthesisDeployment || null,
      criticDeployment || null,
    ]
  );
  if (!run) throw new Error("Failed to create research run");

  await addEvent(run.id, "queued", "Run queued", "Research run created.");
  await addEvent(run.id, "planning", "Model profile selected", `Using ${modelProfile} research profile.`, {
    modelProfile,
    plannerDeployment,
    synthesisDeployment,
    criticDeployment,
    finalDeployment,
  });
  await addEvent(
    run.id,
    "planning",
    "Modules selected",
    Object.entries(moduleNames).map(([kind, chosen]) => `${kind}: ${chosen.join(", ") || "none"}`).join("; "),
    moduleNames
  );
  for (const warning of selection.warnings) await addEvent(run.id, "warning", "Source skipped", warning);

  try {
    await updateRun(run.id, { status: "planning" });
    await addEvent(run.id, "planning", "Planning research", "Creating retrieval queries and report outline.");
    const plan = await planResearch(question, mode, reportType, collection, plannerDeployment, modelProfile);
    await updateRun(run.id, {
      title: plan.title,
      optimized_prompt: plan.optimized_prompt,
      plan: JSON.stringify(plan),
      retrieval_query_count: plan.search_queries.length,
    });

    await updateRun(run.id, { status: "retrieving" });
    await addEvent(
      run.id,
      "retrieval",
      "Retrieving sources",
      `Searching ${moduleNames.sources.join(", ")} with ${plan.search_queries.length} queries.`,
      { searchQueries: plan.search_queries, collection }
    );
    const retrieval = await gather(selection, {
      question,
      queries: plan.search_queries,
      collection,
      limit: maxSources,
    });
    const chunks = retrieval.evidence;
    for (const warning of retrieval.warnings) {
      await addEvent(run.id, "warning", "Retrieval problem", warning, { collection });
    }
    await addEvent(
      run.id,
      "retrieval",
      "Sources chosen",
      Object.entries(retrieval.counts).map(([name, count]) => `${name}: ${count}`).join("; "),
      {
        counts: retrieval.counts,
        dropped: retrieval.dropped.map(({ item, reason }) => ({
          title: item.article_title,
          url: item.source_uri,
          foundBy: item.facts?.found_by,
          reason,
        })),
      }
    );
    if (!chunks.length) {
      const detail = ["No relevant sources were found for this question."];
      if (retrieval.dropped.length) detail.push(`${retrieval.dropped.length} were dropped by the checks.`);
      if (retrieval.warnings.length) detail.push(`Retrieval errors: ${retrieval.warnings.join(" | ")}`);
      throw new Error(detail.join(" "));
    }
    await writeSources(run.id, chunks);
    await updateRun(run.id, { retrieved_chunk_count: chunks.length });

    await updateRun(run.id, { status: "synthesizing" });
    await addEvent(
      run.id,
      "synthesis",
      "Synthesizing report",
      `Writing a ${reportType} report from ${chunks.length} source chunks.`
    );
    const content = await synthesizeReport(
      plan,
      question,
      mode,
      reportType,
      collection,
      chunks,
      judges,
      synthesisDeployment,
      modelProfile
    );
    assertSubstantiveMarkdown(content, "Synthesis");
    const citations = citationsFor(chunks, judges);
    let flags = reviewReport(judges, content, chunks);

    await updateRun(run.id, { status: "critiquing" });
    await addEvent(run.id, "critique", "Checking evidence discipline", "Reviewing report quality.", {
      weakEvidence: flags,
    });
    let critique: Critique = {
      quality_score: null,
      quality_issues: [],
      unsupported_claims: [],
      next_questions: [],
    };
    try {
      critique = await critiqueReport(content, citations, flags, criticDeployment, modelProfile);
    } catch (err: any) {
      critique.quality_issues = [`Critique pass failed: ${String(err?.message || err).slice(0, 240)}`];
      await addEvent(run.id, "warning", "Critique pass failed", critique.quality_issues[0]);
    }

    let finalContent = content;
    const shouldRevise = modelProfile === "tier1" && envFlag("AZURE_OPENAI_RESEARCH_TIER1_REVISE", true);
    if (shouldRevise) {
      await updateRun(run.id, { status: "synthesizing" });
      await addEvent(
        run.id,
        "synthesis",
        "Revising report from reasoning critique",
        "Applying critique findings before storing the final report.",
        { finalDeployment }
      );
      try {
        const revised = await reviseReportFromCritique(
          content,
          critique,
          chunks,
          judges,
          finalDeployment,
          modelProfile
        );
        if (isSubstantiveRevision(revised, content)) {
          finalContent = revised;
        } else {
          await addEvent(
            run.id,
            "warning",
            "Tier-1 revision discarded",
            `Revision output was non-substantive (${revised.replace(/\s+/g, " ").trim().length} chars); keeping synthesis draft.`
          );
        }
      } catch (err: any) {
        await addEvent(
          run.id,
          "warning",
          "Tier-1 revision failed",
          String(err?.message || err).slice(0, 500)
        );
      }
    }

    assertSubstantiveMarkdown(finalContent, "Final report");

    const shouldSecondCritique =
      modelProfile === "tier1" && envFlag("AZURE_OPENAI_RESEARCH_TIER1_SECOND_CRITIQUE", true);
    if (shouldSecondCritique && finalContent !== content) {
      flags = reviewReport(judges, finalContent, chunks);
      await updateRun(run.id, { status: "critiquing" });
      await addEvent(
        run.id,
        "critique",
        "Checking revised report",
        "Running final tier-1 spot-check critique after revision.",
        { weakEvidence: flags }
      );
      try {
        critique = await critiqueReport(finalContent, citations, flags, criticDeployment, modelProfile);
      } catch (err: any) {
        await addEvent(
          run.id,
          "warning",
          "Final critique pass failed",
          String(err?.message || err).slice(0, 500)
        );
      }
    }

    const issues = [
      ...critique.quality_issues,
      ...critique.unsupported_claims.map((claim) => `Unsupported or thinly supported: ${claim}`),
    ].slice(0, 20);

    await query(
      `INSERT INTO knowledge_research_reports (
         run_id, title, summary, content_md, source_count, citations,
         quality_score, quality_issues
       )
       VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb, $7, $8::text[])
       ON CONFLICT (run_id) DO UPDATE SET
         title = EXCLUDED.title,
         summary = EXCLUDED.summary,
         content_md = EXCLUDED.content_md,
         source_count = EXCLUDED.source_count,
         citations = EXCLUDED.citations,
         quality_score = EXCLUDED.quality_score,
         quality_issues = EXCLUDED.quality_issues`,
      [
        run.id,
        plan.title,
        summaryFromMarkdown(finalContent),
        finalContent,
        chunks.length,
        JSON.stringify(citations),
        critique.quality_score,
        issues,
      ]
    );

    await updateRun(run.id, {
      status: "succeeded",
      completed_at: new Date(),
      quality_score: critique.quality_score,
      quality_issues: issues,
    });
    await addEvent(
      run.id,
      "completed",
      "Research report completed",
      `Report completed with ${chunks.length} sources.`,
      { nextQuestions: critique.next_questions }
    );

    return getResearchRunDetail(user.userId, run.id);
  } catch (err: any) {
    const message = String(err?.message || err).slice(0, 1500);
    await updateRun(run.id, {
      status: "failed",
      completed_at: new Date(),
      error: message,
    });
    await addEvent(run.id, "failed", "Research run failed", message);
    throw err;
  }
}

export class ResearchInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResearchInputError";
  }
}

export const __researchTestInternals = {
  buildResearchSourceBlocks,
  flagSection,
  tier1SynthesisMaxTokens,
  assertSubstantiveMarkdown,
  isSubstantiveRevision,
};
