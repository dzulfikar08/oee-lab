// NATS connection and the JetStream streams this service owns.
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager, RetentionPolicy, StorageType, DiscardPolicy, type StreamConfig } from "@nats-io/jetstream";

export const NATS_URL = process.env.NATS_URL ?? "nats://localhost:4222";

// Everything the plant publishes: the edge gateway over JetStream, devices over MQTT (topic
// oee/v1/... arrives as subject oee.v1....). The server maps oee.v1.{site}.{area}.{line}.{machine}.{kind}
// to one of PARTITIONS partitions by machine (nats/nats.conf: oee.2.v1....), and each partition is
// its own stream, so the server stores and delivers them in parallel. OEE_INGEST keeps whatever
// the mapping does not match (malformed subjects, to be dead-lettered) and the history from
// before the split. PARTITIONS must match nats.conf.
export const PARTITIONS = Number(process.env.PARTITIONS ?? 4);
const ingestCfg = { retention: RetentionPolicy.Limits, storage: StorageType.File, max_age: 7 * 24 * 3600e9, discard: DiscardPolicy.Old };
export const INGEST_STREAMS = [
  { name: "OEE_INGEST", subjects: ["oee.v1.>"], ...ingestCfg },
  ...Array.from({ length: PARTITIONS }, (_, i) => ({ name: `OEE_INGEST_${i}`, subjects: [`oee.${i}.v1.>`], ...ingestCfg })),
] satisfies Partial<StreamConfig>[];

export const STREAMS = {
  // Messages the ingest could not accept, with the reason in headers. Kept 30 days.
  dlq: { name: "OEE_DLQ", subjects: ["oee.dlq.>"], retention: RetentionPolicy.Limits,
         storage: StorageType.File, max_age: 30 * 24 * 3600e9 },
  // Committed lamp states, one subject per machine, last message only: the live board's source.
  live: { name: "OEE_LIVE", subjects: ["oee.live.v1.>"], retention: RetentionPolicy.Limits,
          storage: StorageType.File, max_msgs_per_subject: 1 },
} satisfies Record<string, Partial<StreamConfig>>;

export const INGEST_DURABLE = "reporting-ingest";

export async function connectBus(name: string): Promise<NatsConnection> {
  const nc = await connect({ servers: NATS_URL, name, maxReconnectAttempts: -1 });
  const jsm = await jetstreamManager(nc);
  for (const cfg of [...INGEST_STREAMS, ...Object.values(STREAMS)]) {
    try {
      await jsm.streams.info(cfg.name);
      await jsm.streams.update(cfg.name, cfg);
    } catch {
      await jsm.streams.add(cfg);
    }
  }
  return nc;
}
