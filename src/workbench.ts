// What the panel and the MCP server share. Files on disk are the shared state,
// so several of these can run at once.
import { Preview, type PreviewResult } from "./preview.ts";
import { UserError, type Project, type Source } from "./project.ts";
import {
  applyPlan, checkInstall, draftVersion, planPreview, planPublish, planRollback, planToggle, readLive,
  scriptTag, type Plan,
} from "./publish.ts";
import { isEmail, type Contact } from "./upload.ts";

export type ServiceInfo = Awaited<ReturnType<Workbench["service"]>>;
export type Action = Plan["action"];
export type RequestState = "waiting" | "publishing" | "live" | "declined" | "failed" | "replaced";

interface Request {
  plan: Plan;
  state: RequestState;
  message?: string;
  /** Where the person can fix what stopped it. */
  url?: string;
}

export interface WidgetSummary {
  id: string;
  description: string;
  paths: string[];
  live: { version: number; enabled: boolean } | null;
  draft: { version: number; isNew: boolean } | { error: string } | null;
}

export type Overview = Awaited<ReturnType<Workbench["overview"]>>;
export type WidgetDetail = Awaited<ReturnType<Workbench["widget"]>>;
export type Review = Awaited<ReturnType<Workbench["review"]>>;

const toText = (source: Source | null): Record<string, string> =>
  Object.fromEntries([...(source ?? [])].map(([name, data]) => [
    name,
    data.includes(0) ? `(binary, ${data.length} bytes)` : data.toString("utf8"),
  ]));

function descriptionOf(source: Source | null): string {
  try {
    const { description } = JSON.parse(source?.get("widget.json")?.toString() ?? "{}");
    return typeof description === "string" ? description : "";
  } catch {
    return "";
  }
}

export class Workbench {
  readonly project: Project;
  readonly preview: Preview;
  private requests = new Map<string, Request>();

  constructor(project: Project) {
    this.project = project;
    this.preview = new Preview(project);
  }

  async overview() {
    const { manifest } = await readLive(this.project);
    const local = await this.project.listWidgets();
    const live = new Map(manifest?.widgets.map((w) => [w.id, w]));
    const widgets: WidgetSummary[] = [];
    for (const id of [...new Set([...local, ...live.keys()])].sort()) {
      const current = live.get(id);
      const summary: WidgetSummary = {
        id,
        description: "",
        paths: current?.paths ?? [],
        live: current ? { version: current.version, enabled: current.enabled } : null,
        draft: null,
      };
      if (local.includes(id)) {
        try {
          const built = await this.project.buildDraft(id);
          const next = await draftVersion(this.project, id, built);
          summary.description = descriptionOf(built.source);
          if (!current) summary.paths = built.paths;
          if (next.version !== current?.version) summary.draft = next;
        } catch (error) {
          if (!(error instanceof UserError)) throw error;
          summary.draft = { error: error.message };
        }
      }
      widgets.push(summary);
    }
    return {
      origin: this.project.config.origin,
      siteId: this.project.config.siteId,
      release: manifest?.release ?? null,
      exclude: this.project.config.exclude,
      widgets,
      waiting: [...this.requests]
        .filter(([, request]) => request.state === "waiting")
        .map(([digest, { plan }]) => ({ digest, widgetId: plan.widgetId, action: plan.action })),
    };
  }

  async widget(id: string) {
    const { widgets } = await this.overview();
    const summary = widgets.find((w) => w.id === id);
    if (!summary) throw new UserError(`There is no widget "${id}"`);
    const versions = await this.project.listVersions(id);
    const source = summary.draft === null && summary.live
      ? await this.project.readSource(id, summary.live.version)
      : await this.project.readDraftSource(id);
    return { ...summary, versions, files: toText(source) };
  }

  async request(action: Action, id: string, version?: number): Promise<string> {
    const plan =
      action === "publish" ? await planPublish(this.project, id)
      : action === "rollback" ? await planRollback(this.project, id, version)
      : await planToggle(this.project, id, action === "enable");
    const existing = this.requests.get(plan.digest);
    if (existing?.state === "waiting") return plan.digest;
    for (const request of this.requests.values()) {
      if (request.state === "waiting" && request.plan.widgetId === id) request.state = "replaced";
    }
    this.requests.set(plan.digest, { plan, state: "waiting" });
    return plan.digest;
  }

  private find(digest: string): Request {
    const request = this.requests.get(digest);
    if (!request) throw new UserError("This request does not exist any more. Start again.");
    return request;
  }

  async review(digest: string) {
    const { plan, state, message, url } = this.find(digest);
    const before = plan.before
      ? await this.project.readSource(plan.widgetId, plan.before.version)
      : null;
    return {
      digest,
      state,
      message: message ?? null,
      url: url ?? null,
      action: plan.action,
      widgetId: plan.widgetId,
      description: descriptionOf(plan.source),
      origin: plan.manifest.origin,
      exclude: plan.manifest.exclude,
      settingsChanged: plan.settingsChanged,
      before: plan.before && { version: plan.before.version, enabled: plan.before.enabled },
      after: { version: plan.after.version, enabled: plan.after.enabled, paths: plan.after.paths },
      sourceBefore: toText(before),
      sourceAfter: toText(plan.source),
      sourceMissing: plan.source === null,
      external: plan.newVersion?.external ?? [],
    };
  }

  status(digest: string) {
    const { state, message, url, plan } = this.find(digest);
    return {
      state,
      message: message ?? null,
      url: url ?? null,
      widgetId: plan.widgetId,
      action: plan.action,
      version: plan.after.version,
      release: plan.manifest.release,
    };
  }

  /** Only the panel calls this, on a person's click. The MCP server must not. */
  async approve(digest: string) {
    const request = this.find(digest);
    if (request.state !== "waiting") throw new UserError(`This request is already ${request.state}`);
    request.state = "publishing";
    request.message = request.url = undefined;
    try {
      await applyPlan(this.project, request.plan, digest);
      request.state = "live";
    } catch (error) {
      request.message = (error as Error).message;
      request.url = error instanceof UserError ? error.url : undefined;
      // Something to do first, such as confirming an address. The same approval page stays usable.
      request.state = request.url ? "waiting" : "failed";
      throw error;
    }
  }

  decline(digest: string) {
    const request = this.find(digest);
    if (request.state === "waiting") request.state = "declined";
  }

  async showDraft(id: string, path: string, scroll = 0): Promise<PreviewResult> {
    return this.preview.show(await planPreview(this.project, id), path, scroll);
  }

  async showRequest(digest: string, path: string): Promise<PreviewResult> {
    return this.preview.show(this.find(digest).plan, path);
  }

  /** Messages come from outside and are for the person: never pass them to an AI. */
  async service() {
    const status = (await this.project.target.service?.status()) ?? null;
    return { managed: this.project.target.service !== undefined, status };
  }

  async setContact(contact: Contact | null) {
    const { service } = this.project.target;
    if (!service) throw new UserError("Only sites on the free CDN have a contact address");
    if (contact && !isEmail(contact.email)) throw new UserError("This is not an email address");
    await service.setContact(contact);
  }

  async settings() {
    return { tag: await scriptTag(this.project), checks: await checkInstall(this.project) };
  }
}
