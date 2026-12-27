import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { port: { type: "string", default: "5173" } },
  strict: false,
});

const files = {
  "/": ["index.html", "text/html"],
  "/style.css": ["style.css", "text/css"],
  "/app.js": ["app.js", "text/javascript"],
};

createServer(async (request, response) => {
  if (request.url === "/api/settings") {
    response.writeHead(204).end();

    return;
  }

  const file = files[request.url];

  if (!file) {
    response.writeHead(404).end();

    return;
  }

  const [name, type] = file;
  response.setHeader("content-type", type);
  response.end(await readFile(new URL(name, import.meta.url)));
}).listen(Number(values.port), "127.0.0.1");
