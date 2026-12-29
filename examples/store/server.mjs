// Serves the demo shop and, on a second origin, the published files.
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

function serve(root, port, { cdn }) {
  return new Promise((ready, fail) => {
    const server = createServer(async (request, response) => {
      const path = normalize(new URL(request.url, "http://localhost").pathname);
      const headers = {};
      if (cdn) {
        headers["access-control-allow-origin"] = "*";
        headers["cache-control"] = /\/v\d+\//.test(path)
          ? "public, max-age=31536000, immutable"
          : "no-cache";
      }
      let file = join(root, path);
      if (!extname(path) && !cdn) file = join(root, "index.html");
      try {
        const body = await readFile(file);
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

export async function startStore(cdnDir = here("cdn")) {
  const servers = [
    await serve(here("site"), 4173, { cdn: false }),
    await serve(cdnDir, 4174, { cdn: true }),
  ];
  return () => servers.forEach((server) => (server.closeAllConnections(), server.close()));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await startStore();
  console.log("Shop: http://localhost:4173");
}
