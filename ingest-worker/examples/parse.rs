// Contract check cost per message: cargo run --release --example parse
#[path = "../src/contract.rs"]
mod contract;
fn main() {
    let c = contract::Contract::load(std::path::Path::new("../contract")).unwrap();
    let ts = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let body = format!(r#"{{"schema":"oee.part-count/1","machine":"INJ-001","seq":123456789,"ts":"{ts}","window_s":60,"product":"P-001","good":12,"reject":1}}"#);
    let subj = "oee.v1.sg01.molding.l1.INJ-001.count";
    let now = chrono::Utc::now().timestamp_millis();
    let n = 200_000;
    let t = std::time::Instant::now();
    for _ in 0..n {
        assert!(c.parse(subj, body.as_bytes(), now).is_ok());
    }
    println!("{:.2} µs per message", t.elapsed().as_secs_f64() * 1e6 / n as f64);
}
