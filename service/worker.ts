// Accepts uploads for the free CDN. There are no accounts: a site proves who it
// is by having its script tag, with its public key, on its own home page. From
// then on only that key can write to the site's folder.
import { openManifest, verifyText, type Manifest } from "../src/manifest.ts";
import { isEmail, signedText, type Message, type ServiceStatus } from "../src/upload.ts";

interface Env {
  FILES: R2Bucket;
  DB: D1Database;
  MAX_SITES: string;
  MAX_NEW_SITES_PER_DAY: string;
  /** Where a site near its limits is sent. Empty until there is somewhere to go. */
  UPGRADE_URL: string;
}
interface Site {
  id: string;
  origin: string;
  public_key: string;
  blocked: number;
}

const MAX_FILE = 512 * 1024;
const MAX_SITE_BYTES = 5 * 1024 * 1024;
const MAX_WRITES_PER_DAY = 200;
const MAX_WIDGETS = 40;
const MAX_CLOCK_DIFFERENCE = 5 * 60_000;
const MAX_HOME_PAGE = 3 * 1024 * 1024;
const DAY = 86_400_000;

const ASSET = /^widgets\/[a-z0-9][a-z0-9-]{0,62}\/v[1-9]\d{0,6}\/(index\.js|style\.css)$/;
const PUBLIC_KEY = /^[A-Za-z0-9+/]{87}=$/;

class Refusal extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });

const hash = async (data: ArrayBuffer) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      if (error instanceof Refusal) {
        return json({ code: error.code, error: error.message }, error.status);
      }
      console.error(error);
      return json({ code: "internal", error: "The service had a problem. Try again later." }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  const match = /^\/sites\/([a-z0-9][a-z0-9-]{0,62})\/(.+)$/.exec(pathname);
  if (!match) throw new Refusal(404, "not_found", "Not found");
  const [, id, path] = match as unknown as [string, string, string];

  const body = await readBody(request);
  if (request.method === "POST" && path === "claim") return claim(env, id, request, body);

  const site = await env.DB.prepare("SELECT id, origin, public_key, blocked FROM sites WHERE id = ?")
    .bind(id)
    .first<Site>();
  if (!site) throw new Refusal(404, "unknown_site", "This site is not registered yet");
  await authenticate(request, pathname, body, site.public_key);
  if (site.blocked) throw new Refusal(403, "blocked", "This site was blocked for breaking the rules of the free CDN");

  if (request.method === "GET" && path === "status") return status(env, id);
  if (path === "contact" && request.method === "PUT") return putContact(env, id, body);
  if (path === "contact" && request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM contacts WHERE site_id = ?").bind(id).run();
    return json({ ok: true });
  }
  if (request.method === "GET") return read(env, id, path);
  if (request.method === "PUT" && path === "manifest.json") {
    return putManifest(env, site, site.public_key, request, body);
  }
  if (request.method === "PUT" && /^releases\/[1-9]\d{0,8}\.json$/.test(path)) {
    return putRelease(env, site, path, body);
  }
  if (request.method === "PUT" && ASSET.test(path)) return putAsset(env, site, path, body);
  if (request.method === "POST" && path === "key") return replaceKey(env, site, request, body);
  throw new Refusal(404, "not_found", "Not found");
}

async function readBody(request: Request): Promise<ArrayBuffer> {
  const tooLarge = new Refusal(413, "too_large", `Files can be up to ${MAX_FILE / 1024} KB`);
  if (Number(request.headers.get("content-length")) > MAX_FILE) throw tooLarge;
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_FILE) throw tooLarge;
  return body;
}

async function authenticate(request: Request, pathname: string, body: ArrayBuffer, publicKey: string) {
  const time = Number(request.headers.get("x-wm-time"));
  if (!(Math.abs(Date.now() - time) < MAX_CLOCK_DIFFERENCE)) {
    throw new Refusal(401, "clock", "The clock of your computer is off by more than five minutes");
  }
  const text = signedText({
    method: request.method,
    path: pathname,
    time,
    expected: request.headers.get("x-wm-expected") ?? "",
    bodyHash: await hash(body),
  });
  const valid = await verifyText(text, request.headers.get("x-wm-signature") ?? "", publicKey).catch(() => false);
  if (!valid) throw new Refusal(401, "signature", "This request was not signed with the site's key");
}

/** Registers a site after finding its tag on its own home page. */
async function claim(env: Env, id: string, request: Request, body: ArrayBuffer): Promise<Response> {
  let wanted: { origin?: unknown; publicKey?: unknown };
  try {
    wanted = Object(JSON.parse(new TextDecoder().decode(body)));
  } catch {
    throw new Refusal(400, "invalid", "Expected JSON");
  }
  const { origin, publicKey } = wanted;
  if (typeof publicKey !== "string" || !PUBLIC_KEY.test(publicKey)) {
    throw new Refusal(400, "invalid", "publicKey is not valid");
  }
  if (typeof origin !== "string" || !isPublicOrigin(origin)) {
    throw new Refusal(400, "invalid", "The free CDN needs a public https site");
  }
  await authenticate(request, new URL(request.url).pathname, body, publicKey);

  const existing = await env.DB.prepare("SELECT origin, public_key FROM sites WHERE id = ?")
    .bind(id)
    .first<{ origin: string; public_key: string }>();
  if (existing) {
    if (existing.origin === origin && existing.public_key === publicKey) return json({ ok: true });
    throw new Refusal(409, "taken", "This site id is registered with another key or address");
  }
  const count = await env.DB.prepare(
    "SELECT COUNT(*) AS total, COALESCE(SUM(created_at > ?), 0) AS today FROM sites",
  )
    .bind(Date.now() - DAY)
    .first<{ total: number; today: number }>();
  if (count!.total >= Number(env.MAX_SITES) || count!.today >= Number(env.MAX_NEW_SITES_PER_DAY)) {
    throw new Refusal(503, "full", "The free CDN is not taking new sites right now. You can host the files yourself.");
  }
  if (!(await hasTag(origin, id, publicKey))) {
    throw new Refusal(403, "tag_missing", `The script tag of this site was not found on ${origin}/`);
  }
  await env.DB.prepare("INSERT INTO sites (id, origin, public_key, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, origin, publicKey, Date.now())
    .run();
  return json({ ok: true });
}

function isPublicOrigin(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  return (
    url.origin === origin &&
    url.protocol === "https:" &&
    url.port === "" &&
    // A name with letters in its last part: no IP addresses, no "localhost".
    /^([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(url.hostname) &&
    !/(\.webmasterjs\.com|(^|\.)(localhost|local|internal))$/.test(url.hostname)
  );
}

async function hasTag(origin: string, id: string, publicKey: string): Promise<boolean> {
  let url = `${origin}/`;
  for (let hop = 0; hop < 4; hop++) {
    const response = await fetch(url, {
      redirect: "manual",
      headers: { "user-agent": "webmasterjs-verify (+https://webmasterjs.com)", accept: "text/html" },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (!response) return false;
    if (response.status >= 300 && response.status < 400) {
      const next = new URL(response.headers.get("location") ?? "", url);
      // Another origin cannot vouch for this one.
      if (next.origin !== origin) return false;
      url = next.href;
      continue;
    }
    if (!response.ok || !/text\/html/i.test(response.headers.get("content-type") ?? "")) return false;
    let found = false;
    let size = 0;
    const reader = new HTMLRewriter()
      .on("script[data-site][data-key]", {
        element(element) {
          if (element.getAttribute("data-site") === id && element.getAttribute("data-key") === publicKey) {
            found = true;
          }
        },
      })
      .transform(response)
      .body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      size += value?.byteLength ?? 0;
      if (done || found || size > MAX_HOME_PAGE) break;
    }
    await reader?.cancel().catch(() => {});
    return found;
  }
  return false;
}

async function status(env: Env, id: string): Promise<Response> {
  const [sites, notes, contacts] = await env.DB.batch<Record<string, any>>([
    env.DB.prepare("SELECT bytes, day, writes FROM sites WHERE id = ?").bind(id),
    env.DB.prepare(
      "SELECT id, text, url FROM messages WHERE expires_at IS NULL OR expires_at > ? ORDER BY id DESC LIMIT 3",
    ).bind(Date.now()),
    env.DB.prepare("SELECT email, news_at FROM contacts WHERE site_id = ?").bind(id),
  ]);
  const { bytes, day, writes } = sites!.results[0]!;
  const usage = {
    bytes,
    maxBytes: MAX_SITE_BYTES,
    writes: day === Math.floor(Date.now() / DAY) ? writes : 0,
    maxWrites: MAX_WRITES_PER_DAY,
  };
  const messages: Message[] = notes!.results.map((m) => ({ id: `m${m.id}`, text: m.text, url: m.url }));
  const near = (used: number, max: number) => used >= max * 0.8;
  if (near(usage.bytes, usage.maxBytes) || near(usage.writes, usage.maxWrites)) {
    const megabytes = (n: number) => (n / 1024 / 1024).toFixed(1);
    messages.unshift({
      id: "quota",
      text: `You have used ${megabytes(usage.bytes)} of ${megabytes(usage.maxBytes)} MB and ${usage.writes} of ${usage.maxWrites} uploads today. Your live widgets are not affected.`,
      url: env.UPGRADE_URL || null,
    });
  }
  const contact = contacts!.results[0];
  return json({
    usage,
    messages,
    contact: contact ? { email: contact.email, news: contact.news_at !== null } : null,
  } satisfies ServiceStatus);
}

async function putContact(env: Env, id: string, body: ArrayBuffer): Promise<Response> {
  let wanted: { email?: unknown; news?: unknown };
  try {
    wanted = Object(JSON.parse(new TextDecoder().decode(body)));
  } catch {
    throw new Refusal(400, "invalid", "Expected JSON");
  }
  const { email, news } = wanted;
  if (typeof email !== "string" || !isEmail(email)) {
    throw new Refusal(400, "invalid", "This is not an email address");
  }
  const now = Date.now();
  // A new address, or taking the consent back, clears the date of consent.
  await env.DB.prepare(
    `INSERT INTO contacts (site_id, email, news_at, updated_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (site_id) DO UPDATE SET
       news_at = CASE WHEN ?3 IS NOT NULL AND email = ?2 AND news_at IS NOT NULL THEN news_at ELSE ?3 END,
       email = ?2, updated_at = ?4`,
  )
    .bind(id, email, news === true ? now : null, now)
    .run();
  return json({ ok: true });
}

async function read(env: Env, id: string, path: string): Promise<Response> {
  const file = await env.FILES.get(`sites/${id}/${path}`);
  if (!file) throw new Refusal(404, "no_file", "No such file");
  return new Response(file.body, { headers: { "cache-control": "no-store" } });
}

/** Counts a write against the site's limits in one atomic step. */
async function spend(env: Env, id: string, size: number): Promise<void> {
  const today = Math.floor(Date.now() / DAY);
  const row = await env.DB.prepare(
    `UPDATE sites SET bytes = bytes + ?1, writes = CASE day WHEN ?2 THEN writes + 1 ELSE 1 END, day = ?2
     WHERE id = ?3 AND bytes + ?1 <= ?4 AND (day <> ?2 OR writes < ?5) RETURNING id`,
  )
    .bind(size, today, id, MAX_SITE_BYTES, MAX_WRITES_PER_DAY)
    .first();
  if (!row) {
    throw new Refusal(
      429,
      "quota",
      `The free CDN allows ${MAX_SITE_BYTES / 1024 / 1024} MB and ${MAX_WRITES_PER_DAY} uploads a day per site. You can host the files yourself.`,
    );
  }
}

async function putAsset(env: Env, site: Site, path: string, body: ArrayBuffer): Promise<Response> {
  const key = `sites/${site.id}/${path}`;
  const digest = await hash(body);
  const existing = await env.FILES.head(key);
  if (existing) return sameFile(existing, digest);
  await spend(env, site.id, body.byteLength);
  const stored = await env.FILES.put(key, body, {
    onlyIf: new Headers({ "if-none-match": "*" }),
    customMetadata: { sha256: digest },
    httpMetadata: {
      contentType: path.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
      cacheControl: "public, max-age=31536000, immutable",
    },
  });
  return stored ? json({ ok: true }) : sameFile((await env.FILES.head(key))!, digest);
}

function sameFile(existing: R2Object, digest: string): Response {
  if (existing.customMetadata?.sha256 === digest) return json({ ok: true });
  throw new Refusal(409, "exists", "This version already exists with different content");
}

async function checkManifest(site: Site, publicKey: string, text: string): Promise<Manifest> {
  const manifest = await openManifest(text, publicKey).catch(() => {
    throw new Refusal(400, "invalid", "The manifest is not signed with the site's key");
  });
  if (manifest.siteId !== site.id || manifest.origin !== site.origin) {
    throw new Refusal(400, "invalid", `This site is registered for ${site.origin}`);
  }
  if (!Array.isArray(manifest.widgets) || manifest.widgets.length > MAX_WIDGETS) {
    throw new Refusal(400, "invalid", `A site can have up to ${MAX_WIDGETS} widgets`);
  }
  return manifest;
}

async function putManifest(
  env: Env,
  site: Site,
  publicKey: string,
  request: Request,
  body: ArrayBuffer,
): Promise<Response> {
  const text = new TextDecoder().decode(body);
  const manifest = await checkManifest(site, publicKey, text);
  const key = `sites/${site.id}/manifest.json`;
  const current = await env.FILES.get(key);
  const currentText = current ? await current.text() : null;
  const seen = currentText === null ? "none" : await hash(new TextEncoder().encode(currentText).buffer as ArrayBuffer);
  if (request.headers.get("x-wm-expected") !== seen) {
    throw new Refusal(412, "changed", "The live release changed in the meantime");
  }
  const known = new Set<string>();
  if (currentText !== null) {
    const before = JSON.parse(JSON.parse(currentText).payload) as Manifest;
    for (const { entry, style } of before.widgets) known.add(entry.path).add(style?.path ?? "");
  }
  for (const { entry, style } of manifest.widgets) {
    for (const asset of style ? [entry, style] : [entry]) {
      if (known.has(asset.path)) continue;
      if (!ASSET.test(asset.path) || !(await env.FILES.head(`sites/${site.id}/${asset.path}`))) {
        throw new Refusal(400, "invalid", `${asset.path} was not uploaded`);
      }
    }
  }
  await spend(env, site.id, 0);
  const stored = await env.FILES.put(key, text, {
    onlyIf: current ? { etagMatches: current.etag } : new Headers({ "if-none-match": "*" }),
    httpMetadata: {
      contentType: "application/json",
      // Browsers recheck every time. The edge may answer for a minute.
      cacheControl: "public, max-age=0, s-maxage=60",
    },
  });
  if (!stored) throw new Refusal(412, "changed", "The live release changed in the meantime");
  return json({ ok: true });
}

async function putRelease(env: Env, site: Site, path: string, body: ArrayBuffer): Promise<Response> {
  const text = new TextDecoder().decode(body);
  const { release } = await checkManifest(site, site.public_key, text);
  if (path !== `releases/${release}.json`) throw new Refusal(400, "invalid", "Wrong release number");
  await spend(env, site.id, body.byteLength);
  await env.FILES.put(`sites/${site.id}/${path}`, text, {
    httpMetadata: { contentType: "application/json", cacheControl: "no-cache" },
  });
  return json({ ok: true });
}

/** Signed with the old key. The body carries the live release, signed with the new one. */
async function replaceKey(env: Env, site: Site, request: Request, body: ArrayBuffer): Promise<Response> {
  let next: { publicKey?: unknown; manifest?: unknown };
  try {
    next = Object(JSON.parse(new TextDecoder().decode(body)));
  } catch {
    throw new Refusal(400, "invalid", "Expected JSON");
  }
  const { publicKey, manifest } = next;
  if (typeof publicKey !== "string" || !PUBLIC_KEY.test(publicKey)) {
    throw new Refusal(400, "invalid", "publicKey is not valid");
  }
  if (typeof manifest === "string") {
    await putManifest(env, site, publicKey, request, new TextEncoder().encode(manifest).buffer as ArrayBuffer);
  } else if (await env.FILES.head(`sites/${site.id}/manifest.json`)) {
    throw new Refusal(400, "invalid", "The live release must be signed with the new key");
  }
  await env.DB.prepare("UPDATE sites SET public_key = ? WHERE id = ? AND public_key = ?")
    .bind(publicKey, site.id, site.public_key)
    .run();
  return json({ ok: true });
}
