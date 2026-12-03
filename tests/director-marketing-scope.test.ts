import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { HEAD, POST } from "../src/app/api/agent/marketing/route";
import { sign } from "../src/lib/business";
import { LedgerRepository, storageConfig } from "../src/lib/repository";

test("dedicated Marketing key ingests only scoped records and preserves a safe repeat", async t => {
  const root = await mkdtemp(join(tmpdir(), "d2r-marketing-"));
  const keys = ["D2R_LOCAL_DATA_DIR","D2R_DATA_KEY","D2R_MARKETING_SECRET","D2R_AGENT_SECRET","D2R_REPO_TOKEN","VERCEL"] as const;
  const prev = keys.map(k => [k, process.env[k]] as const);
  t.after(async () => {
    for (const [k,v] of prev) v === undefined ? delete process.env[k] : process.env[k]=v;
    await rm(root,{recursive:true,force:true});
  });
  delete process.env.D2R_REPO_TOKEN; delete process.env.VERCEL;
  const secret = randomBytes(32).toString("hex");
  const legacy = randomBytes(32).toString("hex");
  process.env.D2R_LOCAL_DATA_DIR = root;
  process.env.D2R_DATA_KEY = randomBytes(32).toString("base64url");
  process.env.D2R_MARKETING_SECRET = secret;
  process.env.D2R_AGENT_SECRET = legacy;
  const call = (body: string, key=secret) => {
    const ts = String(Date.now());
    return POST(new Request("https://local.invalid/api/agent/marketing", {method:"POST",headers:{"x-d2r-timestamp":ts,"x-d2r-signature":sign(key,ts,body)},body}));
  };
  const pack = (...records: object[]) => JSON.stringify({batchId:randomUUID(),records});
  const post = {type:"post",key:"marketing:tori:instagram:pilot",platform:"instagram",product:"tori",status:"published",publishedOn:"2026-12-03",url:"https://www.instagram.com/reel/TEST"};
  const metric = {type:"metric",key:post.key+":2026-12-04",platform:"instagram",product:"tori",postKey:post.key,date:"2026-12-04",views:2,saves:0};
  const good=pack(post,metric);
  assert.equal((await call(good,legacy)).status,401);
  assert.equal((await call("{}")).status,400);
  assert.equal((await call(pack({...post,url:"https://example.com/reel/TEST"}))).status,403);
  assert.equal((await call(pack({...post,status:"approved"}))).status,403);
  assert.equal((await call(pack({...metric,postKey:"another-agent:post"}))).status,403);
  assert.equal((await call(pack({type:"lead",key:"marketing:lead",name:"Test",contact:"test@example.com",source:"instagram",status:"new",consent:"none"}))).status,403);
  assert.equal((await call(pack(metric))).status,422);
  assert.deepEqual(await (await call(good)).json(),{duplicate:false,added:2,updated:0});
  assert.deepEqual(await (await call(good)).json(),{duplicate:true,added:0,updated:0});
  const config=storageConfig();
  assert.equal(config?.mode,"local");
  const crm=(await new LedgerRepository(config!).read()).crm;
  assert.equal(crm?.posts.length,1);
  assert.equal(crm?.metrics.length,1);
  assert.equal(crm?.leads.length,0);
});


test("signed HEAD checks credentials with no configured ledger and sends no body", async t => {
  const previousMarketing = process.env.D2R_MARKETING_SECRET;
  const previousStorage = process.env.D2R_DATA_KEY;
  t.after(() => {
    previousMarketing === undefined ? delete process.env.D2R_MARKETING_SECRET : process.env.D2R_MARKETING_SECRET = previousMarketing;
    previousStorage === undefined ? delete process.env.D2R_DATA_KEY : process.env.D2R_DATA_KEY = previousStorage;
  });
  delete process.env.D2R_DATA_KEY;
  delete process.env.D2R_MARKETING_SECRET;
  const check = (signature: string | null, timestamp: string) => HEAD(new Request("https://local.invalid/api/agent/marketing", { method: "HEAD", headers: {
    "x-d2r-timestamp": timestamp,
    ...(signature === null ? {} : { "x-d2r-signature": signature }),
  }}));
  const stamp = String(Date.now());
  const secret = randomBytes(32).toString("hex");
  assert.equal((await check(null, stamp)).status, 503);
  process.env.D2R_MARKETING_SECRET = secret;
  assert.equal((await check(null, stamp)).status, 401);
  assert.equal((await check(sign(secret, stamp, "{}"), stamp)).status, 401);
  const result = await check(sign(secret, stamp, "d2r-marketing-connectivity-v1"), stamp);
  assert.equal(result.status, 204);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal(await result.text(), "");
});
