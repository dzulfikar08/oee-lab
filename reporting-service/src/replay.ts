// Hands the ingest worker again every message the hub received since a moment, so they are written
// again. For a database failover (tools/db-failover.sh): the standby may not have received the last
// commits before the primary was lost, and the hub still has those messages. The ingest's writes are
// idempotent (on conflict do nothing): what the database has already costs a lookup, not a row.
//   bun src/replay.ts <ISO time>
// The ingest worker must be stopped: this recreates its durable consumer on each of the plant's
// central streams, to start at the first message stored at or after that time.
import { connect } from "@nats-io/transport-node";
import { jetstream, jetstreamManager, AckPolicy, DeliverPolicy } from "@nats-io/jetstream";
import { INGEST_STREAMS, SERVERS, SITE, natsLogin } from "./bus";

const since = new Date(process.argv[2] ?? "");
if (isNaN(since.getTime())) {
  console.error("usage: bun src/replay.ts <ISO time>");
  process.exit(2);
}
const DURABLE = "ingest-worker"; // ingest-worker/src/main.rs

const nc = await connect({ servers: SERVERS, name: `replay-${SITE}`, ...natsLogin() });
const js = jetstream(nc),
  jsm = await jetstreamManager(nc);
let total = 0;
for (const { name } of INGEST_STREAMS) {
  const info = await jsm.streams.info(name);
  // the first message at or after `since`: an ordered consumer that starts there, one message
  const oc = await js.consumers.get(name, { opt_start_time: since.toISOString() });
  const first = await oc.next({ expires: 2000 });
  const start = first?.seq ?? info.state.last_seq + 1;
  await oc.delete().catch(() => {});
  const old = await jsm.consumers.info(name, DURABLE).catch(() => null);
  const floor = old?.ack_floor.stream_seq ?? 0;
  await jsm.consumers.delete(name, DURABLE).catch(() => {});
  await jsm.consumers.add(name, {
    durable_name: DURABLE,
    ack_policy: AckPolicy.All,
    ack_wait: 10e9,
    max_deliver: -1,
    max_ack_pending: old?.config.max_ack_pending ?? 20_000,
    deliver_policy: DeliverPolicy.StartSequence,
    opt_start_seq: start,
  });
  const n = Math.max(0, floor - start + 1);
  total += n;
  console.log(`${name}: from sequence ${start} (acknowledged up to ${floor}): ${n} messages again`);
}
console.log(`replay ${SITE} since ${since.toISOString()}: ${total} messages to write again`);
await nc.close();
