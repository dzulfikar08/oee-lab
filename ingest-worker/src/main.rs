// Ingest worker: the reporting service's ingest, on a multi-threaded runtime.
// Durable JetStream consumer -> contract check -> TimescaleDB -> ack -> "committed" notice.
// At-least-once: a message is acknowledged only after its batch committed; a redelivery is a
// no-op in the database. Acknowledgements are cumulative (AckPolicy::All), one per batch, and
// only over messages this process finished itself (acks.rs). Messages go to a writer lane by machine (or feeder), so one machine's
// events are written in order; each lane has its own connection and runs on any core.
// One worker per plant (SITE): it reads the plant's central stream OEE_<SITE> and writes the
// plant's database. The reporting service keeps the live board: it follows oee.internal.<site>.committed.
mod acks;
mod contract;
mod sink;
mod writer;

use anyhow::{Context, Result};
use async_nats::jetstream::{
    self,
    consumer::{AckPolicy, DeliverPolicy, pull},
};
use futures::StreamExt;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{RwLock, mpsc};
use tokio::time::{Instant, timeout_at};
use tracing::{error, info, warn};

// Messages per database transaction (BATCH). Bigger batches spread each commit's fixed cost.
static MAX_BATCH: std::sync::LazyLock<usize> = std::sync::LazyLock::new(|| env("BATCH", "10000").parse().unwrap_or(10_000));
const LINGER: Duration = Duration::from_millis(5);
// The plant's site code (oee.v1.{site}....) and its central streams, which source the plant's
// own streams over the leaf connection (reporting-service/src/bus.ts creates them).
pub static SITE: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| env("SITE", "sg01"));
// PARTITIONS partitions by machine (nats/leaf.conf) plus OEE_<SITE> for what the split does not match.
pub fn streams() -> Vec<String> {
    let s = format!("OEE_{}", SITE.to_uppercase().replace('-', "_"));
    let n: usize = env("PARTITIONS", "4").parse().unwrap_or(4);
    std::iter::once(s.clone()).chain((0..n).map(|i| format!("{s}_{i}"))).collect()
}
pub fn committed() -> String {
    format!("oee.internal.{}.committed", *SITE)
}
const DURABLE: &str = "ingest-worker";
// Short: after a restart, messages the old process held come back after this, and the
// cumulative ack waits for them (acks.rs).
pub const ACK_WAIT: Duration = Duration::from_secs(10);
const TS_DURABLE: &str = "reporting-ingest"; // the reporting service's own ingest

/// NATS_URL lists one server or several, comma-separated: the hub's three (nats/nats.conf).
fn hub_servers(url: &str) -> Result<Vec<async_nats::ServerAddr>> {
    url.split(',')
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .map(|u| u.parse().map_err(|e| anyhow::anyhow!("NATS_URL {u}: {e}")))
        .collect()
}

fn env(k: &str, d: &str) -> String {
    std::env::var(k).unwrap_or_else(|_| d.to_string())
}

// Same lane choice as the TypeScript ingest: hash of the machine (or feeder) token, the
// second-to-last one (oee.v1.{site}.{area}.{line}.{machine}.{kind}).
fn lane_of(subject: &str, n: usize) -> usize {
    let key = subject.rsplit('.').nth(1).unwrap_or(subject);
    let h = key.bytes().fold(0i32, |h, b| h.wrapping_mul(31).wrapping_add(b as i32));
    (h as u32 as usize) % n
}

/// The ack tracker for a durable, from where the server says it stands.
pub async fn start_acks(stream: &jetstream::stream::Stream, durable: &str) -> Result<acks::Acks> {
    let i = stream.consumer_info(durable).await?;
    let start = match i.config.deliver_policy {
        DeliverPolicy::ByStartSequence { start_sequence } => start_sequence.saturating_sub(1),
        _ => 0,
    };
    let first = stream.get_info().await?.state.first_sequence;
    Ok(acks::Acks::new(i.ack_floor.stream_sequence.max(start), first))
}

/// A gap (a message held by an earlier process, or gone from the stream) holds the ack floor.
/// Every 2 s while that is so: learn where the stream now starts, and ack what that frees.
async fn unstick(s: Arc<Shared>, streams: Vec<jetstream::stream::Stream>) {
    loop {
        tokio::time::sleep(Duration::from_secs(2)).await;
        for (p, stream) in streams.iter().enumerate() {
            if !s.acks[p].lock().unwrap().waiting() {
                continue;
            }
            let Ok(info) = stream.get_info().await else { continue };
            let reply = {
                let mut a = s.acks[p].lock().unwrap();
                a.set_first(info.state.first_sequence);
                a.advance()
            };
            if let Some(r) = reply {
                let _ = s.nats.publish(r, "".into()).await;
            }
        }
    }
}

pub fn seq_of(m: &jetstream::Message) -> u64 {
    m.info().map(|i| i.stream_sequence).unwrap_or(0)
}

struct Shared {
    acks: Vec<Mutex<acks::Acks>>, // one per stream (partition)
    js: jetstream::Context,
    nats: async_nats::Client,
    contract: Arc<contract::Contract>,
    lookups: RwLock<writer::Lookups>,
    db_url: String,
}

pub async fn connect_db(url: &str) -> Result<tokio_postgres::Client> {
    let (client, conn) = tokio_postgres::connect(url, tokio_postgres::NoTls).await?;
    tokio::spawn(async move {
        if let Err(e) = conn.await {
            error!("database connection: {e}")
        }
    });
    client.batch_execute("set timezone = 'UTC'; set application_name = 'oee-ingest-worker'").await?;
    Ok(client)
}

async fn dead_letter(s: &Shared, m: &jetstream::Message, reason: &str, detail: &str) -> Result<()> {
    let mut h = async_nats::HeaderMap::new();
    h.insert("Oee-Error", reason);
    h.insert("Oee-Error-Detail", detail.chars().take(500).collect::<String>().as_str());
    h.insert("Oee-Original-Subject", m.subject.as_str());
    s.js.publish_with_headers(format!("oee.dlq.{}.{reason}", *SITE), h, m.payload.clone()).await?.await?;
    Ok(())
}

async fn flush(s: &Shared, db: &mut tokio_postgres::Client, batch: Vec<(usize, jetstream::Message)>) -> Result<()> {
    let done: Vec<_> = batch.iter().map(|(p, m)| (*p, seq_of(m), m.reply.clone())).collect();
    let now = chrono::Utc::now().timestamp_millis();
    let mut keep = Vec::with_capacity(batch.len());
    let mut msgs = Vec::with_capacity(batch.len());
    let mut dead: std::collections::HashMap<&str, u32> = Default::default();
    for (_, m) in batch {
        let parsed = s.contract.parse(&m.subject, &m.payload, now);
        let msg = match parsed {
            Ok(x) => x,
            Err((reason, detail)) => {
                dead_letter(s, &m, reason, &detail).await?;
                *dead.entry(reason).or_default() += 1;
                continue;
            }
        };
        let mut err = s.lookups.read().await.resolve(&msg);
        if err.is_some() {
            // master data may have grown since start: reload once
            let l = writer::load_lookups(db).await?;
            *s.lookups.write().await = l;
            err = s.lookups.read().await.resolve(&msg);
        }
        if let Some(e) = err {
            dead_letter(s, &m, "unknown_reference", &e).await?;
            *dead.entry("unknown_reference").or_default() += 1;
            continue;
        }
        msgs.push(msg);
        keep.push(m);
    }
    // Retried here until it commits: with cumulative acks a batch cannot be handed back
    // (a later ack would cover it). If this process dies, nothing past the floor was acked.
    let c = loop {
        if msgs.is_empty() {
            break writer::Committed::default();
        }
        let l = s.lookups.read().await.clone();
        match writer::write_batch(db, &l, &msgs).await {
            Ok(c) => break c,
            Err(e) => {
                error!("batch failed, retrying: {e}");
                tokio::time::sleep(Duration::from_secs(2)).await;
                if db.is_closed() {
                    if let Ok(c) = connect_db(&s.db_url).await {
                        *db = c
                    }
                }
            }
        }
    };
    for (p, a) in s.acks.iter().enumerate() {
        let mine: Vec<_> = done.iter().filter(|d| d.0 == p).map(|d| (d.1, d.2.clone())).collect();
        if mine.is_empty() {
            continue;
        }
        let ack = a.lock().unwrap().done(mine);
        if let Some(reply) = ack {
            s.nats.publish(reply, "".into()).await?;
        }
    }
    if !keep.is_empty() || !dead.is_empty() {
        let mut v = serde_json::to_value(&c)?;
        v["dead"] = serde_json::to_value(&dead)?;
        s.nats.publish(committed(), serde_json::to_vec(&v)?.into()).await?;
    }
    Ok(())
}

async fn lane(s: Arc<Shared>, mut rx: mpsc::Receiver<(usize, jetstream::Message)>) -> Result<()> {
    let mut db = connect_db(&s.db_url).await?;
    while let Some(first) = rx.recv().await {
        let mut batch = vec![first];
        // A backlog fills the batch at once; a trickle waits LINGER for company.
        let deadline = Instant::now() + LINGER;
        while batch.len() < *MAX_BATCH {
            match rx.try_recv() {
                Ok(m) => batch.push(m),
                Err(_) => match timeout_at(deadline, rx.recv()).await {
                    Ok(Some(m)) => batch.push(m),
                    _ => break,
                },
            }
        }
        if let Err(e) = flush(&s, &mut db, batch).await {
            error!("lane: {e:#}")
        }
    }
    Ok(())
}

/// The NATS login and TLS from the environment: NATS_USER and NATS_PASSWORD log in; NATS_CA is the
/// CA file to trust and makes TLS required (tools/certs.sh).
fn nats_secured(mut o: async_nats::ConnectOptions) -> async_nats::ConnectOptions {
    if let (Ok(u), Ok(p)) = (std::env::var("NATS_USER"), std::env::var("NATS_PASSWORD")) {
        o = o.user_and_password(u, p);
    }
    if let Ok(ca) = std::env::var("NATS_CA") {
        o = o.add_root_certificates(ca.into()).require_tls(true);
    }
    o
}

#[tokio::main]
async fn main() -> Result<()> {
    // Two rustls crypto providers are compiled in (async-nats brings ring, reqwest aws-lc-rs) and
    // rustls refuses to guess: pick one before any TLS connection (NATS_CA).
    let _ = rustls::crypto::ring::default_provider().install_default();
    tracing_subscriber::fmt().with_target(false).init();
    let writers: usize = env("WRITERS", "8").parse::<usize>()?.max(1);
    let db_url = env("DATABASE_URL", &format!("postgres://oee:oee@localhost:5433/oee_{}", SITE.replace('-', "_")));
    let nats = nats_secured(async_nats::ConnectOptions::new())
        .name("oee-ingest-worker")
        .retry_on_initial_connect()
        .connect(hub_servers(&env("NATS_URL", "nats://localhost:4222"))?)
        .await?;
    let js = jetstream::new(nats.clone());
    let contract = Arc::new(contract::Contract::load(&PathBuf::from(env("CONTRACT_DIR", "../contract")))?);
    let lookups = writer::load_lookups(&connect_db(&db_url).await.context("database")?).await?;

    // The reporting service owns the streams; wait until it has created them.
    let mut streams = vec![];
    for name in crate::streams() {
        streams.push(loop {
            match js.get_stream(&name).await {
                Ok(s) => break s,
                Err(e) => {
                    warn!("waiting for {name}: {e}");
                    tokio::time::sleep(Duration::from_secs(1)).await
                }
            }
        });
    }
    // Optional: the raw events also go to ClickHouse, through their own durable consumer.
    let sink = if let Some(url) = std::env::var("CLICKHOUSE_URL").ok().filter(|u| !u.is_empty()) {
        let ch = clickhouse::Client::default()
            .with_url(url)
            .with_database(env("CLICKHOUSE_DB", "oee"))
            .with_user(env("CLICKHOUSE_USER", "oee"))
            .with_password(env("CLICKHOUSE_PASSWORD", "oee"));
        let (js, nats, contract, db_url) = (js.clone(), nats.clone(), contract.clone(), db_url.clone());
        for stream in streams.clone() {
            let (js, nats, contract, db_url, ch) = (js.clone(), nats.clone(), contract.clone(), db_url.clone(), ch.clone());
            tokio::spawn(async move {
                if let Err(e) = sink::run(js, nats, contract, db_url, ch, stream).await {
                    error!("clickhouse sink stopped: {e:#}")
                }
            });
        }
        true
    } else {
        false
    };
    // INGEST=service: the reporting service ingests itself; only the ClickHouse sink runs here.
    if env("INGEST", "external") == "service" {
        if !sink {
            info!("INGEST=service and no ClickHouse: nothing to do");
            return Ok(());
        }
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
        return Ok(());
    }

    let mut consumers = vec![];
    let mut acks = vec![];
    for stream in &streams {
        // First start: carry on where the reporting service's own ingest acknowledged up to.
        let deliver_policy = match stream.consumer_info(DURABLE).await {
            Ok(_) => DeliverPolicy::All,
            Err(_) => match stream.consumer_info(TS_DURABLE).await {
                Ok(i) => DeliverPolicy::ByStartSequence {
                    start_sequence: i.ack_floor.stream_sequence + 1,
                },
                Err(_) => DeliverPolicy::All,
            },
        };
        let cfg = pull::Config {
            durable_name: Some(DURABLE.into()),
            ack_policy: AckPolicy::All,
            deliver_policy,
            ack_wait: ACK_WAIT,
            max_ack_pending: (*MAX_BATCH * writers * 4).max(20_000) as i64,
            max_deliver: -1,
            ..Default::default()
        };
        let consumer: jetstream::consumer::PullConsumer = match stream.create_consumer(cfg.clone()).await {
            Ok(c) => c,
            Err(_) => {
                stream
                    .update_consumer(pull::Config {
                        deliver_policy: stream.consumer_info(DURABLE).await?.config.deliver_policy,
                        ..cfg
                    })
                    .await?
            } // writer count changed
        };
        consumers.push(consumer);
        acks.push(Mutex::new(start_acks(stream, DURABLE).await?));
    }

    let shared = Arc::new(Shared {
        acks,
        js,
        nats: nats.clone(),
        contract,
        lookups: RwLock::new(lookups),
        db_url,
    });
    let (mut txs, mut lanes) = (vec![], vec![]);
    for _ in 0..writers {
        let (tx, rx) = mpsc::channel(*MAX_BATCH * 2);
        txs.push(tx);
        lanes.push(tokio::spawn(lane(shared.clone(), rx)));
    }
    info!("ingest worker: {writers} writer lanes on {} streams/{DURABLE}", streams.len());
    tokio::spawn(unstick(shared.clone(), streams.clone()));

    // All partitions into the same lanes, each message tagged with its stream.
    let mut each = vec![];
    for (p, c) in consumers.iter().enumerate() {
        let m = c.stream().max_messages_per_batch(*MAX_BATCH * writers.max(2) * 2).messages().await?;
        each.push(m.map(move |r| (p, r)));
    }
    let mut messages = futures::stream::select_all(each);
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    loop {
        tokio::select! {
            m = messages.next() => match m {
                Some((p, Ok(m))) => {
                    shared.acks[p].lock().unwrap().delivered(seq_of(&m));
                    let i = lane_of(&m.subject, writers);
                    if txs[i].send((p, m)).await.is_err() { break }
                }
                Some((_, Err(e))) => warn!("consumer: {e}"),
                None => break,
            },
            _ = term.recv() => break,
            _ = tokio::signal::ctrl_c() => break,
        }
    }
    info!("stopping: finishing the batches in hand");
    drop(messages);
    drop(txs);
    for l in lanes {
        let _ = l.await;
    }
    nats.flush().await?;
    Ok(())
}
