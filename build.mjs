import { copyFile, readFile, writeFile } from "node:fs/promises";
import { build } from "esbuild";

const { version } = JSON.parse(await readFile("package.json", "utf8"));

await build({
  entryPoints: ["src/loader/loader.ts"],
  outfile: "dist/loader.js",
  bundle: true,
  minify: true,
  format: "iife",
  target: "es2020",
});
await build({
  entryPoints: ["src/cli.ts"],
  outfile: "dist/cli.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "external",
  define: { VERSION: JSON.stringify(version) },
  banner: { js: "#!/usr/bin/env node" },
});
await build({
  entryPoints: ["src/studio/app.ts"],
  outfile: "dist/studio/app.js",
  bundle: true,
  format: "esm",
  target: "es2022",
  loader: { ".woff2": "binary" },
});
for (const file of ["index.html", "style.css"]) {
  await copyFile(`src/studio/${file}`, `dist/studio/${file}`);
}
// The fonts are inside app.js, and their license has to travel with them.
const licenses = ["@fontsource/host-grotesk", "@fontsource-variable/inter"].map((name) =>
  readFile(`node_modules/${name}/LICENSE`, "utf8"));
await writeFile("dist/studio/FONT-LICENSES.txt", (await Promise.all(licenses)).join("\n\n"));
