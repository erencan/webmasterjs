// Runs against a small stand-in for S3. To check a real service, set
// S3_ENDPOINT, S3_BUCKET, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { applyPlan, planPublish, planToggle, readLive } from "../src/publish.ts";
import { S3Target } from "../src/target.ts";
import { setUp } from "./helpers.ts";

let server: Server | undefined;
let endpoint = process.env.S3_ENDPOINT ?? "";
const bucket = process.env.S3_BUCKET ?? "site";
const stored = new Map<string, { data: Buffer; headers: IncomingHttpHeaders }>();

before(async () => {
  if (endpoint) return;
  process.env.AWS_ACCESS_KEY_ID = "id";
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
  const etag = (data: Buffer) => `"${createHash("md5").update(data).digest("hex")}"`;
  server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const key = decodeURIComponent(request.url!);
    const reply = (status: number, body: string | Buffer = "", headers = {}) =>
      response.writeHead(status, headers).end(body);
    if (!/^AWS4-HMAC-SHA256 Credential=id\/.*\/auto\/s3\//.test(request.headers.authorization ?? "")) {
      return reply(403, "<Code>AccessDenied</Code>");
    }
    if (!key.startsWith(`/${bucket}/`)) return reply(404, "<Code>NoSuchBucket</Code>");
    const current = stored.get(key);
    if (request.method === "GET") {
      return current ? reply(200, current.data, { etag: etag(current.data) }) : reply(404, "<Code>NoSuchKey</Code>");
    }
    const { "if-match": match, "if-none-match": none } = request.headers;
    if ((none === "*" && current) || (match && (!current || match !== etag(current.data)))) {
      return reply(412, "<Code>PreconditionFailed</Code>");
    }
    stored.set(key, { data: Buffer.concat(chunks), headers: request.headers });
    reply(200);
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());

const region = process.env.S3_REGION ?? "auto";
const credentials = async () => ({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
});
const target = (options = {}) =>
  new S3Target({ endpoint, bucket, region, prefix: `test/${randomUUID()}`, credentials, ...options });

test("swap only replaces what the publisher saw", async () => {
  const s3 = target();
  const [a, b, c] = ["a", "b", "c"].map((text) => Buffer.from(text)) as [Buffer, Buffer, Buffer];
  assert.equal(await s3.read("m.json"), null);
  assert.equal(await s3.swap("m.json", a, b), false);
  assert.equal(await s3.swap("m.json", null, a), true);
  assert.equal(await s3.swap("m.json", null, b), false);
  assert.equal(await s3.swap("m.json", a, b), true);
  assert.equal(await s3.swap("m.json", a, c), false);
  const race = await Promise.all(Array.from({ length: 5 }, (_, i) => s3.swap("m.json", b, Buffer.from(`${i}`))));
  assert.equal(race.filter(Boolean).length, 1);
});

test("problems with the bucket are explained", async () => {
  await assert.rejects(target({ bucket: "missing-bucket" }).read("x"), /no bucket|403/);
  await assert.rejects(target({ endpoint: "http://127.0.0.1:1" }).read("x"), /Could not reach/);
});

test("a site publishes to a bucket", async () => {
  const prefix = `test/${randomUUID()}`;
  const shop = await setUp({
    type: "s3", endpoint, bucket, region, prefix, publicUrl: "http://localhost:4174/",
  });
  try {
    for (const plan of [
      () => planPublish(shop.project, "shipping-bar"),
      () => planToggle(shop.project, "shipping-bar", false),
    ]) {
      const ready = await plan();
      await applyPlan(shop.project, ready, ready.digest);
    }
    const { manifest } = await readLive(shop.project);
    assert.equal(manifest?.release, 2);
    if (server) {
      const headers = (name: string) => stored.get(`/${bucket}/${prefix}/sites/demo-store/${name}`)?.headers;
      assert.equal(headers("manifest.json")?.["cache-control"], "no-cache");
      const script = headers("widgets/shipping-bar/v1/index.js");
      assert.match(script?.["cache-control"] as string, /immutable/);
      assert.match(script?.["content-type"] as string, /javascript/);
    }
  } finally {
    await shop.tearDown();
  }
});
