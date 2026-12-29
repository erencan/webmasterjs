// The contract between the publisher and the loader. Keep this file free of
// Node and DOM APIs: it is bundled into both.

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
  /** Site-wide paths where no widget ever runs (checkout, login, admin...). */
  exclude: string[];
  widgets: ManifestWidget[];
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
