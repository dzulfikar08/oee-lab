-- The asset loader used "insert ... on conflict do nothing" on every start, and an insert that
-- conflicts still takes a number from the id sequence: plant sg01 had used 32,600 of the 32,767
-- machine ids for 200 machines (the reason catalogue the same). The loaders now insert only
-- missing rows; this puts every master-data sequence back at the highest id in use.
select setval(pg_get_serial_sequence(t, 'id'), greatest(coalesce(m, 0), 1), m is not null)
from (values ('area', (select max(id) from area)), ('line', (select max(id) from line)),
             ('machine', (select max(id) from machine)), ('product', (select max(id) from product)),
             ('feeder', (select max(id) from feeder)), ('reason_code', (select max(id) from reason_code))) v(t, m);
