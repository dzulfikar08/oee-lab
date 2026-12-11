-- Rebuilds a plant's raw hypertables with integer ids (migration 014), for a database that
-- has compressed chunks: TimescaleDB cannot change a column type in those. Run by
-- tools/widen-ids.sh with the plant's ingest and reporting service stopped.
--
-- Per table, chunk by chunk, each step committed, so the disk never holds two copies of the
-- table: first every chunk of the old table is compressed (that frees the most space), then each
-- chunk is copied into the new table and dropped from the old one. Chunks that were compressed
-- before are compressed again; the others stay uncompressed, as the policy left them.

create or replace procedure widen_ids_table(t text) language plpgsql as $$
declare
  old text := t || '_narrow';
  cols text[];
  c text;
  d record;
  k record;
  r record;
  seg text;
  ord text;
  after interval;
  was_plain timestamptz[];
  n bigint;
begin
  select array_agg(column_name::text) into cols
  from information_schema.columns
  where table_schema = 'public' and table_name = t and data_type = 'smallint'
    and column_name in ('machine_id', 'product_id', 'feeder_id', 'reason_id');
  if cols is null then
    raise notice '%: ids are integer already', t;
    return;
  end if;

  select column_name, time_interval into d
  from timescaledb_information.dimensions where hypertable_name = t and dimension_number = 1;
  select string_agg(quote_ident(attname), ', ' order by segmentby_column_index) filter (where segmentby_column_index is not null),
         string_agg(quote_ident(attname) || case when orderby_asc then '' else ' desc' end, ', ' order by orderby_column_index)
           filter (where orderby_column_index is not null)
    into seg, ord
  from timescaledb_information.compression_settings where hypertable_name = t;
  select (config->>'compress_after')::interval into after
  from timescaledb_information.jobs where hypertable_name = t and proc_name = 'policy_compression';

  -- 1. Compress what is not compressed yet, remembering which chunks those were.
  select coalesce(array_agg(range_start), '{}') into was_plain
  from timescaledb_information.chunks where hypertable_name = t and not is_compressed;
  for k in select chunk_schema, chunk_name from timescaledb_information.chunks
           where hypertable_name = t and not is_compressed order by range_start loop
    perform compress_chunk(format('%I.%I', k.chunk_schema, k.chunk_name)::regclass);
    commit;
  end loop;
  raise notice '%: % chunks compressed first', t, cardinality(was_plain);

  -- 2. The old table steps aside; the new one has the same columns (ids integer), indexes,
  --    triggers, chunk size and compression settings.
  execute format('alter table %I rename to %I', t, old);
  for r in select indexname from pg_indexes where schemaname = 'public' and tablename = old loop
    execute format('alter index %I rename to %I', r.indexname, r.indexname || '_narrow');
  end loop;
  execute format('create table %I (like %I including defaults including constraints including indexes)', t, old);
  foreach c in array cols loop
    execute format('alter table %I alter column %I type integer', t, c);
  end loop;
  perform create_hypertable(t::regclass, by_range(d.column_name, d.time_interval), create_default_indexes => false);
  for r in select pg_get_triggerdef(oid) as def from pg_trigger
           where tgrelid = old::regclass and not tgisinternal and tgname not like 'ts\_%' loop
    execute replace(r.def, ' ON public.' || old || ' ', ' ON public.' || t || ' ');
  end loop;
  if seg is not null or ord is not null then
    execute format('alter table %I set (timescaledb.compress, timescaledb.compress_segmentby = %L, timescaledb.compress_orderby = %L)',
                   t, coalesce(seg, ''), coalesce(ord, ''));
  end if;
  if after is not null then
    perform add_compression_policy(t::regclass, after);
  end if;
  commit;

  -- 3. Chunk by chunk: copy, compress again if it was, drop the old chunk.
  for k in select range_start, range_end from timescaledb_information.chunks
           where hypertable_name = old order by range_start loop
    execute format('insert into %I select * from %I where %I >= %L and %I < %L',
                   t, old, d.column_name, k.range_start, d.column_name, k.range_end);
    get diagnostics n = row_count;
    commit;
    if not k.range_start = any (was_plain) then
      perform compress_chunk(format('%I.%I', x.chunk_schema, x.chunk_name)::regclass)
      from timescaledb_information.chunks x where x.hypertable_name = t and x.range_start = k.range_start;
    end if;
    perform drop_chunks(old::regclass, older_than => k.range_end, newer_than => k.range_start);
    commit;
    raise notice '%: chunk from % copied, % rows', t, k.range_start, n;
  end loop;
  execute format('drop table %I', old);
  commit;
end $$;

-- The part count aggregate reads part_count; migration 014 creates it again and refills it.
drop materialized view if exists part_count_hourly;

call widen_ids_table('lamp_event');
call widen_ids_table('part_count');
call widen_ids_table('lamp_hourly');
call widen_ids_table('power_event');
call widen_ids_table('stop_reason');
drop procedure widen_ids_table(text);
-- New tables have no planner statistics until autovacuum gets to them; reports need them now.
analyze lamp_event, part_count, lamp_hourly, power_event, stop_reason;
