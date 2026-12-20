import { render } from "solid-js/web";
import { createSignal, lazy, Match, onCleanup, Show, Switch } from "solid-js";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-sans-condensed/400.css";
import "@fontsource/ibm-plex-sans-condensed/500.css";
import "./styles.css";
import { connectLive, latency, status } from "./live";
import Floor from "./views/Floor";
import { time } from "./lib";
import { PlantPicker } from "./ui/PlantPicker";

const Oee = lazy(() => import("./views/Oee"));
const Losses = lazy(() => import("./views/Losses"));
const Definitions = lazy(() => import("./views/Definitions"));
const LayoutEditor = lazy(() => import("./views/LayoutEditor"));
const CountBoard = lazy(() => import("./views/CountBoard"));

const qc = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1, staleTime: 30_000 } },
});
connectLive(qc);

const ROUTES = [
  { path: "floor", label: "Floor" },
  { path: "counts", label: "Counts" },
  { path: "oee", label: "OEE" },
  { path: "losses", label: "Losses" },
  { path: "definitions", label: "Definitions" },
  { path: "layout", label: "Layout" },
] as const;
type Route = (typeof ROUTES)[number]["path"];
const routeOf = (): Route => ROUTES.find((r) => location.hash.startsWith(`#/${r.path}`))?.path ?? "floor";

function App() {
  const [route, setRoute] = createSignal<Route>(routeOf());
  const onHash = () => setRoute(routeOf());
  window.addEventListener("hashchange", onHash);
  onCleanup(() => window.removeEventListener("hashchange", onHash));
  const [clock, setClock] = createSignal(Date.now());
  const t = setInterval(() => setClock(Date.now()), 1000);
  onCleanup(() => clearInterval(t));

  return (
    <QueryClientProvider client={qc}>
      <header class="top">
        <div class="brand">
          <span class="brand-name">OEE lab</span>
          <PlantPicker />
        </div>
        <nav aria-label="Views">
          {ROUTES.map((r) => (
            <a href={`#/${r.path}`} aria-current={route() === r.path ? "page" : undefined}>
              {r.label}
            </a>
          ))}
        </nav>
        <div class="conn" role="status" aria-live="polite">
          <span class={`conn-dot conn-${status()}`} aria-hidden="true" />
          <span>
            {status() === "live" ? "Live" : status() === "connecting" ? "Connecting" : "Disconnected"}
            <Show when={status() === "live" && latency() && latency()!.n >= 20 ? latency() : null}>{(l) => <>, machine to screen {l().p50} ms median</>}</Show>
          </span>
          <span class="clock">{time(clock())}</span>
        </div>
      </header>
      <main>
        <Switch>
          <Match when={route() === "floor"}>
            <Floor />
          </Match>
          <Match when={route() === "counts"}>
            <CountBoard />
          </Match>
          <Match when={route() === "oee"}>
            <Oee />
          </Match>
          <Match when={route() === "losses"}>
            <Losses />
          </Match>
          <Match when={route() === "definitions"}>
            <Definitions />
          </Match>
          <Match when={route() === "layout"}>
            <LayoutEditor />
          </Match>
        </Switch>
      </main>
    </QueryClientProvider>
  );
}

export const start = () => render(() => <App />, document.getElementById("root")!);
