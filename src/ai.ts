import { AzureOpenAI } from "openai";

let client: AzureOpenAI | null = null;

type OpenAIRequestOptions = {
  timeout?: number;
  maxRetries?: number;
};

function getClient(): AzureOpenAI {
  if (!client) {
    const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
    const apiKey = process.env.AZURE_OPENAI_API_KEY;
    const apiVersion = process.env.AZURE_OPENAI_API_VERSION || "2025-04-01-preview";
    if (!endpoint || !apiKey) {
      throw new Error("AZURE_OPENAI_ENDPOINT and AZURE_OPENAI_API_KEY must be configured");
    }
    client = new AzureOpenAI({ endpoint, apiKey, apiVersion });
  }
  return client;
}

/**
 * Resolve the default chat deployment name. Throws at CALL TIME (not import
 * time) when missing. There is intentionally no hardcoded model fallback: a
 * plausible-looking default would be served as a 404 by Azure OpenAI and turn
 * into confusing downstream failures. Every caller wraps this in try/catch.
 */
function getDeployment(): string {
  const deployment = process.env.AZURE_OPENAI_DEPLOYMENT;
  if (!deployment || !deployment.trim()) {
    throw new Error("AZURE_OPENAI_DEPLOYMENT must be configured (no hardcoded model fallback)");
  }
  return deployment;
}

function getEmbeddingDeployment(): string {
  const deployment = process.env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT;
  if (!deployment || !deployment.trim()) {
    throw new Error("AZURE_OPENAI_EMBEDDING_DEPLOYMENT must be configured to create embeddings");
  }
  return deployment;
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function requestOptionsFor(timeoutMs?: number): OpenAIRequestOptions | undefined {
  if (!timeoutMs) return undefined;
  return {
    timeout: timeoutMs,
    maxRetries: envInt("AZURE_OPENAI_REQUEST_MAX_RETRIES", 0, 0, 5),
  };
}

function buildMessages(
  systemPrompt: string,
  messages: Array<{ role: string; content: string }>
): Array<{ role: "system" | "user" | "assistant"; content: string }> {
  return [
    { role: "system", content: systemPrompt },
    ...messages.map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    })),
  ];
}

// --- Chat Completions (standard models) -------------------------------------

export async function generateContent(
  systemPrompt: string,
  messages: Array<{ role: string; content: string }>,
  options?: { timeoutMs?: number; deployment?: string; maxCompletionTokens?: number }
): Promise<string> {
  const params: any = {
    model: options?.deployment || getDeployment(),
    messages: buildMessages(systemPrompt, messages),
  };
  // Note: the newer Azure reasoning models use `max_completion_tokens`, not the
  // legacy `max_tokens`. We only send it when the caller asks.
  if (options?.maxCompletionTokens !== undefined) {
    params.max_completion_tokens = options.maxCompletionTokens;
  }
  const call = getClient()
    .chat.completions.create(params, requestOptionsFor(options?.timeoutMs))
    .then((r) => r.choices[0]?.message?.content || "");
  if (options?.timeoutMs) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("LLM call timed out")), options.timeoutMs);
    });
    return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
  }
  return call;
}

// --- Responses API (reasoning models) ---------------------------------------

export type ResponsesGenerationOptions = {
  timeoutMs?: number;
  deployment?: string;
  maxOutputTokens?: number;
  reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh";
  reasoningSummary?: "auto" | "concise" | "detailed";
  textVerbosity?: "low" | "medium" | "high";
};

function responsesInput(messages: Array<{ role: string; content: string }>): string {
  return messages
    .map((message) => {
      const role = message.role === "assistant" ? "Assistant" : "User";
      return `${role}:\n${message.content.trim()}`;
    })
    .join("\n\n");
}

function responseText(response: any): string {
  if (typeof response?.output_text === "string") return response.output_text;
  const parts: string[] = [];
  for (const item of response?.output || []) {
    for (const content of item?.content || []) {
      if (typeof content?.text === "string") parts.push(content.text);
    }
  }
  return parts.join("");
}

function describeEmptyResponsesOutput(response: any): string {
  const status = response?.status ? `status=${response.status}` : "status=unknown";
  const reason = response?.incomplete_details?.reason
    ? ` incomplete_reason=${response.incomplete_details.reason}`
    : "";
  const outputTypes = Array.isArray(response?.output)
    ? ` output_types=${response.output.map((item: any) => item?.type || "unknown").join(",")}`
    : "";
  return `${status}${reason}${outputTypes}`.slice(0, 500);
}

/**
 * Reasoning-model generation via the Responses API. Throws if the model spends
 * its whole budget on hidden reasoning and returns no visible text — otherwise
 * the pipeline would silently accept an empty report.
 */
export async function generateContentWithResponses(
  systemPrompt: string,
  messages: Array<{ role: string; content: string }>,
  options?: ResponsesGenerationOptions
): Promise<string> {
  const params: any = {
    model: options?.deployment || getDeployment(),
    instructions: systemPrompt,
    input: responsesInput(messages),
  };
  if (options?.maxOutputTokens !== undefined) {
    params.max_output_tokens = options.maxOutputTokens;
  }
  if (options?.reasoningEffort || options?.reasoningSummary) {
    params.reasoning = {
      ...(options.reasoningEffort ? { effort: options.reasoningEffort } : {}),
      ...(options.reasoningSummary ? { summary: options.reasoningSummary } : {}),
    };
  }
  if (options?.textVerbosity) {
    params.text = { verbosity: options.textVerbosity };
  }

  const call = getClient()
    .responses.create(params, requestOptionsFor(options?.timeoutMs))
    .then((response) => {
      const text = responseText(response);
      if (!text.trim()) {
        throw new Error(
          `Azure OpenAI Responses call returned empty text (${describeEmptyResponsesOutput(response)})`
        );
      }
      return text;
    });
  if (options?.timeoutMs) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("LLM Responses call timed out")), options.timeoutMs);
    });
    return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
  }
  return call;
}

// --- Embeddings -------------------------------------------------------------

export async function createEmbedding(input: string): Promise<{
  embedding: number[];
  model: string;
}> {
  const { embeddings, model } = await createEmbeddings([input]);
  const embedding = embeddings[0];
  if (!embedding || embedding.length === 0) {
    throw new Error("Azure OpenAI returned an empty embedding");
  }
  return { embedding, model };
}

export async function createEmbeddings(inputs: string[]): Promise<{
  embeddings: number[][];
  model: string;
}> {
  const model = getEmbeddingDeployment();
  const result = await getClient().embeddings.create({
    model,
    input: inputs.map((input) => input.slice(0, 12000)),
  });
  const embeddings = result.data
    .sort((a, b) => a.index - b.index)
    .map((item) => item.embedding);
  if (embeddings.length !== inputs.length || embeddings.some((embedding) => !embedding?.length)) {
    throw new Error("Azure OpenAI returned an empty embedding");
  }
  return { embeddings, model };
}
