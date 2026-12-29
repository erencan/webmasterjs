// The local panel. It can put code on a live site, so it only answers this
// computer, its own page, and a browser that was handed a one-time link.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { UserError } from "../project.ts";
import type { Action, Workbench } from "../workbench.ts";

const ASSETS: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};
const HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};
const CODE_LIFETIME = 5 * 60_000;
const MAX_BODY = 10_000;

export interface Studio {
  port: number;
  /** A link that signs one browser in, once. `route` is e.g. "/review/abc". */
  link(route?: string): string;
  close(): void;
}

const same = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

export async function startStudio(
  bench: Workbench,
  { port = 0, mcpCommand }: { port?: number; mcpCommand: string },
): Promise<Studio> {
  const session = randomBytes(32).toString("base64url");
  const codes = new Map<string, number>();
  let host = "";

  const api = async (method: string, path: string, body: Record<string, unknown>) => {
    const text = (key: string) => {
      const value = body[key];
      if (typeof value !== "string") throw new UserError(`"${key}" is missing`);
      return value;
    };
    const [, , kind, key] = path.split("/");
    if (method === "GET") {
      if (kind === "overview") return bench.overview();
      if (kind === "service") return bench.service();
      if (kind === "settings") return { ...(await bench.settings()), mcpCommand };
      if (kind === "widget" && key) return bench.widget(decodeURIComponent(key));
      if (kind === "review" && key) return bench.review(key);
    } else if (method === "POST") {
      if (kind === "request") {
        const action = text("action");
        if (!["publish", "disable", "enable", "rollback"].includes(action)) {
          throw new UserError(`Unknown action "${action}"`);
        }
        const version = body.version === undefined ? undefined : Number(body.version);
        return { digest: await bench.request(action as Action, text("id"), version) };
      }
      if (kind === "approve") return (await bench.approve(text("digest")), {});
      if (kind === "decline") return (bench.decline(text("digest")), {});
      if (kind === "contact") {
        const email = text("email").trim();
        await bench.setContact(email ? { email, news: body.news === true } : null);
        return {};
      }
      if (kind === "preview") {
        const result =
          typeof body.digest === "string"
            ? await bench.showRequest(body.digest, text("path"))
            : await bench.showDraft(text("id"), text("path"));
        return { widget: result.widget, url: result.url };
      }
    }
    return null;
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const send = (status: number, body: string | Buffer, headers: Record<string, string> = {}) =>
      response.writeHead(status, { ...HEADERS, "content-type": "text/plain", ...headers }).end(body);
    const json = (status: number, value: unknown) =>
      send(status, JSON.stringify(value), { "content-type": "application/json" });

    // A changed Host header means another site's name points here (DNS rebinding).
    if (request.headers.host !== host) return send(403, "Wrong host");
    const method = request.method ?? "";
    const url = new URL(request.url ?? "/", `http://${host}`);
    const cookie = `wm_studio_${(server.address() as AddressInfo).port}`;

    const code = url.searchParams.get("code");
    if (method === "GET" && url.pathname === "/" && code) {
      const expires = codes.get(code);
      codes.delete(code);
      if (!expires || expires < Date.now()) {
        return send(403, "This link was already used or has expired. Open the panel again.");
      }
      return send(302, "", {
        location: "/",
        "set-cookie": `${cookie}=${session}; HttpOnly; SameSite=Strict; Path=/`,
      });
    }

    const asset = method === "GET" && ASSETS[url.pathname];
    if (asset) {
      const file = new URL(`../dist/studio/${asset[0]}`, moduleBase);
      return send(200, await readFile(file), { "content-type": asset[1] });
    }
    if (!url.pathname.startsWith("/api/")) return send(404, "Not found");

    const given = (request.headers.cookie ?? "")
      .split("; ")
      .find((part) => part.startsWith(`${cookie}=`))
      ?.slice(cookie.length + 1);
    if (!given || !same(given, session)) return json(401, { error: "Not signed in" });

    let body: Record<string, unknown> = {};
    if (method === "POST") {
      if (request.headers.origin !== `http://${host}`) return json(403, { error: "Wrong origin" });
      if (request.headers["content-type"] !== "application/json") {
        return json(415, { error: "Expected JSON" });
      }
      let raw = "";
      for await (const chunk of request) {
        raw += chunk;
        if (raw.length > MAX_BODY) return json(413, { error: "Too large" });
      }
      try {
        body = Object(JSON.parse(raw));
      } catch {
        return json(400, { error: "Invalid JSON" });
      }
    }
    try {
      const result = await api(method, url.pathname, body);
      return result ? json(200, result) : json(404, { error: "Not found" });
    } catch (error) {
      if (!(error instanceof UserError)) console.error(error);
      return json(400, { error: (error as Error).message });
    }
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      console.error(error);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const actual = (server.address() as AddressInfo).port;
  host = `127.0.0.1:${actual}`;

  return {
    port: actual,
    link(route = "/") {
      const code = randomBytes(24).toString("base64url");
      codes.set(code, Date.now() + CODE_LIFETIME);
      return `http://${host}/?code=${code}#${route}`;
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

// Source files live in src/studio/, the bundled CLI in dist/. Both resolve
// "../dist/studio/" from the folder one level below the package root.
const moduleBase = import.meta.url.endsWith("/src/studio/server.ts")
  ? new URL("../", import.meta.url)
  : import.meta.url;

/** Opens the person's browser. The link is never printed for the AI to read. */
export function openInBrowser(url: string): void {
  const custom = process.env.BROWSER;
  const [command, args]: [string, string[]] = custom
    ? [custom, [url]]
    : process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
}
