// NATS connection and the JetStream streams this plant's service owns, on the central NATS.
import { existsSync } from "node:fs";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager, RetentionPolicy, StorageType, DiscardPolicy, type StreamConfig } from "@nats-io/jetstream";

// One address or several, comma-separated: the hub's three servers (nats/nats.conf).
export const NATS_URL = process.env.NATS_URL ?? "nats://localhost:4222";
export const SERVERS = NATS_URL.split(",").map((s) => s.trim()).filter(Boolean);

/** The NATS login and TLS from the environment: NATS_USER and NATS_PASSWORD log in; NATS_CA is
 *  the CA file to trust and makes TLS required (tools/certs.sh). Tools pass their own defaults. */
export function natsLogin(defaults: { user?: string; password?: string; ca?: string } = {}) {
  const user = process.env.NATS_USER ?? defaults.user, pass = process.env.NATS_PASSWORD ?? defaults.password;
  const ca = process.env.NATS_CA ?? defaults.ca;
  return { ...(user && pass ? { user, pass } : {}), ...(ca ? { tls: { caFile: ca } } : {}) };
}

/** For tools on the host: the lab's admin login (from .env) and CA (certs/), where they exist. */
export function labLogin(zone: "hub" | "plant") {
  const ca = new URL("../../certs/clients/trust.pem", import.meta.url).pathname;
  return natsLogin({
    user: "admin",
    password: process.env[zone === "hub" ? "NATS_HUB_ADMIN_PASSWORD" : "NATS_PLANT_ADMIN_PASSWORD"],
    ca: zone === "hub" && existsSync(ca) ? ca : undefined,   // plant clients: no TLS
  });
}

// One reporting service (and one ingest worker, one database) per plant. SITE is the plant's
// site code, the third token of every subject it publishes: oee.v1.{site}.{area}.{line}.{machine}.{kind}.
export const SITE = process.env.SITE ?? "sg01";
if (!/^[a-z0-9-]+$/.test(SITE)) throw new Error(`SITE must be [a-z0-9-]: ${SITE}`);
const S = SITE.toUpperCase().replaceAll("-", "_");

// The plant publishes into its own NATS (a leaf node with JetStream domain = site). Its server
// splits the events in PARTITIONS partitions by machine (nats/leaf.conf), streams PLANT_0..n-1;
// PLANT keeps what the split does not match. Each has a central stream that sources it over the
// leaf connection (OEE_<SITE>_0..n-1, OEE_<SITE>): during a WAN outage the plant keeps storing and
// these catch up afterwards, in order, the partitions in parallel. PARTITIONS must match leaf.conf.
export const PARTITIONS = Number(process.env.PARTITIONS ?? 4);
// Copies of each central stream on the hub's servers: 3 on the three-server hub (a stream goes on
// while two have it), 1 on a single server. Changing it on an existing stream is an update.
export const REPLICAS = Number(process.env.HUB_REPLICAS ?? 1);
const central = (name: string, source: string) => ({
  name, retention: RetentionPolicy.Limits, storage: StorageType.File,
  max_age: 7 * 24 * 3600e9, discard: DiscardPolicy.Old, num_replicas: REPLICAS,
  sources: [{ name: source, external: { api: `$JS.${SITE}.API`, deliver: "" } }],
}) satisfies Partial<StreamConfig>;
export const INGEST_STREAMS = [
  central(`OEE_${S}`, "PLANT"),
  ...Array.from({ length: PARTITIONS }, (_, i) => central(`OEE_${S}_${i}`, `PLANT_${i}`)),
];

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
         storage: StorageType.File, num_replicas: REPLICAS, max_age: 30 * 24 * 3600e9 },
  // Committed lamp states, one subject per machine, last message only: the live board's source.
  live: { name: `OEE_LIVE_${S}`, subjects: [`${SUBJECTS.live}.>`], retention: RetentionPolicy.Limits,
          storage: StorageType.File, num_replicas: REPLICAS, max_msgs_per_subject: 1 },
} satisfies Record<string, Partial<StreamConfig>>;

export const INGEST_DURABLE = "reporting-ingest";

export async function connectBus(name: string): Promise<NatsConnection> {
  const nc = await connect({ servers: SERVERS, name: `${name}-${SITE}`, maxReconnectAttempts: -1, ...natsLogin() });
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
