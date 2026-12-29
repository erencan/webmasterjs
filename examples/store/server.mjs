// Serves the demo shop and, on a second origin, the published files.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
};

function serve(root, port, { cdn, tag = "" }) {
  return new Promise((ready, fail) => {
    const server = createServer(async (request, response) => {
      const path = normalize(new URL(request.url, "http://localhost").pathname);
      const headers = {};
      if (cdn) {
        headers["access-control-allow-origin"] = "*";
        headers["cache-control"] = /\/v\d+\/|^\/loader-/.test(path)
          ? "public, max-age=31536000, immutable"
          : "no-cache";
      }
      let file = join(root, path);
      if (!extname(path) && !cdn) file = join(root, "index.html");
      try {
        let body = await readFile(file);
        if (file.endsWith(".html")) body = body.toString().replace("<!-- webmaster.js -->", tag);
        response.writeHead(200, { ...headers, "content-type": TYPES[extname(file)] ?? "text/plain" });
        response.end(body);
      } catch {
        response.writeHead(404, headers).end("Not found");
      }
    });
    server.on("error", fail);
    server.listen(port, "127.0.0.1", () => ready(server));
  });
}

export async function startStore(cdnDir, tag) {
  const servers = [
    await serve(here("site"), 4173, { cdn: false, tag }),
    await serve(cdnDir, 4174, { cdn: true }),
  ];
  return () => servers.forEach((server) => (server.closeAllConnections(), server.close()));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const project = here("webmaster");
  const cli = (...args) =>
    execFileSync(process.execPath, [here("../../dist/cli.js"), ...args, "--dir", project], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }).trim();
  if (!existsSync(join(project, "webmaster.json"))) {
    cli("init", "--origin", "http://localhost:4173", "--out", "../cdn", "--public-url", "http://localhost:4174/");
  }
  await startStore(here("cdn"), cli("loader"));
  console.log("Shop: http://localhost:4173");
}
