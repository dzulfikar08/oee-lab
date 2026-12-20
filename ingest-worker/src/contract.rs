// The contract check, the same rules as reporting-service/src/contract.ts: subject shape, JSON
// Schema (with formats), topic and payload naming the same machine, no timestamps from the future.
use anyhow::{Context, Result};
use chrono::DateTime;
use regex::Regex;
use serde::Deserialize;
use serde_json::Value;
use std::path::Path;

#[derive(Deserialize)]
pub struct LampState {
    pub machine: String,
    pub seq: i64,
    pub ts: String,
    pub color: String,
    pub product: Option<String>,
}

#[derive(Deserialize)]
pub struct PartCount {
    pub machine: String,
    pub seq: i64,
    pub ts: String,
    pub product: String,
    pub window_s: i32,
    pub good: i32,
    pub reject: i32,
    pub rework: Option<i32>,
}

#[derive(Deserialize)]
pub struct PowerState {
    pub feeder: String,
    pub seq: i64,
    pub ts: String,
    pub energized: bool,
    pub cause: Option<String>,
    pub voltage_v: Option<f64>,
}

#[derive(Deserialize)]
pub struct Failure {
    pub mode: String,
    pub mechanism: String,
    pub cause: Option<String>,
}

#[derive(Deserialize)]
pub struct StopReason {
    pub machine: String,
    pub seq: i64,
    pub ts: String,
    pub stop_ts: String,
    pub reason: String,
    pub failure: Option<Failure>,
    pub item: Option<String>,
    pub note: Option<String>,
}

pub enum Msg {
    State(LampState),
    Count(PartCount),
    Power(PowerState),
    Reason(StopReason),
}

/// A message that can never be written: (dead-letter reason, detail).
pub type Reject = (&'static str, String);

pub struct Contract {
    state: jsonschema::Validator,
    count: jsonschema::Validator,
    power: jsonschema::Validator,
    reason: jsonschema::Validator,
    subject: Regex,
    power_subject: Regex,
}

const MAX_FUTURE_MS: i64 = 5 * 60_000;

fn ms(ts: &str) -> i64 {
    DateTime::parse_from_rfc3339(ts).map(|t| t.timestamp_millis()).unwrap_or(i64::MIN)
}

impl Contract {
    pub fn load(dir: &Path) -> Result<Self> {
        let v = |f: &str| -> Result<jsonschema::Validator> {
            let p = dir.join("schemas").join(f);
            let s: Value = serde_json::from_slice(&std::fs::read(&p).with_context(|| p.display().to_string())?)?;
            jsonschema::options().should_validate_formats(true).build(&s).map_err(|e| anyhow::anyhow!("{f}: {e}"))
        };
        Ok(Self {
            state: v("lamp-state.v1.json")?,
            count: v("part-count.v1.json")?,
            power: v("power-state.v1.json")?,
            reason: v("stop-reason.v1.json")?,
            // MQTT topic oee/v1/{site}/{area}/{line}/{machine}/{kind} as a NATS subject; the server
            // puts the partition after oee (oee.2.v1...., nats/nats.conf)
            subject: Regex::new(r"^oee\.(?:[0-9]+\.)?v1\.([a-z0-9-]+)\.([a-z0-9-]+)\.([a-z0-9-]+)\.([A-Z]{2,4}-[0-9]{3})\.(state|count|reason)$")?,
            // EMS feeders: oee/v1/{site}/energy/ems/{feeder}/power
            power_subject: Regex::new(r"^oee\.(?:[0-9]+\.)?v1\.([a-z0-9-]+)\.energy\.([a-z0-9-]+)\.([A-Z]{2,5}-[A-Z]{2,4})\.power$")?,
        })
    }

    fn check(v: &jsonschema::Validator, body: &Value) -> Result<(), Reject> {
        v.validate(body).map_err(|e| {
            let p = e.instance_path().to_string();
            ("schema", format!("{} {}", if p.is_empty() { "/" } else { &p }, e))
        })
    }

    pub fn parse(&self, subject: &str, data: &[u8], now_ms: i64) -> Result<Msg, Reject> {
        let json = |d: &[u8]| serde_json::from_slice::<Value>(d).map_err(|_| ("bad_json", "payload is not JSON".to_string()));
        let shape = |e: serde_json::Error| ("schema", e.to_string());
        if let Some(c) = self.power_subject.captures(subject) {
            let body = json(data)?;
            Self::check(&self.power, &body)?;
            let m: PowerState = serde_json::from_value(body).map_err(shape)?;
            if m.feeder != c[3] {
                return Err(("topic_mismatch", format!("topic {}, payload {}", &c[3], m.feeder)));
            }
            if ms(&m.ts) > now_ms + MAX_FUTURE_MS {
                return Err(("future_ts", m.ts));
            }
            return Ok(Msg::Power(m));
        }
        let Some(c) = self.subject.captures(subject) else {
            return Err(("bad_subject", subject.to_string()));
        };
        let body = json(data)?;
        let (machine, ts) = (c[4].to_string(), &c[5]);
        let msg = match ts {
            "state" => {
                Self::check(&self.state, &body)?;
                Msg::State(serde_json::from_value(body).map_err(shape)?)
            }
            "count" => {
                Self::check(&self.count, &body)?;
                Msg::Count(serde_json::from_value(body).map_err(shape)?)
            }
            _ => {
                Self::check(&self.reason, &body)?;
                Msg::Reason(serde_json::from_value(body).map_err(shape)?)
            }
        };
        let (m, t) = match &msg {
            Msg::State(s) => (&s.machine, &s.ts),
            Msg::Count(s) => (&s.machine, &s.ts),
            Msg::Reason(s) => (&s.machine, &s.ts),
            Msg::Power(_) => unreachable!(),
        };
        if *m != machine {
            return Err(("topic_mismatch", format!("topic {machine}, payload {m}")));
        }
        if ms(t) > now_ms + MAX_FUTURE_MS {
            return Err(("future_ts", t.clone()));
        }
        if let Msg::Reason(r) = &msg {
            if ms(&r.stop_ts) > ms(&r.ts) + 1000 {
                return Err(("schema", "stop_ts is after the entry time".into()));
            }
        }
        Ok(msg)
    }
}
