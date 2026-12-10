//! Edge gateway: polls the machines' PLCs over Modbus TCP, turns register changes into the
//! contract's MQTT messages, and forwards them to the plant broker through a SQLite outbox.
//! If the broker or the network is down, messages wait on disk and go out in order when it
//! is back. A message leaves the outbox only after the broker's PUBACK.
mod assets;
mod edge;
mod outbox;

use edge::{Edge, Image, MachineState, Out, REGISTERS};
use outbox::Outbox;
use rumqttc::{AsyncClient, Event, MqttOptions, Outgoing, Packet, QoS};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_modbus::client::{tcp, Reader};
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

/// Which outbox rows are in flight on the current MQTT session.
#[derive(Default)]
struct Session {
    connected: bool,
    last_sent: i64,
    order: VecDeque<i64>,       // outbox ids in the order they were handed to the client
    by_pkid: HashMap<u16, i64>, // packet id -> outbox id, once on the wire
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_target(false).init();
    let modbus_addr = env_s("MODBUS_ADDR", "127.0.0.1:5020");
    let mqtt_host = env_s("MQTT_HOST", "127.0.0.1");
    let mqtt_port: u16 = env("MQTT_PORT", 1883);
    let assets_path = env_s("ASSETS", "../contract/assets/plant-sg01.json");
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
    info!("{} machines, Modbus {modbus_addr}, MQTT {mqtt_host}:{mqtt_port}, outbox {outbox_path} ({} waiting)",
          assets.len(), outbox.lock().unwrap().pending()?);

    // ---------------------------------------------------------------- pollers
    let socket = tokio::net::lookup_host(&modbus_addr).await?.next().ok_or_else(|| anyhow::anyhow!("cannot resolve {modbus_addr}"))?;
    for part in 0..connections {
        let units: Vec<usize> = (0..assets.len()).filter(|i| i % connections == part).collect();
        let (assets, outbox, stats) = (assets.clone(), outbox.clone(), stats.clone());
        let mut states: HashMap<usize, MachineState> =
            units.iter().map(|&i| (i, saved.get(&assets[i].code).cloned().unwrap_or_else(|| MachineState {
                // sequence numbers start at boot time, so they keep rising for a new gateway
                seq: (now_ms() as u64) * 1000, ..Default::default() }))).collect();
        for s in states.values_mut() { s.online = false; }
        tokio::spawn(async move {
            let mut ctx = None;
            loop {
                let started = std::time::Instant::now();
                if ctx.is_none() {
                    match tokio::time::timeout(Duration::from_secs(2), tcp::connect(socket)).await {
                        Ok(Ok(c)) => ctx = Some(c),
                        _ => { tokio::time::sleep(Duration::from_secs(1)).await; continue; }
                    }
                }
                let mut out: Vec<Out> = vec![];
                let mut broken = false;
                for &i in &units {
                    let e = Edge { asset: &assets[i], window_ms };
                    let st = states.get_mut(&i).unwrap();
                    let now = now_ms();
                    if broken { out.extend(e.on_offline(st, now)); continue; }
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
                        _ => { broken = true; out.extend(e.on_offline(st, now)); }
                    }
                }
                if broken { ctx = None; }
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

    // ---------------------------------------------------------------- MQTT
    let mut opts = MqttOptions::new(env_s("CLIENT_ID", "edge-gw-sg01"), mqtt_host, mqtt_port);
    opts.set_keep_alive(Duration::from_secs(15));
    opts.set_clean_session(true);
    opts.set_inflight(1000);
    let (client, mut eventloop) = AsyncClient::new(opts, 4000);
    let session = Arc::new(Mutex::new(Session::default()));
    let (ack_tx, mut ack_rx) = tokio::sync::mpsc::unbounded_channel::<i64>();

    // Network events: connect, which packet id carries which row, and acknowledgements.
    {
        let (session, stats) = (session.clone(), stats.clone());
        tokio::spawn(async move {
            loop {
                match eventloop.poll().await {
                    Ok(Event::Incoming(Packet::ConnAck(_))) => {
                        // A new clean session: the broker knows nothing of earlier packets, and the
                        // client has dropped them. Everything still in the outbox goes out again.
                        let mut s = session.lock().unwrap();
                        *s = Session { connected: true, ..Default::default() };
                        stats.connected.store(true, Relaxed);
                        stats.reconnects.fetch_add(1, Relaxed);
                        info!("connected to the broker");
                    }
                    Ok(Event::Outgoing(Outgoing::Publish(pkid))) => {
                        let mut s = session.lock().unwrap();
                        if let Some(id) = s.order.pop_front() { s.by_pkid.insert(pkid, id); }
                        stats.published.fetch_add(1, Relaxed);
                    }
                    Ok(Event::Incoming(Packet::PubAck(a))) => {
                        if let Some(id) = session.lock().unwrap().by_pkid.remove(&a.pkid) { let _ = ack_tx.send(id); }
                    }
                    Ok(_) => {}
                    Err(e) => {
                        let was = { let mut s = session.lock().unwrap(); let w = s.connected; *s = Session::default(); w };
                        stats.connected.store(false, Relaxed);
                        if was { warn!("broker connection lost: {e}; buffering in the outbox"); }
                        tokio::time::sleep(Duration::from_secs(1)).await;
                    }
                }
            }
        });
    }

    // Acknowledged rows leave the outbox, in batches.
    {
        let (outbox, stats) = (outbox.clone(), stats.clone());
        tokio::spawn(async move {
            let mut batch = vec![];
            loop {
                let n = ack_rx.recv_many(&mut batch, 2000).await;
                if n == 0 { break; }
                if let Err(e) = outbox.lock().unwrap().delete(&batch) { warn!("outbox delete failed: {e}"); }
                stats.acked.fetch_add(n as u64, Relaxed);
                batch.clear();
            }
        });
    }

    // Sender: oldest first, never more than the client can take without blocking.
    {
        let (outbox, session, client) = (outbox.clone(), session.clone(), client.clone());
        tokio::spawn(async move {
            loop {
                let (connected, after) = { let s = session.lock().unwrap(); (s.connected, s.last_sent) };
                if !connected { tokio::time::sleep(Duration::from_millis(100)).await; continue; }
                let rows = match outbox.lock().unwrap().next(after, 500) { Ok(r) => r, Err(e) => { warn!("outbox read failed: {e}"); vec![] } };
                let mut sent = 0;
                {
                    let mut s = session.lock().unwrap();
                    if s.connected && s.last_sent == after {
                        for (id, topic, payload) in rows.iter() {
                            // full request queue: stop here, the rest goes next round
                            if client.try_publish(topic.as_str(), QoS::AtLeastOnce, false, payload.as_bytes().to_vec()).is_err() { break; }
                            s.order.push_back(*id);
                            s.last_sent = *id;
                            sent += 1;
                        }
                    }
                }
                if sent == 0 { tokio::time::sleep(Duration::from_millis(10)).await; }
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
                    "machines": assets.len(), "machines_online": online,
                    "poll_cycles": stats.cycles.load(Relaxed), "last_cycle_ms": stats.last_cycle_ms.load(Relaxed),
                    "enqueued": stats.enqueued.load(Relaxed), "published": stats.published.load(Relaxed),
                    "acked": stats.acked.load(Relaxed), "sessions": stats.reconnects.load(Relaxed),
                }).to_string();
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                let _ = sock.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\naccess-control-allow-origin: *\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
            }
        });
    }

    // Track the outbox high-water mark every second for the status page.
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let p = outbox.lock().unwrap().pending().unwrap_or(0);
        stats.max_pending.fetch_max(p, Relaxed);
    }
}

static POLLER_ONLINE: std::sync::LazyLock<Mutex<HashMap<usize, u64>>> = std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));
