import { generateContentWithResponses } from "./ai";
import { assemblySystemPrompt } from "./config";

type ResearchReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh";

export type SectionReportForAssembly = {
  sectionOrdinal: number;
  sectionCount: number;
  sectionTitle: string;
  researchRunId: string;
  reportMarkdown: string;
};

export type ChapterAssemblyInput = {
  chapterTitle: string;
  originalChapterText: string;
  sectionReports: SectionReportForAssembly[];
};

function deploymentFromEnv(...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = process.env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function normalizeReasoningEffort(value: string | undefined): ResearchReasoningEffort {
  const clean = String(value || "high").trim().toLowerCase();
  return ["minimal", "low", "medium", "high", "xhigh"].includes(clean)
    ? (clean as ResearchReasoningEffort)
    : "high";
}

function assemblyReasoningEffort(): ResearchReasoningEffort {
  return normalizeReasoningEffort(
    process.env.AZURE_OPENAI_RESEARCH_TIER1_ASSEMBLY_REASONING_EFFORT ||
      process.env.AZURE_OPENAI_RESEARCH_ASSEMBLY_REASONING_EFFORT ||
      "medium"
  );
}

/** Guards against empty / heading-less assembly output before it is written. */
export function validateChapterAssemblyMarkdown(markdown: string, chapterTitle: string): string {
  const clean = markdown.trim();
  if (clean.length < 1000) {
    throw new Error(
      `Document assembly for "${chapterTitle}" returned too little Markdown (${clean.length} chars)`
    );
  }
  if (!/^#{1,3}\s+/m.test(clean)) {
    throw new Error(`Document assembly for "${chapterTitle}" did not return Markdown headings`);
  }
  return markdown;
}

export function buildChapterAssemblyPrompt(input: ChapterAssemblyInput) {
  const system = assemblySystemPrompt();

  const sectionReports = input.sectionReports
    .map(
      (report) => `<section-audit ordinal="${report.sectionOrdinal}" run_id="${report.researchRunId}">
Title: ${report.sectionTitle}

${report.reportMarkdown.slice(0, 25000)}
</section-audit>`
    )
    .join("\n\n");

  const user = `Document title:
${input.chapterTitle}

Original full document:
${input.originalChapterText.slice(0, 80000)}

Section audit reports:
${sectionReports}

Produce the integrated full-document report now.`;

  return { system, user };
}

export async function assembleChapterAuditMarkdown(input: ChapterAssemblyInput): Promise<string> {
  const { system, user } = buildChapterAssemblyPrompt(input);
  const markdown = await generateContentWithResponses(system, [{ role: "user", content: user }], {
    deployment: deploymentFromEnv(
      "AZURE_OPENAI_RESEARCH_TIER1_ASSEMBLY_DEPLOYMENT",
      "AZURE_OPENAI_RESEARCH_TIER1_FINAL_DEPLOYMENT",
      "AZURE_OPENAI_RESEARCH_TIER1_SYNTHESIS_DEPLOYMENT",
      "AZURE_OPENAI_RESEARCH_MODEL"
    ),
    timeoutMs: envInt("AZURE_OPENAI_RESEARCH_TIER1_ASSEMBLY_TIMEOUT_MS", 600000, 60000, 3600000),
    maxOutputTokens: envInt("AZURE_OPENAI_RESEARCH_TIER1_ASSEMBLY_MAX_TOKENS", 20000, 4000, 24000),
    reasoningEffort: assemblyReasoningEffort(),
    reasoningSummary: "auto",
    textVerbosity: "high",
  });
  return validateChapterAssemblyMarkdown(markdown, input.chapterTitle);
}
