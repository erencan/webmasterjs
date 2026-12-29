import { AwsClient } from "aws4fetch";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { UserError } from "./errors.ts";
import type { SiteKey } from "./keys.ts";
import type { Contact, ServiceStatus } from "./upload.ts";

/** Where published files go. */
export interface Target {
  read(path: string): Promise<Buffer | null>;
  write(path: string, data: Buffer): Promise<void>;
  /** Replaces a file only if it still holds `expected` (null: must not exist). */
  swap(path: string, expected: Buffer | null, next: Buffer): Promise<boolean>;
  /** For targets that check signatures themselves. */
  /** Only for the free CDN. Null until the site is registered there. */
  service?: {
    status(): Promise<ServiceStatus | null>;
    setContact(contact: Contact | null): Promise<void>;
  };
  replaceKey?(old: SiteKey, publicKey: string, live: Buffer | null, next: Buffer | null): Promise<void>;
}

const STALE_LOCK_MS = 30_000;

export class FolderTarget implements Target {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  async read(path: string) {
    try {
      return await readFile(join(this.dir, path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async write(path: string, data: Buffer) {
    const file = join(this.dir, path);
    await mkdir(dirname(file), { recursive: true });
    // Rename is atomic, so a visitor never receives a half-written file.
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, data);
    await rename(temporary, file);
  }

  async swap(path: string, expected: Buffer | null, next: Buffer) {
    const lock = join(this.dir, `${path}.lock`);
    await mkdir(dirname(lock), { recursive: true });
    const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
    if (age > STALE_LOCK_MS) await rm(lock, { recursive: true, force: true });
    try {
      await mkdir(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    try {
      const current = await this.read(path);
      const unchanged = expected ? current?.equals(expected) === true : current === null;
      if (unchanged) await this.write(path, next);
      return unchanged;
    } finally {
      await rm(lock, { recursive: true, force: true });
    }
  }
}

const TYPES: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json",
};

export interface S3Options {
  endpoint: string;
  bucket: string;
  region: string;
  prefix: string;
  credentials: () => Promise<{ accessKeyId: string; secretAccessKey: string }>;
}

/**
 * Amazon S3, Cloudflare R2 and other services that honor conditional writes
 * (If-Match). Without those, two people publishing at once could undo each other.
 */
export class S3Target implements Target {
  private options: S3Options;
  private client: Promise<AwsClient> | null = null;

  constructor(options: S3Options) {
    this.options = options;
  }

  private async request(path: string, init?: RequestInit): Promise<Response> {
    const { endpoint, bucket, region, prefix, credentials } = this.options;
    this.client ??= credentials().then(
      (keys) => new AwsClient({ ...keys, region, service: "s3", retries: 3 }),
    );
    this.client.catch(() => (this.client = null));
    const key = [prefix.replace(/^\/+|\/+$/g, ""), path].filter(Boolean).join("/");
    const client = await this.client;
    let response: Response;
    try {
      response = await client.fetch(`${endpoint.replace(/\/+$/, "")}/${bucket}/${key}`, {
        ...init,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new UserError(`Could not reach ${endpoint}: ${(error as Error).message}`);
    }
    if (response.ok || [404, 409, 412].includes(response.status)) return response;
    const code = /<Code>([^<]+)</.exec(await response.text())?.[1] ?? "";
    const hint = response.status === 403
      ? " Check the credentials. They need permission to read, write and list this bucket."
      : "";
    throw new UserError(`${bucket} answered ${response.status} ${code} for ${key}.${hint}`);
  }

  private async get(path: string): Promise<{ data: Buffer; etag: string } | null> {
    const response = await this.request(path);
    if (response.status === 404) {
      if (/NoSuchBucket/.test(await response.text())) {
        throw new UserError(`There is no bucket "${this.options.bucket}"`);
      }
      return null;
    }
    return {
      data: Buffer.from(await response.arrayBuffer()),
      etag: response.headers.get("etag") ?? "",
    };
  }

  private put(path: string, data: Buffer, headers: Record<string, string> = {}) {
    // Versioned files and hashed loaders never change. Everything else is rechecked.
    const immutable = /\/v\d+\/|^loader-/.test(path);
    return this.request(path, {
      method: "PUT",
      body: new Uint8Array(data),
      headers: {
        "content-type": TYPES[path.split(".").pop()!] ?? "application/octet-stream",
        "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
        ...headers,
      },
    });
  }

  async read(path: string) {
    return (await this.get(path))?.data ?? null;
  }

  async write(path: string, data: Buffer) {
    const response = await this.put(path, data);
    if (!response.ok) throw new UserError(`Could not store ${path}: HTTP ${response.status}`);
  }

  async swap(path: string, expected: Buffer | null, next: Buffer) {
    const current = await this.get(path);
    if (expected ? !current?.data.equals(expected) : current) return false;
    const condition: Record<string, string> = current ? { "if-match": current.etag } : { "if-none-match": "*" };
    return (await this.put(path, next, condition)).ok;
  }
}
