// ClickHouse sink: a second durable consumer of the same streams, so the analytics copy gets
// the raw events without asking PostgreSQL. Same contract check; what fails it is skipped here
// (the PostgreSQL ingest dead-letters it). Large batches, as ClickHouse prefers, and one
// cumulative ack per batch after the insert (acks.rs). Redeliveries and the backfill overlap are fine:
// the tables are ReplacingMergeTree on the same keys as PostgreSQL's primary keys, with the site
// first: IDs are per plant database, so (site, machine_id) names a machine across plants.
use crate::{
    contract::{Contract, Msg},
    writer::{self, Lookups},
};
use anyhow::Result;
use async_nats::jetstream::{
    self,
    consumer::{AckPolicy, DeliverPolicy, pull},
};
use chrono::{DateTime, Utc};
use clickhouse::Row;
use futures::StreamExt;
use serde::Serialize;
use std::{sync::Arc, time::Duration};
use tokio::time::{Instant, timeout_at};
use tracing::{error, info};

const DURABLE: &str = "clickhouse-sink";
const MAX_BATCH: usize = 50_000;
const LINGER: Duration = Duration::from_secs(1);

fn ts(s: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(s).map(|t| t.with_timezone(&Utc)).unwrap_or_default()
}

#[derive(Row, Serialize)]
struct LampRow {
    site: String,
    machine_id: u32,
    #[serde(with = "clickhouse::serde::chrono::datetime64::micros")]
    ts: DateTime<Utc>,
    seq: i64,
    color_id: u8,
    product_id: Option<u32>,
}
#[derive(Row, Serialize)]
struct CountRow {
    site: String,
    machine_id: u32,
    #[serde(with = "clickhouse::serde::chrono::datetime64::micros")]
    ts: DateTime<Utc>,
    seq: i64,
    product_id: u32,
    window_s: u32,
    good: u32,
    reject: u32,
    rework: u32,
}
#[derive(Row, Serialize)]
struct PowerRow {
    site: String,
    feeder_id: u32,
    #[serde(with = "clickhouse::serde::chrono::datetime64::micros")]
    ts: DateTime<Utc>,
    seq: i64,
    supply_id: u8,
    voltage_v: Option<f32>,
}

async fn insert<T: Row + Serialize + for<'a> Row<Value<'a> = T>>(ch: &clickhouse::Client, table: &str, rows: &[T]) -> Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    let mut ins = ch.insert::<T>(table).await?;
    for r in rows {
        ins.write(r).await?;
    }
    ins.end().await?;
    Ok(())
}

/// One sink per stream (partition), each with its own durable and acknowledgements.
pub async fn run(_js: jetstream::Context, nats: async_nats::Client, contract: Arc<Contract>, db_url: String, ch: clickhouse::Client, stream: jetstream::stream::Stream) -> Result<()> {
    let name = stream.get_info().await?.config.name;
    let cfg = pull::Config {
        durable_name: Some(DURABLE.into()),
        ack_policy: AckPolicy::All,
        deliver_policy: DeliverPolicy::All,
        ack_wait: crate::ACK_WAIT,
        max_ack_pending: (MAX_BATCH * 2) as i64,
        max_deliver: -1,
        ..Default::default()
    };
    let consumer: jetstream::consumer::PullConsumer = match stream.create_consumer(cfg.clone()).await {
        Ok(c) => c,
        Err(_) => stream.update_consumer(cfg).await?,
    };
    let db = crate::connect_db(&db_url).await?;
    let mut lookups: Lookups = writer::load_lookups(&db).await?;
    let mut acks = crate::start_acks(&stream, DURABLE).await?;
    let mut messages = consumer.stream().max_messages_per_batch(MAX_BATCH).messages().await?;
    info!("clickhouse sink on {name}/{DURABLE}");
    loop {
        let Some(first) = messages.next().await else { return Ok(()) };
        let mut batch = vec![first?];
        let deadline = Instant::now() + LINGER;
        while batch.len() < MAX_BATCH {
            match timeout_at(deadline, messages.next()).await {
                Ok(Some(Ok(m))) => batch.push(m),
                _ => break,
            }
        }
        for m in &batch {
            acks.delivered(crate::seq_of(m))
        }
        let now = Utc::now().timestamp_millis();
        let (mut lamp, mut count, mut power) = (vec![], vec![], vec![]);
        for m in &batch {
            let Ok(msg) = contract.parse(&m.subject, &m.payload, now) else { continue };
            if lookups.resolve(&msg).is_some() {
                lookups = writer::load_lookups(&db).await?;
                if lookups.resolve(&msg).is_some() {
                    continue;
                }
            }
            let l = &lookups;
            match msg {
                Msg::State(s) => lamp.push(LampRow {
                    site: crate::SITE.clone(),
                    machine_id: l.machine[&s.machine] as u32,
                    ts: ts(&s.ts),
                    seq: s.seq,
                    color_id: l.color[&s.color] as u8,
                    product_id: s.product.as_ref().map(|p| l.product[p] as u32),
                }),
                Msg::Count(c) => count.push(CountRow {
                    site: crate::SITE.clone(),
                    machine_id: l.machine[&c.machine] as u32,
                    ts: ts(&c.ts),
                    seq: c.seq,
                    product_id: l.product[&c.product] as u32,
                    window_s: c.window_s as u32,
                    good: c.good as u32,
                    reject: c.reject as u32,
                    rework: c.rework.unwrap_or(0) as u32,
                }),
                Msg::Power(p) => power.push(PowerRow {
                    site: crate::SITE.clone(),
                    feeder_id: l.feeder[&p.feeder] as u32,
                    ts: ts(&p.ts),
                    seq: p.seq,
                    supply_id: writer::supply(p.energized, p.cause.as_deref()) as u8,
                    voltage_v: p.voltage_v.map(|v| v as f32),
                }),
                Msg::Reason(_) => {} // not used by the reports here
            }
        }
        // Retried until it lands: the cumulative ack below must not pass rows ClickHouse lacks.
        loop {
            let r = async {
                insert(&ch, "lamp_event", &lamp).await?;
                insert(&ch, "part_count", &count).await?;
                insert(&ch, "power_event", &power).await
            }
            .await;
            match r {
                Ok(()) => break,
                Err(e) => {
                    error!("clickhouse insert failed, retrying: {e}");
                    tokio::time::sleep(Duration::from_secs(2)).await
                }
            }
        }
        // Same rule as the ingest lanes: only over what this process wrote (acks.rs).
        if acks.waiting() {
            acks.set_first(stream.get_info().await?.state.first_sequence)
        }
        if let Some(reply) = acks.done(batch.iter().map(|m| (crate::seq_of(m), m.reply.clone()))) {
            nats.publish(reply, "".into()).await?;
        }
    }
}
