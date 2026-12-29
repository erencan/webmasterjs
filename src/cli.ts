import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { DEFAULT_EXCLUDE, Project, toJson, UserError } from "./project.ts";
import {
  applyPlan, draftVersion, installLoader, planPublish, planRollback, planToggle, readLive, scriptTag,
  type Plan,
} from "./publish.ts";

const HELP = `Webmaster.js

  webmasterjs init --origin <site url> --out <folder> --public-url <folder url>
  webmasterjs new <widget>
  webmasterjs status
  webmasterjs publish <widget>
  webmasterjs disable <widget>
  webmasterjs enable <widget>
  webmasterjs rollback <widget> [--version <n>]
  webmasterjs tag          Print the script tag
  webmasterjs loader       Write the bundled loader to the target again

Options
  --dir <folder>           Project folder (default: current folder)
`;

const TEMPLATE_JS = `export default function mount({ config, signal }) {
  const element = document.createElement("div");
  element.className = "wm-ID";
  element.textContent = config.text;
  document.body.prepend(element);
  // Pass { signal } to every addEventListener so it is removed too.
  return () => element.remove();
}
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: "string", default: "." },
      origin: { type: "string" },
      out: { type: "string" },
      "public-url": { type: "string" },
      version: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, id] = positionals;
  if (!command || values.help) return console.log(HELP);

  if (command === "init") {
    const { origin, out, "public-url": publicUrl } = values;
    if (!origin || !out || !publicUrl) {
      throw new UserError("init needs --origin, --out and --public-url");
    }
    if (!URL.canParse(origin)) throw new UserError(`Not a valid URL: ${origin}`);
    const project = await Project.create(values.dir, {
      schemaVersion: 1,
      siteId: randomBytes(6).toString("hex"),
      origin: new URL(origin).origin,
      exclude: DEFAULT_EXCLUDE,
      target: { type: "folder", dir: out, publicUrl },
    });
    console.log(`Add this tag to your site once:\n\n  ${await installLoader(project)}\n`);
    return;
  }

  const project = await Project.open(values.dir);
  const widget = () => {
    if (!id) throw new UserError(`${command} needs a widget name`);
    return id;
  };
  switch (command) {
    case "new":
      return create(project, widget());
    case "status":
      return status(project);
    case "publish":
      return confirmAndApply(project, await planPublish(project, widget()));
    case "disable":
    case "enable":
      return confirmAndApply(project, await planToggle(project, widget(), command === "enable"));
    case "rollback": {
      const version = values.version === undefined ? undefined : Number(values.version);
      if (version !== undefined && !(Number.isInteger(version) && version > 0)) {
        throw new UserError("--version must be a positive number");
      }
      return confirmAndApply(project, await planRollback(project, widget(), version));
    }
    case "tag":
      return console.log(scriptTag(project));
    case "loader":
      return console.log(await installLoader(project));
    default:
      throw new UserError(`Unknown command "${command}"\n\n${HELP}`);
  }
}

async function create(project: Project, id: string) {
  const dir = project.widgetDir(id);
  if (existsSync(dir)) throw new UserError(`${dir} already exists`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "widget.json"), toJson({ paths: ["/*"], config: { text: "Hello" } }));
  await writeFile(join(dir, "index.js"), TEMPLATE_JS.replace("ID", id));
  await writeFile(join(dir, "style.css"), `.wm-${id} {\n  padding: 8px 16px;\n  text-align: center;\n}\n`);
  console.log(`Created ${dir}`);
}

async function status(project: Project) {
  const { manifest } = await readLive(project);
  console.log(`${project.config.origin}  release ${manifest?.release ?? "none"}`);
  const live = new Map(manifest?.widgets.map((w) => [w.id, w]));
  const local = await project.listWidgets();
  for (const id of new Set([...local, ...live.keys()])) {
    const current = live.get(id);
    let draft = "-";
    if (local.includes(id)) {
      try {
        const next = await draftVersion(project, id, await project.buildDraft(id));
        if (next.version !== current?.version) draft = `v${next.version}`;
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        draft = "does not build";
      }
    }
    const state = !current ? "-" : `v${current.version}${current.enabled ? "" : " (off)"}`;
    console.log(`  ${id}  live: ${state}  draft: ${draft}`);
  }
}

function describe(project: Project, plan: Plan) {
  const { before, after } = plan;
  const state = (w: typeof before) => (w ? `v${w.version} ${w.enabled ? "on" : "off"}` : "not published");
  const lines = [
    `Site      ${project.config.origin} (${project.config.siteId})`,
    `Widget    ${plan.widgetId}`,
    `Change    ${plan.action}: ${state(before)} -> ${state(after)}`,
    `Paths     ${after.paths.join(", ")}`,
    `Never on  ${plan.manifest.exclude.join(", ") || "-"}`,
    `Settings  ${JSON.stringify(after.config)}`,
    ...[...plan.files].map(([path, data]) => `File      ${path} (${data.length} bytes)`),
    `Approval  ${plan.digest.slice(0, 12)}`,
  ];
  if (after.enabled) {
    lines.push("", "This code can read and change everything on the pages above, forms included.");
  }
  return lines.join("\n");
}

async function confirmAndApply(project: Project, plan: Plan) {
  console.log(`${describe(project, plan)}\n`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new UserError("Going live needs a person to approve it in a terminal. Nothing was published.");
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question("Make this live? Type yes to approve: ");
  prompt.close();
  if (answer.trim().toLowerCase() !== "yes") return console.log("Cancelled. Nothing was published.");
  await applyPlan(project, plan, plan.digest);
  console.log(`Live as release ${plan.manifest.release}. Open tabs update on their next page load.`);
}

main().catch((error) => {
  const known = error instanceof UserError || String(error?.code).startsWith("ERR_PARSE_ARGS");
  console.error(known ? error.message : error);
  process.exitCode = 1;
});
