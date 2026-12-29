import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain JS example
import { startStore } from "../examples/store/server.mjs";
import { generateKey, saveKey } from "../src/keys.ts";
import { Project, type ProjectConfig } from "../src/project.ts";
import { installLoader } from "../src/publish.ts";

export const SITE = "demo-store";

/** A running demo shop with its own project, key and published files. */
export async function setUp(target?: ProjectConfig["target"]) {
  const root = await mkdtemp(join(tmpdir(), "wm-"));
  process.env.WEBMASTERJS_HOME = join(root, "home");
  const dir = join(root, "webmaster");
  const widgets = new URL("../examples/store/webmaster/widgets", import.meta.url);
  await cp(widgets, join(dir, "widgets"), { recursive: true });
  const key = await generateKey(SITE);
  await saveKey(key);
  const project = await Project.create(dir, {
    schemaVersion: 1,
    siteId: SITE,
    origin: "http://localhost:4173",
    exclude: ["*/checkout*"],
    publicKey: key.publicKey,
    target: target ?? { type: "folder", dir: "../cdn", publicUrl: "http://localhost:4174/" },
  });
  const tag = await installLoader(project);
  const stop: () => void = await startStore(join(root, "cdn"), tag);
  return {
    root,
    project,
    key,
    tag,
    async tearDown() {
      stop();
      await rm(root, { recursive: true });
    },
  };
}
