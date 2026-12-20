//! Store-and-forward. Every message goes into SQLite first, together with the machine state
//! that produced it (one transaction), and leaves only when the broker has acknowledged it.
use crate::edge::{MachineState, Out};
use rusqlite::{Connection, params};
use std::collections::HashMap;

pub struct Outbox {
    db: Connection,
}

impl Outbox {
    pub fn open(path: &str) -> anyhow::Result<Self> {
        let db = Connection::open(path)?;
        db.execute_batch(
            "pragma journal_mode = wal;
             pragma synchronous = normal;
             -- autoincrement: ids must never be reused, or the sender (which reads id > last sent) would
             -- miss rows written after every earlier row was acknowledged and deleted
             create table if not exists outbox (id integer primary key autoincrement, topic text not null, payload text not null, created_ms integer not null);
             create table if not exists machine_state (code text primary key, state text not null);",
        )?;
        Ok(Self { db })
    }

    pub fn load_states(&self) -> anyhow::Result<HashMap<String, MachineState>> {
        let mut st = self.db.prepare("select code, state from machine_state")?;
        let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut out = HashMap::new();
        for row in rows {
            let (code, json) = row?;
            if let Ok(s) = serde_json::from_str::<MachineState>(&json) {
                out.insert(code, s);
            }
        }
        Ok(out)
    }

    /// Messages and the states that produced them, atomically.
    pub fn commit(&mut self, msgs: &[Out], states: &[(String, &MachineState)], now_ms: i64) -> anyhow::Result<()> {
        let tx = self.db.transaction()?;
        {
            let mut ins = tx.prepare_cached("insert into outbox (topic, payload, created_ms) values (?1, ?2, ?3)")?;
            for m in msgs {
                ins.execute(params![m.topic, m.payload, now_ms])?;
            }
            let mut up = tx.prepare_cached("insert into machine_state (code, state) values (?1, ?2) on conflict (code) do update set state = excluded.state")?;
            for (code, s) in states {
                up.execute(params![code, serde_json::to_string(s)?])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn next(&self, after_id: i64, limit: usize) -> anyhow::Result<Vec<(i64, String, String)>> {
        let mut st = self.db.prepare_cached("select id, topic, payload from outbox where id > ?1 order by id limit ?2")?;
        let rows = st.query_map(params![after_id, limit as i64], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn delete(&mut self, ids: &[i64]) -> anyhow::Result<()> {
        let tx = self.db.transaction()?;
        {
            let mut del = tx.prepare_cached("delete from outbox where id = ?1")?;
            for id in ids {
                del.execute(params![id])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn pending(&self) -> anyhow::Result<i64> {
        Ok(self.db.query_row("select count(*) from outbox", [], |r| r.get(0))?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_stay_until_acknowledged_and_state_survives_a_restart() {
        let path = std::env::temp_dir().join(format!("outbox-test-{}.db", std::process::id()));
        let p = path.to_str().unwrap();
        {
            let mut ob = Outbox::open(p).unwrap();
            let st = MachineState {
                seq: 7,
                online: true,
                ..Default::default()
            };
            let msgs = vec![
                Out {
                    topic: "a".into(),
                    payload: "1".into(),
                },
                Out {
                    topic: "b".into(),
                    payload: "2".into(),
                },
            ];
            ob.commit(&msgs, &[("IM-001".into(), &st)], 0).unwrap();
            let rows = ob.next(0, 10).unwrap();
            assert_eq!(rows.len(), 2);
            ob.delete(&[rows[0].0]).unwrap();
            assert_eq!(ob.pending().unwrap(), 1);
        }
        let ob = Outbox::open(p).unwrap();
        assert_eq!(ob.pending().unwrap(), 1, "unacknowledged message survives");
        assert_eq!(ob.load_states().unwrap()["IM-001"].seq, 7);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn ids_keep_rising_after_everything_was_acknowledged() {
        let path = std::env::temp_dir().join(format!("outbox-ids-{}.db", std::process::id()));
        let mut ob = Outbox::open(path.to_str().unwrap()).unwrap();
        let one = vec![Out {
            topic: "a".into(),
            payload: "1".into(),
        }];
        ob.commit(&one, &[], 0).unwrap();
        let first = ob.next(0, 10).unwrap()[0].0;
        ob.delete(&[first]).unwrap();
        ob.commit(&one, &[], 0).unwrap();
        let rows = ob.next(first, 10).unwrap();
        assert_eq!(rows.len(), 1, "a row written after the outbox emptied must still be found after the last sent id");
        assert!(rows[0].0 > first);
        let _ = std::fs::remove_file(path);
    }
}
