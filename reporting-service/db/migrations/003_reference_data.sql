insert into lamp_color (id, code, hex) values
  (1, 'GREEN',  '#34c46b'),
  (2, 'YELLOW', '#f2c230'),
  (3, 'RED',    '#e5484d'),
  (4, 'BLUE',   '#3d8bfd'),
  (5, 'WHITE',  '#e6e8eb'),
  (6, 'OFF',    '#5b646c');

insert into machine_state (id, code, name) values
  (1, 'RUNNING',       'Running'),
  (2, 'MINOR_STOP',    'Minor stop'),
  (3, 'BREAKDOWN',     'Breakdown'),
  (4, 'CHANGEOVER',    'Changeover'),
  (5, 'IDLE',          'Idle'),
  (6, 'NO_ORDER',      'No order'),
  (7, 'PLANNED_MAINT', 'Planned maintenance'),
  (8, 'POWER_OFF',     'Switched off');

-- Version 1..6: what each colour meant when the plant went live.
insert into color_state_map (color_id, state_id, valid_from, recorded_by, reason)
select c, s, '2024-01-01 00:00+00', 'seed', 'Initial lamp definitions'
from (values (1, 1), (2, 2), (3, 3), (4, 4), (5, 5), (6, 8)) v(c, s);

-- Version 7..14: how each state counts in OEE.
insert into state_oee_rule (state_id, time_class, valid_from, recorded_by, reason)
select s, t::time_class, '2024-01-01 00:00+00', 'seed', 'Initial OEE rules'
from (values (1, 'running'), (2, 'unplanned_stop'), (3, 'unplanned_stop'), (4, 'unplanned_stop'),
             (5, 'unplanned_stop'), (6, 'planned_stop'), (7, 'planned_stop'), (8, 'planned_stop')) v(s, t);
