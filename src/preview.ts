import { Browser } from "./browser.ts";
import { generateKey, type SiteKey } from "./keys.ts";
import { matchesPath, siteBase } from "./manifest.ts";
import { UserError, type Project } from "./project.ts";
import { bundledLoader, scriptTag, sign, type Plan } from "./publish.ts";

const LOAD_TIMEOUT = 30_000;
const TYPES: Record<string, string> = {
  json: "application/json",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
};
const PHONE = { width: 390, height: 844, deviceScaleFactor: 1, mobile: true };

const headless = () =>
  process.env.WEBMASTERJS_HEADLESS === "1" ||
  (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);

/** Resolves a path on the site and refuses anything that leaves it. */
export function pageUrl(project: Project, path: string): string {
  const { origin, exclude } = project.config;
  if (!URL.canParse(path, origin)) throw new UserError(`Not a valid path: ${path}`);
  const url = new URL(path, origin);
  if (url.origin !== origin) throw new UserError(`${url.origin} is not this site (${origin})`);
  if (matchesPath(exclude, url.pathname)) {
    throw new UserError(`${url.pathname} is on the site's excluded list`);
  }
  return url.href;
}

export interface PreviewResult {
  url: string;
  /** "mounted", "failed: ...", or why it did not run. */
  widget: string;
  messages: string[];
  /** False when the site does not have the script tag yet and the preview added it. */
  tagOnPage: boolean;
  desktop: string;
  phone: string;
}

/**
 * Shows a draft on the real site, in a separate clean browser. Only this
 * browser receives the draft: requests for the site's published files are
 * answered here, and nothing is uploaded.
 */
export class Preview {
  private browser: Browser | null = null;
  private page = "";
  private plan: Plan | null = null;
  private manifest: Buffer = Buffer.alloc(0);
  private key: SiteKey | null = null;
  private loader = { url: "", body: Buffer.alloc(0) };
  private messages: string[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private project: Project;

  private headless: boolean;

  constructor(project: Project, hidden = headless()) {
    this.project = project;
    this.headless = hidden;
  }

  show(plan: Plan, path: string, scroll = 0): Promise<PreviewResult> {
    const run = this.queue.then(() => this.open(plan, path, scroll));
    this.queue = run.catch(() => {});
    return run;
  }

  private async open(plan: Plan, path: string, scroll: number): Promise<PreviewResult> {
    const url = pageUrl(this.project, path);
    const { pathname } = new URL(url);
    if (!matchesPath(plan.after.paths, pathname)) {
      throw new UserError(
        `"${plan.widgetId}" does not run on ${pathname}. Its paths are ${plan.after.paths.join(", ")}`,
      );
    }
    // Signed with a throwaway key that only the preview browser trusts, so a
    // draft never exists as a validly signed release.
    this.loader = await bundledLoader(this.project);
    this.key ??= await generateKey(this.project.config.siteId);
    this.manifest = await sign(plan.manifest, this.key, Date.now());
    this.plan = plan;
    this.messages = [];
    const browser = await this.ensureBrowser();
    const { page } = this;
    await browser.send("Page.bringToFront", {}, page);
    const loaded = browser.once("Page.loadEventFired", page, LOAD_TIMEOUT);
    loaded.catch(() => {});
    const { errorText } = await browser.send("Page.navigate", { url }, page);
    if (errorText) throw new UserError(`Could not open ${url}: ${errorText}`);
    await loaded;

    // People see the draft before they touch their site, so stand in for a missing tag.
    const tagOnPage = await browser.evaluate<boolean>(
      `((site, html) => {
        if (window.__webmaster?.sites?.[site] || document.querySelector('script[data-site="' + site + '"]')) return true;
        const tag = document.createElement("script");
        const parsed = new DOMParser().parseFromString(html, "text/html").querySelector("script");
        for (const { name, value } of parsed.attributes) tag.setAttribute(name, value);
        document.head.append(tag);
        return false;
      })(${JSON.stringify(this.project.config.siteId)}, ${JSON.stringify(await scriptTag(this.project))})`,
      page,
    );
    const widget = await browser.evaluate<string>(
      `(async (site, id) => {
        for (let i = 0; i < 50; i++) {
          const state = window.__webmaster?.sites?.[site]?.[id];
          if (state) return state;
          await new Promise((r) => setTimeout(r, 100));
        }
        return window.__webmaster?.sites?.[site]
          ? "did not start"
          : "the Webmaster.js loader could not start on this page, see the messages";
      })(${JSON.stringify(this.project.config.siteId)}, ${JSON.stringify(plan.widgetId)})`,
      page,
    );
    const scrollPage = () =>
      browser.evaluate(
        `scrollTo({ top: (document.documentElement.scrollHeight - innerHeight) * ${scroll / 100}, behavior: "instant" })`,
        page,
      );
    if (scroll) await scrollPage();
    // Give async widgets and transitions a moment before the picture.
    await new Promise((done) => setTimeout(done, 400));
    const desktop = await browser.screenshot(page);
    await browser.send("Emulation.setDeviceMetricsOverride", PHONE, page);
    if (scroll) await scrollPage();
    await new Promise((done) => setTimeout(done, 250));
    const phone = await browser.screenshot(page);
    await browser.send("Emulation.clearDeviceMetricsOverride", {}, page);
    if (scroll) await browser.evaluate("scrollTo(0, 0)", page);
    return { url, widget, tagOnPage, messages: this.messages.slice(0, 20), desktop, phone };
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser && !this.browser.closed && this.page) return this.browser;
    const browser = await Browser.launch({ headless: this.headless });
    this.browser = browser;
    this.page = "";
    const base = siteBase(this.project.config.target.publicUrl, this.project.config.siteId);

    browser.on("Fetch.requestPaused", (event, session) => {
      const reply = this.answer(String(event.request.url).split(/[?#]/)[0]!, base);
      const sent = reply
        ? browser.send("Fetch.fulfillRequest", { requestId: event.requestId, ...reply }, session)
        : browser.send("Fetch.continueRequest", { requestId: event.requestId }, session);
      sent.catch(() => {});
    });
    browser.on("Runtime.exceptionThrown", ({ exceptionDetails }) => {
      this.messages.push(exceptionDetails.exception?.description ?? exceptionDetails.text);
    });
    browser.on("Runtime.consoleAPICalled", ({ type, args }) => {
      if (type !== "error" && type !== "warning") return;
      this.messages.push(args.map((a: any) => a.value ?? a.description ?? "").join(" ").trim());
    });
    browser.on("Target.detachedFromTarget", ({ sessionId }) => {
      if (sessionId === this.page) this.page = "";
    });

    // Every tab is paused until the draft is in place, links in new tabs included.
    const first = new Promise<string>((resolve) => {
      browser.on("Target.attachedToTarget", ({ sessionId, targetInfo }) => {
        void (async () => {
          if (targetInfo.type === "page") {
            await browser.send("Fetch.enable", { patterns: [{ urlPattern: `${base}*` }, { urlPattern: this.loader.url }] }, sessionId);
            await browser.send("Page.enable", {}, sessionId);
            await browser.send(
              "Page.addScriptToEvaluateOnNewDocument",
              { source: `window.__webmaster = { previewKey: ${JSON.stringify(this.key!.publicKey)} };` },
              sessionId,
            );
            await browser.send("Runtime.enable", {}, sessionId);
          }
          await browser.send("Runtime.runIfWaitingForDebugger", {}, sessionId);
          if (targetInfo.type === "page") resolve(sessionId);
        })().catch(() => {});
      });
    });
    await browser.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    this.page = await first;
    return browser;
  }

  private answer(url: string, base: string) {
    const { plan } = this;
    if (!plan || (url !== this.loader.url && !url.startsWith(base))) return null;
    const path = url.slice(base.length);
    const body =
      url === this.loader.url
        ? this.loader.body
      : path === "manifest.json"
        ? this.manifest
        : plan.files.get(`sites/${this.project.config.siteId}/${path}`);
    if (!body) return null;
    return {
      responseCode: 200,
      responseHeaders: [
        { name: "content-type", value: TYPES[url.split(".").pop()!] ?? "application/octet-stream" },
        { name: "access-control-allow-origin", value: "*" },
        { name: "cache-control", value: "no-store" },
      ],
      body: body.toString("base64"),
    };
  }

  /** False once the person has closed the preview window. */
  get isOpen() {
    return this.browser !== null && !this.browser.closed && this.page !== "";
  }

  async close() {
    await this.browser?.close();
  }
}

export interface PageInfo {
  url: string;
  title: string;
  screenshot: string;
  page: unknown;
}

/** Reads the structure of a page the way a new visitor sees it. No form values. */
export async function inspectPage(project: Project, path: string): Promise<PageInfo> {
  const url = pageUrl(project, path);
  const browser = await Browser.launch({ headless: true });
  try {
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
    await browser.send("Page.enable", {}, sessionId);
    const loaded = browser.once("Page.loadEventFired", sessionId, LOAD_TIMEOUT);
    loaded.catch(() => {});
    const { errorText } = await browser.send("Page.navigate", { url }, sessionId);
    if (errorText) throw new UserError(`Could not open ${url}: ${errorText}`);
    await loaded;
    await new Promise((done) => setTimeout(done, 1000));
    const page = await browser.evaluate<{ url: string; title: string }>(`(${describePage})()`, sessionId);
    if (new URL(page.url).origin !== project.config.origin) {
      throw new UserError(`${url} redirects to another site: ${new URL(page.url).origin}`);
    }
    return { url: page.url, title: page.title, page, screenshot: await browser.screenshot(sessionId) };
  } finally {
    await browser.close();
  }
}

// Runs inside the page, so it must not use anything from this module.
function describePage() {
  const clip = (text: string | null | undefined, max = 80) => {
    const clean = (text ?? "").replace(/\s+/g, " ").trim();
    return clean.length > max ? `${clean.slice(0, max)}…` : clean;
  };
  const name = (el: Element) => {
    const classes = [...el.classList].slice(0, 4).map((c) => `.${c}`).join("");
    return el.tagName.toLowerCase() + (el.id ? `#${el.id}` : "") + classes;
  };
  const style = (el: Element | null) => {
    if (!el) return undefined;
    const s = getComputedStyle(el);
    return {
      selector: name(el), color: s.color, background: s.backgroundColor,
      font: `${s.fontWeight} ${s.fontSize}/${s.lineHeight} ${s.fontFamily}`,
      radius: s.borderRadius, padding: s.padding,
    };
  };
  let left = 120;
  const outline = (el: Element, depth: number): unknown => {
    const box = el.getBoundingClientRect();
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" ");
    const position = getComputedStyle(el).position;
    const children: unknown[] = [];
    for (const child of el.children) {
      if (left <= 0 || depth >= 6) break;
      if (/^(SCRIPT|STYLE|LINK|NOSCRIPT|TEMPLATE|SVG|BR)$/i.test(child.tagName)) continue;
      left--;
      children.push(outline(child, depth + 1));
    }
    return {
      el: name(el),
      ...(own.trim() && !/^(TEXTAREA|INPUT|SELECT)$/.test(el.tagName) && { text: clip(own) }),
      size: `${Math.round(box.width)}x${Math.round(box.height)}`,
      ...(/fixed|sticky/.test(position) && { position }),
      ...(children.length && { children }),
    };
  };
  const root = getComputedStyle(document.documentElement);
  const variables: Record<string, string> = {};
  for (const sheet of document.styleSheets) {
    try {
      for (const rule of sheet.cssRules) {
        if (!(rule instanceof CSSStyleRule) || !/:root|^html|^body/.test(rule.selectorText)) continue;
        for (const property of rule.style) {
          if (property.startsWith("--") && Object.keys(variables).length < 60) {
            variables[property] = clip(root.getPropertyValue(property), 60);
          }
        }
      }
    } catch {
      // Stylesheets from other origins cannot be read.
    }
  }
  return {
    url: location.origin + location.pathname,
    title: document.title,
    language: document.documentElement.lang,
    styles: {
      body: style(document.body),
      heading: style(document.querySelector("h1, h2")),
      link: style(document.querySelector("main a, a")),
      button: style(document.querySelector("main button, button, .btn, .button")),
      header: style(document.querySelector("header")),
    },
    variables,
    outline: outline(document.body, 0),
  };
}
