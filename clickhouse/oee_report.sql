-- OEE from raw events in ClickHouse: the same report as PostgreSQL's oee_report_raw(), computed
-- at query time with no rollup. Parameters (ClickHouse query parameters):
--   from, to   DateTime64 range        now      open intervals end at least(to, now)
--   grain      hour | shift | day | week | all
--   by         plant | machine         machine  one machine id, 0 for all
--   version    definitions version, 0 for the latest
--   site       the plant: raw events are shared tables with a site column; master data,
--              definitions and the calendar come from the plant's own database (oee_<site> in
--              ClickHouse, PostgreSQL tables of the plant's database). The service replaces
--              PLANT_DB with it.
-- Steps, as in reporting-service/db/migrations (supply_segments, machine_segments,
-- lamp_intervals_hourly, oee_report_raw):
--   1. EMS reports -> supply intervals per feeder (a report holds until the next one, at most
--      plant.ems_stale_after).
--   2. Per feeder and everything upstream of it: the status at each change point. The highest
--      dead feeder gives the cause; all reporting energized -> energized; otherwise no EMS data.
--   3. Per machine: lamp changes and supply changes in one time-ordered stream; each segment
--      carries the last colour and the last supply status before it.
--   4. Segments split by hour, classified by the definitions valid in that hour, bucketed by
--      the plant calendar; part counts with the ideal cycle; the OEE formula.
WITH
  {from:DateTime64(6, 'UTC')} AS p_from,
  {to:DateTime64(6, 'UTC')} AS p_to,
  least(p_to, {now:DateTime64(6, 'UTC')}) AS p_end,
  (SELECT any(stale_s) FROM PLANT_DB.pg_plant) AS stale_s,
  (SELECT if({version:Int64} > 0, {version:Int64}, max(version)) FROM PLANT_DB.pg_segment_class) AS ver,

  fiv AS (
    SELECT feeder_id, supply_id, greatest(ts, p_from) AS s, least(nxt, ts + toIntervalSecond(stale_s), p_to) AS e
    FROM (
      SELECT feeder_id, supply_id, ts,
             leadInFrame(ts, 1, p_to) OVER (PARTITION BY feeder_id ORDER BY ts, seq ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING) AS nxt
      FROM oee.power_event
      WHERE site = {site:String} AND ts >= p_from - toIntervalSecond(stale_s) AND ts < p_to)
    WHERE e > s AND e > p_from
  ),
  chain AS (SELECT toUInt16(leaf) AS leaf, toUInt16(member) AS member, depth FROM PLANT_DB.pg_feeder_chain),
  leaves AS (SELECT leaf, count() AS n FROM chain GROUP BY leaf),
  pts AS (
    SELECT DISTINCT leaf, t FROM (
      SELECT c.leaf AS leaf, arrayJoin([f.s, f.e]) AS t FROM fiv AS f INNER JOIN chain AS c ON c.member = f.feeder_id
      UNION ALL SELECT leaf, p_from FROM leaves
      UNION ALL SELECT leaf, p_to FROM leaves)
    WHERE t >= p_from AND t <= p_to
  ),
  probe AS (
    SELECT g.leaf AS leaf, g.s AS s, c.member AS member, c.depth AS depth
    FROM (SELECT leaf, t AS s, leadInFrame(t, 1, t) OVER (PARTITION BY leaf ORDER BY t ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING) AS e
          FROM pts) AS g
    INNER JOIN chain AS c ON c.leaf = g.leaf
    WHERE g.e > g.s
  ),
  judged AS (
    SELECT p.leaf AS leaf, p.s AS s,
           countIf(f.e > p.s) AS covered,
           countIf(f.e > p.s AND f.supply_id != 1) AS ndead,
           argMaxIf(f.supply_id, p.depth, f.e > p.s AND f.supply_id != 1) AS dead
    FROM probe AS p
    ASOF LEFT JOIN fiv AS f ON f.feeder_id = p.member AND p.s >= f.s
    GROUP BY p.leaf, p.s
  ),
  -- status per feeder as change points only (heartbeats repeat the same status)
  sup AS (
    SELECT leaf, t, supply_id FROM (
      SELECT j.leaf AS leaf, j.s AS t, toUInt8(if(j.ndead > 0, j.dead, if(j.covered = l.n, 1, 2))) AS supply_id,
             lagInFrame(toUInt8(if(j.ndead > 0, j.dead, if(j.covered = l.n, 1, 2))), 1, 255)
               OVER (PARTITION BY j.leaf ORDER BY j.s ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS prev
      FROM judged AS j INNER JOIN leaves AS l ON l.leaf = j.leaf)
    WHERE supply_id != prev
  ),

  machines AS (
    SELECT toUInt16(id) AS machine_id, toUInt16(ifNull(feeder_id, 0)) AS leaf FROM PLANT_DB.pg_machine
    WHERE {machine:Int32} = 0 OR id = {machine:Int32}
  ),
  points AS (
    -- lamp changes in the range, and the state carried in from before it (within 35 days)
    SELECT machine_id, ts AS t, 1 AS k, seq, toNullable(color_id) AS color, CAST(NULL, 'Nullable(UInt8)') AS supply
    FROM oee.lamp_event WHERE site = {site:String} AND ts >= p_from AND ts < p_to AND machine_id IN (SELECT machine_id FROM machines)
    UNION ALL
    SELECT machine_id, p_from, 1, -1, toNullable(argMax(color_id, (ts, seq))), NULL
    FROM oee.lamp_event WHERE site = {site:String} AND ts < p_from AND ts >= p_from - INTERVAL 35 DAY AND machine_id IN (SELECT machine_id FROM machines)
    GROUP BY machine_id
    UNION ALL
    SELECT m.machine_id, u.t, 0, 0, NULL, toNullable(u.supply_id)
    FROM sup AS u INNER JOIN machines AS m ON m.leaf = u.leaf WHERE u.t < p_end
    UNION ALL
    SELECT machine_id, p_end, 2, 0, NULL, NULL FROM machines
  ),
  segs AS (
    SELECT machine_id, s, e, assumeNotNull(color) AS color, ifNull(supply, 2) AS supply FROM (
      SELECT machine_id, t AS s, k,
             leadInFrame(t, 1, t) OVER (PARTITION BY machine_id ORDER BY t, k, seq ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING) AS e,
             anyLast(color) OVER (PARTITION BY machine_id ORDER BY t, k, seq ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS color,
             anyLast(supply) OVER (PARTITION BY machine_id ORDER BY t, k, seq ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS supply
      FROM points)
    WHERE e > s AND color IS NOT NULL AND k != 2
  ),
  hourly AS (
    SELECT hour, if({by:String} = 'machine', machine_id, 0) AS m, color, supply,
           sum(dateDiff('microsecond', greatest(s, toDateTime64(hour, 6, 'UTC')), least(e, toDateTime64(hour + 3600, 6, 'UTC')))) / 1e6 AS sec
    FROM segs
    ARRAY JOIN arrayMap(h -> toDateTime(h * 3600, 'UTC'),
                        range(toUInt32(intDiv(toUnixTimestamp64Micro(s), 3600000000)),
                              toUInt32(intDiv(toUnixTimestamp64Micro(e) - 1, 3600000000) + 1))) AS hour
    GROUP BY hour, m, color, supply
  ),
  t AS (
    SELECT bucket, m,
           sum(if(time_class = 'running', sec, 0.)) AS run_s,
           sum(if(time_class = 'unplanned_stop', sec, 0.)) AS unplanned_s,
           sum(if(time_class = 'planned_stop', sec, 0.)) AS planned_stop_s
    FROM (
      SELECT h.m AS m, h.sec AS sec, d.time_class AS time_class,
             multiIf({grain:String} = 'hour', h.hour,
                     {grain:String} = 'shift', dictGet('PLANT_DB.calendar', 'shift_start', tuple(h.hour)),
                     {grain:String} = 'day', dictGet('PLANT_DB.calendar', 'day_start', tuple(h.hour)),
                     {grain:String} = 'week', dictGet('PLANT_DB.calendar', 'week_start', tuple(h.hour)),
                     toDateTime(p_from, 'UTC')) AS bucket,
             h.hour AS hour, d.valid_from AS vf, d.valid_to AS vt
      FROM hourly AS h
      INNER JOIN (SELECT toUInt8(color_id) AS color, toUInt8(supply_id) AS supply, time_class, valid_from, valid_to
                  FROM PLANT_DB.pg_segment_class WHERE version = ver) AS d
        ON d.color = h.color AND d.supply = h.supply
      WHERE dictHas('PLANT_DB.calendar', tuple(h.hour)))
    WHERE hour >= vf AND hour < vt
    GROUP BY bucket, m
  ),
  c AS (
    SELECT bucket, m, toFloat64(sum(qty * ideal)) AS ideal_s, sum(good) AS good, sum(reject) AS reject, sum(rework) AS rework
    FROM (
      SELECT if({by:String} = 'machine', pc.machine_id, 0) AS m, toUInt64(pc.good + pc.reject + pc.rework) AS qty,
             mp.ideal_cycle_s AS ideal, toUInt64(pc.good) AS good, toUInt64(pc.reject) AS reject, toUInt64(pc.rework) AS rework,
             toDateTime(toStartOfHour(pc.ts), 'UTC') AS hour,
             multiIf({grain:String} = 'hour', hour,
                     {grain:String} = 'shift', dictGet('PLANT_DB.calendar', 'shift_start', tuple(hour)),
                     {grain:String} = 'day', dictGet('PLANT_DB.calendar', 'day_start', tuple(hour)),
                     {grain:String} = 'week', dictGet('PLANT_DB.calendar', 'week_start', tuple(hour)),
                     toDateTime(p_from, 'UTC')) AS bucket
      FROM oee.part_count AS pc FINAL
      INNER JOIN PLANT_DB.pg_machine_product AS mp ON toUInt16(mp.machine_id) = pc.machine_id AND toUInt16(mp.product_id) = pc.product_id
      WHERE pc.site = {site:String} AND pc.ts >= p_from AND pc.ts < p_to AND ({machine:Int32} = 0 OR pc.machine_id = {machine:Int32})
        AND dictHas('PLANT_DB.calendar', tuple(toDateTime(toStartOfHour(pc.ts), 'UTC'))))
    GROUP BY bucket, m
  )
SELECT bucket, m AS machine_id, run_s, unplanned_s, planned_stop_s, ideal_s, good, reject, rework,
       run_s / nullIf(run_s + unplanned_s, 0) AS availability,
       ideal_s / nullIf(run_s, 0) AS performance,
       good / nullIf(good + reject + rework, 0) AS quality,
       if(run_s + unplanned_s = 0, NULL, availability * ifNull(performance, 0) * ifNull(quality, 1)) AS oee
FROM t FULL OUTER JOIN c USING (bucket, m)
ORDER BY bucket, machine_id
