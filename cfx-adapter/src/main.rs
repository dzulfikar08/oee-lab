//! CFX adapter: IPC-CFX messages from the SMT machines (AMQP 1.0, RabbitMQ queue "oee-cfx") to
//! the OEE contract on JetStream. Station state changes become lamp states, completed work
//! becomes part counts (units Pass or Fail), the active recipe is the machine's product.
//!
//! The queue is the store-and-forward: a delivery is accepted only after JetStream confirmed
//! everything made from it, so an outage of NATS or of this process loses nothing; RabbitMQ
//! redelivers, and the same CFX message gives the same contract message (cfx.rs).
mod cfx;

use anyhow::{Context, Result};
use async_nats::jetstream;
use fe2o3_amqp::{Connection, Receiver, Session, link::receiver::CreditMode, types::messaging::Body, types::primitives::Value};
use futures::future::try_join_all;
use serde::Deserialize;
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tokio::time::{timeout, timeout_at};
use tracing::{info, warn};

const MAX_BATCH: usize = 1000;
const LINGER: Duration = Duration::from_millis(5);
const RECIPES: &str = "CFX_RECIPES"; // NATS KV: machine -> active recipe, survives restarts

fn env(k: &str, d: &str) -> String {
    std::env::var(k).unwrap_or_else(|_| d.to_string())
}

#[derive(Deserialize)]
struct Asset {
    code: String,
    site: String,
    area: String,
    line: String,
    cfx: Option<String>,
}
#[derive(Deserialize)]
struct Register {
    machines: Vec<Asset>,
}

#[derive(Default)]
struct Stats {
    received: u64,
    published: u64,
    recipes: u64,
    ignored: u64,
    dead: u64,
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
    let reg: Register = serde_json::from_str(&std::fs::read_to_string(env("ASSETS", "../contract/assets/plant-sg01.json"))?)?;
    let site = reg.machines.first().map(|a| a.site.clone()).unwrap_or_default();
    let by_handle: HashMap<String, Asset> = reg.machines.into_iter().filter_map(|a| a.cfx.clone().map(|h| (h, a))).collect();

    let nats = nats_secured(async_nats::ConnectOptions::new())
        .name("oee-cfx-adapter")
        .retry_on_initial_connect()
        .connect(env("NATS_URL", "nats://localhost:4222"))
        .await?;
    let js = jetstream::new(nats);
    // The plant's streams on its own NATS (leaf node, JetStream domain = site), as the gateway
    // creates them: whoever starts first. PLANT_0..n-1 are the partitions the server splits the
    // events into (nats/leaf.conf); PLANT keeps the rest. The recipe bucket lives there too, so
    // a WAN outage does not stop the adapter.
    let partitions: usize = env("PARTITIONS", "4").parse()?;
    for (name, subject) in std::iter::once(("PLANT".to_string(), format!("oee.v1.{site}.>"))).chain((0..partitions).map(|i| (format!("PLANT_{i}"), format!("oee.{i}.v1.{site}.>")))) {
        js.get_or_create_stream(jetstream::stream::Config {
            name,
            subjects: vec![subject],
            max_age: Duration::from_secs(7 * 24 * 3600),
            ..Default::default()
        })
        .await
        .context("plant stream")?;
    }
    let _ = DLQ_PREFIX.set(format!("oee.dlq.{site}"));
    let kv = match js.get_key_value(RECIPES).await {
        Ok(kv) => kv,
        Err(_) => {
            js.create_key_value(jetstream::kv::Config {
                bucket: RECIPES.into(),
                history: 1,
                ..Default::default()
            })
            .await?
        }
    };
    let mut recipes: HashMap<String, String> = HashMap::new();
    for a in by_handle.values() {
        if let Ok(Some(v)) = kv.get(&a.code).await {
            recipes.insert(a.code.clone(), String::from_utf8_lossy(&v).into_owned());
        }
    }

    let url = env("AMQP_URL", "amqp://oee:oee@localhost:5672");
    let queue = env("QUEUE", "oee-cfx");
    let mut conn = loop {
        match Connection::open("oee-cfx-adapter", url.as_str()).await {
            Ok(c) => break c,
            Err(e) => {
                warn!("waiting for the CFX broker: {e}");
                tokio::time::sleep(Duration::from_secs(2)).await
            }
        }
    };
    let mut session = Session::begin(&mut conn).await?;
    let credit: u32 = env("CREDIT", "5000").parse()?;
    let mut receiver = Receiver::builder()
        .name("oee-cfx-adapter")
        .source(format!("/queues/{queue}"))
        .credit_mode(CreditMode::Auto(credit))
        .attach(&mut session)
        .await
        .context("attach to the queue")?;
    info!("{} CFX machines; queue {queue}; {} recipes known", by_handle.len(), recipes.len());

    let mut st = Stats::default();
    let mut report = Instant::now();
    loop {
        // A batch: whatever is there, waiting LINGER for company.
        let mut batch = vec![];
        match timeout(Duration::from_secs(1), receiver.recv::<Body<Value>>()).await {
            Ok(d) => batch.push(d?),
            Err(_) => {
                log(&mut st, &mut report);
                continue;
            }
        }
        let deadline = tokio::time::Instant::now() + LINGER;
        while batch.len() < MAX_BATCH {
            match timeout_at(deadline, receiver.recv::<Body<Value>>()).await {
                Ok(d) => batch.push(d?),
                Err(_) => break,
            }
        }

        let mut confirms = vec![];
        for d in &batch {
            st.received += 1;
            let gzip = d
                .message()
                .properties
                .as_ref()
                .and_then(|p| p.content_encoding.as_ref())
                .is_some_and(|e| e.eq_ignore_ascii_case("gzip"));
            let bytes: Vec<u8> = match d.body() {
                Body::Data(sections) => sections.iter().flat_map(|s| s.0.iter().copied()).collect(),
                Body::Value(v) => match &v.0 {
                    Value::String(s) => s.clone().into_bytes(),
                    Value::Binary(b) => b.to_vec(),
                    _ => vec![],
                },
                _ => vec![],
            };
            let envs = match cfx::decode(&bytes, gzip) {
                Ok(e) => e,
                Err(e) => {
                    confirms.push(dead(&js, "cfx_bad_message", &e.to_string(), bytes).await?);
                    st.dead += 1;
                    continue;
                }
            };
            for env in envs {
                let Some(a) = env.source.as_deref().and_then(|h| by_handle.get(h)) else {
                    let detail = format!("unknown CFX handle {:?}", env.source);
                    confirms.push(dead(&js, "cfx_unknown_handle", &detail, serde_json::to_vec(&env.message_body)?).await?);
                    st.dead += 1;
                    continue;
                };
                match cfx::map(&env, &a.code, recipes.get(&a.code).map(String::as_str)) {
                    Ok(cfx::Mapped::Contract { kind, payload }) => {
                        let subject = format!("oee.v1.{}.{}.{}.{}.{kind}", a.site, a.area, a.line, a.code);
                        confirms.push(js.publish(subject, serde_json::to_vec(&payload)?.into()).await?);
                        st.published += 1;
                    }
                    Ok(cfx::Mapped::Recipe(r)) => {
                        kv.put(&a.code, r.clone().into_bytes().into()).await?;
                        recipes.insert(a.code.clone(), r);
                        st.recipes += 1;
                    }
                    Ok(cfx::Mapped::Ignored) => st.ignored += 1,
                    Err(e) => {
                        let detail = format!("{} from {}: {e}", env.message_name, a.code);
                        confirms.push(dead(&js, "cfx_unmappable", &detail, serde_json::to_vec(&env.message_body)?).await?);
                        st.dead += 1;
                    }
                }
            }
        }
        // Only when JetStream has stored everything made from this batch does the broker
        // forget it. On an error this process stops; the deliveries come back after a restart.
        try_join_all(confirms.into_iter().map(|c| c.into_future())).await.context("JetStream did not confirm")?;
        receiver.accept_all(&batch).await?;
        if report.elapsed() > Duration::from_secs(10) {
            log(&mut st, &mut report)
        }
    }
}

static DLQ_PREFIX: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// Messages that cannot become contract messages go to the dead-letter stream, like the ingest's:
/// oee.dlq.<site>.<reason>, stored centrally (OEE_DLQ). During a WAN outage that confirmation
/// fails, the adapter restarts and RabbitMQ delivers again.
async fn dead(js: &jetstream::Context, reason: &str, detail: &str, body: Vec<u8>) -> Result<jetstream::context::PublishAckFuture> {
    warn!("{reason}: {detail}");
    let mut h = async_nats::HeaderMap::new();
    h.insert("Oee-Error", reason);
    h.insert("Oee-Error-Detail", detail.chars().take(500).collect::<String>().as_str());
    Ok(js
        .publish_with_headers(format!("{}.{reason}", DLQ_PREFIX.get().map(String::as_str).unwrap_or("oee.dlq")), h, body.into())
        .await?)
}

fn log(st: &mut Stats, at: &mut Instant) {
    if st.received > 0 {
        info!(
            "cfx: {} received, {} published, {} recipes, {} ignored, {} dead-lettered",
            st.received, st.published, st.recipes, st.ignored, st.dead
        );
    }
    *st = Stats::default();
    *at = Instant::now();
}
