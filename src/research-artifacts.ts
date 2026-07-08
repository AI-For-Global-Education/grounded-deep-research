import fs from "fs";
import path from "path";
import { BlobServiceClient, ContainerClient } from "@azure/storage-blob";

/**
 * Storage for large batch inputs/outputs that should not live in Postgres rows.
 * If a storage connection string is configured, artifacts go to Azure Blob
 * Storage (`blob://container/name`); otherwise they are written to local disk
 * under RESEARCH_ARTIFACT_LOCAL_ROOT (`local://name`). Small batches that keep
 * everything inline in JSONB never touch this module at all.
 */

const DEFAULT_CONTAINER = "research-artifacts";
const LOCAL_SCHEME = "local://";
const BLOB_SCHEME = "blob://";

let containerPromise: Promise<ContainerClient | null> | null = null;

function artifactContainerName(): string {
  return (process.env.RESEARCH_ARTIFACT_CONTAINER || DEFAULT_CONTAINER).trim();
}

function storageConnection(): string | null {
  return (
    process.env.RESEARCH_STORAGE_CONNECTION ||
    process.env.AZURE_STORAGE_CONNECTION_STRING ||
    ""
  ).trim() || null;
}

async function getContainer(): Promise<ContainerClient | null> {
  if (!containerPromise) {
    containerPromise = (async () => {
      const conn = storageConnection();
      if (!conn) return null;
      const service = BlobServiceClient.fromConnectionString(conn);
      const container = service.getContainerClient(artifactContainerName());
      await container.createIfNotExists();
      return container;
    })();
  }
  return containerPromise;
}

function localRoot(): string {
  return path.resolve(
    process.env.RESEARCH_ARTIFACT_LOCAL_ROOT ||
      path.join(process.cwd(), ".research-artifacts")
  );
}

function cleanName(name: string): string {
  return name
    .replace(/^\/+/, "")
    .replace(/\.\./g, "")
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/\/+/g, "/")
    .slice(0, 900);
}

function contentTypeFor(name: string): string {
  if (name.endsWith(".json")) return "application/json";
  if (name.endsWith(".md")) return "text/markdown; charset=utf-8";
  return "text/plain; charset=utf-8";
}

export async function writeResearchArtifact(
  name: string,
  content: string | Buffer,
  contentType = contentTypeFor(name)
): Promise<string> {
  const safeName = cleanName(name);
  const container = await getContainer();
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  if (container) {
    const blob = container.getBlockBlobClient(safeName);
    await blob.upload(buffer, buffer.length, {
      blobHTTPHeaders: { blobContentType: contentType },
    });
    return `${BLOB_SCHEME}${artifactContainerName()}/${safeName}`;
  }
  const file = path.join(localRoot(), safeName);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buffer);
  return `${LOCAL_SCHEME}${safeName}`;
}

export async function readResearchArtifact(uri: string): Promise<string> {
  if (uri.startsWith(LOCAL_SCHEME)) {
    const rel = cleanName(uri.slice(LOCAL_SCHEME.length));
    return fs.readFileSync(path.join(localRoot(), rel), "utf8");
  }

  if (!uri.startsWith(BLOB_SCHEME)) {
    throw new Error("Unsupported research artifact URI");
  }

  const container = await getContainer();
  if (!container) {
    throw new Error("Research artifact storage is not configured");
  }
  const prefix = `${BLOB_SCHEME}${artifactContainerName()}/`;
  if (!uri.startsWith(prefix)) {
    throw new Error("Research artifact URI is for a different container");
  }
  const blob = container.getBlobClient(uri.slice(prefix.length));
  const response = await blob.download();
  const stream = response.readableStreamBody;
  if (!stream) return "";
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer | string) =>
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
    );
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", reject);
  });
}

export function researchArtifactMode(): "blob" | "local" {
  return storageConnection() ? "blob" : "local";
}
