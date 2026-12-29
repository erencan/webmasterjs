// Runs on the visitor's page. Whatever goes wrong here must leave the host
// site untouched: every failure path skips the widget and logs a warning.
import { matchesPath, openManifest, type Asset, type ManifestWidget } from "../manifest.ts";

interface WidgetContext {
  config: Record<string, unknown>;
  /** Aborted when the widget is removed. Pass it to addEventListener. */
  signal: AbortSignal;
  /** Resolves when the element appears, or to null after the timeout. */
  waitFor(selector: string, timeout?: number): Promise<Element | null>;
}
type Cleanup = () => void;
type Mount = (context: WidgetContext) => void | Cleanup | Promise<void | Cleanup>;

interface Slot {
  widget: ManifestWidget;
  assets: "idle" | "loading" | "ready" | "failed";
  link?: HTMLLinkElement;
  start?: Mount;
  mounted?: { path: string; controller: AbortController };
}

declare global {
  interface Window {
    __webmaster?: {
      modules?: Record<string, Mount>;
      /** Per site, what happened to each widget. Read by the preview tool. */
      sites?: Record<string, Record<string, string>>;
      /** Set by the preview browser before any page script runs. */
      previewKey?: string;
    };
  }
}

const TIMEOUT = 8000;

const warn = (message: string, error?: unknown) =>
  console.warn(`[webmaster.js] ${message}`, error ?? "");

const tag = document.currentScript as HTMLScriptElement | null;
const siteId = tag?.dataset.site;
const siteKey = tag?.dataset.key;
if (tag && siteId) {
  // An element with this id would also show up as window.__webmaster.
  if (!Object.hasOwn(window, "__webmaster")) window.__webmaster = {};
  const registry = window.__webmaster!;
  const sites = (registry.sites ??= {});
  if (!sites[siteId]) {
    const status = (sites[siteId] = {});
    const key = registry.previewKey ?? siteKey;
    start(siteId, key, status, new URL(`sites/${siteId}/`, tag.src).href).catch((error) =>
      warn("Not started.", error),
    );
  }
}

async function start(
  site: string,
  key: string | undefined,
  status: Record<string, string>,
  base: string,
) {
  if (!key) throw new Error("The script tag has no data-key");
  const response = await fetch(`${base}manifest.json`, {
    cache: "no-cache",
    credentials: "omit",
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!response.ok) throw new Error(`manifest.json returned ${response.status}`);
  const manifest = await openManifest(await response.text(), key);
  if (manifest.siteId !== site) throw new Error("Manifest belongs to another site");
  if (manifest.origin !== location.origin) {
    throw new Error(`Manifest is for ${manifest.origin}, not ${location.origin}`);
  }
  refuseOlder(site, manifest.publishedAt);
  if (document.readyState === "loading") {
    await new Promise((done) => document.addEventListener("DOMContentLoaded", done, { once: true }));
  }

  const slots: Slot[] = manifest.widgets
    .filter((widget) => widget.enabled)
    .map((widget) => ({ widget, assets: "idle" }));

  // Safe to call at any time: it moves every widget towards what the current
  // path asks for, so late downloads and fast navigation cannot double-mount.
  const sync = () => {
    const path = location.pathname;
    const blocked = matchesPath(manifest.exclude, path);
    for (const slot of slots) {
      const wanted = !blocked && matchesPath(slot.widget.paths, path);
      if (slot.mounted && (!wanted || slot.mounted.path !== path)) unmount(slot);
      if (slot.link) slot.link.disabled = !wanted;
      if (!wanted || slot.mounted) continue;
      if (slot.assets === "ready") {
        mount(slot, path, status);
      } else if (slot.assets === "idle") {
        slot.assets = "loading";
        load(slot, base).then(
          () => {
            slot.assets = "ready";
            sync();
          },
          (error) => {
            slot.assets = "failed";
            status[slot.widget.id] = `failed: ${error.message}`;
            slot.link?.remove();
            warn(`Skipped "${slot.widget.id}".`, error);
          },
        );
      }
    }
  };

  onNavigate(sync);
  sync();
}

/** A stale or hostile server could offer an old, validly signed release again. */
function refuseOlder(site: string, publishedAt: number) {
  const name = `webmasterjs:${site}`;
  let seen = 0;
  try {
    seen = Number(localStorage.getItem(name)) || 0;
    if (publishedAt > seen) localStorage.setItem(name, String(publishedAt));
  } catch {
    // Storage can be blocked. Then there is nothing to compare with.
  }
  if (publishedAt < seen) throw new Error("The manifest is older than one seen before");
}

function mount(slot: Slot, path: string, status: Record<string, string>) {
  const { id, config } = slot.widget;
  const controller = new AbortController();
  const { signal } = controller;
  slot.mounted = { path, controller };
  status[id] = "mounted";

  const fail = (error: unknown) => {
    if (signal.aborted) return;
    controller.abort();
    status[id] = `failed: ${error}`;
    warn(`"${id}" failed.`, error);
  };
  const keep = (cleanup: void | Cleanup) => {
    if (typeof cleanup !== "function") return;
    const run = () => {
      try {
        cleanup();
      } catch (error) {
        warn(`"${id}" did not clean up.`, error);
      }
    };
    if (signal.aborted) run();
    else signal.addEventListener("abort", run, { once: true });
  };

  try {
    const result = slot.start!({
      config: structuredClone(config),
      signal,
      waitFor: (selector, timeout = 10_000) => waitFor(selector, timeout, signal),
    });
    if (result instanceof Promise) result.then(keep, fail);
    else keep(result);
  } catch (error) {
    fail(error);
  }
}

function unmount(slot: Slot) {
  slot.mounted?.controller.abort();
  slot.mounted = undefined;
}

async function load(slot: Slot, base: string) {
  const { entry, style } = slot.widget;
  const pending: Promise<void>[] = [];
  if (style) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = assetUrl(style, base);
    slot.link = link;
    pending.push(insert(link, style));
  }
  const script = document.createElement("script");
  script.src = assetUrl(entry, base);
  pending.push(
    insert(script, entry)
      .then(() => {
        slot.start = window.__webmaster?.modules?.[slot.widget.id];
        delete window.__webmaster?.modules?.[slot.widget.id];
      })
      .finally(() => script.remove()),
  );
  await Promise.all(pending);
  if (typeof slot.start !== "function") throw new Error("Widget did not register");
}

function assetUrl(asset: Asset, base: string) {
  const url = new URL(asset.path, base).href;
  if (!url.startsWith(base)) throw new Error(`Asset is outside the site folder: ${asset.path}`);
  if (!asset.integrity) throw new Error(`Asset has no integrity value: ${asset.path}`);
  return url;
}

/** The browser itself refuses the file when it does not match `integrity`. */
function insert(element: HTMLScriptElement | HTMLLinkElement, asset: Asset) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out: ${asset.path}`)), TIMEOUT);
    element.onload = () => {
      clearTimeout(timer);
      resolve();
    };
    element.onerror = () => {
      clearTimeout(timer);
      reject(new Error(`Could not load ${asset.path}`));
    };
    element.integrity = asset.integrity;
    element.crossOrigin = "anonymous";
    document.head.append(element);
  });
}

function waitFor(selector: string, timeout: number, signal: AbortSignal) {
  return new Promise<Element | null>((resolve, reject) => {
    signal.throwIfAborted();
    const found = document.querySelector(selector);
    if (found) return resolve(found);
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      stop();
      reject(signal.reason);
    };
    const observer = new MutationObserver(() => {
      const element = document.querySelector(selector);
      if (!element) return;
      stop();
      resolve(element);
    });
    const timer = setTimeout(() => {
      stop();
      resolve(null);
    }, timeout);
    signal.addEventListener("abort", onAbort);
    observer.observe(document.documentElement, { childList: true, subtree: true });
  });
}

function onNavigate(callback: () => void) {
  for (const name of ["pushState", "replaceState"] as const) {
    const original = history[name];
    history[name] = function (this: History, ...args: Parameters<History["pushState"]>) {
      original.apply(this, args);
      callback();
    };
  }
  addEventListener("popstate", callback);
}
