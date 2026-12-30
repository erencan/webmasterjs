// Runs before "npm publish": a script tag must never point at a missing file.
import { readFileSync } from "node:fs";
import { MANAGED_CDN } from "../src/managed.ts";
import { loaderName } from "../src/publish.ts";

const stop = (why: string) => {
  console.error(`Not ready for npm: ${why}`);
  process.exit(1);
};
if (/not on npm yet/i.test(readFileSync("README.md", "utf8"))) stop("the README still says it is not on npm yet.");
const loader = readFileSync("dist/loader.js");
const url = new URL(loaderName(loader), MANAGED_CDN);
const response = await fetch(url).catch(() => null);
if (!response?.ok || !Buffer.from(await response.arrayBuffer()).equals(loader)) {
  stop(`${url} does not serve this version's loader. Run "npm run deploy" first.`);
}
