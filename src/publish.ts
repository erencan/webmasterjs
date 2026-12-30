import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { generateKey, loadKey, saveKey, seal, sendPendingContact, type SiteKey } from "./keys.ts";
import { openManifest, SCHEMA_VERSION, siteBase, type Manifest, type ManifestWidget } from "./manifest.ts";
import {
  integrity, toJson, UserError,
  type Project, type Source, type WidgetBuild, type WidgetVersion,
} from "./project.ts";

/** The date is added when it is signed. */
export type UnsignedManifest = Omit<Manifest, "publishedAt">;

/**
 * A change that is ready for approval. It holds the exact bytes that will go
 * live, so editing the draft after approval cannot alter what is published.
 */
export interface Plan {
  action: "publish" | "disable" | "enable" | "rollback";
  widgetId: string;
  before: ManifestWidget | null;
  after: ManifestWidget;
  manifest: UnsignedManifest;
  /** Identifies the change. Approval is given to this value. */
  digest: string;
  files: Map<string, Buffer>;
  base: Buffer | null;
  newVersion?: WidgetBuild;
  /** An approved plan can be applied again after a refusal that the person fixed. */
  saved?: boolean;
  source: Source | null;
  /** The site address or excluded paths also change. */
  settingsChanged: boolean;
}

const sitePath = (project: Project, path: string) => `sites/${project.config.siteId}/${path}`;

export async function readLive(project: Project): Promise<{ raw: Buffer | null; manifest: Manifest | null }> {
  const raw = await project.target.read(sitePath(project, "manifest.json"));
  if (!raw) return { raw, manifest: null };
  // Every publish signs the other widgets again, so never build on a manifest
  // that someone else changed.
  const manifest = await openManifest(raw.toString(), project.config.publicKey).catch((error) => {
    throw new UserError(
      `The live manifest was not signed by this site's key (${error.message}). Someone may have changed your published files.`,
    );
  });
  if (manifest.siteId !== project.config.siteId) {
    throw new UserError("The live manifest belongs to another site");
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
  await signingKey(args[0]); // better to find out before someone approves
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
  const manifest: UnsignedManifest = {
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
  const key = await signingKey(project);
  if (plan.newVersion && !plan.saved) {
    await project.saveVersion(plan.widgetId, plan.after.version, plan.newVersion);
    plan.saved = true;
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
  const next = await sign(plan.manifest, key, await publishedAt(project, plan.base));
  if (!(await project.target.swap(sitePath(project, "manifest.json"), plan.base, next))) {
    throw new UserError(
      "Someone else published in the meantime. Nothing went live. Review the change and try again.",
    );
  }
  await project.target.write(sitePath(project, `releases/${plan.manifest.release}.json`), next);
  const { service } = project.target;
  // The change is live already, so a problem here waits for the next publish.
  if (service) await sendPendingContact(project.config.siteId, service.setContact).catch(() => {});
}

const signingKey = ({ config }: Project) => loadKey(config.siteId, config.publicKey);

export const sign = (manifest: UnsignedManifest, key: Pick<SiteKey, "privateKey">, publishedAt: number) =>
  seal(JSON.stringify({ ...manifest, publishedAt } satisfies Manifest), key);

/** Now, or just after the live release if this computer's clock is behind. */
async function publishedAt(project: Project, base: Buffer | null): Promise<number> {
  const live = base ? await openManifest(base.toString(), project.config.publicKey) : null;
  return Math.max(Date.now(), (live?.publishedAt ?? 0) + 1);
}

/** Replaces the signing key and signs what is live with the new one. */
export async function replaceKey(project: Project): Promise<void> {
  const old = await signingKey(project).catch(() => null); // may be lost
  if (!old && project.target.replaceKey) {
    throw new UserError(
      "The free CDN only accepts a new key from the holder of the old one. Run init in a new folder, copy your widgets folder there and publish again.",
    );
  }
  const { raw, manifest } = await readLive(project);
  const key = await generateKey(project.config.siteId);
  await saveKey(key);
  try {
    if (old && project.target.replaceKey) {
      let next: Buffer | null = null;
      if (manifest) {
        const { publishedAt: before, ...rest } = manifest;
        next = await sign(rest, key, Math.max(Date.now(), before + 1));
      }
      await project.target.replaceKey(old, key.publicKey, raw, next);
    } else if (raw && manifest) {
      const { publishedAt: before, ...rest } = manifest;
      const next = await sign(rest, key, Math.max(Date.now(), before + 1));
      if (!(await project.target.swap(sitePath(project, "manifest.json"), raw, next))) {
        throw new UserError("Someone published in the meantime. Run the command again.");
      }
    }
  } catch (error) {
    if (old) await saveKey(old);
    throw error;
  }
  await project.setPublicKey(key.publicKey);
}

const readLoader = () => readFile(new URL("../dist/loader.js", import.meta.url));

// The name contains the hash, so a newer loader never breaks a tag that is
// already on a site: that tag's integrity value matches only its own file.
export const loaderName = (loader: Buffer) =>
  `loader-${createHash("sha256").update(loader).digest("hex").slice(0, 12)}.js`;

/** Puts the loader next to the published files and returns the script tag. */
export async function installLoader(project: Project): Promise<string> {
  const loader = await readLoader();
  // The free CDN already has every released loader.
  if (project.config.target.type !== "managed") {
    await project.target.write(loaderName(loader), loader);
  }
  return scriptTag(project);
}

const loaderUrl = ({ config }: Project, loader: Buffer) =>
  new URL(`../../${loaderName(loader)}`, siteBase(config.target.publicUrl, config.siteId)).href;

/** The bundled loader and the address where the script tag expects it. */
export async function bundledLoader(project: Project) {
  const body = await readLoader();
  return { url: loaderUrl(project, body), body };
}

export async function scriptTag(project: Project): Promise<string> {
  const loader = await readLoader();
  const { siteId, publicKey } = project.config;
  return `<script defer src="${loaderUrl(project, loader)}" integrity="${integrity(loader)}" crossorigin="anonymous" data-site="${siteId}" data-key="${publicKey}"></script>`;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/** Looks at the public addresses the way a visitor's browser would. */
export async function checkInstall(project: Project): Promise<Check[]> {
  const { origin, siteId, publicKey, target } = project.config;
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
  const file = await readLoader();
  const { manifest } = await readLive(project);
  const [page, loader, live] = await Promise.all([
    get(origin),
    get(loaderUrl(project, file)),
    get(`${base}manifest.json`),
  ]);
  const has = (text: string) => page.text.includes(text);
  const tag = !has(`data-site="${siteId}"`)
    ? [false, `Not in the HTML of ${origin} (${page.status}). A tag added by JavaScript is not seen here.`] as const
    : !has(`data-key="${publicKey}"`)
      ? [false, "The tag on the site has another key. Replace it with the current tag."] as const
      : !has(integrity(file))
        ? [true, `Found on ${origin}. A newer loader is available: replace the tag when it suits you.`] as const
        : [true, `Found on ${origin}`] as const;
  const seen = await openManifest(live.text, publicKey).then((m) => m.release, () => null);
  const loaderOk = loader.ok && integrity(Buffer.from(loader.text)) === integrity(file);
  return [
    { name: "Script tag", ok: tag[0], detail: tag[1] },
    {
      name: "Loader",
      ok: loaderOk,
      detail: loaderOk ? "Served" : loader.ok ? "The served file was changed" : `Not served: ${loader.status}`,
    },
    {
      name: "Published release",
      ok: manifest !== null && seen === manifest.release,
      detail: !manifest
        ? "Nothing published yet"
        : seen === manifest.release
          ? `Visitors get release ${seen}`
          : `Visitors get ${seen ? `release ${seen}` : live.ok ? "a file that is not signed by you" : live.status}, expected release ${manifest.release}. A CDN cache can cause a short delay.`,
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
