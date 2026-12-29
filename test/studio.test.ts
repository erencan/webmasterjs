// The panel, the preview browser and the MCP server, against the demo shop.
import assert from "node:assert/strict";
import { chmod, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { chromium, type Browser, type Page } from "playwright";
// @ts-expect-error plain JS example
import { startStore } from "../examples/store/server.mjs";
import { Project } from "../src/project.ts";
import { installLoader, planPreview } from "../src/publish.ts";
import { inspectPage } from "../src/preview.ts";
import { startStudio, type Studio } from "../src/studio/server.ts";
import { Workbench } from "../src/workbench.ts";

process.env.WEBMASTERJS_HEADLESS = "1";
const PRODUCT = "http://localhost:4173/products/vase";
const BAR = ".wm-shipping-bar";
let browser: Browser;
let root: string;
let project: Project;
let bench: Workbench;
let studio: Studio;
let stop: (() => void) | undefined;

before(async () => {
  browser = await chromium.launch();
});
after(() => browser.close());
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "wm-"));
  const example = new URL("../examples/store/webmaster/", import.meta.url);
  await cp(new URL("widgets", example), join(root, "webmaster/widgets"), { recursive: true });
  await cp(new URL("webmaster.json", example), join(root, "webmaster/webmaster.json"));
  project = await Project.open(join(root, "webmaster"));
  await installLoader(project);
  bench = new Workbench(project);
  studio = await startStudio(bench, { mcpCommand: "claude mcp add ..." });
  stop = await startStore(join(root, "cdn"));
});
afterEach(async () => {
  studio?.close();
  await bench?.preview.close();
  stop?.();
  await rm(root, { recursive: true });
});

const publishNow = async () => bench.approve(await bench.request("publish", "shipping-bar"));
const visitorSees = async () => {
  const page = await browser.newPage();
  await page.goto(PRODUCT, { waitUntil: "networkidle" });
  const text = await page.locator(`${BAR} span`).allInnerTexts();
  await page.close();
  return text;
};
const setText = (text: string) =>
  project.writeDraft("shipping-bar", { config: { text } });
const openPanel = async (route?: string): Promise<Page> => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(studio.link(route));
  await page.waitForSelector("h1");
  return page;
};

test("a preview shows the draft while visitors keep the live version", async () => {
  await publishNow();
  await setText("Draft text");
  const result = await bench.showDraft("shipping-bar", "/products/vase");
  assert.equal(result.widget, "mounted");
  assert.deepEqual(result.messages, []);
  assert.ok(result.desktop.length > 5000 && result.phone.length > 5000);
  assert.deepEqual(await visitorSees(), ["Free shipping on orders over $50"]);

  // The same window picks up the next draft, even with the same version number.
  await project.writeDraft("shipping-bar", {
    files: { "index.js": "export default () => { throw new Error('boom'); };" },
  });
  const broken = await bench.showDraft("shipping-bar", "/products/vase");
  assert.match(broken.widget, /failed: Error: boom/);
});

test("previews and inspections stay on the site and off excluded pages", async () => {
  const draft = await planPreview(project, "shipping-bar");
  await assert.rejects(bench.preview.show(draft, "https://example.com/products/x"), /not this site/);
  await assert.rejects(bench.preview.show(draft, "//example.com/products/x"), /not this site/);
  await assert.rejects(bench.preview.show(draft, "/checkout"), /excluded/);
  await assert.rejects(bench.preview.show(draft, "/"), /does not run on/);
  await assert.rejects(inspectPage(project, "/checkout"), /excluded/);
  const { page } = await inspectPage(project, "/products/vase");
  assert.match(JSON.stringify(page), /Ribbed vase/);
});

test("a person reviews, publishes and rolls back in the panel", async () => {
  await publishNow();
  await setText("Second text");
  const page = await openPanel();
  await page.getByRole("button", { name: "Review" }).click();
  await page.getByText("+ ", { exact: false }).first().waitFor();
  assert.match((await page.locator(".added").allInnerTexts()).join(), /Second text/);
  await page.getByRole("button", { name: "Publish v2" }).click();
  await page.getByText("This is live.").waitFor();
  assert.deepEqual(await visitorSees(), ["Second text"]);

  await page.getByRole("link", { name: "Widgets" }).click();
  await page.getByRole("link", { name: "shipping-bar" }).click();
  await page.getByRole("button", { name: "Go back to v1" }).click();
  await page.getByRole("button", { name: "Decline" }).click();
  await page.getByText("You declined this").waitFor();
  assert.deepEqual(await visitorSees(), ["Second text"]);
});

test("a draft changed after the review opened is not what gets published", async () => {
  const digest = await bench.request("publish", "shipping-bar");
  await setText("Changed behind the reviewer's back");
  await bench.approve(digest);
  assert.deepEqual(await visitorSees(), ["Free shipping on orders over $50"]);
  await assert.rejects(bench.approve(digest), /already live/);
});

test("a newer request replaces the one that was waiting", async () => {
  const first = await bench.request("publish", "shipping-bar");
  await setText("Newer");
  const second = await bench.request("publish", "shipping-bar");
  await assert.rejects(bench.approve(first), /already replaced/);
  await bench.approve(second);
  assert.deepEqual(await visitorSees(), ["Newer"]);
});

/** fetch() does not allow a custom Host header, so use the raw client. */
const call = (path: string, headers: Record<string, string> = {}, method = "GET", body = "") =>
  new Promise<{ status: number; headers: Record<string, any> }>((resolve, reject) => {
    const request = httpRequest(
      { host: "127.0.0.1", port: studio.port, path, method, headers },
      (response) => {
        response.resume();
        resolve({ status: response.statusCode!, headers: response.headers });
      },
    );
    request.on("error", reject).end(body);
  });

test("the panel refuses everyone but the browser that got the link", async () => {
  const digest = await bench.request("publish", "shipping-bar");
  const url = new URL(studio.link());
  const signIn = await call(url.pathname + url.search);
  assert.equal(signIn.status, 302);
  assert.equal((await call(url.pathname + url.search)).status, 403, "the link works once");
  const cookie = signIn.headers["set-cookie"][0].split(";")[0];
  assert.match(signIn.headers["set-cookie"][0], /HttpOnly; SameSite=Strict/);

  const body = JSON.stringify({ digest });
  const good = {
    cookie,
    origin: `http://127.0.0.1:${studio.port}`,
    "content-type": "application/json",
  };
  const approve = (headers: Record<string, string>) => call("/api/approve", headers, "POST", body);
  assert.equal((await call("/api/overview")).status, 401);
  assert.equal((await call("/api/overview", { cookie, host: `evil.test:${studio.port}` })).status, 403);
  assert.equal((await approve({ ...good, cookie: "" })).status, 401);
  assert.equal((await approve({ ...good, origin: "https://evil.test" })).status, 403);
  assert.equal((await approve({ ...good, "content-type": "text/plain" })).status, 415);
  assert.equal(bench.status(digest).state, "waiting");
  assert.equal((await approve(good)).status, 200);
  assert.equal(bench.status(digest).state, "live");
});

test("drafts cannot reach files outside their folder", async () => {
  await assert.rejects(project.writeDraft("x", { paths: ["/*"], files: { "../a.js": "" } }), /file name/);
  await assert.rejects(project.writeDraft("../x", { paths: ["/*"] }), /Widget id/);
  await project.writeDraft("shipping-bar", {
    files: { "index.js": `import c from "../../webmaster.json"; export default () => console.log(c);` },
  });
  await assert.rejects(project.buildDraft("shipping-bar"), /outside its folder/);
});

test("an AI can draft, preview and ask over MCP, but only a person publishes", async () => {
  const links = join(root, "links");
  const opener = join(root, "open.sh");
  await writeFile(opener, `#!/bin/sh\necho "$1" >> "${links}"\n`);
  await chmod(opener, 0o755);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dirname, "../dist/cli.js"), "mcp", "--dir", project.dir],
      env: { ...(process.env as Record<string, string>), BROWSER: opener },
    }),
  );
  const use = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text?: string }[];
    return { error: result.isError === true, content, text: content[0]?.text ?? "" };
  };
  try {
    const { tools } = await client.listTools();
    assert.ok(!tools.some((tool) => /approve/.test(tool.name)));
    const saved = await use("save_draft", {
      id: "note",
      description: "A note under the price",
      paths: ["/products/*"],
      config: { text: "Ships tomorrow" },
      files: {
        "index.js": `export default async ({ config, waitFor }) => {
          const p = Object.assign(document.createElement("p"), { id: "note", textContent: config.text });
          (await waitFor(".price"))?.after(p);
          return () => p.remove();
        };`,
      },
    });
    assert.equal(saved.error, false, saved.text);
    assert.equal((await use("save_draft", { id: "note", files: { "index.js": "export default (" } })).error, true);
    await use("save_draft", { id: "note", files: { "index.js": `export default ({ config }) => { const p = Object.assign(document.createElement("p"), { id: "note", textContent: config.text }); document.body.append(p); return () => p.remove(); };` } });

    const preview = await use("preview_draft", { id: "note", path: "/products/vase" });
    assert.match(preview.text, /"mounted"/);
    assert.deepEqual(preview.content.map((c) => c.type), ["text", "image", "image"]);

    const asked = await use("request_publish", { id: "note", action: "publish" });
    assert.doesNotMatch(asked.text, /code=/, "the AI must not get the sign-in link");
    const { request } = JSON.parse(asked.text);
    assert.match((await use("get_request", { request })).text, /"waiting"/);

    let link = "";
    for (let i = 0; i < 50 && !link; i++) {
      link = await readFile(links, "utf8").then((t) => t.trim(), () => "");
      await new Promise((done) => setTimeout(done, 50));
    }
    const page = await browser.newPage();
    await page.goto(link);
    const waiting = use("get_request", { request, wait_seconds: 20 });
    await page.getByRole("button", { name: "Publish v1" }).click();
    const done = JSON.parse((await waiting).text);
    assert.equal(done.state, "live");
    assert.ok(done.checks.every((check: { ok: boolean }) => check.ok), JSON.stringify(done.checks));

    await page.goto(PRODUCT, { waitUntil: "networkidle" });
    assert.equal(await page.locator("#note").innerText(), "Ships tomorrow");
    await page.close();
  } finally {
    await client.close();
  }
});
