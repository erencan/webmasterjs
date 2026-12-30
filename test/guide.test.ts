// The one-prompt setup: an AI that only runs commands, without MCP or a terminal.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
// @ts-expect-error plain JS example
import { startStore } from "../examples/store/server.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";

const CLI = join(import.meta.dirname, "../dist/cli.js");

test("an AI sets up a site, previews before the tag exists, and only a person publishes", async () => {
  const root = await mkdtemp(join(tmpdir(), "wm-guide-"));
  const links = join(root, "links");
  const opener = join(root, "open.sh");
  await writeFile(opener, `#!/bin/sh\necho "$1" > "${links}"\n`);
  await chmod(opener, 0o755);
  const env = { ...process.env, WEBMASTERJS_HOME: join(root, "home"), WEBMASTERJS_HEADLESS: "1", BROWSER: opener };
  const run = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((done) => {
      const child = execFile(process.execPath, [CLI, ...args], { cwd: root, env }, (error, stdout, stderr) =>
        done({ code: error ? 1 : 0, out: stdout + stderr }));
      child.stdin!.end("yes\n");
    });
  const dir = ["--dir", "webmaster"];
  const link = async () => {
    for (let i = 0; i < 100; i++) {
      const found = await readFile(links, "utf8").catch(() => "");
      if (found) return rm(links).then(() => found.trim());
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("No approval page was opened");
  };
  let stop: () => void = await startStore(join(root, "cdn"), "");
  const browser = await chromium.launch();
  try {
    const guide = await run("guide");
    assert.match(guide.out, /init --origin/);

    const init = await run("init", "--origin", "http://localhost:4173", "--out", "../cdn", "--public-url", "http://localhost:4174/", ...dir);
    assert.equal(init.code, 0, init.out);
    const tag = init.out.match(/<script.*<\/script>/)![0];

    const page = await run("inspect", "--path", "/products/vase", ...dir);
    assert.match(page.out, /Screenshot: .*page\.jpg/);
    assert.match(page.out, /"outline"/);

    const widget = join(root, "webmaster/widgets/note");
    await mkdir(widget, { recursive: true });
    await writeFile(join(widget, "widget.json"), JSON.stringify({ paths: ["/products/*"], config: { text: "Ships tomorrow" } }));
    await writeFile(join(widget, "index.js"), `export default ({ config }) => {
      const p = Object.assign(document.createElement("p"), { id: "note", textContent: config.text });
      document.body.prepend(p);
      return () => p.remove();
    };`);

    const preview = await run("preview", "note", "--path", "/products/vase", ...dir);
    assert.match(preview.out, /vase: mounted\nThe script tag is not on this page yet/);
    assert.ok((await readFile(preview.out.match(/Phone: +(.*)/)![1]!)).length > 5000);

    const scrolled = await run("preview", "note", "--path", "/products/vase", "--scroll", "50", ...dir);
    assert.match(scrolled.out, /vase: mounted/);
    assert.match((await run("preview", "note", "--path", "/", "--scroll", "x", ...dir)).out, /0 to 100/);

    stop();
    stop = await startStore(join(root, "cdn"), tag);
    assert.doesNotMatch((await run("preview", "note", "--path", "/products/vase", ...dir)).out, /not on this page/);

    // Piping "yes" approves nothing, and the output never holds the sign-in link.
    const person = await browser.newPage();
    const declined = run("publish", "note", ...dir);
    await person.goto(await link());
    await person.getByRole("button", { name: "Decline" }).click();
    const no = await declined;
    assert.equal(no.code, 1);
    assert.match(no.out, /declined/);
    assert.doesNotMatch(no.out, /code=/);
    await assert.rejects(readFile(join(root, "cdn/sites")), /ENOENT/);

    const approved = run("publish", "note", ...dir);
    await person.goto(await link());
    await person.getByRole("button", { name: "Publish v1" }).click();
    await person.getByText("This is live").waitFor();
    const yes = await approved;
    assert.equal(yes.code, 0, yes.out);
    assert.match(yes.out, /Live as release 1/);
    await person.goto("http://localhost:4173/products/vase", { waitUntil: "networkidle" });
    assert.equal(await person.locator("#note").innerText(), "Ships tomorrow");
    assert.equal((await run("doctor", ...dir)).code, 0);
  } finally {
    await browser.close();
    stop();
    await rm(root, { recursive: true });
  }
});
