-- Floor plan: where each machine stands, the walkways, the halls and the start points.
-- Saved as whole revisions (append-only), so a layout change is reviewable and reversible.
create table floor_layout (
  revision    serial primary key,
  doc         jsonb not null,
  note        text not null default '',
  created_by  text not null,
  created_at  timestamptz not null default now()
);
create trigger floor_layout_append_only before update or delete on floor_layout
  for each row execute function forbid_update_delete();
