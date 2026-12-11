// Counts what the plant's ingest worker writes, from its notices after each commit: messages
// received and rows new (the rest were in the database already). Stops after IDLE ms without a
// notice once at least one arrived, or after MAX ms. Run in the reporting service's container:
//   docker compose exec reporting-sg01 bun bench/committed.ts
import { connect } from "@nats-io/transport-node";
import { SERVERS, SITE, SUBJECTS, natsLogin } from "../src/bus";

const IDLE = Number(process.env.IDLE ?? 5000), MAX = Number(process.env.MAX ?? 600_000);
const nc = await connect({ servers: SERVERS, name: `committed-${SITE}`, ...natsLogin() });
let received = 0, fresh = 0, batches = 0, last = 0;
const t0 = Date.now();
const sub = nc.subscribe(SUBJECTS.committed, { callback: (_e, m) => {
  const c = m.json<{ received: number; duplicates: number }>();
  received += c.received; fresh += c.received - c.duplicates; batches++; last = Date.now();
} });
while (Date.now() - t0 < MAX && !(last && Date.now() - last > IDLE)) await Bun.sleep(200);
sub.unsubscribe();
console.log(JSON.stringify({ site: SITE, batches, received, new_rows: fresh, seconds: Math.round((Date.now() - t0) / 1000) }));
await nc.close();
