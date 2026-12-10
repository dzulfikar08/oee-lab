// Queues N CFX messages in RabbitMQ, as the SMT machines would during an outage of the adapter
// or of NATS: WorkCompleted with no units, from all CFX machines, timestamped in the last
// minute. The full path (adapter, JetStream, ingest), no change to any report.
// Used by tools/cfx-replay.sh.   bun tools/cfx-fill.ts 200000
import rhea from "rhea";
import { loadRegister } from "../src/model";

const N = Number(process.argv[2] ?? 200_000);
const u = new URL(process.env.CFX_URL ?? "amqp://oee:oee@localhost:5672");
const handles = (await loadRegister()).machines.flatMap((m) => (m.cfx ? [m.cfx] : []));
const base = Date.now() - 60_000;

const conn = rhea.create_container({ id: "cfx-fill" }).connect({ host: u.hostname, port: Number(u.port || 5672),
  username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) });
const sender = conn.open_sender({ target: {} });
let accepted = 0, sent = 0;
const t0 = performance.now();
await new Promise<void>((done) => {
  const pump = () => {
    while (sent < N && sender.sendable()) {
      const handle = handles[sent % handles.length];
      const ts = base + Math.floor(sent / handles.length);   // one ms apart per machine: unique sequence numbers
      const name = "CFX.Production.WorkCompleted";
      const env = { MessageName: name, Version: "2.0", TimeStamp: new Date(ts).toISOString().replace("Z", "+00:00"),
                    UniqueID: crypto.randomUUID(), Source: handle, Target: null, RequestID: null,
                    MessageBody: { $type: `${name}, CFX`, TransactionID: crypto.randomUUID(), Result: "Completed", UnitCount: 0, Units: [] } };
      sender.send({ to: `/exchanges/cfx/${handle}.${name}`, subject: `${handle}.${name}`, durable: true,
                    content_type: 'application/json; charset="utf-8"', body: rhea.message.data_section(Buffer.from(JSON.stringify(env))) });
      sent++;
    }
  };
  sender.on("sendable", pump);
  sender.on("accepted", () => { if (++accepted === N) done(); });
  sender.on("rejected", (c: any) => { console.error("rejected:", c.delivery.remote_state?.error); process.exit(1); });
  pump();
});
console.log(`queued ${N} CFX messages from ${handles.length} machines in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
conn.close();
