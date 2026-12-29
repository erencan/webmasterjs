import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { serveMcp } from "./mcp.ts";
import {
  backupKey, fingerprint, generateKey, loadKey, restoreKey, saveCredentials, saveKey, clearPendingContact, savePendingContact,
} from "./keys.ts";
import { MANAGED_API, MANAGED_CDN } from "./managed.ts";
import { Preview } from "./preview.ts";
import { DEFAULT_EXCLUDE, Project, toJson, UserError } from "./project.ts";
import {
  applyPlan, checkInstall, draftVersion, installLoader, planPreview, planPublish, planRollback, planToggle, readLive, replaceKey, scriptTag,
  type Plan,
} from "./publish.ts";
import { openInBrowser, startStudio } from "./studio/server.ts";
import { isEmail, type Contact } from "./upload.ts";
import { Workbench } from "./workbench.ts";

const HELP = `Webmaster.js

  webmasterjs init --origin <site url>            Free CDN
     to host it yourself, add --public-url <address of the files> and
                   --out <folder>
                or --bucket <name> --endpoint <url> [--region auto] [--prefix <folder>]
  webmasterjs email        Set or remove your address for notices (free CDN)
  webmasterjs credentials  Store the access key for an S3-compatible bucket
  webmasterjs key backup <file> | key restore <file> | key new
  webmasterjs new <widget>
  webmasterjs status
  webmasterjs publish <widget>
  webmasterjs disable <widget>
  webmasterjs enable <widget>
  webmasterjs rollback <widget> [--version <n>]
  webmasterjs studio       Open the local panel
  webmasterjs preview <widget> --path <page>
  webmasterjs mcp          Serve the MCP tools over stdio
  webmasterjs doctor       Check what visitors can reach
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
      bucket: { type: "string" },
      endpoint: { type: "string" },
      region: { type: "string", default: "auto" },
      prefix: { type: "string", default: "" },
      version: { type: "string" },
      path: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, id] = positionals;
  if (!command || values.help) return console.log(HELP);

  if (command === "init") {
    const { origin, out, bucket, endpoint, region, prefix, "public-url": publicUrl } = values;
    const managed = !out && !bucket && !endpoint && !publicUrl;
    if (!origin || !(managed || (publicUrl && (out || (bucket && endpoint))))) {
      throw new UserError(
        "init needs --origin. To host the files yourself, add --public-url, and --out or --bucket with --endpoint",
      );
    }
    if (!URL.canParse(origin)) throw new UserError(`Not a valid URL: ${origin}`);
    const siteId = randomBytes(6).toString("hex");
    const key = await generateKey(siteId);
    const project = await Project.create(values.dir, {
      schemaVersion: 1,
      siteId,
      origin: new URL(origin).origin,
      exclude: DEFAULT_EXCLUDE,
      publicKey: key.publicKey,
      target: managed
        ? { type: "managed", api: MANAGED_API, publicUrl: MANAGED_CDN }
        : out
          ? { type: "folder", dir: out, publicUrl: publicUrl! }
          : { type: "s3", endpoint: endpoint!, bucket: bucket!, region, prefix, publicUrl: publicUrl! },
    });
    await saveKey(key);
    if (managed && process.stdin.isTTY && process.stdout.isTTY) {
      const contact = await askContact();
      if (contact) await savePendingContact(siteId, contact);
    }
    if (bucket) {
      console.log('Next: run "webmasterjs credentials", then "webmasterjs loader" to get your script tag.');
    } else {
      console.log(`Add this tag to your site once:\n\n  ${await installLoader(project)}\n`);
    }
    console.log('Then run "webmasterjs key backup <file>" and keep that file somewhere safe.');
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
    case "email": {
      const { service } = project.target;
      if (!service) throw new UserError("Only sites on the free CDN have a contact address");
      const contact = await askContact();
      if (await service.status()) await service.setContact(contact);
      else if (contact) await savePendingContact(project.config.siteId, contact);
      else await clearPendingContact(project.config.siteId);
      return console.log(contact ? "Saved." : "No address is stored.");
    }
    case "credentials":
      return credentials(project);
    case "key":
      return keys(project, id, positionals[2]);
    case "studio":
      return studio(project);
    case "mcp":
      return serveMcp(project, mcpCommand(project));
    case "preview":
      return preview(project, widget(), values.path);
    case "doctor": {
      const checks = await checkInstall(project);
      for (const { ok, name, detail } of checks) console.log(`${ok ? "ok  " : "FAIL"}  ${name}: ${detail}`);
      if (checks.some((check) => !check.ok)) process.exitCode = 1;
      return;
    }
    case "tag":
      return console.log(await scriptTag(project));
    case "loader":
      return console.log(await installLoader(project));
    default:
      throw new UserError(`Unknown command "${command}"\n\n${HELP}`);
  }
}

async function ask(question: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new UserError("This needs a person at a terminal. Nothing was changed.");
  }
  const output = hidden
    ? new Writable({ write: (_chunk, _encoding, done) => done() })
    : process.stdout;
  if (hidden) process.stdout.write(question);
  const prompt = createInterface({ input: process.stdin, output, terminal: true });
  const answer = await prompt.question(hidden ? "" : question);
  prompt.close();
  if (hidden) process.stdout.write("\n");
  return answer.trim();
}

async function askContact(): Promise<Contact | null> {
  console.log("Email for notices about limits and security problems of this site. Optional.");
  console.log("It is stored by webmasterjs.com until you remove it with \"webmasterjs email\".");
  let email = await ask("Email (Enter for none): ");
  while (email && !isEmail(email)) email = await ask("That is not an email address. Try again (Enter for none): ");
  if (!email) return null;
  const news = await ask("Also send news about Webmaster.js, including paid plans? Type yes, or Enter for no: ");
  return { email, news: news.toLowerCase() === "yes" };
}

/** For a person at a terminal. An AI reading this output gets nothing from outside. */
async function showMessages(project: Project) {
  if (!process.stdout.isTTY) return;
  const status = await project.target.service?.status().catch(() => null);
  for (const { text, url } of status?.messages ?? []) {
    // No control characters: they could redraw the terminal.
    console.log(`\n${`${text} ${url ?? ""}`.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim()}`);
  }
}

async function credentials(project: Project) {
  if (project.config.target.type !== "s3") {
    throw new UserError("This site does not publish to a bucket, so it needs no credentials");
  }
  const accessKeyId = await ask("Access key id: ");
  const secretAccessKey = await ask("Secret access key (not shown): ", true);
  if (!accessKeyId || !secretAccessKey) throw new UserError("Both values are needed");
  await saveCredentials(project.config.siteId, { accessKeyId, secretAccessKey });
  console.log("Saved on this computer, outside the project.");
}

async function keys(project: Project, action?: string, file?: string) {
  const { siteId, publicKey } = project.config;
  if (action === "backup" && file) {
    const written = await backupKey(await loadKey(siteId, publicKey), file);
    console.log(
      `Wrote ${written}. Whoever has this file and can write to your hosting can change your site. Keep it private and out of Git.`,
    );
  } else if (action === "restore" && file) {
    await restoreKey(file, siteId, publicKey);
    console.log(`Restored key ${fingerprint(publicKey)}.`);
  } else if (action === "new") {
    console.log("With a new key, every widget stops until you replace the script tag on your site.");
    if ((await ask("Type yes to make a new key: ")).toLowerCase() !== "yes") {
      return console.log("Cancelled. Nothing was changed.");
    }
    await replaceKey(project);
    console.log(`Replace the tag on your site with this one:\n\n  ${await installLoader(project)}\n`);
  } else {
    throw new UserError("Use key backup <file>, key restore <file> or key new");
  }
}

/** Points at this exact installation, so it also works from a clone. */
const mcpCommand = (project: Project) =>
  `claude mcp add webmasterjs -- node "${resolve(process.argv[1]!)}" mcp --dir "${resolve(project.dir)}"`;

async function studio(project: Project) {
  const bench = new Workbench(project);
  const server = await startStudio(bench, { mcpCommand: mcpCommand(project) });
  const link = server.link();
  openInBrowser(link);
  // The link can approve changes, so only show it to a person at a terminal.
  console.log(process.stdout.isTTY ? `Panel: ${link}\n\nThe link works once. Press Ctrl+C to stop.` : "The panel opened in your browser.");
  process.once("SIGINT", async () => {
    server.close();
    await bench.preview.close();
  });
}

async function preview(project: Project, id: string, path?: string) {
  if (!path) throw new UserError("preview needs --path, for example --path /products/vase");
  const window = new Preview(project);
  const result = await window.show(await planPreview(project, id), path);
  console.log(`${result.url}: ${result.widget}`);
  for (const message of result.messages) console.log(`  ${message}`);
  console.log("Press Ctrl+C to close the preview.");
  process.once("SIGINT", () => window.close());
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
  await showMessages(project);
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
  if ((await ask("Make this live? Type yes to approve: ")).toLowerCase() !== "yes") return console.log("Cancelled. Nothing was published.");
  await applyPlan(project, plan, plan.digest);
  console.log(`Live as release ${plan.manifest.release}. Open tabs update on their next page load.`);
  await showMessages(project);
}

main().catch((error) => {
  const known = error instanceof UserError || String(error?.code).startsWith("ERR_PARSE_ARGS");
  console.error(known ? error.message : error);
  process.exitCode = 1;
});
