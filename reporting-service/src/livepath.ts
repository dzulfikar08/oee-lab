// The live path: each plant's events, straight from its central streams on the hub to the floor
// screen, beside the ingest rather than behind it. An ordered consumer per stream (no durable, no
// acknowledgements, from new messages on) reads what the ingest reads, parses it with the same
// contract and turns it into the same rows (writer.ts), and the LiveHub shows what is newer than
// what it shows already. The ingest's durable consumer, its commit and its acks are unchanged:
// they are the archive. A slow or stopped database lets history fall behind; this keeps going.
// Not shown here: messages the contract refuses (the ingest dead-letters them) and shift counts
// (they are sums, so they wait for the database to say which are new; see live.ts).
import { jetstream, DeliverPolicy } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import type { Sql } from "./db";
import { parseMessage } from "./contract";
import { loadLookups, resolve, stateRow, powerRow, reasonRow, type Lookups } from "./writer";
import { INGEST_STREAMS } from "./bus";
import type { LiveHub } from "./live";
import { stats } from "./stats";

export async function followLive(nc: NatsConnection, sql: Sql, hub: LiveHub) {
  const js = jetstream(nc);
  let l: Lookups = await loadLookups(sql);
  const maps = () => ({ machines: new Map([...l.machine].map(([c, id]) => [id, c])), feeders: new Map([...l.feeder].map(([c, id]) => [id, c])) });
  let m = maps();
  // Master data that grew since the start: reloaded in the background, at most every 30 s, so a
  // slow database never holds up the screen. Until then such a message waits for the next change.
  let reloading = false,
    lastReload = 0;
  const reload = () => {
    if (reloading || Date.now() - lastReload < 30_000) return;
    reloading = true;
    lastReload = Date.now();
    loadLookups(sql)
      .then((x) => {
        l = x;
        m = maps();
      })
      .catch(() => {})
      .finally(() => {
        reloading = false;
      });
  };

  for (const { name } of INGEST_STREAMS) {
    const c = await js.consumers.get(name, { deliver_policy: DeliverPolicy.New });
    const msgs = await c.consume();
    // Errors as in LiveHub.follow: a failing message is logged and skipped (before, the unhandled
    // rejection exited Bun); a failing consumer exits with a message so the container restarts.
    (async () => {
      for await (const msg of msgs)
        try {
          const p = parseMessage(msg.subject, msg.data);
          if (!p.ok || p.kind === "count") continue;
          if (resolve(l, p.kind, p.msg)) {
            reload();
            continue;
          }
          if (p.kind === "state") {
            const d = Date.now() - Date.parse(p.msg.ts);
            if (d < 60_000) stats.edgeToLiveMs.push(d);
            hub.showStates(nc, [stateRow(l, p.msg)], m.machines);
          } else if (p.kind === "power") hub.showPower(nc, [powerRow(l, p.msg)], m.feeders);
          else hub.showReasons(nc, [reasonRow(l, p.msg)], m.machines);
        } catch (e) {
          console.error(`live path: message on ${msg.subject} skipped:`, (e as Error).message);
        }
    })().catch((e) => {
      console.error(`live path: consumer on ${name} failed:`, e);
      process.exit(1);
    });
  }
}
