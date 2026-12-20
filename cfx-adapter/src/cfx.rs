//! IPC-CFX (IPC-2591) messages to the OEE contract. One CFX message gives at most one contract
//! message, and the same CFX message always gives the same contract message (sequence numbers
//! come from the CFX timestamp), so a redelivery is a no-op in the database.
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Deserialize;
use serde_json::{Value, json};

/// A CFX envelope (the JSON the SDK puts in the AMQP body).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Envelope {
    pub message_name: String,
    pub time_stamp: String,
    pub source: Option<String>,
    #[serde(default)]
    pub message_body: Value,
}

/// The body as the SDK sends it: UTF-8 JSON, gzip when content-encoding says so, one envelope
/// or an array of them.
pub fn decode(body: &[u8], gzip: bool) -> anyhow::Result<Vec<Envelope>> {
    let raw = if gzip {
        use std::io::Read;
        let mut out = vec![];
        flate2::read::GzDecoder::new(body).read_to_end(&mut out)?;
        out
    } else {
        body.to_vec()
    };
    let v: Value = serde_json::from_slice(&raw)?;
    Ok(match v {
        Value::Array(a) => a.into_iter().map(serde_json::from_value).collect::<Result<_, _>>()?,
        v => vec![serde_json::from_value(v)?],
    })
}

/// SEMI E10 state (CFX ResourceState) to the plant's lamp colours, by state family:
/// productive, standby, engineering, scheduled down, unscheduled down, non-scheduled.
pub fn lamp(state: i64) -> &'static str {
    match state {
        1000..=1999 => "GREEN",
        2000..=2999 => "YELLOW",
        3000..=4999 => "BLUE", // engineering, scheduled downtime (set-up, maintenance)
        5000..=5999 => "RED",
        6100 => "OFF", // unworked shift: plant closed
        _ => "WHITE",  // other non-scheduled time
    }
}

/// CFX states arrive as numbers or as numeric strings (both appear in the wild).
fn state_code(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))
}

pub fn time(ts: &str) -> anyhow::Result<DateTime<Utc>> {
    Ok(DateTime::parse_from_rfc3339(ts)?.with_timezone(&Utc))
}
fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// What a CFX message means for OEE.
#[derive(Debug, PartialEq)]
pub enum Mapped {
    /// A contract message: subject kind (state, count) and payload.
    Contract { kind: &'static str, payload: Value },
    /// The machine's active recipe (its product).
    Recipe(String),
    /// Not used for OEE (WorkStarted, FaultOccurred, ...).
    Ignored,
}

pub fn map(env: &Envelope, machine: &str, product: Option<&str>) -> anyhow::Result<Mapped> {
    let t = time(&env.time_stamp)?;
    let seq = t.timestamp_micros(); // the machine's own time: the same on every redelivery
    let b = &env.message_body;
    Ok(match env.message_name.as_str() {
        "CFX.ResourcePerformance.StationStateChanged" => {
            let s = b.get("NewState").and_then(state_code).ok_or_else(|| anyhow::anyhow!("no NewState"))?;
            let mut p = json!({ "schema": "oee.lamp-state/1", "machine": machine, "seq": seq, "ts": iso(t), "color": lamp(s) });
            if let Some(pr) = product {
                p["product"] = json!(pr)
            }
            Mapped::Contract { kind: "state", payload: p }
        }
        "CFX.Production.RecipeActivated" => match b.get("RecipeName").and_then(Value::as_str) {
            Some(r) => Mapped::Recipe(r.to_string()),
            None => anyhow::bail!("no RecipeName"),
        },
        "CFX.Production.WorkCompleted" => {
            let units = b.get("Units").and_then(Value::as_array).cloned().unwrap_or_default();
            let (mut good, mut reject) = (0u64, 0u64);
            if units.is_empty() {
                // no per-unit results: the transaction's result counts for all its units
                let n = b.get("UnitCount").and_then(Value::as_u64).unwrap_or(0);
                if b.get("Result").and_then(Value::as_str) == Some("Failed") { reject = n } else { good = n }
            } else {
                for u in &units {
                    if u.get("Status").and_then(Value::as_str) == Some("Fail") { reject += 1 } else { good += 1 }
                }
            }
            let Some(product) = product else {
                anyhow::bail!("work completed before any recipe was activated")
            };
            // A one-second window holding the completion, so it never crosses an hour.
            let start = DateTime::from_timestamp(t.timestamp(), 0).unwrap_or(t);
            Mapped::Contract {
                kind: "count",
                payload: json!({ "schema": "oee.part-count/1", "machine": machine, "seq": seq,
                "ts": iso(start), "window_s": 1, "product": product, "good": good, "reject": reject }),
            }
        }
        _ => Mapped::Ignored,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn env(name: &str, body: Value) -> Envelope {
        Envelope {
            message_name: name.into(),
            time_stamp: "2026-12-10T06:00:01.250+00:00".into(),
            source: Some("sg01.smt-l1.SMT-001".into()),
            message_body: body,
        }
    }

    #[test]
    fn station_states_become_lamp_colours() {
        let m = map(
            &env("CFX.ResourcePerformance.StationStateChanged", json!({"OldState": 2200, "NewState": "5300"})),
            "SMT-001",
            Some("P-201"),
        )
        .unwrap();
        let Mapped::Contract { kind, payload } = m else { panic!() };
        assert_eq!(kind, "state");
        assert_eq!(payload["color"], "RED");
        assert_eq!(payload["product"], "P-201");
        assert_eq!(payload["ts"], "2026-12-10T06:00:01.250Z");
        assert_eq!(payload["seq"], 1_796_882_401_250_000i64);
        assert_eq!(lamp(1100), "GREEN");
        assert_eq!(lamp(2202), "YELLOW");
        assert_eq!(lamp(4500), "BLUE");
        assert_eq!(lamp(6000), "WHITE");
        assert_eq!(lamp(6100), "OFF");
    }

    #[test]
    fn work_completed_counts_units_pass_and_fail() {
        let units = json!([{"Status": "Pass"}, {"Status": "Fail"}, {"Status": "Pass"}]);
        let m = map(
            &env("CFX.Production.WorkCompleted", json!({"Result": "Completed", "UnitCount": 3, "Units": units})),
            "SMT-001",
            Some("P-202"),
        )
        .unwrap();
        let Mapped::Contract { kind, payload } = m else { panic!() };
        assert_eq!((kind, payload["good"].as_u64(), payload["reject"].as_u64()), ("count", Some(2), Some(1)));
        assert_eq!(payload["ts"], "2026-12-10T06:00:01.000Z");
        let failed = map(&env("CFX.Production.WorkCompleted", json!({"Result": "Failed", "UnitCount": 4, "Units": []})), "SMT-001", Some("P-202")).unwrap();
        let Mapped::Contract { payload, .. } = failed else { panic!() };
        assert_eq!((payload["good"].as_u64(), payload["reject"].as_u64()), (Some(0), Some(4)));
        assert!(map(&env("CFX.Production.WorkCompleted", json!({"UnitCount": 1})), "SMT-001", None).is_err());
    }

    #[test]
    fn same_message_same_contract_message() {
        let e = env("CFX.ResourcePerformance.StationStateChanged", json!({"NewState": 1100}));
        assert_eq!(map(&e, "SMT-001", None).unwrap(), map(&e, "SMT-001", None).unwrap());
        assert_eq!(map(&env("CFX.Production.WorkStarted", json!({})), "SMT-001", None).unwrap(), Mapped::Ignored);
        assert_eq!(
            map(&env("CFX.Production.RecipeActivated", json!({"RecipeName": "P-203"})), "SMT-001", None).unwrap(),
            Mapped::Recipe("P-203".into())
        );
    }

    #[test]
    fn gzip_and_arrays_decode() {
        use std::io::Write;
        let one = r#"{"MessageName":"CFX.Production.WorkStarted","TimeStamp":"2026-12-10T06:00:00+00:00","Source":"x","MessageBody":{}}"#;
        let mut gz = flate2::write::GzEncoder::new(vec![], flate2::Compression::fast());
        gz.write_all(format!("[{one},{one}]").as_bytes()).unwrap();
        assert_eq!(decode(&gz.finish().unwrap(), true).unwrap().len(), 2);
        assert_eq!(decode(one.as_bytes(), false).unwrap().len(), 1);
    }
}
