// Serves the built dashboard and forwards /api (including the event stream) to the reporting service.
const API_URL = process.env.API_URL ?? "http://localhost:8787";
const DIST = new URL("./dist/", import.meta.url).pathname;
const port = Number(process.env.PORT ?? 8080);

Bun.serve({
  port,
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      return fetch(API_URL + url.pathname + url.search, {
        method: req.method, headers: req.headers, body: req.body, signal: req.signal,
      });
    }
    const file = Bun.file(DIST + (url.pathname === "/" ? "index.html" : url.pathname.slice(1)));
    if (await file.exists()) return new Response(file);
    return new Response(Bun.file(DIST + "index.html"));
  },
});
console.log(`dashboard on :${port}, API at ${API_URL}`);
