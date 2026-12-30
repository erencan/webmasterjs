import { copyFile, readFile } from "node:fs/promises";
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
});
for (const file of ["index.html", "style.css"]) {
  await copyFile(`src/studio/${file}`, `dist/studio/${file}`);
}
