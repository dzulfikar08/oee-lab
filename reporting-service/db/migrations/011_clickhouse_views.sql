-- What ClickHouse reads from PostgreSQL at query time (PostgreSQL table engine): master data and
-- the definitions, never the raw events (those reach ClickHouse from the stream). Plain
-- columns only, so ClickHouse can map the types.

-- Every definition version's colour x supply -> time class, with validity in event time.
-- ±infinity become dates ClickHouse can hold. A few thousand rows.
create view ch_segment_class as
  select v.version, c.color_id, c.supply_id, c.time_class::text as time_class,
         greatest(c.valid_from, '1970-01-01 00:00+00') as valid_from,
         least(c.valid_to, '2100-01-01 00:00+00') as valid_to
  from (select version from color_state_map union select version from state_oee_rule
        union select version from supply_state_map) v
  cross join lateral segment_class_asof(v.version) c;

create view ch_feeder_chain as select leaf, member, depth from feeder_chain();

create view ch_plant as select extract(epoch from ems_stale_after)::int as stale_s from plant order by id limit 1;
