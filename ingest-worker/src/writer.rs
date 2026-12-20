// Writes one batch to the raw hypertables in one statement, the same SQL as
// reporting-service/src/writer.ts: idempotent inserts (a redelivery is a no-op) and the touched
// hours marked dirty for the rollup, in the same transaction.
use crate::contract::Msg;
use anyhow::Result;
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use std::collections::HashMap;
use tokio_postgres::{Client, types::Json};

#[derive(Clone, Default)]
pub struct Lookups {
    pub reason: HashMap<String, i32>,
    pub feeder: HashMap<String, i32>,
    pub machine: HashMap<String, i32>,
    pub color: HashMap<String, i32>,
    pub product: HashMap<String, i32>,
}

pub async fn load_lookups(c: &Client) -> Result<Lookups> {
    let mut l = Lookups::default();
    for (t, map) in [
        ("reason_code", &mut l.reason),
        ("feeder", &mut l.feeder),
        ("machine", &mut l.machine),
        ("lamp_color", &mut l.color),
        ("product", &mut l.product),
    ] {
        for r in c.query(&format!("select id::int, code from {t}"), &[]).await? {
            map.insert(r.get(1), r.get(0));
        }
    }
    Ok(l)
}

impl Lookups {
    /// An error for a message that names something the database does not know.
    pub fn resolve(&self, m: &Msg) -> Option<String> {
        let machine = |c: &String| (!self.machine.contains_key(c)).then(|| format!("unknown machine {c}"));
        let product = |p: &String| (!self.product.contains_key(p)).then(|| format!("unknown product {p}"));
        match m {
            Msg::Power(p) => (!self.feeder.contains_key(&p.feeder)).then(|| format!("unknown feeder {}", p.feeder)),
            Msg::Reason(r) => machine(&r.machine).or_else(|| (!self.reason.contains_key(&r.reason)).then(|| format!("unknown reason {}", r.reason))),
            Msg::State(s) => machine(&s.machine)
                .or_else(|| (!self.color.contains_key(&s.color)).then(|| format!("unknown colour {}", s.color)))
                .or_else(|| s.product.as_ref().and_then(product)),
            Msg::Count(c) => machine(&c.machine).or_else(|| product(&c.product)),
        }
    }
}

#[derive(Serialize, Debug)]
struct PowerRow<'a> {
    feeder_id: i32,
    ts: &'a str,
    seq: i64,
    supply_id: i16,
    voltage_v: Option<f64>,
}
#[derive(Serialize, Debug)]
struct ReasonRow<'a> {
    machine_id: i32,
    stop_ts: &'a str,
    ts: &'a str,
    seq: i64,
    reason_id: i32,
    failure_mode: Option<&'a str>,
    failure_mechanism: Option<&'a str>,
    failure_cause: Option<&'a str>,
    item: Option<&'a str>,
    note: Option<&'a str>,
}
#[derive(Serialize, Debug)]
struct StateRow<'a> {
    machine_id: i32,
    ts: &'a str,
    seq: i64,
    color_id: i32,
    product_id: Option<i32>,
}
#[derive(Serialize, Debug)]
struct CountRow<'a> {
    machine_id: i32,
    ts: &'a str,
    seq: i64,
    product_id: i32,
    window_s: i32,
    good: i32,
    reject: i32,
    rework: i32,
}

// What was new (duplicates are not returned). The reporting service turns these into the live
// board's updates, so they go out after the commit in the shape its ingest produces.
#[derive(Serialize, Default)]
pub struct Committed {
    pub states: Vec<serde_json::Value>,
    pub counts: Vec<serde_json::Value>,
    pub powers: Vec<serde_json::Value>,
    pub reasons: Vec<serde_json::Value>,
    pub oldest_count: Option<i64>,
    pub received: usize,
    pub duplicates: usize,
}

const SQL: &str = "
    with p as (
      insert into power_event (feeder_id, ts, seq, supply_id, voltage_v)
      {P}
      on conflict do nothing
      returning feeder_id, ts, seq, supply_id
    ),
    r as (
      insert into stop_reason (machine_id, stop_ts, ts, seq, reason_id, failure_mode, failure_mechanism, failure_cause, item, note)
      {R}
      on conflict do nothing
      returning machine_id, stop_ts, reason_id
    ),
    s as (
      insert into lamp_event (machine_id, ts, seq, color_id, product_id)
      {S}
      on conflict do nothing
      returning machine_id, ts, seq, color_id, product_id
    ),
    c as (
      insert into part_count (machine_id, ts, seq, product_id, window_s, good, reject, rework)
      {C}
      on conflict do nothing
      returning machine_id, ts, good, reject, rework
    ),
    -- Sorted, so parallel writers take the dirty-hour keys in the same order (no deadlock).
    d as (
      insert into rollup_dirty (machine_id, hour)
      select * from (
      select distinct machine_id, date_bin('1 hour', ts, '2000-01-01') from s
      union
      select distinct m.id, date_bin('1 hour', p.ts, '2000-01-01')
      from p join feeder_chain() c on c.member = p.feeder_id join machine m on m.feeder_id = c.leaf
      union
      select distinct machine_id, date_bin('1 hour', stop_ts - interval '5 seconds', '2000-01-01') from r
      ) u order by 1, 2
      on conflict do nothing
    )
    select 's' as k, machine_id, ts, seq::bigint, color_id::int, product_id::int from s
    union all
    select 'c', machine_id, ts, good::bigint, reject::int, rework::int from c
    union all
    select 'p', feeder_id, ts, seq::bigint, supply_id::int, null::int from p
    union all
    select 'r', machine_id, stop_ts, null::bigint, reason_id::int, null::int from r";

pub fn supply(energized: bool, cause: Option<&str>) -> i16 {
    if energized {
        return 1;
    }
    match cause {
        Some("UTILITY") => 3,
        Some("TRIP") => 4,
        Some("ISOLATED") => 5,
        _ => 6,
    }
}

fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// How a batch reaches PostgreSQL (`PG_WRITE`). Both run the same insert, duplicate check and
/// rollup marking in one statement; they differ in how the rows travel:
/// `unnest` (default): typed arrays in the binary protocol;
/// `json`: one JSON document per kind, parsed by PostgreSQL (`jsonb_to_recordset`).
/// Measured with 10,000-message batches, unnest cost PostgreSQL 47–51 µs of CPU per message,
/// json 56–58. Binary COPY into temporary tables first measured 47–65 and was dropped.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Mode {
    Json,
    Unnest,
}

pub fn mode() -> Mode {
    match std::env::var("PG_WRITE").as_deref() {
        Ok("json") => Mode::Json,
        _ => Mode::Unnest,
    }
}

fn sql(m: Mode) -> String {
    let src: [&str; 4] = match m {
        Mode::Json => [
            "select * from jsonb_to_recordset($1::jsonb)\n        as x(feeder_id integer, ts timestamptz, seq bigint, supply_id smallint, voltage_v real)",
            "select * from jsonb_to_recordset($2::jsonb)\n        as x(machine_id integer, stop_ts timestamptz, ts timestamptz, seq bigint, reason_id integer,\n             failure_mode text, failure_mechanism text, failure_cause text, item text, note text)",
            "select * from jsonb_to_recordset($3::jsonb)\n        as x(machine_id integer, ts timestamptz, seq bigint, color_id smallint, product_id integer)",
            "select * from jsonb_to_recordset($4::jsonb)\n        as x(machine_id integer, ts timestamptz, seq bigint, product_id integer, window_s int, good int, reject int, rework int)",
        ],
        Mode::Unnest => [
            "select * from unnest($1::int[], $2::timestamptz[], $3::bigint[], $4::smallint[], $5::real[])",
            "select * from unnest($6::int[], $7::timestamptz[], $8::timestamptz[], $9::bigint[], $10::int[],\n        $11::text[], $12::text[], $13::text[], $14::text[], $15::text[])",
            "select * from unnest($16::int[], $17::timestamptz[], $18::bigint[], $19::int[], $20::int[])",
            "select * from unnest($21::int[], $22::timestamptz[], $23::bigint[], $24::int[], $25::int[], $26::int[], $27::int[], $28::int[])",
        ],
    };
    SQL.replace("{P}", src[0]).replace("{R}", src[1]).replace("{S}", src[2]).replace("{C}", src[3])
}

// The batch by column, for the binary paths.
#[derive(Default)]
struct Cols<'a> {
    p_feeder: Vec<i32>,
    p_ts: Vec<DateTime<Utc>>,
    p_seq: Vec<i64>,
    p_supply: Vec<i16>,
    p_volt: Vec<Option<f32>>,
    r_machine: Vec<i32>,
    r_stop: Vec<DateTime<Utc>>,
    r_ts: Vec<DateTime<Utc>>,
    r_seq: Vec<i64>,
    r_reason: Vec<i32>,
    r_mode: Vec<Option<&'a str>>,
    r_mech: Vec<Option<&'a str>>,
    r_cause: Vec<Option<&'a str>>,
    r_item: Vec<Option<&'a str>>,
    r_note: Vec<Option<&'a str>>,
    s_machine: Vec<i32>,
    s_ts: Vec<DateTime<Utc>>,
    s_seq: Vec<i64>,
    s_color: Vec<i32>,
    s_product: Vec<Option<i32>>,
    c_machine: Vec<i32>,
    c_ts: Vec<DateTime<Utc>>,
    c_seq: Vec<i64>,
    c_product: Vec<i32>,
    c_window: Vec<i32>,
    c_good: Vec<i32>,
    c_reject: Vec<i32>,
    c_rework: Vec<i32>,
}

fn ts(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s).ok().map(|t| t.with_timezone(&Utc))
}

// None if a timestamp is not RFC 3339 as chrono reads it; that batch goes the JSON way, where
// PostgreSQL parses it as before.
fn columns<'a>(l: &Lookups, msgs: &'a [Msg]) -> Option<Cols<'a>> {
    let mut c = Cols::default();
    for m in msgs {
        match m {
            Msg::Power(p) => {
                c.p_feeder.push(l.feeder[&p.feeder]);
                c.p_ts.push(ts(&p.ts)?);
                c.p_seq.push(p.seq);
                c.p_supply.push(supply(p.energized, p.cause.as_deref()));
                c.p_volt.push(p.voltage_v.map(|v| v as f32));
            }
            Msg::Reason(r) => {
                c.r_machine.push(l.machine[&r.machine]);
                c.r_stop.push(ts(&r.stop_ts)?);
                c.r_ts.push(ts(&r.ts)?);
                c.r_seq.push(r.seq);
                c.r_reason.push(l.reason[&r.reason]);
                c.r_mode.push(r.failure.as_ref().map(|f| f.mode.as_str()));
                c.r_mech.push(r.failure.as_ref().map(|f| f.mechanism.as_str()));
                c.r_cause.push(r.failure.as_ref().and_then(|f| f.cause.as_deref()));
                c.r_item.push(r.item.as_deref());
                c.r_note.push(r.note.as_deref());
            }
            Msg::State(s) => {
                c.s_machine.push(l.machine[&s.machine]);
                c.s_ts.push(ts(&s.ts)?);
                c.s_seq.push(s.seq);
                c.s_color.push(l.color[&s.color]);
                c.s_product.push(s.product.as_ref().map(|p| l.product[p]));
            }
            Msg::Count(n) => {
                c.c_machine.push(l.machine[&n.machine]);
                c.c_ts.push(ts(&n.ts)?);
                c.c_seq.push(n.seq);
                c.c_product.push(l.product[&n.product]);
                c.c_window.push(n.window_s);
                c.c_good.push(n.good);
                c.c_reject.push(n.reject);
                c.c_rework.push(n.rework.unwrap_or(0));
            }
        }
    }
    Some(c)
}

pub async fn write_batch(c: &Client, l: &Lookups, msgs: &[Msg]) -> Result<Committed> {
    let oldest_count = msgs
        .iter()
        .filter_map(|m| match m {
            Msg::Count(n) => Some(DateTime::parse_from_rfc3339(&n.ts).map(|t| t.timestamp_millis()).unwrap_or(i64::MAX)),
            _ => None,
        })
        .min();
    let mode = mode();
    let cols = if mode == Mode::Json { None } else { columns(l, msgs) };
    let rows = match (mode, &cols) {
        (Mode::Unnest, Some(k)) => {
            c.query(
                &sql(Mode::Unnest),
                &[
                    &k.p_feeder,
                    &k.p_ts,
                    &k.p_seq,
                    &k.p_supply,
                    &k.p_volt,
                    &k.r_machine,
                    &k.r_stop,
                    &k.r_ts,
                    &k.r_seq,
                    &k.r_reason,
                    &k.r_mode,
                    &k.r_mech,
                    &k.r_cause,
                    &k.r_item,
                    &k.r_note,
                    &k.s_machine,
                    &k.s_ts,
                    &k.s_seq,
                    &k.s_color,
                    &k.s_product,
                    &k.c_machine,
                    &k.c_ts,
                    &k.c_seq,
                    &k.c_product,
                    &k.c_window,
                    &k.c_good,
                    &k.c_reject,
                    &k.c_rework,
                ],
            )
            .await?
        }
        _ => json_rows(c, l, msgs).await?,
    };
    let mut out = Committed {
        oldest_count,
        received: msgs.len(),
        ..Default::default()
    };
    for r in rows {
        let (k, id, ts): (&str, i32, DateTime<Utc>) = (r.get(0), r.get(1), r.get(2));
        let (a, b, cc): (Option<i64>, Option<i32>, Option<i32>) = (r.get(3), r.get(4), r.get(5));
        match k {
            "s" => out.states.push(serde_json::json!({ "machine_id": id, "ts": iso(ts), "seq": a, "color_id": b, "product_id": cc })),
            "c" => out.counts.push(serde_json::json!({ "machine_id": id, "ts": iso(ts), "good": a, "reject": b, "rework": cc })),
            "p" => out.powers.push(serde_json::json!({ "feeder_id": id, "ts": iso(ts), "seq": a, "supply_id": b })),
            _ => out.reasons.push(serde_json::json!({ "machine_id": id, "stop_ts": iso(ts), "reason_id": b })),
        }
    }
    out.duplicates = msgs.len() - out.states.len() - out.counts.len() - out.powers.len() - out.reasons.len();
    Ok(out)
}

async fn json_rows(c: &Client, l: &Lookups, msgs: &[Msg]) -> Result<Vec<tokio_postgres::Row>> {
    let (mut pw, mut rs, mut st, mut ct) = (vec![], vec![], vec![], vec![]);
    for m in msgs {
        match m {
            Msg::Power(p) => pw.push(PowerRow {
                feeder_id: l.feeder[&p.feeder],
                ts: &p.ts,
                seq: p.seq,
                supply_id: supply(p.energized, p.cause.as_deref()),
                voltage_v: p.voltage_v,
            }),
            Msg::Reason(r) => rs.push(ReasonRow {
                machine_id: l.machine[&r.machine],
                stop_ts: &r.stop_ts,
                ts: &r.ts,
                seq: r.seq,
                reason_id: l.reason[&r.reason],
                failure_mode: r.failure.as_ref().map(|f| f.mode.as_str()),
                failure_mechanism: r.failure.as_ref().map(|f| f.mechanism.as_str()),
                failure_cause: r.failure.as_ref().and_then(|f| f.cause.as_deref()),
                item: r.item.as_deref(),
                note: r.note.as_deref(),
            }),
            Msg::State(s) => st.push(StateRow {
                machine_id: l.machine[&s.machine],
                ts: &s.ts,
                seq: s.seq,
                color_id: l.color[&s.color],
                product_id: s.product.as_ref().map(|p| l.product[p]),
            }),
            Msg::Count(n) => ct.push(CountRow {
                machine_id: l.machine[&n.machine],
                ts: &n.ts,
                seq: n.seq,
                product_id: l.product[&n.product],
                window_s: n.window_s,
                good: n.good,
                reject: n.reject,
                rework: n.rework.unwrap_or(0),
            }),
        }
    }
    Ok(c.query(&sql(Mode::Json), &[&Json(&pw), &Json(&rs), &Json(&st), &Json(&ct)]).await?)
}
