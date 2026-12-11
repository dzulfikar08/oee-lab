#!/bin/sh
# Starts this PostgreSQL server as the primary or as the standby of its peer (db and db-2 in
# docker-compose.yml, each the other's PEER). Its role is in its data and changes only through
# tools/db-failover.sh, never by guessing from what the peer looks like at start: two servers that
# both guess "primary" after a power cut would each take writes.
#   empty data, ROLE=primary   initdb (the image's entrypoint): a new primary
#   empty data, ROLE=standby   wait for the peer to be a primary, then copy it (pg_basebackup)
#   oee.rejoin in the data     this server was the primary and the peer was promoted in its place
#                              (db-failover.sh leaves the file): rewind to the peer's history
#                              (pg_rewind; a full copy if that fails) and follow it
#   otherwise                  as before: standby.signal present = standby, else primary
set -eu
: "${PEER:?}" "${NAME:?}" "${POSTGRES_USER:?}" "${POSTGRES_PASSWORD:?}"
D=$PGDATA
SLOT=$(echo "$NAME" | tr - _)          # replication slot on the peer: it keeps the WAL this server still needs
H=/var/lib/postgresql
printf '%s:5432:*:%s:%s\n' "$PEER" "$POSTGRES_USER" "$POSTGRES_PASSWORD" > $H/.pgpass
chown postgres $H/.pgpass && chmod 600 $H/.pgpass
as_pg() { gosu postgres env PGPASSFILE=$H/.pgpass "$@"; }
peer_primary() { [ "$(as_pg psql -h "$PEER" -U "$POSTGRES_USER" -d postgres -Atc 'select pg_is_in_recovery()' 2>/dev/null)" = f ]; }
wait_primary() { n=0; until peer_primary; do [ $((n % 15)) = 0 ] && echo "start.sh: waiting for $PEER to be a primary"; n=$((n + 1)); sleep 2; done; }
slot() {   # the slot on the peer, made fresh (an old one would hold WAL from another history)
  as_pg psql -h "$PEER" -U "$POSTGRES_USER" -d postgres -qAtc "select pg_drop_replication_slot('$SLOT') from pg_replication_slots where slot_name = '$SLOT' and not active" >/dev/null
  as_pg psql -h "$PEER" -U "$POSTGRES_USER" -d postgres -qAtc "select pg_create_physical_replication_slot('$SLOT') where not exists (select 1 from pg_replication_slots where slot_name = '$SLOT')" >/dev/null
}
clone() {
  echo "start.sh: copying $PEER (pg_basebackup)"
  find "$D" -mindepth 1 -delete; mkdir -p "$D"; chown postgres "$D"; chmod 700 "$D"
  slot
  as_pg pg_basebackup -h "$PEER" -U "$POSTGRES_USER" -D "$D" -X stream -S "$SLOT" -c fast
  touch "$D/standby.signal"; chown postgres "$D/standby.signal"
  echo "start.sh: copy done"
}

if [ ! -s "$D/PG_VERSION" ]; then
  if [ "${ROLE:-primary}" = standby ]; then wait_primary; clone; fi
elif [ -f "$D/oee.rejoin" ]; then
  wait_primary
  echo "start.sh: was the primary, $PEER was promoted: rewinding to follow it"
  slot
  # A server that was killed is recovered first. pg_rewind would do that itself, but in single-user
  # mode without this server's options: wal_log_hints off in the control file, and it then refuses.
  as_pg postgres --single -F -D "$D" -c wal_log_hints=on -c wal_keep_size=1GB template1 </dev/null >/dev/null 2>&1 || true
  if as_pg pg_rewind -D "$D" --source-server="host=$PEER user=$POSTGRES_USER dbname=postgres" --no-ensure-shutdown >/tmp/rewind.log 2>&1; then
    tail -1 /tmp/rewind.log | sed 's/^/start.sh: /'
    touch "$D/standby.signal"; chown postgres "$D/standby.signal"
  else
    sed 's/^/start.sh: /' /tmp/rewind.log | tail -3; echo "start.sh: pg_rewind failed, copying instead"; clone
  fi
  rm -f "$D/oee.rejoin"
fi
[ -f "$D/standby.signal" ] && echo "start.sh: $NAME starts as the standby of $PEER" || echo "start.sh: $NAME starts as the primary"
exec docker-entrypoint.sh "$@" \
  -c "primary_conninfo=host=$PEER port=5432 user=$POSTGRES_USER application_name=$SLOT passfile=$H/.pgpass" \
  -c "primary_slot_name=$SLOT"
