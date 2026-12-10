// NATS connection and the JetStream streams this plant's service owns, on the central NATS.
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager, RetentionPolicy, StorageType, DiscardPolicy, type StreamConfig } from "@nats-io/jetstream";

export const NATS_URL = process.env.NATS_URL ?? "nats://localhost:4222";

// One reporting service (and one ingest worker, one database) per plant. SITE is the plant's
// site code, the third token of every subject it publishes: oee.v1.{site}.{area}.{line}.{machine}.{kind}.
export const SITE = process.env.SITE ?? "sg01";
if (!/^[a-z0-9-]+$/.test(SITE)) throw new Error(`SITE must be [a-z0-9-]: ${SITE}`);
const S = SITE.toUpperCase().replaceAll("-", "_");

// The plant publishes into its own NATS (a leaf node with JetStream domain = site), stream
// PLANT. The central stream OEE_<SITE> sources it over the leaf connection: during a WAN
// outage the plant keeps storing and this stream catches up afterwards, in order.
export const INGEST_STREAM = {
  name: `OEE_${S}`, retention: RetentionPolicy.Limits, storage: StorageType.File,
  max_age: 7 * 24 * 3600e9, discard: DiscardPolicy.Old,
  sources: [{ name: "PLANT", external: { api: `$JS.${SITE}.API`, deliver: "" } }],
} satisfies Partial<StreamConfig>;

// Subjects of this plant on the central NATS.
export const SUBJECTS = {
  committed: `oee.internal.${SITE}.committed`,   // the ingest worker's notices after each commit
  live: `oee.live.v1.${SITE}`,                   // prefix of the live board's subjects
  dlq: `oee.dlq.${SITE}`,                        // prefix of dead letters: oee.dlq.<site>.<reason>
};

export const STREAMS = {
  // Messages the ingest could not accept, with the reason in headers. Kept 30 days. One stream
  // for all plants; the site is in the subject.
  dlq: { name: "OEE_DLQ", subjects: ["oee.dlq.>"], retention: RetentionPolicy.Limits,
         storage: StorageType.File, max_age: 30 * 24 * 3600e9 },
  // Committed lamp states, one subject per machine, last message only: the live board's source.
  live: { name: `OEE_LIVE_${S}`, subjects: [`${SUBJECTS.live}.>`], retention: RetentionPolicy.Limits,
          storage: StorageType.File, max_msgs_per_subject: 1 },
} satisfies Record<string, Partial<StreamConfig>>;

export const INGEST_DURABLE = "reporting-ingest";

export async function connectBus(name: string): Promise<NatsConnection> {
  const nc = await connect({ servers: NATS_URL, name: `${name}-${SITE}`, maxReconnectAttempts: -1 });
  const jsm = await jetstreamManager(nc);
  for (const cfg of [INGEST_STREAM, ...Object.values(STREAMS)]) {
    try {
      await jsm.streams.info(cfg.name);
      await jsm.streams.update(cfg.name, cfg);
    } catch {
      await jsm.streams.add(cfg);
    }
  }
  return nc;
}
