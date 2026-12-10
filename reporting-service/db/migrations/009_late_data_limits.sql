-- Rollups are rebuilt in place when late data arrives, including in compressed chunks.
-- TimescaleDB caps how many rows one transaction may decompress (100,000 by default); a
-- correction across several weeks for many machines exceeds that and fails. The rollup
-- writes are bounded by the refresher, so lift the cap for this database.
do $$ begin
  execute format('alter database %I set timescaledb.max_tuples_decompressed_per_dml_transaction = 0', current_database());
end $$;
