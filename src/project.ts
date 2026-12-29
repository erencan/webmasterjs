import { build } from "esbuild";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { FolderTarget, type Target } from "./target.ts";

export interface ProjectConfig {
  schemaVersion: 1;
  siteId: string;
  origin: string;
  exclude: string[];
  target: { type: "folder"; dir: string; publicUrl: string };
}

/** A built, immutable version of a widget. */
export interface WidgetVersion {
  version: number;
  paths: string[];
  config: Record<string, unknown>;
  script: Buffer;
  style: Buffer | null;
}
export type WidgetBuild = Omit<WidgetVersion, "version"> & { source: Map<string, Buffer> };

export const CONFIG_FILE = "webmaster.json";

// Broad on purpose: missing a checkout page is worse than skipping a blog post.
export const DEFAULT_EXCLUDE = [
  "checkout", "payment", "login", "signin", "account", "admin", "odeme", "giris", "hesap",
].map((word) => `*/${word}*`);

export class UserError extends Error {}

export const integrity = (data: Buffer) =>
  `sha384-${createHash("sha384").update(data).digest("base64")}`;

export const toJson = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

export function assertId(id: string, label = "Widget id"): string {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) {
    throw new UserError(`${label} must use lowercase letters, digits and dashes: "${id}"`);
  }
  return id;
}

function assertPatterns(value: unknown, label: string): string[] {
  const ok =
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((p) => typeof p === "string" && /^[/*]/.test(p));
  if (!ok) throw new UserError(`${label} must be a list of paths such as "/products/*"`);
  return value as string[];
}

async function readJson(file: string): Promise<Record<string, any>> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    throw new UserError(`Could not read ${file}`);
  }
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  throw new UserError(`${file} is not a valid JSON object`);
}

export class Project {
  readonly dir: string;
  readonly config: ProjectConfig;
  readonly target: Target;

  private constructor(dir: string, config: ProjectConfig) {
    this.dir = dir;
    this.config = config;
    this.target = new FolderTarget(resolve(dir, config.target.dir));
  }

  static async open(dir: string): Promise<Project> {
    const file = join(dir, CONFIG_FILE);
    if (!existsSync(file)) {
      throw new UserError(`No ${CONFIG_FILE} in ${dir}. Run "webmasterjs init" first.`);
    }
    const raw = await readJson(file);
    if (raw.schemaVersion !== 1) throw new UserError(`Unsupported ${CONFIG_FILE} version`);
    assertId(String(raw.siteId), "Site id");
    if (!URL.canParse(raw.origin) || new URL(raw.origin).origin !== raw.origin) {
      throw new UserError(`"origin" must look like "https://example.com"`);
    }
    if (!Array.isArray(raw.exclude)) throw new UserError(`"exclude" must be a list`);
    if (raw.exclude.length) assertPatterns(raw.exclude, `"exclude"`);
    if (raw.target?.type !== "folder" || !raw.target.dir || !URL.canParse(raw.target.publicUrl)) {
      throw new UserError(`"target" needs type "folder", a dir and a publicUrl`);
    }
    return new Project(dir, raw as ProjectConfig);
  }

  static async create(dir: string, config: ProjectConfig): Promise<Project> {
    const file = join(dir, CONFIG_FILE);
    if (existsSync(file)) throw new UserError(`${file} already exists`);
    await mkdir(dir, { recursive: true });
    await writeFile(file, toJson(config));
    return Project.open(dir);
  }

  widgetDir(id: string) {
    return join(this.dir, "widgets", assertId(id));
  }

  private versionDir(id: string, version: number) {
    return join(this.dir, "versions", assertId(id), `v${version}`);
  }

  async listWidgets(): Promise<string[]> {
    const entries = await readdir(join(this.dir, "widgets"), { withFileTypes: true }).catch(() => []);
    return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  }

  async listVersions(id: string): Promise<number[]> {
    const names = await readdir(join(this.dir, "versions", assertId(id))).catch(() => []);
    return names
      .filter((name) => /^v[1-9]\d*$/.test(name))
      .map((name) => Number(name.slice(1)))
      .sort((a, b) => a - b);
  }

  /** Builds the working copy in widgets/<id>. Writes nothing. */
  async buildDraft(id: string): Promise<WidgetBuild> {
    const dir = this.widgetDir(id);
    if (!existsSync(dir)) throw new UserError(`There is no widget "${id}" in ${dirname(dir)}`);
    const meta = await readJson(join(dir, "widget.json"));
    const entry = ["index.ts", "index.js"].find((name) => existsSync(join(dir, name)));
    if (!entry) throw new UserError(`"${id}" needs an index.js or index.ts`);

    const source = new Map<string, Buffer>();
    for (const file of await readdir(dir, { withFileTypes: true, recursive: true })) {
      if (!file.isFile()) continue;
      const path = join(file.parentPath, file.name);
      source.set(relative(dir, path), await readFile(path));
    }

    const key = JSON.stringify(`${this.config.siteId}/${id}`);
    const result = await build({
      stdin: {
        contents: `import mount from "./${entry}";
((window.__webmaster ??= {}).modules ??= {})[${key}] = mount;`,
        resolveDir: dir,
      },
      bundle: true,
      minify: true,
      write: false,
      format: "iife",
      target: "es2020",
      charset: "utf8",
      logLevel: "silent",
    }).catch((error) => {
      throw new UserError(`"${id}" does not build.\n${error.message}`);
    });

    return {
      paths: assertPatterns(meta.paths, `"paths" of "${id}"`),
      config: meta.config ?? {},
      script: Buffer.from(result.outputFiles[0]!.contents),
      style: source.get("style.css") ?? null,
      source,
    };
  }

  async readVersion(id: string, version: number): Promise<WidgetVersion> {
    const dir = this.versionDir(id, version);
    if (!existsSync(dir)) throw new UserError(`"${id}" has no version ${version} in this project`);
    const meta = await readJson(join(dir, "version.json"));
    const script = await readFile(join(dir, "index.js"));
    const style = meta.styleIntegrity ? await readFile(join(dir, "style.css")) : null;
    if (
      integrity(script) !== meta.scriptIntegrity ||
      (style && integrity(style) !== meta.styleIntegrity)
    ) {
      throw new UserError(`The saved files of "${id}" v${version} were modified`);
    }
    return { version, paths: meta.paths, config: meta.config, script, style };
  }

  async saveVersion(id: string, version: number, built: WidgetBuild): Promise<void> {
    const dir = this.versionDir(id, version);
    if (existsSync(dir)) throw new UserError(`"${id}" v${version} was already saved. Try again.`);
    const files = new Map<string, Buffer>([
      ["index.js", built.script],
      [
        "version.json",
        toJson({
          version,
          createdAt: new Date().toISOString(),
          paths: built.paths,
          config: built.config,
          scriptIntegrity: integrity(built.script),
          ...(built.style && { styleIntegrity: integrity(built.style) }),
        }),
      ],
    ]);
    if (built.style) files.set("style.css", built.style);
    for (const [path, data] of built.source) files.set(join("source", path), data);

    const temporary = `${dir}.${process.pid}.tmp`;
    await rm(temporary, { recursive: true, force: true });
    for (const [path, data] of files) {
      await mkdir(dirname(join(temporary, path)), { recursive: true });
      await writeFile(join(temporary, path), data);
    }
    await rename(temporary, dir);
  }
}
