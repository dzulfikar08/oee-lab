// Cumulative acknowledgement (AckPolicy::All): "ack" on stream sequence S acknowledges every
// message up to S that the server has delivered, including messages delivered to a process
// that has since died. So S may only cover sequences this process has finished itself:
//   - the floor moves over a run of finished sequences, never past one still in a lane;
//   - a sequence never seen here is a gap: it was delivered to an earlier process (it comes
//     back after ack_wait) or it is gone from the stream (retention). Only below the stream's
//     first sequence is a gap known to be gone; anywhere else the floor waits.
use async_nats::Subject;
use std::collections::BTreeMap;

#[derive(Default)]
pub struct Acks {
    floor: u64,                       // every sequence <= floor is finished and acknowledged
    first: u64,                       // the stream's first sequence: below it, nothing to wait for
    in_flight: BTreeMap<u64, u32>,    // sequence -> copies being written (a redelivery can overlap)
    finished: BTreeMap<u64, Subject>, // finished above the floor: reply subjects
}

impl Acks {
    /// `floor`: the consumer's ack floor at start; `first`: the stream's first sequence.
    pub fn new(floor: u64, first: u64) -> Self {
        Self { floor, first, ..Default::default() }
    }

    pub fn delivered(&mut self, seq: u64) {
        *self.in_flight.entry(seq).or_default() += 1
    }

    pub fn set_first(&mut self, first: u64) {
        self.first = self.first.max(first)
    }

    /// Marks messages finished. Returns the reply subject to acknowledge, if the floor moved.
    pub fn done(&mut self, msgs: impl IntoIterator<Item = (u64, Option<Subject>)>) -> Option<Subject> {
        for (seq, reply) in msgs {
            if let Some(n) = self.in_flight.get_mut(&seq) {
                *n -= 1;
                if *n == 0 {
                    self.in_flight.remove(&seq);
                }
            }
            if seq > self.floor {
                if let Some(r) = reply {
                    self.finished.insert(seq, r);
                }
            }
        }
        self.advance()
    }

    /// Moves the floor as far as it safely goes.
    pub fn advance(&mut self) -> Option<Subject> {
        let mut ack = None;
        loop {
            let next = self.floor + 1;
            if next < self.first {
                self.floor = self.first - 1;
                continue;
            } // expired from the stream
            if self.in_flight.contains_key(&next) {
                break;
            }
            match self.finished.remove(&next) {
                Some(r) => {
                    self.floor = next;
                    ack = Some(r)
                }
                None => break, // still in a lane, or a gap: wait
            }
        }
        ack
    }

    /// A gap holds the floor: some sequence above it is finished or in flight, the next one is not.
    pub fn waiting(&self) -> bool {
        let next = self.floor + 1;
        !self.in_flight.contains_key(&next) && !self.finished.contains_key(&next) && (self.finished.keys().next().is_some() || self.in_flight.keys().next().is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::Acks;
    fn r(n: u64) -> Option<async_nats::Subject> {
        Some(format!("ack.{n}").into())
    }
    fn s(x: Option<async_nats::Subject>) -> Option<String> {
        x.map(|x| x.to_string())
    }

    #[test]
    fn never_passes_a_message_in_a_lane() {
        let mut a = Acks::new(0, 1);
        for q in 1..=6 {
            a.delivered(q)
        }
        assert_eq!(s(a.done([(4, r(4)), (5, r(5)), (6, r(6))])), None); // 1..3 still being written
        assert_eq!(s(a.done([(1, r(1)), (2, r(2))])), Some("ack.2".into()));
        assert_eq!(s(a.done([(3, r(3))])), Some("ack.6".into()));
    }

    #[test]
    fn a_redelivered_copy_holds_the_floor_until_it_is_done() {
        let mut a = Acks::new(0, 1);
        a.delivered(1);
        a.delivered(1);
        a.delivered(2);
        assert_eq!(s(a.done([(2, r(2))])), None);
        assert_eq!(s(a.done([(1, r(1))])), None); // the other copy of 1 is still in a lane
        assert_eq!(s(a.done([(1, r(1))])), Some("ack.2".into()));
    }

    #[test]
    fn messages_held_by_a_dead_process_are_not_covered() {
        // Restart: the floor was 10; 11 and 12 went to the old process, which died.
        let mut a = Acks::new(10, 1);
        for q in 13..=15 {
            a.delivered(q)
        }
        assert_eq!(s(a.done([(13, r(13)), (14, r(14)), (15, r(15))])), None);
        assert!(a.waiting());
        // after ack_wait the server sends 11 and 12 again
        a.delivered(11);
        a.delivered(12);
        assert_eq!(s(a.done([(11, r(11)), (12, r(12))])), Some("ack.15".into()));
        assert!(!a.waiting());
    }

    #[test]
    fn sequences_expired_from_the_stream_are_skipped() {
        let mut a = Acks::new(0, 500); // a new consumer on a stream that starts at 500
        a.delivered(500);
        assert_eq!(s(a.done([(500, r(500))])), Some("ack.500".into()));
        let mut b = Acks::new(100, 1);
        b.delivered(300);
        assert_eq!(s(b.done([(300, r(300))])), None);
        b.set_first(300); // retention removed 101..299 meanwhile
        assert_eq!(s(b.advance()), Some("ack.300".into()));
    }
}
