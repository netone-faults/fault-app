-- 018 — الأعطال الجماعية: منطقة لكل بلاغ، وربط البلاغات بعطل عام مفتوح.
alter table tickets add column if not exists area text;
alter table tickets add column if not exists mass_id bigint;
alter table customers add column if not exists area text;

alter table tickets drop constraint if exists tickets_problem_check;
alter table tickets add constraint tickets_problem_check
  check (problem in ('outage', 'slow', 'router', 'other', 'mass'));
