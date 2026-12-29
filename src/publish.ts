import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { SCHEMA_VERSION, siteBase, type Manifest, type ManifestWidget } from "./manifest.ts";
import {
  integrity, toJson, UserError,
  type Project, type Source, type WidgetBuild, type WidgetVersion,
} from "./project.ts";

/**
 * A change that is ready for approval. It holds the exact bytes that will go
 * live, so editing the draft after approval cannot alter what is published.
 */
export interface Plan {
  action: "publish" | "disable" | "enable" | "rollback";
  widgetId: string;
  before: ManifestWidget | null;
  after: ManifestWidget;
  manifest: Manifest;
  /** Identifies the change. Approval is given to this value. */
  digest: string;
  files: Map<string, Buffer>;
  base: Buffer | null;
  newVersion?: WidgetBuild;
  source: Source | null;
  /** The site address or excluded paths also change. */
  settingsChanged: boolean;
}

const sitePath = (project: Project, path: string) => `sites/${project.config.siteId}/${path}`;

export async function readLive(project: Project): Promise<{ raw: Buffer | null; manifest: Manifest | null }> {
  const raw = await project.target.read(sitePath(project, "manifest.json"));
  if (!raw) return { raw, manifest: null };
  let manifest: Manifest;
  try {
    manifest = JSON.parse(raw.toString());
  } catch {
    throw new UserError("The live manifest is not valid JSON");
  }
  if (manifest.schemaVersion !== SCHEMA_VERSION || manifest.siteId !== project.config.siteId) {
    throw new UserError("The live manifest belongs to another site or version");
  }
  return { raw, manifest };
}

const sameBuild = (a: WidgetVersion, b: WidgetBuild) =>
  a.script.equals(b.script) &&
  (a.style && b.style ? a.style.equals(b.style) : a.style === b.style) &&
  isDeepStrictEqual([a.paths, a.config], [b.paths, b.config]);

/** The version number the current draft has, or will get when published. */
export async function draftVersion(project: Project, id: string, built: WidgetBuild) {
  const { manifest } = await readLive(project);
  const latest = (await project.listVersions(id)).at(-1) ?? 0;
  if (latest && sameBuild(await project.readVersion(id, latest), built)) {
    return { version: latest, isNew: false };
  }
  const live = manifest?.widgets.find((w) => w.id === id)?.version ?? 0;
  return { version: Math.max(latest, live) + 1, isNew: true };
}

export async function planPublish(project: Project, id: string): Promise<Plan> {
  const built = await project.buildDraft(id);
  const { version, isNew } = await draftVersion(project, id, built);
  return makePlan(project, "publish", id, { ...built, version }, isNew ? built : undefined);
}

/** The draft as it would look live. For previews only: it may equal what is live. */
export async function planPreview(project: Project, id: string): Promise<Plan> {
  const built = await project.buildDraft(id);
  const { version } = await draftVersion(project, id, built);
  return compose(project, "publish", id, { ...built, version });
}

export async function planRollback(project: Project, id: string, version?: number): Promise<Plan> {
  const live = await requireLive(project, id);
  const wanted = version ?? (await project.listVersions(id)).filter((v) => v < live.version).at(-1);
  if (!wanted) throw new UserError(`"${id}" has no version older than v${live.version}`);
  return makePlan(project, "rollback", id, await project.readVersion(id, wanted));
}

export async function planToggle(project: Project, id: string, enabled: boolean): Promise<Plan> {
  const live = await requireLive(project, id);
  return makePlan(project, enabled ? "enable" : "disable", id, { ...live, enabled });
}

async function requireLive(project: Project, id: string): Promise<ManifestWidget> {
  const { manifest } = await readLive(project);
  const live = manifest?.widgets.find((w) => w.id === id);
  if (!live) throw new UserError(`"${id}" has not been published yet`);
  return live;
}

async function makePlan(...args: Parameters<typeof compose>): Promise<Plan> {
  const plan = await compose(...args);
  if (isDeepStrictEqual(plan.before, plan.after) && !plan.settingsChanged) {
    throw new UserError(
      `Nothing to do: "${plan.widgetId}" v${plan.after.version} is already in that state`,
    );
  }
  return plan;
}

async function compose(
  project: Project,
  action: Plan["action"],
  id: string,
  next: WidgetVersion | ManifestWidget,
  newVersion?: WidgetBuild,
): Promise<Plan> {
  const { raw, manifest: live } = await readLive(project);
  const files = new Map<string, Buffer>();
  let after: ManifestWidget;
  if ("entry" in next) {
    after = next;
  } else {
    const asset = (name: string, data: Buffer) => {
      const path = `widgets/${id}/v${next.version}/${name}`;
      files.set(sitePath(project, path), data);
      return { path, integrity: integrity(data) };
    };
    after = {
      id,
      version: next.version,
      enabled: true,
      paths: next.paths,
      config: next.config,
      entry: asset("index.js", next.script),
      ...(next.style && { style: asset("style.css", next.style) }),
    };
  }

  const { siteId, origin, exclude } = project.config;
  const before = live?.widgets.find((w) => w.id === id) ?? null;
  const settingsChanged =
    live !== null && !isDeepStrictEqual([live.origin, live.exclude], [origin, exclude]);
  const others = live?.widgets.filter((w) => w.id !== id) ?? [];
  const manifest: Manifest = {
    schemaVersion: SCHEMA_VERSION,
    siteId,
    origin,
    release: (live?.release ?? 0) + 1,
    exclude,
    widgets: [...others, after].sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
  const digest = createHash("sha256")
    .update(toJson({ manifest, base: raw && integrity(raw) }))
    .digest("hex");
  const source = newVersion?.source ?? (await project.readSource(id, after.version));
  return {
    action, widgetId: id, before, after, manifest, digest, files, base: raw, newVersion, source,
    settingsChanged,
  };
}

/** Publishes an approved plan. The manifest goes last, so visitors see all or nothing. */
export async function applyPlan(project: Project, plan: Plan, approvedDigest: string): Promise<void> {
  if (approvedDigest !== plan.digest) throw new UserError("This change was not approved");
  if (plan.newVersion) {
    await project.saveVersion(plan.widgetId, plan.after.version, plan.newVersion);
  }
  for (const [path, data] of plan.files) {
    const existing = await project.target.read(path);
    if (existing?.equals(data)) continue;
    if (existing) throw new UserError(`${path} already exists with different content`);
    await project.target.write(path, data);
    if (!(await project.target.read(path))?.equals(data)) {
      throw new UserError(`${path} was not stored correctly. Nothing went live.`);
    }
  }
  const next = toJson(plan.manifest);
  if (!(await project.target.swap(sitePath(project, "manifest.json"), plan.base, next))) {
    throw new UserError(
      "Someone else published in the meantime. Nothing went live. Review the change and try again.",
    );
  }
  await project.target.write(sitePath(project, `releases/${plan.manifest.release}.json`), next);
}

/** Puts the loader next to the published files. It never changes on publish. */
export async function installLoader(project: Project): Promise<string> {
  await project.target.write(
    "loader.js",
    await readFile(new URL("../dist/loader.js", import.meta.url)),
  );
  return scriptTag(project);
}

export function scriptTag({ config }: Project): string {
  const loader = new URL("../../loader.js", siteBase(config.target.publicUrl, config.siteId));
  return `<script defer src="${loader}" data-site="${config.siteId}"></script>`;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/** Looks at the public addresses the way a visitor's browser would. */
export async function checkInstall(project: Project): Promise<Check[]> {
  const { origin, siteId, target } = project.config;
  const get = async (url: string) => {
    try {
      const response = await fetch(url, {
        headers: { origin },
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      });
      const cors = response.headers.get("access-control-allow-origin");
      return { ok: response.ok, status: `HTTP ${response.status}`, cors, text: await response.text() };
    } catch {
      return { ok: false, status: "no response", cors: null, text: "" };
    }
  };
  const base = siteBase(target.publicUrl, siteId);
  const { manifest } = await readLive(project);
  const [page, loader, live] = await Promise.all([
    get(origin),
    get(new URL("../../loader.js", base).href),
    get(`${base}manifest.json`),
  ]);
  const tagged = page.text.includes(`data-site="${siteId}"`);
  let release: number | null = null;
  try {
    release = JSON.parse(live.text).release;
  } catch {}
  return [
    {
      name: "Script tag",
      ok: tagged,
      detail: tagged
        ? `Found on ${origin}`
        : `Not in the HTML of ${origin} (${page.status}). A tag added by JavaScript is not seen here.`,
    },
    { name: "Loader", ok: loader.ok, detail: loader.ok ? "Served" : `Not served: ${loader.status}` },
    {
      name: "Published release",
      ok: manifest !== null && release === manifest.release,
      detail: !manifest
        ? "Nothing published yet"
        : release === manifest.release
          ? `Visitors get release ${release}`
          : `Visitors get ${release ? `release ${release}` : live.status}, expected release ${manifest.release}. A CDN cache can cause a short delay.`,
    },
    {
      name: "Cross-origin access",
      ok: !live.ok || live.cors === "*" || live.cors === origin,
      detail: !live.ok
        ? "Checked after the first publish"
        : live.cors
          ? `Allowed for ${live.cors}`
          : "The hosting address does not send Access-Control-Allow-Origin",
    },
  ];
}
