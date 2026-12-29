// The contract between the publisher and the loader. It is bundled into both,
// so use only what browsers and Node share.

export const SCHEMA_VERSION = 1;

export interface Asset {
  /** Relative to the site folder, e.g. "widgets/shipping-bar/v3/index.js". */
  path: string;
  integrity: string;
}

export interface ManifestWidget {
  id: string;
  version: number;
  enabled: boolean;
  paths: string[];
  config: Record<string, unknown>;
  entry: Asset;
  style?: Asset;
}

export interface Manifest {
  schemaVersion: typeof SCHEMA_VERSION;
  siteId: string;
  origin: string;
  release: number;
  /** Milliseconds since 1970. Always grows, so a loader can refuse older ones. */
  publishedAt: number;
  /** Site-wide paths where no widget ever runs (checkout, login, admin...). */
  exclude: string[];
  widgets: ManifestWidget[];
}

export const FORMAT = "webmasterjs/1";
// P-256 rather than Ed25519: every browser with Web Crypto can verify it.
export const CURVE = { name: "ECDSA", namedCurve: "P-256" };
export const ALGORITHM = { name: "ECDSA", hash: "SHA-256" };

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

export async function verifyText(text: string, signature: string, publicKey: string): Promise<boolean> {
  // Browsers only offer Web Crypto on https and localhost.
  const subtle = typeof crypto === "undefined" ? undefined : crypto.subtle;
  if (!subtle) throw new Error("Signatures can only be checked on https pages");
  const key = await subtle.importKey("raw", bytes(publicKey), CURVE, false, ["verify"]);
  return subtle.verify(ALGORITHM, key, bytes(signature), new TextEncoder().encode(text));
}

/** Opens a signed manifest. Throws unless `publicKey` signed exactly this text. */
export async function openManifest(text: string, publicKey: string): Promise<Manifest> {
  const { format, payload, signature } = JSON.parse(text);
  if (format !== FORMAT || typeof payload !== "string" || typeof signature !== "string") {
    throw new Error("Not a signed manifest");
  }
  if (!(await verifyText(payload, signature, publicKey))) {
    throw new Error("The manifest signature is not valid");
  }
  const manifest = JSON.parse(payload) as Manifest;
  if (manifest.schemaVersion !== SCHEMA_VERSION) throw new Error("Unsupported manifest version");
  return manifest;
}

/** Where a site's files are served from. Always ends with a slash. */
export const siteBase = (publicUrl: string, siteId: string) =>
  `${publicUrl.replace(/\/*$/, "/")}sites/${siteId}/`;

/** "*" matches any run of characters, slashes included. */
export function matchesPath(patterns: string[], pathname: string): boolean {
  return patterns.some((pattern) => {
    const source = pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    return new RegExp(`^${source}$`).test(pathname);
  });
}
