// Serves the built dashboard and forwards /api/<site>/... (including the event stream) to that
// plant's reporting service. PLANTS lists them: "sg01=http://reporting-sg01:8787,mx01=http://...".
// /<site>/ is a plant's app, / the overview of all plants.
const PLANTS = new Map(
  (process.env.PLANTS ?? "sg01=http://localhost:8787")
    .split(",")
    .filter(Boolean)
    .map((p) => p.trim().split("=") as [string, string]),
);
const DIST = new URL("./dist/", import.meta.url).pathname;
const port = Number(process.env.PORT ?? 8080);

const server = Bun.serve({
  port,
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/plants") return Response.json([...PLANTS.keys()].map((site) => ({ site })));
    const m = /^\/api\/([a-z0-9-]+)(\/.*)$/.exec(url.pathname);
    if (m) {
      const base = PLANTS.get(m[1]);
      if (!base) return Response.json({ error: `unknown plant ${m[1]}` }, { status: 404 });
      return fetch(base + "/api" + m[2] + url.search, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: req.signal,
      });
    }
    // /<site>/assets/x.js and /assets/x.js are the same file; anything else is the app.
    const path = url.pathname.replace(/^\/[a-z0-9-]+(?=\/assets\/)/, "");
    const file = Bun.file(DIST + (path === "/" ? "index.html" : path.slice(1)));
    if (path !== "/" && (await file.exists())) return new Response(file);
    return new Response(Bun.file(DIST + "index.html"));
  },
});
console.log(`dashboard on :${port}, plants: ${[...PLANTS].map(([s, u]) => `${s} at ${u}`).join(", ")}`);
// As PID 1 in its container, a SIGTERM without a handler is ignored and Docker waits 10 s before
// killing: the dashboard was down that long on every upgrade.
for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    server.stop(true);
    process.exit(0);
  });
