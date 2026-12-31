-- 019 — أرشيف حساب الفترة: لما الإدارة بتصفّر عدادات التقرير، الفترة اللي خلصت
-- بتتحفظ هنا بكل أرقامها، عشان الحساب القديم ميتوهش.
create table if not exists report_archives (
  id           bigserial primary key,
  started_at   timestamptz not null,
  ended_at     timestamptz not null default now(),
  closed_total int not null default 0,
  new_total    int not null default 0,
  techs        jsonb not null default '[]'::jsonb,
  created_by   text,
  created_at   timestamptz not null default now()
);
create index if not exists report_archives_ended_idx on report_archives(ended_at desc);
