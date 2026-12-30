import type { Check } from "../publish.ts";
import type { ServiceStatus } from "../upload.ts";
import type { Overview, Review, ServiceInfo, WidgetDetail, WidgetSummary } from "../workbench.ts";
import { diffLines } from "./diff.ts";
import { loadFonts } from "./fonts.ts";

type Child = Node | string | null | undefined | false;
type Settings = { tag: string; checks: Check[]; mcpCommand: string; service: ServiceInfo | null };

let service: ServiceInfo | null = null;

const top = document.querySelector<HTMLElement>("#top")!;
const view = document.querySelector<HTMLElement>("#view")!;
const notice = document.querySelector<HTMLElement>("#notice")!;

// Everything is added as text, never as HTML: names, code and page content
// come from an AI and from websites.
function h(tag: string, props: Record<string, any> = {}, ...children: Child[]): HTMLElement {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
    else if (value === true) element.setAttribute(key, "");
    else if (value !== false && value != null) element.setAttribute(key, value);
  }
  element.append(...children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false));
  return element;
}

/** The logo, as on the website. */
function logo() {
  const svg = (tag: string, props: Record<string, string>, ...children: Node[]) => {
    const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(props)) element.setAttribute(key, value);
    element.append(...children);
    return element;
  };
  return h("a", { class: "logo", href: "#/" },
    svg("svg", { class: "mark", viewBox: "1 6 62 52", "aria-hidden": "true" },
      svg("g", { fill: "none", stroke: "#1f35ff", "stroke-width": "12.5" },
        svg("path", { d: "M8.250 8V38.500a11.880 11.880 0 0 0 23.750 0V8" }),
        svg("path", { d: "M32 38.500a11.880 11.880 0 0 0 23.750 0V27" })),
      svg("circle", { cx: "55.750", cy: "14.250", r: "6.900", fill: "#12c26b" })),
    "webmaster.js");
}

const header = (origin = "") => [
  logo(),
  h("span", { class: "site" }, origin),
  h("nav", {}, h("a", { href: "#/" }, "Widgets"), h("a", { href: "#/settings" }, "Setup")),
];

async function api<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/${path}`, body === undefined ? {} : {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("The panel is not running any more. Start it again from your terminal or AI tool.");
  }
  const result = await response.json();
  if (response.status === 401) {
    throw new Error("This browser is not signed in to the panel. Open it again from your terminal or AI tool.");
  }
  if (!response.ok) throw new Error(result.error);
  return result;
}

let noticeTimer = 0;
function say(message: string) {
  notice.textContent = message;
  clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => (notice.textContent = ""), 8000);
}

/** A button that shows it is working and reports what went wrong. */
function button(label: string, action: () => Promise<unknown>, className = "") {
  const element = h("button", {
    type: "button",
    class: className,
    onclick: async () => {
      element.setAttribute("disabled", "");
      try {
        await action();
      } catch (error) {
        say((error as Error).message);
      } finally {
        element.removeAttribute("disabled");
      }
    },
  });
  element.textContent = label;
  return element;
}

const go = (route: string) => {
  location.hash = route;
};
const review = async (action: string, id: string, version?: number) => {
  const { digest } = await api<{ digest: string }>("request", { action, id, version });
  go(`/review/${digest}`);
};

const liveState = (live: WidgetSummary["live"]) =>
  !live ? h("span", { class: "quiet" }, "Not live")
  : live.enabled ? h("span", { class: "state live" }, `Live v${live.version}`)
  : h("span", { class: "state off" }, `Off v${live.version}`);

const draftState = (draft: WidgetSummary["draft"]) =>
  !draft ? h("span")
  : "error" in draft ? h("span", { class: "bad" }, "Broken draft")
  : h("span", { class: "state draft" }, `Draft v${draft.version}`);

function home(data: Overview) {
  const drafts = data.widgets.filter((w) => w.draft).length;
  const live = data.widgets.filter((w) => w.live?.enabled).length;
  const things = (n: number) => (n === 1 ? "1 widget" : `${n} widgets`);
  return [
    h("h1", {},
      live ? `Visitors see ${things(live)}` : "Visitors see no widgets yet",
      drafts ? `, ${drafts === 1 ? "1 draft is" : `${drafts} drafts are`} waiting for you` : ""),
    ...messages(service?.status),
    ...data.waiting.map((request) =>
      h("p", {}, h("a", { href: `#/review/${request.digest}` },
        `${request.widgetId} is waiting for your approval (${VERB[request.action].toLowerCase()})`))),
    data.widgets.length
      ? h("ul", { class: "list panel" }, ...data.widgets.map((w) =>
          h("li", {},
            h("div", {},
              h("a", { class: "name", href: `#/widget/${w.id}` }, w.id),
              h("span", { class: "about" }, w.description || w.paths.join(", "))),
            liveState(w.live),
            draftState(w.draft),
            h("div", { class: "actions" },
              w.draft && !("error" in w.draft)
                ? button("Review", () => review("publish", w.id))
                : h("a", { class: "button", href: `#/widget/${w.id}` }, "Open")))))
      : h("p", { class: "quiet" },
          "Ask your AI for a first one, for example: “Add a thin reading progress bar to blog posts.” Its draft appears here."),
  ];
}

const dismissedKey = (id: string) => `dismissed:${id}`;
/** Messages from the free CDN: limits, security notices, news about the service. */
const messages = (status: ServiceStatus | null | undefined) =>
  (status?.messages ?? [])
    .filter((m) => !localStorage.getItem(dismissedKey(m.id)))
    .map((m) =>
      h("div", { class: "message panel" },
        h("p", {}, m.text, " ", m.url && h("a", { href: m.url, target: "_blank", rel: "noreferrer" }, "Learn more")),
        m.id !== "quota" && button("Dismiss", async () => {
          localStorage.setItem(dismissedKey(m.id), "1");
          await render(true);
        })));

function contactForm({ contact }: ServiceStatus) {
  const email = h("input", { type: "email", autocomplete: "email", value: contact?.email ?? "", placeholder: "you@example.com" }) as HTMLInputElement;
  const news = h("input", { type: "checkbox", checked: contact?.news ?? false }) as HTMLInputElement;
  const save = button("Save", async () => {
    if (!email.value.trim()) throw new Error("Type an address, or use Remove");
    await api("contact", { email: email.value, news: news.checked });
    say("Saved.");
    await render(true);
  });
  return [
    h("h2", {}, "Get notices by email"),
    h("p", { class: "quiet" }, "Optional. Used for limits and security problems of this site, nothing else, unless you tick the box. Stored by webmasterjs.com until you remove it."),
    h("form", { onsubmit: (event: Event) => (event.preventDefault(), save.click()) },
      h("label", {}, "Email address", email),
      save,
      contact && button("Remove", async () => {
        await api("contact", { email: "" });
        say("Removed.");
        await render(true);
      }),
      h("label", { class: "check" }, news, "Also send me news about Webmaster.js, including paid plans")),
  ];
}

const pathKey = (id: string) => `path:${id}`;
function previewForm(id: string, paths: string[], target: { id: string } | { digest: string }) {
  const fixed = paths.find((p) => !p.includes("*"));
  const input = h("input", {
    name: "path",
    required: true,
    value: localStorage.getItem(pathKey(id)) ?? fixed ?? paths[0]?.replace(/\*.*$/, "") ?? "/",
    spellcheck: "false",
    autocomplete: "off",
  }) as HTMLInputElement;
  const open = button("Preview", async () => {
    localStorage.setItem(pathKey(id), input.value);
    say("Opening a separate browser window…");
    const result = await api<{ widget: string; url: string }>("preview", { ...target, path: input.value });
    say(result.widget === "mounted" ? "Showing the draft in the preview window." : `The draft did not run: ${result.widget}`);
  });
  return h("form", { onsubmit: (event: Event) => (event.preventDefault(), open.click()) },
    h("label", {}, "Page to preview on", input), open);
}

const codeFile = (name: string, content: string) =>
  h("details", { class: "file panel" },
    h("summary", {}, name),
    h("pre", { tabindex: "0" }, ...content.replace(/\n$/, "").split("\n").map((l) => h("span", {}, l || " "))));

function widget(data: WidgetDetail) {
  const { id, live, draft } = data;
  const older = data.versions.filter((v) => v !== live?.version).reverse();
  return [
    h("h1", {}, id),
    data.description ? h("p", {}, data.description) : null,
    h("div", { class: "actions" }, liveState(live), draftState(draft)),
    h("dl", {}, h("dt", {}, "Runs on"), h("dd", {}, data.paths.join(", "))),
    draft && "error" in draft ? h("pre", { class: "bad" }, draft.error) : null,
    h("div", { class: "actions" },
      draft && !("error" in draft) && button(`Review v${draft.version}`, () => review("publish", id)),
      live && (live.enabled
        ? button("Switch off", () => review("disable", id))
        : button("Switch on", () => review("enable", id)))),
    Object.keys(data.files).length ? h("h2", {}, "Try it on your site") : null,
    Object.keys(data.files).length ? previewForm(id, data.paths, { id }) : null,
    live && older.length ? h("h2", {}, "Other versions") : null,
    live && older.length
      ? h("div", { class: "actions" }, ...older.map((v) => button(`Go back to v${v}`, () => review("rollback", id, v))))
      : null,
    h("h2", {}, draft ? "Draft files" : "Files"),
    ...Object.entries(data.files).map(([name, content]) => codeFile(name, content)),
  ];
}

const VERB: Record<Review["action"], string> = {
  publish: "Publish",
  disable: "Switch off",
  enable: "Switch on",
  rollback: "Go back",
};

const STATE: Record<Review["state"], [label: string, look: string]> = {
  waiting: ["Waiting for you", "draft"],
  publishing: ["Publishing", "draft"],
  live: ["Live", "live"],
  declined: ["Declined", "off"],
  replaced: ["Replaced", "off"],
  failed: ["Not published", "failed"],
};

function headline({ action, widgetId, before, after }: Review) {
  const where = after.paths.join(", ");
  if (action === "disable") return `Visitors will no longer see ${widgetId}`;
  if (action === "rollback") return `${widgetId} goes back from v${before?.version} to v${after.version} on ${where}`;
  return `Everyone who opens ${where} will get ${widgetId} v${after.version}`;
}

function reviewPage(data: Review) {
  const { before, after, digest } = data;
  const label = data.action === "publish" ? `Publish v${after.version}`
    : data.action === "rollback" ? `Go back to v${after.version}` : VERB[data.action];
  const names = [...new Set([...Object.keys(data.sourceBefore), ...Object.keys(data.sourceAfter)])].sort();
  const changed = names.filter((name) => data.sourceBefore[name] !== data.sourceAfter[name]);

  const outcome: Record<Review["state"], string> = {
    waiting: "",
    publishing: "Publishing…",
    live: "This is live. Open tabs update on their next page load.",
    declined: "You declined this. Nothing changed for visitors.",
    replaced: "A newer change replaced this one.",
    failed: `This was not published. ${data.message ?? ""}`,
  };
  return [
    h("section", { class: "stage panel" },
      h("div", { class: "sheet" },
        h("span", { class: `state ${STATE[data.state][1]}` }, STATE[data.state][0]),
        h("h1", {}, headline(data)),
        data.description ? h("p", { class: "quiet" }, data.description) : null,
        data.state === "waiting" && data.url && h("div", { class: "message panel", role: "status" },
          h("p", {}, `Not published yet. ${data.message} Then come back and click ${label}.`),
          h("a", { class: "button", href: data.url, target: "_blank", rel: "noreferrer" }, "Open the page")),
        data.state === "waiting"
          ? h("div", { class: "actions" },
              button(label, async () => {
                await api("approve", { digest }).finally(() => render(true));
                say("It is live.");
              }, "primary"),
              button("Decline", async () => {
                await api("decline", { digest });
              }))
          : h("p", { class: data.state === "failed" ? "outcome bad" : "outcome", role: "status" }, outcome[data.state]),
        h("dl", {},
          h("dt", {}, "Site"), h("dd", {}, data.origin),
          h("dt", {}, "Now"), h("dd", {}, before ? `v${before.version}${before.enabled ? "" : ", off"}` : "Not on the site"),
          h("dt", {}, "Never runs on"), h("dd", {}, data.exclude.join(", ") || "No exceptions"),
          after.enabled && h("dt", {}, "Access"),
          after.enabled && h("dd", {}, "Can read and change everything on those pages, forms included")),
        data.settingsChanged && h("p", {}, "The site address or the pages where nothing runs also change with this. That affects every widget."),
        data.external.length > 0 && h("p", {}, `Also includes code from npm that is not shown here: ${data.external.join(", ")}`),
        data.sourceMissing && h("p", { class: "bad" }, "The source of this version is not on this computer, so it cannot be shown.")),
      data.state === "waiting" && after.enabled && previewForm(data.widgetId, after.paths, { digest })),
    changed.length ? h("h2", {}, before ? "What changes" : "What gets published") : null,
    ...changed.map((name) =>
      h("section", { class: "file panel" },
        h("h3", {}, name in data.sourceAfter ? name : `${name} (removed)`),
        h("pre", { tabindex: "0" }, ...diffLines(data.sourceBefore[name] ?? "", data.sourceAfter[name] ?? "").map((line) =>
          h("span", { class: line.kind },
            line.kind === "added" ? "+ " : line.kind === "removed" ? "− " : line.kind === "gap" ? "" : "  ",
            line.text))))),
  ];
}

const copyRow = (text: string) =>
  h("div", { class: "copy panel" }, h("code", {}, text), button("Copy", async () => {
    await navigator.clipboard.writeText(text);
    say("Copied.");
  }));

function settings(data: Settings) {
  return [
    h("h1", {}, "Setup"),
    h("h2", {}, "Add this tag to your site once"),
    h("p", { class: "quiet" }, "Put it in the page template. Leave it out of checkout, login and admin pages."),
    copyRow(data.tag),
    h("h2", {}, "What visitors can reach"),
    h("ul", { class: "checks panel" }, ...data.checks.map((check) =>
      h("li", {}, h("strong", {}, `${check.ok ? "✓" : "✗"} ${check.name}`), h("span", { class: check.ok ? "quiet" : "bad" }, check.detail)))),
    ...(data.service?.status ? contactForm(data.service.status) : []),
    h("h2", {}, "Connect Claude Code"),
    h("p", { class: "quiet" }, "Run this once in your terminal, then ask Claude for a change to your site."),
    copyRow(data.mcpCommand),
  ];
}

let shown = "";
let turn = 0;
async function render(force = false) {
  const mine = ++turn;
  const [, page = "", key = ""] = (location.hash.slice(1) || "/").split("/");
  let data: unknown;
  let nodes: Child[];
  try {
    if (page === "widget") nodes = widget((data = await api<WidgetDetail>(`widget/${key}`)) as WidgetDetail);
    else if (page === "review") nodes = reviewPage((data = await api<Review>(`review/${key}`)) as Review);
    else if (page === "settings") {
      const [setup, current] = await Promise.all([
        api<Omit<Settings, "service">>("settings"),
        api<ServiceInfo>("service").catch(() => null),
      ]);
      nodes = settings((data = { ...setup, service: current }) as Settings);
    }
    else {
      const overview = await api<Overview>("overview");
      data = overview;
      nodes = home(overview);
      top.replaceChildren(...header(overview.origin));
    }
  } catch (error) {
    data = (error as Error).message;
    nodes = [h("h1", {}, "That did not work"), h("p", {}, (error as Error).message)];
  }
  if (mine !== turn) return;
  if (!top.childElementCount) {
    top.replaceChildren(...header());
  }
  // Redraw only when something changed, so typing and open files survive.
  const next = location.hash + JSON.stringify([data, service?.status?.messages]);
  if (!force && next === shown) return;
  shown = next;
  view.replaceChildren(...nodes.filter((n): n is Node | string => Boolean(n)));
}

// Rarely, and quietly: the panel works the same without the service.
const refreshService = async () => {
  service = await api<ServiceInfo>("service").catch(() => service);
  if (!location.hash.startsWith("#/settings")) void render();
};
void refreshService();
setInterval(refreshService, 10 * 60_000);

addEventListener("hashchange", () => {
  void render(true).then(() => {
    scrollTo(0, 0);
    view.focus({ preventScroll: true });
  });
});
// Drafts change on disk while the AI works. Setup checks the network, so it
// only refreshes when it is opened.
setInterval(() => {
  if (!document.hidden && !location.hash.startsWith("#/settings")) void render();
}, 2000);
void loadFonts().then(() => render());
