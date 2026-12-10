//! The same log workload on NATS JetStream and on RabbitMQ Streams, driven the way the OEE
//! ingest drives JetStream: K streams, one publisher per stream that waits for the broker's
//! confirmation (up to 4,096 unconfirmed, like the edge gateway), and one consumer per stream
//! that acknowledges cumulatively every 1,000 messages (JetStream: AckPolicy::All, like the
//! ingest worker; RabbitMQ: a stored consumer offset). Publishers and consumers run at the same
//! time; the clock stops when every consumer has seen and acknowledged its last message.
//!   broker-bench nats|rabbit K N [size=200]
use anyhow::Result;
use futures::StreamExt;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::Semaphore;

const WINDOW: usize = 4096;
const ACK_EVERY: u64 = 1000;

#[tokio::main]
async fn main() -> Result<()> {
    let a: Vec<String> = std::env::args().collect();
    let (broker, k, n) = (a[1].clone(), a[2].parse::<usize>()?, a[3].parse::<u64>()?);
    let size: usize = a.get(4).map(|s| s.parse()).transpose()?.unwrap_or(200);
    let per = n / k as u64;
    let body = vec![b'x'; size];
    let t0 = Instant::now();
    let (published, consumed) = match broker.as_str() {
        "nats" => nats(k, per, body).await?,
        "rabbit" => rabbit(k, per, body).await?,
        _ => anyhow::bail!("nats or rabbit"),
    };
    let total = per * k as u64;
    println!("{{\"broker\":\"{broker}\",\"streams\":{k},\"messages\":{total},\"size\":{size},\"published_s\":{:.2},\"consumed_s\":{:.2},\"publish_per_s\":{},\"end_to_end_per_s\":{}}}",
             published, consumed, (total as f64 / published) as u64, (total as f64 / consumed) as u64);
    let _ = t0;
    Ok(())
}

async fn nats(k: usize, per: u64, body: Vec<u8>) -> Result<(f64, f64)> {
    use async_nats::jetstream::{self, consumer::{pull, AckPolicy}, stream};
    let nc = async_nats::ConnectOptions::new().client_capacity(WINDOW * 4).connect(std::env::var("NATS_URL").unwrap_or("nats://nats:4222".into())).await?;
    let js = jetstream::new(nc);
    let mut tasks = vec![];
    let start = Instant::now();
    for i in 0..k {
        let name = format!("BENCH_{i}");
        let _ = js.delete_stream(&name).await;
        let s = js.create_stream(stream::Config { name: name.clone(), subjects: vec![format!("bench.{i}.>")], ..Default::default() }).await?;
        let c: jetstream::consumer::PullConsumer = s.create_consumer(pull::Config { durable_name: Some("c".into()), ack_policy: AckPolicy::All,
            max_ack_pending: 32_000, ..Default::default() }).await?;
        let consumer = tokio::spawn(async move {
            let mut m = c.stream().max_messages_per_batch(16_000).messages().await?;
            let mut seen = 0u64;
            while let Some(msg) = m.next().await {
                let msg = msg.map_err(|e| anyhow::anyhow!("{e}"))?;
                seen += 1;
                if seen % ACK_EVERY == 0 || seen == per { msg.ack().await.map_err(|e| anyhow::anyhow!("{e}"))?; }
                if seen == per { break }
            }
            Ok::<f64, anyhow::Error>(start.elapsed().as_secs_f64())
        });
        let (js, body) = (js.clone(), body.clone());
        let publisher = tokio::spawn(async move {
            let slots = Arc::new(Semaphore::new(WINDOW));
            let mut confirms = tokio::task::JoinSet::new();
            for j in 0..per {
                let permit = slots.clone().acquire_owned().await?;
                let f = js.publish(format!("bench.{i}.m{}", j % 200), body.clone().into()).await?;
                confirms.spawn(async move { let r = f.await; drop(permit); r.map(|_| ()) });
                while let Some(r) = confirms.try_join_next() { r?.map_err(|e| anyhow::anyhow!("{e}"))?; }
            }
            while let Some(r) = confirms.join_next().await { r?.map_err(|e| anyhow::anyhow!("{e}"))?; }
            Ok::<f64, anyhow::Error>(start.elapsed().as_secs_f64())
        });
        tasks.push((publisher, consumer));
    }
    let (mut p, mut c) = (0f64, 0f64);
    for (pt, ct) in tasks { p = p.max(pt.await??); c = c.max(ct.await??); }
    for i in 0..k { let _ = js.delete_stream(format!("BENCH_{i}")).await; }
    Ok((p, c))
}

async fn rabbit(k: usize, per: u64, body: Vec<u8>) -> Result<(f64, f64)> {
    use rabbitmq_stream_client::{Environment, types::{Message, OffsetSpecification}};
    let env = Environment::builder().host(&std::env::var("RABBIT_HOST").unwrap_or("rmqbench".into())).port(5552)
        .username("oee").password("oee").build().await?;
    let mut tasks = vec![];
    let start = Instant::now();
    for i in 0..k {
        let name = format!("bench-{i}");
        let _ = env.delete_stream(&name).await;
        env.stream_creator().create(&name).await?;
        let mut consumer = env.consumer().name("c").offset(OffsetSpecification::First).build(&name).await?;
        let c = tokio::spawn(async move {
            let mut seen = 0u64;
            while let Some(d) = consumer.next().await {
                let d = d?;
                seen += 1;
                if seen % ACK_EVERY == 0 || seen == per { consumer.store_offset(d.offset()).await?; }
                if seen == per { break }
            }
            let _ = consumer.handle().close().await;
            Ok::<f64, anyhow::Error>(start.elapsed().as_secs_f64())
        });
        let producer = env.producer().build(&name).await?;
        let body = body.clone();
        let p = tokio::spawn(async move {
            let slots = Arc::new(Semaphore::new(WINDOW));
            for _ in 0..per {
                let permit = slots.clone().acquire_owned().await?;
                producer.send(Message::builder().body(body.clone()).build(), move |r| {
                    drop(permit);
                    async move { if let Err(e) = r { eprintln!("not confirmed: {e}") } }
                }).await?;
            }
            drop(slots.acquire_many(WINDOW as u32).await?);   // every confirmation in
            let _ = producer.close().await;
            Ok::<f64, anyhow::Error>(start.elapsed().as_secs_f64())
        });
        tasks.push((p, c));
    }
    let (mut p, mut c) = (0f64, 0f64);
    for (pt, ct) in tasks { p = p.max(pt.await??); c = c.max(ct.await??); }
    for i in 0..k { let _ = env.delete_stream(&format!("bench-{i}")).await; }
    Ok((p, c))
}
