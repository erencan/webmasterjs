// The free CDN's Worker, running locally in Cloudflare's own runtime.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";
import { generateKey, saveKey, savePendingContact, signText, type SiteKey } from "../src/keys.ts";
import { ManagedTarget } from "../src/managed.ts";
import { Project } from "../src/project.ts";
import { startStudio } from "../src/studio/server.ts";
import { Workbench } from "../src/workbench.ts";
import {
  applyPlan, planPublish, planRollback, planToggle, readLive, replaceKey, scriptTag, sign,
} from "../src/publish.ts";

let script = "";
let root: string;
let flare: Miniflare;
let api: string;
/** What each site's home page answers. */
const pages = new Map<string, () => Response>();
const html = (body: string) => () => new Response(body, { headers: { "content-type": "text/html" } });

before(async () => {
  const result = await build({
    entryPoints: ["service/worker.ts"], bundle: true, write: false, format: "esm", target: "es2022",
  });
  script = result.outputFiles[0]!.text;
});
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "wm-"));
  process.env.WEBMASTERJS_HOME = join(root, "home");
  pages.clear();
  await start();
});
async function start(bindings: Record<string, string> = {}) {
  flare = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script,
    compatibilityDate: "2026-12-01",
    r2Buckets: ["FILES"],
    d1Databases: ["DB"],
    bindings: { MAX_SITES: "100", MAX_NEW_SITES_PER_DAY: "10", ...bindings },
    outboundService: (request: { url: string }) =>
      pages.get(request.url)?.() ?? new Response("not found", { status: 404 }),
  }));
  api = (await flare.ready).origin;
  const db = await flare.getD1Database("DB");
  for (const file of (await readdir("service/migrations")).sort()) {
    const schema = await readFile(join("service/migrations", file), "utf8");
    for (const statement of schema.replace(/--.*$/gm, "").split(";")) {
      if (statement.trim()) await db.prepare(statement).run();
    }
  }
}
afterEach(async () => {
  await flare.dispose();
  await rm(root, { recursive: true });
});
after(() => pages.clear());

async function newSite(siteId: string, origin = `https://${siteId}.example`) {
  const key = await generateKey(siteId);
  await saveKey(key);
  const project = await Project.create(join(root, siteId), {
    schemaVersion: 1, siteId, origin, exclude: [], publicKey: key.publicKey,
    target: { type: "managed", api, publicUrl: "https://cdn.webmasterjs.com/" },
  });
  await project.writeDraft("bar", {
    paths: ["/*"],
    config: { text: "one" },
    files: { "index.js": "export default () => {};", "style.css": ".wm-bar{}" },
  });
  const install = async () => pages.set(`${origin}/`, html(`<head>${await scriptTag(project)}</head>`));
  return { project, key, origin, install };
}
const publish = async (project: Project) => {
  const plan = await planPublish(project, "bar");
  await applyPlan(project, plan, plan.digest);
};
const targetFor = (siteId: string, origin: string, key: SiteKey) =>
  new ManagedTarget({ api, siteId, origin, key: async () => key, tag: async () => "(tag)" });

test("a site publishes after its tag is on its home page", async () => {
  const { project, install } = await newSite("shop");
  await assert.rejects(publish(project), /was not found on https:\/\/shop\.example\/[\s\S]*<script defer/);
  await install();
  await publish(project);
  await project.writeDraft("bar", { config: { text: "two" } });
  await publish(project);
  for (const plan of [await planRollback(project, "bar")]) await applyPlan(project, plan, plan.digest);
  assert.equal((await readLive(project)).manifest?.release, 3);

  const bucket = await flare.getR2Bucket("FILES");
  const manifest = await bucket.head("sites/shop/manifest.json");
  assert.equal(manifest?.httpMetadata?.cacheControl, "public, max-age=0, s-maxage=60");
  const asset = await bucket.head("sites/shop/widgets/bar/v1/index.js");
  assert.match(asset?.httpMetadata?.contentType ?? "", /javascript/);
});

test("one site's key cannot write to or take over another site", async () => {
  const victim = await newSite("victim");
  await victim.install();
  await publish(victim.project);

  // The attacker has a real, registered site, and even shows the victim's id.
  const attacker = await generateKey("victim");
  pages.set(
    "https://evil.example/",
    html(`<script data-site="victim" data-key="${attacker.publicKey}"></script>`),
  );
  for (const origin of ["https://evil.example", victim.origin]) {
    const target = targetFor("victim", origin, attacker);
    await assert.rejects(target.write("sites/victim/widgets/bar/v9/index.js", Buffer.from("x")), /not signed/);
    await assert.rejects(target.swap("sites/victim/manifest.json", null, Buffer.from("x")), /not signed/);
    const claim = Buffer.from(JSON.stringify({ origin, publicKey: attacker.publicKey }));
    const response = await signed("POST", "/sites/victim/claim", claim, attacker);
    assert.equal(response.status, 409);
  }
  // A valid key only opens its own folder.
  const other = await newSite("other");
  await other.install();
  await publish(other.project);
  const cross = targetFor("other", other.origin, other.key);
  await assert.rejects(cross.write("sites/victim/widgets/bar/v9/index.js", Buffer.from("x")), /not signed/);
  await assert.rejects(cross.write("sites/other/../victim/widgets/bar/v9/index.js", Buffer.from("x")), /not signed/);
});

async function signed(
  method: string, path: string, body: Buffer, key: SiteKey,
  { time = Date.now(), expected = "", sent = body } = {},
) {
  const { createHash } = await import("node:crypto");
  const { signedText } = await import("../src/upload.ts");
  const bodyHash = createHash("sha256").update(body).digest("hex");
  return fetch(api + path, {
    method,
    body: new Uint8Array(sent),
    headers: {
      "x-wm-time": String(time),
      "x-wm-expected": expected,
      "x-wm-signature": await signText(signedText({ method, path, time, expected, bodyHash }), key),
    },
  });
}

test("ownership needs the exact tag on the site's own home page", async () => {
  const { key, origin } = await newSite("shop");
  const good = `<script data-site="shop" data-key="${key.publicKey}"></script>`;
  const claim = async (from = origin) =>
    (await signed("POST", "/sites/shop/claim", Buffer.from(JSON.stringify({ origin: from, publicKey: key.publicKey })), key)).status;
  const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } });

  pages.set(`${origin}/`, html(`<!-- ${good} --><textarea>${good}</textarea>`));
  assert.equal(await claim(), 403, "comments and form text do not count");
  pages.set(`${origin}/`, html(`<script data-site="shop" data-key="other"></script>`));
  assert.equal(await claim(), 403);
  pages.set("https://evil.example/", html(good));
  pages.set(`${origin}/`, redirect("https://evil.example/"));
  assert.equal(await claim(), 403, "another origin cannot vouch");
  pages.set(`${origin}/`, () => new Response(good, { headers: { "content-type": "text/plain" } }));
  assert.equal(await claim(), 403);
  for (const bad of ["http://shop.example", "https://127.0.0.1", "https://localhost", "https://shop.example:8443", "https://[::1]", "https://cdn.webmasterjs.com", "https://shop.example/x"]) {
    assert.equal(await claim(bad), 400, bad);
  }
  pages.set(`${origin}/`, redirect("/en/"));
  pages.set(`${origin}/en/`, html(good));
  assert.equal(await claim(), 200, "a redirect within the site is fine");
});

test("uploads are signed, fresh, and limited to widget files", async () => {
  const { project, key, install } = await newSite("shop");
  await install();
  await publish(project);
  const path = "/sites/shop/widgets/bar/v5/index.js";
  const body = Buffer.from("a");
  const status = async (...args: Parameters<typeof signed>) => (await signed(...args)).status;
  assert.equal(await status("PUT", path, body, key, { sent: Buffer.from("b") }), 401);
  assert.equal(await status("PUT", path, body, key, { time: Date.now() - 6 * 60_000 }), 401);
  for (const bad of ["page.html", "widgets/bar/v5/index.html", "widgets/bar/v5/x/index.js", "loader.js", "widgets/BAR/v5/index.js"]) {
    assert.equal(await status("PUT", `/sites/shop/${bad}`, body, key), 404, bad);
  }
  assert.equal(await status("PUT", path, Buffer.alloc(600 * 1024), key), 413);
  assert.equal(await status("PUT", path, body, key), 200);
  assert.equal(await status("PUT", path, body, key), 200, "repeating an upload is harmless");
  assert.equal(await status("PUT", path, Buffer.from("c"), key), 409, "versions never change");
});

test("a manifest must fit the site, its files and the live release", async () => {
  const { project, key, install } = await newSite("shop");
  await install();
  await publish(project);
  const { raw, manifest } = await readLive(project);
  const swap = async (change: object, signer = key, expected = raw) =>
    project.target.swap("sites/shop/manifest.json", expected, await sign({ ...manifest!, ...change }, signer, Date.now()));
  await assert.rejects(swap({ origin: "https://evil.example" }), /registered for/);
  await assert.rejects(swap({ siteId: "x" }), /registered for/);
  await assert.rejects(swap({}, await generateKey("shop")), /not signed/);
  const missing = { ...manifest!.widgets[0]!, entry: { path: "widgets/bar/v9/index.js", integrity: "x" } };
  await assert.rejects(swap({ widgets: [missing] }), /was not uploaded/);
  const race = await Promise.all([swap({ release: 2 }), swap({ release: 2 }), swap({ release: 2 })]);
  assert.equal(race.filter(Boolean).length, 1);
  assert.equal(await swap({ release: 3 }), false, "based on an old release");
});

test("the project's own website can use the free CDN", async () => {
  const { project, install } = await newSite("own", "https://webmasterjs.com");
  await install();
  await publish(project);
  assert.equal((await readLive(project)).manifest?.release, 1);
});

test("limits hold per site and for the whole service", async () => {
  const { project, key, install } = await newSite("shop");
  await install();
  await publish(project);
  const big = Buffer.alloc(500 * 1024, "a");
  const codes: number[] = [];
  for (let i = 10; i < 22; i++) {
    codes.push((await signed("PUT", `/sites/shop/widgets/bar/v${i}/index.js`, big, key)).status);
  }
  assert.equal(codes.filter((code) => code === 200).length, 10, "5 MB");
  assert.equal(codes.at(-1), 429);

  const db = await flare.getD1Database("DB");
  await db.prepare("UPDATE sites SET blocked = 1").run();
  await assert.rejects(planToggle(project, "bar", false), /blocked/);

  await flare.dispose();
  await start({ MAX_SITES: "0" });
  const late = await newSite("late");
  await late.install();
  await assert.rejects(publish(late.project), /not taking new sites/);
});

test("the key can be replaced, and the old one stops working", async () => {
  const { project, key, install } = await newSite("shop");
  await install();
  await publish(project);
  await replaceKey(project);
  assert.equal((await readLive(project)).manifest?.release, 1);
  await assert.rejects(targetFor("shop", "https://shop.example", key).read("sites/shop/manifest.json"), /not signed/);
  await project.writeDraft("bar", { config: { text: "two" } });
  await publish(project);
  await rm(join(root, "home"), { recursive: true });
  await assert.rejects(replaceKey(project), /holder of the old one/);
});

test("the owner sees limits and messages, and nobody else's address", async () => {
  const { project, install } = await newSite("shop");
  await install();
  const service = project.target.service!;
  assert.equal(await service.status(), null, "not registered yet");
  await savePendingContact("shop", { email: "me@shop.example", news: false });
  await publish(project);

  const db = await flare.getD1Database("DB");
  const first = await service.status();
  assert.deepEqual(first?.messages, []);
  assert.deepEqual(first?.contact, { email: "me@shop.example", news: false }, "the setup address was sent");

  await db.prepare("INSERT INTO messages (text, url, expires_at) VALUES ('Old', NULL, 1), ('Hello', 'https://webmasterjs.com/plans', NULL), ('Odd', 'javascript:alert(1)', NULL)").run();
  await db.prepare("UPDATE sites SET bytes = 4500000").run();
  const { messages } = (await service.status())!;
  assert.deepEqual(messages.map((m) => [m.text.split(" ")[0], m.url]), [
    ["You", null], ["Odd", null], ["Hello", "https://webmasterjs.com/plans"],
  ]);

  const other = await newSite("other");
  await other.install();
  await publish(other.project);
  assert.equal((await other.project.target.service!.status())?.contact, null);
  await assert.rejects(targetFor("shop", "https://shop.example", other.key).service.status(), /not signed/);
});

test("news needs its own consent, and an address can be removed", async () => {
  const { project, install } = await newSite("shop");
  await install();
  await publish(project);
  const service = project.target.service!;
  const db = await flare.getD1Database("DB");
  const row = () => db.prepare("SELECT email, news_at FROM contacts").first<{ email: string; news_at: number | null }>();
  await assert.rejects(service.setContact({ email: "nope", news: true }), /not an email/);
  await service.setContact({ email: "a@b.example", news: false });
  assert.equal((await row())?.news_at, null);
  await service.setContact({ email: "a@b.example", news: true });
  const agreed = (await row())!.news_at!;
  assert.ok(agreed > 0);
  await service.setContact({ email: "a@b.example", news: true });
  assert.equal((await row())?.news_at, agreed, "the date of consent stays");
  await service.setContact({ email: "a@b.example", news: false });
  assert.equal((await row())?.news_at, null);
  await service.setContact(null);
  assert.equal(await row(), null);
});

test("the panel shows messages and takes the address", async () => {
  const { project, install } = await newSite("shop");
  await install();
  await publish(project);
  const db = await flare.getD1Database("DB");
  await db.prepare("INSERT INTO messages (text) VALUES ('<b>Maintenance</b> on Friday')").run();
  const studio = await startStudio(new Workbench(project), { mcpCommand: "x" });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(studio.link());
    await page.getByText("<b>Maintenance</b> on Friday").waitFor();
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/message.png` });
    await page.getByRole("button", { name: "Dismiss" }).click();
    await page.getByText("Maintenance").waitFor({ state: "detached" });

    await page.getByRole("link", { name: "Setup" }).click();
    const news = page.getByLabel("Also send me news");
    assert.equal(await news.isChecked(), false, "never ticked in advance");
    await page.getByLabel("Email address").fill("me@shop.example");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByRole("button", { name: "Remove" }).waitFor();
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/email.png`, fullPage: true });
    assert.deepEqual((await project.target.service!.status())?.contact, { email: "me@shop.example", news: false });
    await page.getByRole("button", { name: "Remove" }).click();
    await page.getByRole("button", { name: "Remove" }).waitFor({ state: "detached" });
    assert.equal((await project.target.service!.status())?.contact, null);
  } finally {
    await browser.close();
    studio.close();
  }
});

test("when the service asks for a step first, the same approval works after it", async () => {
  // Stands in for a later version of the service that wants a confirmed address.
  let open = false;
  let link = "https://webmasterjs.com/confirm";
  const worker = api;
  const gate = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (!open && request.method === "PUT") {
      response.writeHead(403).end(JSON.stringify({ code: "action_needed", error: "Confirm your email address first.", url: link }));
      return;
    }
    const answer = await fetch(worker + request.url, {
      method: request.method,
      headers: Object.fromEntries(Object.entries(request.headers).filter(([name]) => name.startsWith("x-wm-"))) as Record<string, string>,
      body: request.method === "GET" ? undefined : Buffer.concat(chunks),
    });
    response.writeHead(answer.status).end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise<void>((done) => gate.listen(0, "127.0.0.1", done));
  api = `http://127.0.0.1:${(gate.address() as AddressInfo).port}`;
  const { project, install } = await newSite("shop");
  await install();
  const bench = new Workbench(project);
  const studio = await startStudio(bench, { mcpCommand: "x" });
  const browser = await chromium.launch();
  try {
    const request = await bench.request("publish", "bar");
    const page = await browser.newPage();
    await page.goto(studio.link(`/review/${request}`));
    await page.getByRole("button", { name: "Publish v1" }).click();
    const next = page.getByRole("link", { name: "Open the page" });
    await next.waitFor();
    assert.equal(await next.getAttribute("href"), link);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/step.png` });
    assert.equal(bench.status(request).state, "waiting");
    open = true;
    await page.getByRole("button", { name: "Publish v1" }).click();
    await page.getByText("This is live").waitFor();
    assert.equal((await readLive(project)).manifest?.release, 1);

    // A link to anywhere else is not passed on.
    open = false;
    link = "https://webmasterjs.com.evil.example/";
    await project.writeDraft("bar", { config: { text: "two" } });
    const other = await bench.request("publish", "bar");
    await assert.rejects(bench.approve(other), /Confirm your email/);
    assert.deepEqual([bench.status(other).state, bench.status(other).url], ["failed", null]);
  } finally {
    await browser.close();
    studio.close();
    gate.close();
  }
});
