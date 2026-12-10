-- Plain views for BI tools (Power BI, Grafana, Excel). They read the same function as the
-- API, with the definitions valid today, so every consumer gets the same numbers.
create view bi_oee_shift_machine as
select r.bucket as shift_start, c.production_date, c.shift_no,
       a.code as area, l.code as line, m.code as machine,
       r.run_s, r.unplanned_s, r.planned_stop_s, r.ideal_s, r.good, r.reject,
       r.availability, r.performance, r.quality, r.oee
from oee_report('shift', now() - interval '90 days', now(), null, 'machine') r
join calendar_hour c on c.hour = r.bucket
join machine m on m.id = r.machine_id
join line l on l.id = m.line_id
join area a on a.id = l.area_id;

create view bi_oee_day_plant as
select r.bucket as day_start, c.production_date,
       r.run_s, r.unplanned_s, r.planned_stop_s, r.ideal_s, r.good, r.reject,
       r.availability, r.performance, r.quality, r.oee
from oee_report('day', now() - interval '400 days', now(), null, 'plant') r
join calendar_hour c on c.hour = r.bucket;
