import { applyBatch, batchInput, IngestError, maxBody, verifyRequest, type Batch } from "@/lib/business";
import { LedgerRepository, storageConfig } from "@/lib/repository";

export const maxDuration = 30;

class UnknownMarketingPost extends Error {}

const products = new Set(["tori", "sportreel"]);
const platforms = new Set(["instagram", "facebook"]);
const keyPattern = /^marketing:[a-z0-9:_-]{1,90}$/;

function isSocialUrl(platform: string, value: string | null | undefined) {
  if (!value) return false;
  try {
    const url = new URL(value);
    const allowed = platform === "instagram" ? ["instagram.com", "www.instagram.com"] : ["facebook.com", "www.facebook.com"];
    return url.protocol === "https:" && allowed.includes(url.hostname) && !url.username && !url.password && !url.port && url.pathname !== "/";
  } catch {
    return false;
  }
}

function allowed(record: Batch["records"][number]) {
  if (!keyPattern.test(record.key)) return false;
  if (record.type === "run" || record.type === "digest") return record.agent === "marketing";
  if (record.type === "agent") return record.key === "marketing:agent" && record.name === "Marketing";
  if (record.type !== "post" && record.type !== "metric") return false;
  if (!products.has(record.product) || !platforms.has(record.platform)) return false;
  const prefix = `marketing:${record.product}:${record.platform}:`;
  if (!record.key.startsWith(prefix)) return false;
  if (record.type === "post") return record.status === "published" && !!record.publishedOn && isSocialUrl(record.platform, record.url);
  return !!record.postKey && keyPattern.test(record.postKey) && record.postKey.startsWith(prefix) && record.key === `${record.postKey}:${record.date}`;
}

// Method-specific authenticated connectivity check. Never opens the ledger.
export async function HEAD(request: Request) {
  const verdict = verifyRequest(
    process.env.D2R_MARKETING_SECRET,
    request.headers.get("x-d2r-timestamp"),
    request.headers.get("x-d2r-signature"),
    "d2r-marketing-connectivity-v1",
  );
  const status = verdict === "ok" ? 204 : verdict === "unconfigured" ? 503 : 401;
  return new Response(null, { status, headers: { "cache-control": "no-store" } });
}

// Separate key and record scope, so activating Marketing does not change the legacy Director signer.
export async function POST(request: Request) {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > maxBody) return new Response(null, { status: 413 });
  const body = await request.text();
  if (Buffer.byteLength(body) > maxBody) return new Response(null, { status: 413 });
  const verdict = verifyRequest(process.env.D2R_MARKETING_SECRET, request.headers.get("x-d2r-timestamp"), request.headers.get("x-d2r-signature"), body);
  if (verdict === "unconfigured") return new Response(null, { status: 503 });
  if (verdict !== "ok") return new Response(null, { status: 401 });
  let batch;
  try { batch = batchInput.safeParse(JSON.parse(body)); }
  catch { return Response.json({ error: "invalid_json" }, { status: 400 }); }
  if (!batch.success) return Response.json({ error: "invalid_batch" }, { status: 400 });
  if (!batch.data.records.every(allowed)) return Response.json({ error: "out_of_scope" }, { status: 403 });
  const storage = storageConfig();
  if (!storage) return new Response(null, { status: 503 });
  try {
    const result = await new LedgerRepository(storage).transaction(data => {
      const recorded = new Set([
        ...(data.crm?.posts ?? []).filter(record => record.status === "published").map(record => record.key),
        ...batch.data.records.filter(record => record.type === "post").map(record => record.key),
      ]);
      for (const record of batch.data.records) {
        if (record.type === "metric" && !recorded.has(record.postKey!)) {
          throw new UnknownMarketingPost();
        }
      }
      const outcome = applyBatch(data, batch.data);
      return { result: outcome, changed: !outcome.duplicate };
    });
    return Response.json(result);
  } catch (error) {
    if (error instanceof UnknownMarketingPost) return Response.json({ error: "unknown_marketing_post" }, { status: 422 });
    if (error instanceof IngestError) return Response.json({ error: error.message }, { status: error.status });
    return new Response(null, { status: 502 });
  }
}
