import { createHash } from "node:crypto";
import { UserError } from "./errors.ts";
import { signText, type SiteKey } from "./keys.ts";
import type { Target } from "./target.ts";
import { signedText, type Contact, type ServiceStatus } from "./upload.ts";

export const MANAGED_API = "https://api.webmasterjs.com";
export const MANAGED_CDN = "https://cdn.webmasterjs.com/";

/** The service may only send people to the project's own pages. */
const ownPage = (url: unknown): string | undefined =>
  typeof url === "string" && /^https:\/\/(webmasterjs\.com|github\.com\/erencan\/webmasterjs)(\/|$)/.test(url) ? url : undefined;

const refusal = (result: { error?: string; url?: unknown }, help = "") =>
  new UserError(`${result.error ?? "Refused"}${help}`, ownPage(result.url));

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

interface Options {
  api: string;
  siteId: string;
  origin: string;
  key: () => Promise<SiteKey>;
  tag: () => Promise<string>;
}

/** The free CDN. It accepts files only when they are signed with the site's key. */
export class ManagedTarget implements Target {
  private options: Options;
  constructor(options: Options) {
    this.options = options;
  }

  private async send(method: string, path: string, body: Buffer = Buffer.alloc(0), expected = "", signer?: SiteKey) {
    const { api } = this.options;
    const key = signer ?? (await this.options.key());
    const url = new URL(`/${path}`, api);
    const time = Date.now();
    const text = signedText({ method, path: url.pathname, time, expected, bodyHash: sha256(body) });
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        body: method === "GET" ? undefined : new Uint8Array(body),
        headers: {
          "x-wm-time": String(time),
          "x-wm-expected": expected,
          "x-wm-signature": await signText(text, key),
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new UserError(`Could not reach ${api}: ${(error as Error).message}`);
    }
    const data = Buffer.from(await response.arrayBuffer());
    if (response.ok) return { data, code: "" };
    let problem: { code: string; error: string; url?: unknown } = { code: "", error: `HTTP ${response.status}` };
    try {
      problem = JSON.parse(data.toString());
    } catch {}
    return { data: null, ...problem };
  }

  private async claim() {
    const { siteId, origin, key, tag } = this.options;
    const { publicKey } = await key();
    const result = await this.send(
      "POST",
      `sites/${siteId}/claim`,
      Buffer.from(JSON.stringify({ origin, publicKey })),
    );
    if (result.data) return;
    const help = result.code === "tag_missing"
      ? `\nAdd this tag to the HTML of your home page, publish your site, then try again:\n\n  ${await tag()}\n`
      : "";
    throw refusal(result, help);
  }

  async read(path: string) {
    // Before the first publish the service does not know the site.
    const result = await this.send("GET", path);
    if (result.data) return result.data;
    if (result.code === "no_file" || result.code === "unknown_site") return null;
    throw refusal(result);
  }

  private async put(path: string, data: Buffer, expected = "") {
    let result = await this.send("PUT", path, data, expected);
    if (result.code === "unknown_site") {
      await this.claim();
      result = await this.send("PUT", path, data, expected);
    }
    return result;
  }

  async write(path: string, data: Buffer) {
    const result = await this.put(path, data);
    if (!result.data) throw refusal(result);
  }

  async swap(path: string, expected: Buffer | null, next: Buffer) {
    const result = await this.put(path, next, expected ? sha256(expected) : "none");
    if (result.data) return true;
    if (result.code === "changed") return false;
    throw refusal(result);
  }

  service = {
    status: async (): Promise<ServiceStatus | null> => {
      const result = await this.send("GET", `sites/${this.options.siteId}/status`);
      if (result.data) {
        const status = JSON.parse(result.data.toString()) as ServiceStatus;
        // Shown as a link, so only ever to the project's own pages.
        for (const message of status.messages) {
          message.url = ownPage(message.url) ?? null;
        }
        return status;
      }
      if (result.code === "unknown_site") return null;
      throw refusal(result);
    },
    setContact: async (contact: Contact | null): Promise<void> => {
      const path = `sites/${this.options.siteId}/contact`;
      const result = contact
        ? await this.send("PUT", path, Buffer.from(JSON.stringify(contact)))
        : await this.send("DELETE", path);
      if (!result.data) throw refusal(result);
    },
  };

  async replaceKey(old: SiteKey, publicKey: string, live: Buffer | null, next: Buffer | null) {
    const { siteId } = this.options;
    const body = Buffer.from(JSON.stringify({ publicKey, manifest: next?.toString() }));
    const result = await this.send("POST", `sites/${siteId}/key`, body, live ? sha256(live) : "none", old);
    if (!result.data && result.code !== "unknown_site") {
      throw refusal(result);
    }
  }
}
