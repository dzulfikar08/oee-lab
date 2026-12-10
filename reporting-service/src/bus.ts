// NATS connection and the JetStream streams this service owns.
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager, RetentionPolicy, StorageType, DiscardPolicy, type StreamConfig } from "@nats-io/jetstream";

export const NATS_URL = process.env.NATS_URL ?? "nats://localhost:4222";

export const STREAMS = {
  // Everything the plant publishes: the edge gateway over JetStream, devices over MQTT (topic
  // oee/v1/... arrives as subject oee.v1....).
  ingest: { name: "OEE_INGEST", subjects: ["oee.v1.>"], retention: RetentionPolicy.Limits,
            storage: StorageType.File, max_age: 7 * 24 * 3600e9, discard: DiscardPolicy.Old },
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
  for (const cfg of Object.values(STREAMS)) {
    try {
      await jsm.streams.info(cfg.name);
      await jsm.streams.update(cfg.name, cfg);
    } catch {
      await jsm.streams.add(cfg);
    }
  }
  return nc;
}
