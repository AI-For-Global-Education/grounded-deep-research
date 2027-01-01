import { findRelevantKnowledgeChunks, type KnowledgeChunk } from "../../retrieval";
import type { SourceModule } from "../types";

export const corpus: SourceModule = {
  name: "corpus",
  about: "Your stored documents",
  needs: [],
  async search({ queries, collection, limit }) {
    const chunks = new Map<string, KnowledgeChunk>();
    const warnings: string[] = [];
    for (const searchQuery of queries) {
      let found: KnowledgeChunk[] = [];
      try {
        found = await findRelevantKnowledgeChunks({
          q: searchQuery,
          collection,
          limit: Math.min(8, limit),
        });
      } catch (err: any) {
        const message = String(err?.message || err).slice(0, 240);
        warnings.push(`Retrieval failed for query "${searchQuery.slice(0, 120)}": ${message}`);
        continue;
      }
      for (const chunk of found) {
        const previous = chunks.get(chunk.id);
        if (!previous || Number(chunk.score || 0) > Number(previous.score || 0)) {
          chunks.set(chunk.id, chunk);
        }
      }
      if (chunks.size >= limit) break;
    }
    return {
      found: Array.from(chunks.values())
        .sort((a, b) => Number(b.score || 0) - Number(a.score || 0))
        .slice(0, limit),
      warnings,
    };
  },
};
