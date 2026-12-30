import { build } from "esbuild";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { UserError } from "./errors.ts";
import { loadCredentials, loadKey } from "./keys.ts";
import { ManagedTarget } from "./managed.ts";
import { scriptTag } from "./publish.ts";
import { FolderTarget, S3Target, type Target } from "./target.ts";

export { UserError };

export interface ProjectConfig {
  schemaVersion: 1;
  siteId: string;
  origin: string;
  exclude: string[];
  /** Checks that a release was signed by this site. The private half is not in the project. */
  publicKey: string;
  target: FolderConfig | S3Config | ManagedConfig;
}
export interface ManagedConfig {
  type: "managed";
  api: string;
  publicUrl: string;
}
export interface FolderConfig {
  type: "folder";
  dir: string;
  publicUrl: string;
}
export interface S3Config {
  type: "s3";
  endpoint: string;
  bucket: string;
  region: string;
  prefix: string;
  publicUrl: string;
}

/** A built, immutable version of a widget. */
export interface WidgetVersion {
  version: number;
  paths: string[];
  config: Record<string, unknown>;
  script: Buffer;
  style: Buffer | null;
}
export type Source = Map<string, Buffer>;
export type WidgetBuild = Omit<WidgetVersion, "version"> & {
  source: Source;
  /** Bundled files that are not part of the widget folder (npm packages). */
  external: string[];
};

export const CONFIG_FILE = "webmaster.json";

// Broad on purpose: missing a checkout page is worse than skipping a blog post.
export const DEFAULT_EXCLUDE = [
  "checkout", "payment", "login", "signin", "account", "admin", "odeme", "giris", "hesap",
].map((word) => `*/${word}*`);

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

async function readFolder(dir: string): Promise<Source> {
  const files: Source = new Map();
  for (const file of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    files.set(relative(dir, path).replaceAll(sep, "/"), await readFile(path));
  }
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1)));
}

export interface DraftChange {
  description?: string;
  paths?: string[];
  config?: Record<string, unknown>;
  files?: Record<string, string>;
  remove?: string[];
}

export class Project {
  readonly dir: string;
  readonly config: ProjectConfig;
  readonly target: Target;

  private constructor(dir: string, config: ProjectConfig) {
    this.dir = dir;
    this.config = config;
    const { target, siteId, origin } = config;
    this.target =
      target.type === "managed"
        ? new ManagedTarget({
            api: target.api,
            siteId,
            origin,
            key: () => loadKey(siteId, this.config.publicKey),
            tag: () => scriptTag(this),
          })
        :      target.type === "s3"
        ? new S3Target({ ...target, credentials: () => loadCredentials(siteId) })
        : new FolderTarget(resolve(dir, target.dir));
  }

  static async open(folder: string): Promise<Project> {
    const dir = resolve(folder);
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
    if (!/^[A-Za-z0-9+/]{87}=$/.test(raw.publicKey)) {
      throw new UserError(`"publicKey" is missing or not valid in ${file}`);
    }
    const { target } = raw;
    const missing = {
      folder: ["dir", "publicUrl"],
      s3: ["endpoint", "bucket", "region", "publicUrl"],
      managed: ["api", "publicUrl"],
    }[target?.type as string]?.filter((name) => typeof target[name] !== "string" || !target[name]);
    if (!missing) throw new UserError(`"target" needs the type "folder", "s3" or "managed"`);
    if (missing.length) throw new UserError(`"target" is missing ${missing.join(", ")}`);
    for (const url of [target.publicUrl, target.endpoint, target.api]) {
      if (url !== undefined && !/^https?:\/\/[^/]/.test(url)) throw new UserError(`Not a web address: ${url}`);
    }
    if (target.type === "s3") target.prefix ??= "";
    return new Project(dir, raw as ProjectConfig);
  }

  static async create(dir: string, config: ProjectConfig): Promise<Project> {
    const file = join(dir, CONFIG_FILE);
    if (existsSync(file)) throw new UserError(`${file} already exists`);
    await mkdir(dir, { recursive: true });
    await writeFile(file, toJson(config));
    return Project.open(dir);
  }

  async setPublicKey(publicKey: string): Promise<void> {
    this.config.publicKey = publicKey;
    await writeFile(join(this.dir, CONFIG_FILE), toJson(this.config));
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

    const source = await readFolder(dir);
    const result = await build({
      stdin: {
        contents: `import mount from "./${entry}";
((window.__webmaster ??= {}).modules ??= {})[${JSON.stringify(id)}] = mount;`,
        resolveDir: dir,
      },
      bundle: true,
      minify: true,
      write: false,
      metafile: true,
      absWorkingDir: dir,
      format: "iife",
      target: "es2020",
      charset: "utf8",
      logLevel: "silent",
    }).catch((error) => {
      throw new UserError(`"${id}" does not build.\n${error.message}`);
    });

    // A draft may bundle npm packages, but not other files from this computer.
    const home = (await realpath(dir)) + sep;
    const external: string[] = [];
    for (const input of Object.keys(result.metafile.inputs)) {
      if (input === "<stdin>") continue;
      const file = await realpath(resolve(dir, input));
      if (file.startsWith(home)) continue;
      if (!file.split(sep).includes("node_modules")) {
        throw new UserError(`"${id}" imports a file outside its folder: ${file}`);
      }
      external.push(file.slice(file.lastIndexOf(`node_modules${sep}`) + 13));
    }
    // What the person reviews must be what was built.
    if (!isDeepStrictEqual(source, await readFolder(dir))) {
      throw new UserError(`"${id}" changed while it was being built. Try again.`);
    }

    return {
      paths: assertPatterns(meta.paths, `"paths" of "${id}"`),
      config: meta.config ?? {},
      script: Buffer.from(result.outputFiles[0]!.contents),
      style: source.get("style.css") ?? null,
      source,
      external,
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

  async readDraftSource(id: string): Promise<Source | null> {
    const dir = this.widgetDir(id);
    return existsSync(dir) ? readFolder(dir) : null;
  }

  /** The source a version was built from, or null when it was not kept. */
  async readSource(id: string, version: number): Promise<Source | null> {
    const dir = join(this.versionDir(id, version), "source");
    return existsSync(dir) ? readFolder(dir) : null;
  }

  /** Writes draft files. Creates the widget if it does not exist. */
  async writeDraft(id: string, change: DraftChange): Promise<void> {
    const dir = this.widgetDir(id);
    const files = Object.entries(change.files ?? {});
    for (const name of [...files.map(([name]) => name), ...(change.remove ?? [])]) {
      if (!/^[\w-][\w.-]*(\/[\w-][\w.-]*)*$/.test(name) || name === "widget.json") {
        throw new UserError(`Not a valid widget file name: "${name}"`);
      }
    }
    const metaFile = join(dir, "widget.json");
    const meta = existsSync(metaFile) ? await readJson(metaFile) : {};
    if (change.paths) meta.paths = change.paths;
    if (change.config) meta.config = change.config;
    if (change.description !== undefined) meta.description = change.description;
    assertPatterns(meta.paths, `"paths" of "${id}"`);
    await mkdir(dir, { recursive: true });
    for (const [name, content] of files) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), content);
    }
    for (const name of change.remove ?? []) await rm(join(dir, name), { force: true });
    await writeFile(metaFile, toJson(meta));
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
