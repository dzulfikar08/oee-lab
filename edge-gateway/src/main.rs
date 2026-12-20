//! Edge gateway: polls the machines' PLCs over Modbus TCP, turns register changes into the
//! contract's messages, and publishes them to the plant's JetStream through a SQLite outbox.
//! If the broker or the network is down, messages wait on disk and go out in order when it
//! is back. A message leaves the outbox only after JetStream confirms it is stored.
mod assets;
mod edge;
mod outbox;

use edge::{Edge, Image, MachineState, Out, REGISTERS};
use outbox::Outbox;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_modbus::client::{Reader, tcp};
use tokio_modbus::prelude::{Slave, SlaveContext};
use tracing::{info, warn};

fn env<T: std::str::FromStr>(k: &str, d: T) -> T {
    std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d)
}
fn env_s(k: &str, d: &str) -> String {
    std::env::var(k).unwrap_or_else(|_| d.to_string())
}
fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Default)]
struct Stats {
    cycles: AtomicU64,
    last_cycle_ms: AtomicU64,
    enqueued: AtomicU64,
    published: AtomicU64,
    acked: AtomicU64,
    reconnects: AtomicU64,
    connected: AtomicBool,
    max_pending: AtomicI64,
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
async fn main() -> anyhow::Result<()> {
    // Two rustls crypto providers are compiled in (async-nats brings ring, reqwest aws-lc-rs) and
    // rustls refuses to guess: pick one before any TLS connection (NATS_CA).
    let _ = rustls::crypto::ring::default_provider().install_default();
    tracing_subscriber::fmt().with_target(false).init();
    let modbus_addr = env_s("MODBUS_ADDR", "127.0.0.1:5020");
    let nats_url = env_s("NATS_URL", "nats://127.0.0.1:4222");
    let assets_path = env_s("ASSETS", "../contract/assets/plant-sg01.json"); // the plant's register
    let outbox_path = env_s("OUTBOX", "outbox.db");
    let poll_ms: u64 = env("POLL_MS", 100);
    let window_ms: i64 = env::<i64>("WINDOW_S", 15) * 1000;
    let connections: usize = env("CONNECTIONS", 4);
    let status_port: u16 = env("STATUS_PORT", 8082);

    let register = assets::load(&assets_path)?;
    let machines: usize = env("MACHINES", register.machines.len()).min(register.machines.len());
    let assets: Arc<Vec<assets::Asset>> = Arc::new(register.machines.into_iter().take(machines).collect());
    let outbox = Arc::new(Mutex::new(Outbox::open(&outbox_path)?));
    let saved = outbox.lock().unwrap().load_states()?;
    let stats = Arc::new(Stats::default());
    info!(
        "{} machines, Modbus {modbus_addr}, NATS {nats_url}, outbox {outbox_path} ({} waiting)",
        assets.len(),
        outbox.lock().unwrap().pending()?
    );

    // ---------------------------------------------------------------- pollers
    let socket = tokio::net::lookup_host(&modbus_addr).await?.next().ok_or_else(|| anyhow::anyhow!("cannot resolve {modbus_addr}"))?;
    for part in 0..connections {
        // unit id = position in the register + 1; CFX machines report through the cfx-adapter
        let units: Vec<usize> = (0..assets.len()).filter(|&i| i % connections == part && assets[i].cfx.is_none()).collect();
        let (assets, outbox, stats) = (assets.clone(), outbox.clone(), stats.clone());
        let mut states: HashMap<usize, MachineState> = units
            .iter()
            .map(|&i| {
                (
                    i,
                    saved.get(&assets[i].code).cloned().unwrap_or_else(|| MachineState {
                        // sequence numbers start at boot time, so they keep rising for a new gateway
                        seq: (now_ms() as u64) * 1000,
                        ..Default::default()
                    }),
                )
            })
            .collect();
        for s in states.values_mut() {
            s.online = false;
        }
        tokio::spawn(async move {
            let mut ctx = None;
            loop {
                let started = std::time::Instant::now();
                if ctx.is_none() {
                    match tokio::time::timeout(Duration::from_secs(2), tcp::connect(socket)).await {
                        Ok(Ok(c)) => ctx = Some(c),
                        _ => {
                            tokio::time::sleep(Duration::from_secs(1)).await;
                            continue;
                        }
                    }
                }
                let mut out: Vec<Out> = vec![];
                let mut broken = false;
                for &i in &units {
                    let e = Edge { asset: &assets[i], window_ms };
                    let st = states.get_mut(&i).unwrap();
                    let now = now_ms();
                    if broken {
                        out.extend(e.on_offline(st, now));
                        continue;
                    }
                    let c = ctx.as_mut().unwrap();
                    c.set_slave(Slave((i + 1) as u8));
                    match tokio::time::timeout(Duration::from_millis(500), c.read_holding_registers(0, REGISTERS)).await {
                        Ok(Ok(Ok(regs))) => match Image::parse(&regs) {
                            Some(img) => out.extend(e.on_image(st, &img, now)),
                            None => out.extend(e.on_offline(st, now)),
                        },
                        // the PLC answered with an exception: it is there but has nothing for us (no power)
                        Ok(Ok(Err(_exception))) => out.extend(e.on_offline(st, now)),
                        // transport error or timeout: drop the connection and try again next cycle
                        _ => {
                            broken = true;
                            out.extend(e.on_offline(st, now));
                        }
                    }
                }
                if broken {
                    ctx = None;
                }
                let changed: Vec<(String, &MachineState)> = units.iter().map(|&i| (assets[i].code.clone(), &states[&i])).collect();
                if let Err(err) = outbox.lock().unwrap().commit(&out, &changed, now_ms()) {
                    warn!("outbox write failed: {err}");
                }
                stats.enqueued.fetch_add(out.len() as u64, Relaxed);
                if part == 0 {
                    stats.cycles.fetch_add(1, Relaxed);
                    stats.last_cycle_ms.store(started.elapsed().as_millis() as u64, Relaxed);
                }
                let online_here = units.iter().filter(|i| states[i].online).count() as u64;
                // each poller reports its share; the status page adds them up
                POLLER_ONLINE.lock().unwrap().insert(part, online_here);
                let rest = Duration::from_millis(poll_ms).saturating_sub(started.elapsed());
                tokio::time::sleep(rest).await;
            }
        });
    }

    // ---------------------------------------------------------------- JetStream
    // Up to WINDOW publishes in flight, each confirmed by JetStream once it is stored. A row
    // leaves the outbox only on that confirmation. Any failure (no confirmation in time, a
    // lost connection) sends everything still in the outbox again: duplicates are fine, the
    // receiver is idempotent on (machine, ts, seq).
    // (JetStream's atomic batches, one confirmation per 1,000 messages, measured slower here:
    // 9,300 against 17,200 messages/s replaying an outbox with the ingest running.)
    let window: usize = env("WINDOW", 4096);
    let stats_ev = stats.clone();
    let nc = nats_secured(async_nats::ConnectOptions::new())
        .name(env_s("CLIENT_ID", "edge-gw-sg01"))
        .retry_on_initial_connect()
        .client_capacity(window * 2)
        .event_callback(move |ev| {
            let stats = stats_ev.clone();
            async move {
                match ev {
                    async_nats::Event::Connected => {
                        stats.connected.store(true, Relaxed);
                        stats.reconnects.fetch_add(1, Relaxed);
                        info!("connected to the broker");
                    }
                    async_nats::Event::Disconnected => {
                        stats.connected.store(false, Relaxed);
                        warn!("broker connection lost; buffering in the outbox");
                    }
                    _ => {}
                }
            }
        })
        .connect(&nats_url)
        .await?;
    let js = async_nats::jetstream::new(nc);
    // The plant's streams on its own NATS (a leaf node with JetStream domain = site): every
    // publish here is confirmed by one of them, WAN or not, and the central NATS sources them.
    // The server puts each machine's events in one of PARTITIONS partitions (nats/leaf.conf),
    // PLANT_0..n-1; PLANT keeps what the split does not match. Created by whoever starts first
    // (this gateway, the CFX adapter). Kept 7 days; when the plant's store is full, publishes
    // fail and the outbox holds the rows (nothing is dropped to make room).
    {
        let js = js.clone();
        let site = assets.first().map(|a| a.site.clone()).unwrap_or_default();
        let partitions: usize = env("PARTITIONS", 4);
        tokio::spawn(async move {
            let cfg = |name: String, subject: String| async_nats::jetstream::stream::Config {
                name,
                subjects: vec![subject],
                max_age: Duration::from_secs(7 * 24 * 3600),
                ..Default::default()
            };
            let all = std::iter::once(cfg("PLANT".into(), format!("oee.v1.{site}.>"))).chain((0..partitions).map(|i| cfg(format!("PLANT_{i}"), format!("oee.{i}.v1.{site}.>"))));
            for c in all {
                while let Err(e) = js.get_or_create_stream(c.clone()).await {
                    warn!("plant stream {} not ready: {e}", c.name);
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
            }
        });
    }
    let (ack_tx, mut ack_rx) = tokio::sync::mpsc::unbounded_channel::<i64>();

    // Confirmed rows leave the outbox, in batches.
    {
        let (outbox, stats) = (outbox.clone(), stats.clone());
        tokio::spawn(async move {
            let mut batch = vec![];
            loop {
                let n = ack_rx.recv_many(&mut batch, 4000).await;
                if n == 0 {
                    break;
                }
                if let Err(e) = outbox.lock().unwrap().delete(&batch) {
                    warn!("outbox delete failed: {e}");
                }
                stats.acked.fetch_add(n as u64, Relaxed);
                batch.clear();
            }
        });
    }

    // Sender: oldest first, never more than WINDOW unconfirmed.
    {
        let (outbox, stats) = (outbox.clone(), stats.clone());
        let slots = Arc::new(tokio::sync::Semaphore::new(window));
        let failed = Arc::new(AtomicBool::new(false));
        tokio::spawn(async move {
            let mut last_sent = 0i64;
            loop {
                if failed.load(Relaxed) {
                    // let every publish in flight settle, then start over from the oldest row
                    drop(slots.acquire_many(window as u32).await.unwrap());
                    failed.store(false, Relaxed);
                    last_sent = 0;
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                if !stats.connected.load(Relaxed) {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
                let rows = match outbox.lock().unwrap().next(last_sent, 1000) {
                    Ok(r) => r,
                    Err(e) => {
                        warn!("outbox read failed: {e}");
                        vec![]
                    }
                };
                if rows.is_empty() {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                    continue;
                }
                for (id, topic, payload) in rows {
                    let permit = slots.clone().acquire_owned().await.unwrap();
                    if failed.load(Relaxed) {
                        break;
                    }
                    // rows written before the switch from MQTT carry the topic form oee/v1/...
                    let subject = topic.replace('/', ".");
                    match js.publish(subject, payload.into()).await {
                        Ok(confirm) => {
                            let (ack_tx, failed) = (ack_tx.clone(), failed.clone());
                            tokio::spawn(async move {
                                match confirm.await {
                                    Ok(_) => {
                                        let _ = ack_tx.send(id);
                                    }
                                    Err(e) => {
                                        if !failed.swap(true, Relaxed) {
                                            warn!("publish not confirmed: {e}; resending");
                                        }
                                    }
                                }
                                drop(permit);
                            });
                            stats.published.fetch_add(1, Relaxed);
                            last_sent = id;
                        }
                        Err(e) => {
                            if !failed.swap(true, Relaxed) {
                                warn!("publish failed: {e}; resending");
                            }
                            break;
                        }
                    }
                }
            }
        });
    }

    // ---------------------------------------------------------------- status (GET anything on STATUS_PORT)
    {
        let (outbox, stats) = (outbox.clone(), stats.clone());
        let listener = tokio::net::TcpListener::bind(("0.0.0.0", status_port)).await?;
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { continue };
                let pending = outbox.lock().unwrap().pending().unwrap_or(-1);
                stats.max_pending.fetch_max(pending, Relaxed);
                let online: u64 = POLLER_ONLINE.lock().unwrap().values().sum();
                let body = serde_json::json!({
                    "connected": stats.connected.load(Relaxed), "outbox_pending": pending,
                    "outbox_max_pending": stats.max_pending.load(Relaxed),
                    "machines": assets.iter().filter(|a| a.cfx.is_none()).count(), "machines_online": online,
                    "poll_cycles": stats.cycles.load(Relaxed), "last_cycle_ms": stats.last_cycle_ms.load(Relaxed),
                    "enqueued": stats.enqueued.load(Relaxed), "published": stats.published.load(Relaxed),
                    "acked": stats.acked.load(Relaxed), "sessions": stats.reconnects.load(Relaxed),
                })
                .to_string();
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                let _ = sock
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\naccess-control-allow-origin: *\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                            body.len()
                        )
                        .as_bytes(),
                    )
                    .await;
            }
        });
    }

    // Track the outbox high-water mark every second for the status page, until told to stop.
    // Stopping at once is safe: what JetStream has not confirmed is still in the outbox on disk and
    // goes out again at the next start (the receiver drops duplicates). As PID 1 in a container,
    // a SIGTERM without a handler is ignored, and Docker waits 10 s before killing.
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    loop {
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            _ = term.recv() => break,
            _ = tokio::signal::ctrl_c() => break,
        }
        let p = outbox.lock().unwrap().pending().unwrap_or(0);
        stats.max_pending.fetch_max(p, Relaxed);
    }
    info!("stopping; {} messages wait in the outbox", outbox.lock().unwrap().pending().unwrap_or(0));
    Ok(())
}

static POLLER_ONLINE: std::sync::LazyLock<Mutex<HashMap<usize, u64>>> = std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));
