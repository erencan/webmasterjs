// Creates or updates the free CDN in the Cloudflare account that wrangler is
// signed in to. Safe to run again: it skips what already exists.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loaderName } from "../src/publish.ts";

const BUCKET = "webmasterjs-cdn";
const DATABASE = "webmasterjs";
const CDN = "cdn.webmasterjs.com";

const zone = process.argv[2];
if (!zone || !/^[0-9a-f]{32}$/.test(zone)) {
  console.error("Usage: npm run deploy -- <zone id>\nThe zone id is on the overview page of webmasterjs.com in the Cloudflare dashboard.");
  process.exit(1);
}

const cwd = fileURLToPath(new URL(".", import.meta.url));
const wrangler = (args: string[], quiet = false): string => {
  if (!quiet) console.log(`\n> wrangler ${args.join(" ")}`);
  return execFileSync("npx", ["wrangler", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["inherit", quiet ? "pipe" : "inherit", "inherit"],
  }) ?? "";
};

const buckets = wrangler(["r2", "bucket", "list"], true);
if (!new RegExp(`name:\\s+${BUCKET}\\s*$`, "m").test(buckets)) wrangler(["r2", "bucket", "create", BUCKET]);
wrangler(["r2", "bucket", "cors", "set", BUCKET, "--file", "cors.json", "--force"]);

type Database = { name: string; uuid: string };
const find = () =>
  (JSON.parse(wrangler(["d1", "list", "--json"], true)) as Database[]).find((d) => d.name === DATABASE);
if (!find()) wrangler(["d1", "create", DATABASE]);
const config = fileURLToPath(new URL("wrangler.jsonc", import.meta.url));
const text = readFileSync(config, "utf8");
writeFileSync(config, text.replace(/"database_id": "[^"]*"/, `"database_id": "${find()!.uuid}"`));
wrangler(["d1", "migrations", "apply", DATABASE, "--remote"]);

// Old loaders stay: tags on people's sites point at them.
const file = fileURLToPath(new URL("../dist/loader.js", import.meta.url));
wrangler([
  "r2", "object", "put", `${BUCKET}/${loaderName(readFileSync(file))}`, "--remote", "--file", file,
  "--content-type", "text/javascript; charset=utf-8",
  "--cache-control", "public, max-age=31536000, immutable",
]);

const domains = wrangler(["r2", "bucket", "domain", "list", BUCKET], true);
if (!domains.includes(CDN)) {
  wrangler(["r2", "bucket", "domain", "add", BUCKET, "--domain", CDN, "--zone-id", zone, "--min-tls", "1.2", "--force"]);
}
wrangler(["deploy"]);
console.log("\nDone. DNS and certificates for new addresses can take a few minutes.");
