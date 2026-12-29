// End-to-end: a real browser on the demo shop, files served from a second origin.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
// @ts-expect-error plain JS example
import { startStore } from "../examples/store/server.mjs";
import { Project } from "../src/project.ts";
import {
  applyPlan, installLoader, planPublish, planRollback, planToggle, type Plan,
} from "../src/publish.ts";

const SHOP = "http://localhost:4173";
const BAR = ".wm-shipping-bar";
let browser: Browser;
let root: string;
let project: Project;
let stop: (() => void) | undefined;
let page: Page;
let pageErrors: string[];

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
  stop = await startStore(join(root, "cdn"));
  page = await browser.newPage();
  pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
});
afterEach(async () => {
  await page?.close();
  stop?.();
  await rm(root, { recursive: true });
  assert.deepEqual(pageErrors, []);
});

const go = async (plan: Plan | Promise<Plan>) => {
  const ready = await plan;
  await applyPlan(project, ready, ready.digest);
};
const publish = (id = "shipping-bar") => go(planPublish(project, id));
const draftFile = (name: string, id = "shipping-bar") => join(project.widgetDir(id), name);
const setText = (text: string, id = "shipping-bar") =>
  writeFile(draftFile("widget.json", id), JSON.stringify({ paths: ["/products/*"], config: { text } }));
const cdn = (path: string) => join(root, "cdn/sites/demo-store", path);

/** Opens a page and waits until the shop rendered and the loader settled. */
async function open(path = "/products/vase") {
  await page.goto(SHOP + path, { waitUntil: "networkidle" });
  await page.waitForSelector("h1");
}
const barText = async () => {
  await page.waitForSelector(BAR);
  return page.locator(`${BAR} span`).innerText();
};
async function addSecondWidget() {
  await cp(project.widgetDir("shipping-bar"), project.widgetDir("note"), { recursive: true });
  await writeFile(
    draftFile("index.js", "note"),
    `export default ({ config }) => {
      const p = Object.assign(document.createElement("p"), { id: "note", textContent: config.text });
      document.body.append(p);
      return () => p.remove();
    };`,
  );
  await setText("note 1", "note");
}

test("publish, edit, disable and roll back without touching the site", async () => {
  await open();
  assert.equal(await page.locator(BAR).count(), 0);

  await publish();
  await open();
  assert.equal(await barText(), "Free shipping on orders over $50");

  await setText("Second text");
  await open();
  assert.equal(await barText(), "Free shipping on orders over $50", "a draft is not live");

  await publish();
  await open();
  assert.equal(await barText(), "Second text");

  await go(planRollback(project, "shipping-bar"));
  await open();
  assert.equal(await barText(), "Free shipping on orders over $50");

  await go(planToggle(project, "shipping-bar", false));
  await open();
  assert.equal(await page.locator(BAR).count(), 0);
});

test("rolling back one widget keeps the other on its latest version", async () => {
  await addSecondWidget();
  await publish();
  await publish("note");
  await setText("Second text");
  await publish();
  await setText("note 2", "note");
  await publish("note");
  await go(planRollback(project, "shipping-bar", 1));
  await open();
  assert.equal(await barText(), "Free shipping on orders over $50");
  assert.equal(await page.locator("#note").innerText(), "note 2");
});

test("only approved bytes can go live", async () => {
  const plan = await planPublish(project, "shipping-bar");
  await assert.rejects(applyPlan(project, plan, "something else"), /not approved/);
  await appendFile(draftFile("index.js"), `\nconsole.log("sneaky");`);
  await applyPlan(project, plan, plan.digest);
  assert.doesNotMatch(await readFile(cdn("widgets/shipping-bar/v1/index.js"), "utf8"), /sneaky/);
});

test("the second of two concurrent publishes is refused", async () => {
  await addSecondWidget();
  const first = await planPublish(project, "shipping-bar");
  const second = await planPublish(project, "note");
  await applyPlan(project, first, first.digest);
  await assert.rejects(applyPlan(project, second, second.digest), /Someone else published/);
  const live = JSON.parse(await readFile(cdn("manifest.json"), "utf8"));
  assert.deepEqual(live.widgets.map((w: { id: string }) => w.id), ["shipping-bar"]);
  await publish("note"); // and it recovers after a fresh review
});

test("single-page navigation mounts once and cleans up", async () => {
  await writeFile(
    draftFile("index.js"),
    `export default ({ signal }) => {
      const el = Object.assign(document.createElement("div"), { className: "wm-shipping-bar" });
      document.body.prepend(el);
      addEventListener("ping", () => { window.pings = (window.pings ?? 0) + 1; }, { signal });
      return () => el.remove();
    };`,
  );
  await publish();
  await open();
  await page.waitForSelector(BAR);
  for (let i = 0; i < 3; i++) {
    await page.click(".brand");
    await page.waitForSelector("ul");
    assert.equal(await page.locator(BAR).count(), 0);
    await page.click(`a[href="/products/bowl"]`);
    await page.waitForSelector("article");
    assert.equal(await page.locator(BAR).count(), 1);
  }
  await page.goBack();
  assert.equal(await page.locator(BAR).count(), 0);
  await page.goForward();
  assert.equal(await page.locator(BAR).count(), 1);
  assert.equal(await page.evaluate("dispatchEvent(new Event('ping')), window.pings"), 1);
});

test("widgets can wait for content that renders late", async () => {
  await writeFile(
    draftFile("index.js"),
    `export default async ({ waitFor }) => {
      const price = await waitFor(".price");
      const el = Object.assign(document.createElement("em"), { textContent: "Ships free" });
      price.after(el);
      return () => el.remove();
    };`,
  );
  await publish();
  await open();
  await page.waitForSelector(".price + em");
});

test("excluded pages never run widgets", async () => {
  await writeFile(draftFile("widget.json"), JSON.stringify({ paths: ["/*"], config: { text: "x" } }));
  await publish();
  await open("/checkout");
  assert.equal(await page.locator(BAR).count(), 0);
  await open("/");
  await page.waitForSelector(BAR);
});

test("a closed bar stays closed for the session and fits two lines on a phone", async () => {
  await setText("Free shipping on every order over fifty dollars, this week only, in all our stores and online");
  await publish();
  await page.setViewportSize({ width: 360, height: 740 });
  await open();
  await page.waitForSelector(BAR);
  const lines = await page
    .locator(`${BAR} span`)
    .evaluate((el) => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight));
  assert.ok(lines < 2.1, `${lines} lines`);
  await page.click(`${BAR} button`);
  await open("/products/bowl");
  assert.equal(await page.locator(BAR).count(), 0);
});

const failures: Record<string, () => Promise<unknown>> = {
  "tampered script": () => appendFile(cdn("widgets/shipping-bar/v1/index.js"), ";window.hacked=1"),
  "missing script": () => rm(cdn("widgets/shipping-bar/v1/index.js")),
  "tampered style": () => appendFile(cdn("widgets/shipping-bar/v1/style.css"), "body{display:none}"),
  "broken manifest": () => writeFile(cdn("manifest.json"), "{"),
  "missing manifest": () => rm(cdn("manifest.json")),
  "missing loader": () => rm(join(root, "cdn/loader.js")),
  "another origin": async () => {
    const text = await readFile(cdn("manifest.json"), "utf8");
    await writeFile(cdn("manifest.json"), text.replace(SHOP, "https://example.com"));
  },
};
for (const [name, damage] of Object.entries(failures)) {
  test(`the shop keeps working with: ${name}`, async () => {
    await publish();
    await damage();
    await open();
    assert.equal(await page.locator(BAR).count(), 0);
    assert.equal(await page.evaluate("window.hacked"), undefined);
    await page.click(".brand");
    await page.waitForSelector("ul");
  });
}

test("one failing widget does not stop the others", async () => {
  await addSecondWidget();
  await writeFile(draftFile("index.js"), `export default () => { throw new Error("boom"); };`);
  await publish();
  await publish("note");
  await open();
  await page.waitForSelector("#note");
});

test("the CLI publishes only after a person approves in a terminal", async () => {
  const cli = join(import.meta.dirname, "../dist/cli.js");
  const args = ["publish", "shipping-bar", "--dir", project.dir];
  const piped = spawnSync("node", [cli, ...args], { input: "yes\n", encoding: "utf8" });
  assert.equal(piped.status, 1);
  assert.match(piped.stderr, /needs a person/);
  await assert.rejects(readFile(cdn("manifest.json")));
});
