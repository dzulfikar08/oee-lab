//! Turns PLC register reads into contract messages. Pure logic, no I/O, so it is tested directly.
//!
//! Register image (13 holding registers per unit):
//!   0 lamp (0 off, 1 green, 2 yellow, 3 red, 4 blue, 5 white)   1 product index
//!   2-3 good parts (u32)   4-5 scrap (u32)   6-9 last lamp change, ms since epoch (u64)
//!   10 lamp change counter (u16)   11-12 rework (u32)
//! Good, scrap and rework are ISO 22400 GQ, SQ and RQ.
use crate::assets::Asset;
use chrono::{TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;

pub const REGISTERS: u16 = 13;
const COLORS: [&str; 6] = ["OFF", "GREEN", "YELLOW", "RED", "BLUE", "WHITE"];

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Image {
    pub lamp: u16,
    pub product: u16,
    pub good: u32,
    pub reject: u32,
    pub change_ms: i64,
    pub changes: u16,
    pub rework: u32,
}

impl Image {
    pub fn parse(r: &[u16]) -> Option<Image> {
        if r.len() < REGISTERS as usize || r[0] as usize >= COLORS.len() {
            return None;
        }
        let u32_at = |i: usize| ((r[i] as u32) << 16) | r[i + 1] as u32;
        let ms = r[6..10].iter().fold(0u64, |acc, w| (acc << 16) | *w as u64) as i64;
        Some(Image {
            lamp: r[0],
            product: r[1],
            good: u32_at(2),
            reject: u32_at(4),
            change_ms: ms,
            changes: r[10],
            rework: u32_at(11),
        })
    }
}

/// A message ready for the outbox.
#[derive(Debug, Clone, PartialEq)]
pub struct Out {
    pub topic: String,
    pub payload: String,
}

/// What the gateway remembers per machine. Persisted with the outbox in one transaction,
/// so a restart neither loses parts nor counts them twice.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct MachineState {
    pub online: bool,
    pub seq: u64,
    pub changes: Option<u16>,
    pub change_ms: i64,
    pub good: Option<u32>,
    pub reject: Option<u32>,
    #[serde(default)]
    pub rework: Option<u32>,
    pub window_start: i64,
    pub window_product: u16,
    pub window_good: u64,
    pub window_reject: u64,
    #[serde(default)]
    pub window_rework: u64,
}

fn iso(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms)
        .single()
        .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}

/// Parts since the last read. A counter that went backwards was reset (PLC restart): count from zero.
fn delta(prev: Option<u32>, now: u32) -> u64 {
    match prev {
        None => 0,
        Some(p) if now >= p => (now - p) as u64,
        Some(p) if p - now > u32::MAX / 2 => now.wrapping_sub(p) as u64, // wrapped past u32::MAX
        Some(_) => now as u64,                                           // reset
    }
}

pub struct Edge<'a> {
    pub asset: &'a Asset,
    pub window_ms: i64,
}

impl<'a> Edge<'a> {
    fn product(&self, idx: u16) -> &str {
        self.asset.products.get(idx as usize).or(self.asset.products.first()).map(|p| p.product.as_str()).unwrap_or("P-000")
    }

    fn state_msg(&self, st: &mut MachineState, img: &Image, ts_ms: i64) -> Out {
        st.seq += 1;
        Out {
            topic: self.asset.subject("state"),
            payload: json!({ "schema": "oee.lamp-state/1", "machine": self.asset.code, "seq": st.seq, "ts": iso(ts_ms),
                             "color": COLORS[img.lamp as usize], "product": self.product(img.product) })
            .to_string(),
        }
    }

    fn flush_window(&self, st: &mut MachineState, out: &mut Vec<Out>) {
        if st.window_good + st.window_reject + st.window_rework > 0 {
            st.seq += 1;
            out.push(Out {
                topic: self.asset.subject("count"),
                payload: json!({ "schema": "oee.part-count/1", "machine": self.asset.code, "seq": st.seq,
                                 "ts": iso(st.window_start), "window_s": self.window_ms / 1000,
                                 "product": self.product(st.window_product),
                                 "good": st.window_good, "reject": st.window_reject, "rework": st.window_rework })
                .to_string(),
            });
        }
        st.window_good = 0;
        st.window_reject = 0;
        st.window_rework = 0;
    }

    /// Close the counting window if the wall clock has passed its end. Called every cycle,
    /// also for machines that do not answer, so their last parts still go out.
    pub fn tick(&self, st: &mut MachineState, now_ms: i64, out: &mut Vec<Out>) {
        let aligned = now_ms - now_ms.rem_euclid(self.window_ms);
        if st.window_start == 0 {
            st.window_start = aligned;
        } else if aligned > st.window_start {
            self.flush_window(st, out);
            st.window_start = aligned;
        }
    }

    /// A successful read.
    pub fn on_image(&self, st: &mut MachineState, img: &Image, now_ms: i64) -> Vec<Out> {
        let mut out = vec![];
        self.tick(st, now_ms, &mut out);
        let was_online = st.online;
        st.online = true;
        // Lamp: report every change the PLC counted. On (re)connect report the current colour,
        // as the contract asks, stamped with the PLC's change time if it is new, else now.
        if !was_online {
            let ts = if img.change_ms > st.change_ms { img.change_ms } else { now_ms };
            out.push(self.state_msg(st, img, ts));
        } else if st.changes != Some(img.changes) {
            out.push(self.state_msg(st, img, img.change_ms.max(st.change_ms)));
        }
        st.changes = Some(img.changes);
        st.change_ms = st.change_ms.max(img.change_ms);
        // Counts: a product change closes the window early, so each window has one product.
        let (dg, dr, dw) = (delta(st.good, img.good), delta(st.reject, img.reject), delta(st.rework, img.rework));
        if img.product != st.window_product && st.window_good + st.window_reject + st.window_rework > 0 {
            self.flush_window(st, &mut out);
        }
        st.window_product = img.product;
        st.window_good += dg;
        st.window_reject += dr;
        st.window_rework += dw;
        st.good = Some(img.good);
        st.reject = Some(img.reject);
        st.rework = Some(img.rework);
        out
    }

    /// The PLC did not answer (no power, or the network). Say nothing about it: only the EMS
    /// knows why. Counters are kept, so parts made while unreachable are counted on return.
    pub fn on_offline(&self, st: &mut MachineState, now_ms: i64) -> Vec<Out> {
        let mut out = vec![];
        self.tick(st, now_ms, &mut out);
        st.online = false;
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::assets::Product;

    fn asset() -> Asset {
        Asset {
            code: "IM-001".into(),
            site: "sg01".into(),
            area: "moulding".into(),
            line: "im-l1".into(),
            products: vec![Product { product: "P-101".into() }, Product { product: "P-102".into() }],
            cfx: None,
        }
    }
    fn img(lamp: u16, product: u16, good: u32, reject: u32, change_ms: i64, changes: u16) -> Image {
        Image {
            lamp,
            product,
            good,
            reject,
            change_ms,
            changes,
            rework: 0,
        }
    }
    fn parsed(o: &Out) -> serde_json::Value {
        serde_json::from_str(&o.payload).unwrap()
    }
    const T0: i64 = 1_800_000_000_000; // a whole minute

    #[test]
    fn parses_the_register_image() {
        let ms: u64 = 1_796_882_000_123;
        let r = [3, 1, 0, 70000u32 as u16, 0, 5, (ms >> 48) as u16, (ms >> 32) as u16, (ms >> 16) as u16, ms as u16, 42, 0, 7];
        let mut regs = r.to_vec();
        regs[2] = (70000u32 >> 16) as u16;
        let i = Image::parse(&regs).unwrap();
        assert_eq!((i.lamp, i.product, i.good, i.reject, i.change_ms, i.changes, i.rework), (3, 1, 70000, 5, ms as i64, 42, 7));
        assert!(Image::parse(&[9; 13]).is_none(), "lamp code out of range");
        assert!(Image::parse(&regs[..11]).is_none(), "too few registers");
    }

    #[test]
    fn reports_the_current_colour_on_connect_then_each_change() {
        let a = asset();
        let e = Edge { asset: &a, window_ms: 15_000 };
        let mut st = MachineState::default();
        let first = e.on_image(&mut st, &img(1, 0, 100, 0, T0 - 5000, 7), T0);
        assert_eq!(first.len(), 1);
        assert_eq!(parsed(&first[0])["color"], "GREEN");
        assert_eq!(parsed(&first[0])["ts"], iso(T0 - 5000));
        assert!(e.on_image(&mut st, &img(1, 0, 100, 0, T0 - 5000, 7), T0 + 100).is_empty(), "no change, no message");
        let red = e.on_image(&mut st, &img(3, 0, 100, 0, T0 + 150, 8), T0 + 200);
        assert_eq!(parsed(&red[0])["color"], "RED");
        assert_eq!(parsed(&red[0])["ts"], iso(T0 + 150), "the PLC's change time, not the poll time");
    }

    #[test]
    fn counts_go_out_per_aligned_window_with_the_window_start() {
        let a = asset();
        let e = Edge { asset: &a, window_ms: 15_000 };
        let mut st = MachineState::default();
        e.on_image(&mut st, &img(1, 0, 100, 0, T0, 1), T0 + 1_000);
        e.on_image(&mut st, &img(1, 0, 110, 1, T0, 1), T0 + 9_000);
        let out = e.on_image(&mut st, &img(1, 0, 112, 1, T0, 1), T0 + 15_100);
        let c = parsed(&out[0]);
        assert_eq!((c["good"].as_u64(), c["reject"].as_u64(), c["window_s"].as_u64()), (Some(10), Some(1), Some(15)));
        assert_eq!(c["ts"], iso(T0));
        // the 2 parts after the boundary belong to the next window
        let out = e.on_image(&mut st, &img(1, 0, 112, 1, T0, 1), T0 + 30_000);
        assert_eq!(parsed(&out[0])["good"], 2);
    }

    #[test]
    fn rework_is_counted_apart_from_scrap() {
        let a = asset();
        let e = Edge { asset: &a, window_ms: 15_000 };
        let mut st = MachineState::default();
        e.on_image(
            &mut st,
            &Image {
                rework: 10,
                ..img(1, 0, 100, 2, T0, 1)
            },
            T0 + 1_000,
        );
        e.on_image(
            &mut st,
            &Image {
                rework: 13,
                ..img(1, 0, 120, 3, T0, 1)
            },
            T0 + 9_000,
        );
        let out = e.on_image(
            &mut st,
            &Image {
                rework: 13,
                ..img(1, 0, 120, 3, T0, 1)
            },
            T0 + 15_100,
        );
        let c = parsed(&out[0]);
        assert_eq!((c["good"].as_u64(), c["reject"].as_u64(), c["rework"].as_u64()), (Some(20), Some(1), Some(3)));
    }

    #[test]
    fn a_product_change_closes_the_window_early() {
        let a = asset();
        let e = Edge { asset: &a, window_ms: 15_000 };
        let mut st = MachineState::default();
        e.on_image(&mut st, &img(1, 0, 0, 0, T0, 1), T0 + 100);
        e.on_image(&mut st, &img(1, 0, 5, 0, T0, 1), T0 + 3_000);
        let out = e.on_image(&mut st, &img(1, 1, 7, 0, T0, 1), T0 + 6_000);
        assert_eq!(parsed(&out[0])["product"], "P-101");
        assert_eq!(parsed(&out[0])["good"], 5);
        let out = e.on_image(&mut st, &img(1, 1, 7, 0, T0, 1), T0 + 15_000);
        assert_eq!(parsed(&out[0])["product"], "P-102");
        assert_eq!(parsed(&out[0])["good"], 2);
    }

    #[test]
    fn counter_reset_and_wrap() {
        assert_eq!(delta(Some(100), 3), 3, "PLC restart: counter starts again");
        assert_eq!(delta(Some(u32::MAX - 1), 2), 4, "u32 wrap");
        assert_eq!(delta(None, 500), 0, "first read sets the baseline");
    }

    #[test]
    fn offline_says_nothing_and_reconnect_reports_the_new_colour() {
        let a = asset();
        let e = Edge { asset: &a, window_ms: 15_000 };
        let mut st = MachineState::default();
        e.on_image(&mut st, &img(1, 0, 0, 0, T0, 1), T0 + 100);
        assert!(e.on_offline(&mut st, T0 + 1_000).is_empty());
        // power back: the PLC restarted with its alarm lamp and a reset counter
        let out = e.on_image(&mut st, &img(3, 0, 4, 0, T0 + 120_000, 1), T0 + 121_000);
        let s = out.iter().map(parsed).find(|m| m["schema"] == "oee.lamp-state/1").unwrap();
        assert_eq!(s["color"], "RED");
        assert_eq!(s["ts"], iso(T0 + 120_000));
    }

    #[test]
    fn sequence_numbers_only_go_up() {
        let a = asset();
        let e = Edge { asset: &a, window_ms: 1_000 };
        let mut st = MachineState { seq: 41, ..Default::default() };
        let mut seqs = vec![];
        for i in 0..5u16 {
            for m in e.on_image(&mut st, &img(1 + (i % 2), 0, i as u32 * 10, 0, T0 + i as i64 * 1000, i), T0 + i as i64 * 1000 + 500) {
                seqs.push(parsed(&m)["seq"].as_u64().unwrap());
            }
        }
        assert!(seqs.windows(2).all(|w| w[0] < w[1]) && seqs[0] == 42);
    }
}
