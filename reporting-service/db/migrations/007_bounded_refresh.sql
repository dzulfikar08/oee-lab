-- Late data used to trigger a recompute from the late hour all the way to now. A late event
-- only changes time until the machine's next lamp event, so recompute up to that hour.
-- (Measured: a 100k-message burst dated two years back saturated the database for its whole
-- duration; ingest fell from 15,300 to 4,600 messages/s and live latency rose to seconds.)
create or replace function refresh_lamp_rollup(p_now timestamptz default now()) returns int
language plpgsql as $$
declare
  r record;
  n int := 0;
  v_to timestamptz := date_bin('1 hour', p_now, '2000-01-01') + interval '1 hour';
  v_recent timestamptz := date_bin('1 hour', p_now - interval '10 minutes', '2000-01-01');
begin
  if not pg_try_advisory_xact_lock(4711) then
    return -1;   -- another refresh is running
  end if;
  for r in
    with d as (delete from rollup_dirty returning machine_id, hour),
         m as (select machine_id, min(hour) h0, max(hour) h1 from d group by machine_id)
    , w as (
      select m.machine_id, m.h0,
             greatest(least(v_to, coalesce((
               select date_bin('1 hour', e.ts, '2000-01-01') + interval '1 hour'
               from lamp_event e
               where e.machine_id = m.machine_id and e.ts >= m.h1 + interval '1 hour'
               order by e.ts limit 1), v_to)), least(m.h1 + interval '1 hour', v_to)) as h_end
      from m where m.h0 < v_recent
    )
    -- machines with the same window share one pass (supply segments are computed once)
    select h0, h_end, array_agg(machine_id) as ms from w group by h0, h_end
  loop
    n := n + rollup_lamp(r.h0, r.h_end, r.ms, p_now);
  end loop;
  n := n + rollup_lamp(v_recent, v_to, null, p_now);
  return n;
end $$;
