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
    pub reason: HashMap<String, i16>,
    pub feeder: HashMap<String, i16>,
    pub machine: HashMap<String, i16>,
    pub color: HashMap<String, i16>,
    pub product: HashMap<String, i16>,
}

pub async fn load_lookups(c: &Client) -> Result<Lookups> {
    let mut l = Lookups::default();
    for (t, map) in [("reason_code", &mut l.reason), ("feeder", &mut l.feeder), ("machine", &mut l.machine),
                     ("lamp_color", &mut l.color), ("product", &mut l.product)] {
        for r in c.query(&format!("select id, code from {t}"), &[]).await? {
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
            Msg::Reason(r) => machine(&r.machine)
                .or_else(|| (!self.reason.contains_key(&r.reason)).then(|| format!("unknown reason {}", r.reason))),
            Msg::State(s) => machine(&s.machine)
                .or_else(|| (!self.color.contains_key(&s.color)).then(|| format!("unknown colour {}", s.color)))
                .or_else(|| s.product.as_ref().and_then(product)),
            Msg::Count(c) => machine(&c.machine).or_else(|| product(&c.product)),
        }
    }
}

#[derive(Serialize, Debug)]
struct PowerRow<'a> { feeder_id: i16, ts: &'a str, seq: i64, supply_id: i16, voltage_v: Option<f64> }
#[derive(Serialize, Debug)]
struct ReasonRow<'a> {
    machine_id: i16, stop_ts: &'a str, ts: &'a str, seq: i64, reason_id: i16,
    failure_mode: Option<&'a str>, failure_mechanism: Option<&'a str>, failure_cause: Option<&'a str>,
    item: Option<&'a str>, note: Option<&'a str>,
}
#[derive(Serialize, Debug)]
struct StateRow<'a> { machine_id: i16, ts: &'a str, seq: i64, color_id: i16, product_id: Option<i16> }
#[derive(Serialize, Debug)]
struct CountRow<'a> { machine_id: i16, ts: &'a str, seq: i64, product_id: i16, window_s: i32, good: i32, reject: i32, rework: i32 }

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
      select * from jsonb_to_recordset($1::jsonb)
        as x(feeder_id smallint, ts timestamptz, seq bigint, supply_id smallint, voltage_v real)
      on conflict do nothing
      returning feeder_id, ts, seq, supply_id
    ),
    r as (
      insert into stop_reason (machine_id, stop_ts, ts, seq, reason_id, failure_mode, failure_mechanism, failure_cause, item, note)
      select * from jsonb_to_recordset($2::jsonb)
        as x(machine_id smallint, stop_ts timestamptz, ts timestamptz, seq bigint, reason_id smallint,
             failure_mode text, failure_mechanism text, failure_cause text, item text, note text)
      on conflict do nothing
      returning machine_id, stop_ts, reason_id
    ),
    s as (
      insert into lamp_event (machine_id, ts, seq, color_id, product_id)
      select * from jsonb_to_recordset($3::jsonb)
        as x(machine_id smallint, ts timestamptz, seq bigint, color_id smallint, product_id smallint)
      on conflict do nothing
      returning machine_id, ts, seq, color_id, product_id
    ),
    c as (
      insert into part_count (machine_id, ts, seq, product_id, window_s, good, reject, rework)
      select * from jsonb_to_recordset($4::jsonb)
        as x(machine_id smallint, ts timestamptz, seq bigint, product_id smallint, window_s int, good int, reject int, rework int)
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
    if energized { return 1 }
    match cause { Some("UTILITY") => 3, Some("TRIP") => 4, Some("ISOLATED") => 5, _ => 6 }
}

fn iso(t: DateTime<Utc>) -> String { t.to_rfc3339_opts(SecondsFormat::Millis, true) }

pub async fn write_batch(c: &Client, l: &Lookups, msgs: &[Msg]) -> Result<Committed> {
    let (mut pw, mut rs, mut st, mut ct) = (vec![], vec![], vec![], vec![]);
    let mut oldest_count: Option<i64> = None;
    for m in msgs {
        match m {
            Msg::Power(p) => pw.push(PowerRow { feeder_id: l.feeder[&p.feeder], ts: &p.ts, seq: p.seq,
                                                supply_id: supply(p.energized, p.cause.as_deref()), voltage_v: p.voltage_v }),
            Msg::Reason(r) => rs.push(ReasonRow {
                machine_id: l.machine[&r.machine], stop_ts: &r.stop_ts, ts: &r.ts, seq: r.seq, reason_id: l.reason[&r.reason],
                failure_mode: r.failure.as_ref().map(|f| f.mode.as_str()),
                failure_mechanism: r.failure.as_ref().map(|f| f.mechanism.as_str()),
                failure_cause: r.failure.as_ref().and_then(|f| f.cause.as_deref()),
                item: r.item.as_deref(), note: r.note.as_deref() }),
            Msg::State(s) => st.push(StateRow { machine_id: l.machine[&s.machine], ts: &s.ts, seq: s.seq, color_id: l.color[&s.color],
                                                product_id: s.product.as_ref().map(|p| l.product[p]) }),
            Msg::Count(n) => {
                let t = DateTime::parse_from_rfc3339(&n.ts).map(|t| t.timestamp_millis()).unwrap_or(i64::MAX);
                oldest_count = Some(oldest_count.map_or(t, |o| o.min(t)));
                ct.push(CountRow { machine_id: l.machine[&n.machine], ts: &n.ts, seq: n.seq, product_id: l.product[&n.product],
                                   window_s: n.window_s, good: n.good, reject: n.reject, rework: n.rework.unwrap_or(0) })
            }
        }
    }
    let rows = c.query(SQL, &[&Json(&pw), &Json(&rs), &Json(&st), &Json(&ct)]).await?;
    let mut out = Committed { oldest_count, received: msgs.len(), ..Default::default() };
    for r in rows {
        let (k, id, ts): (&str, i16, DateTime<Utc>) = (r.get(0), r.get(1), r.get(2));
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
