-- 008_admin_team.sql — أكتر من أدمن، وسجل حركة الإدارة على البلاغات.
-- جدول admins موجود من الأول (001) وبيسمح بأكتر من صف، فمحتاجين بس:
--   * نعرف مين ضاف الأدمن الجديد،
--   * ونسجّل كل حركة إدارة على البلاغ باسم صاحبها.

alter table admins add column if not exists created_by bigint references admins(id) on delete set null;

create table if not exists admin_activity (
  id            bigserial primary key,
  -- لو الأدمن اتشال، السجل بيفضل ومعاه اسمه — عشان ما نضيّعش مين عمل إيه.
  admin_id      bigint references admins(id) on delete set null,
  admin_name    text not null,
  ticket_id     bigint references tickets(id) on delete cascade,
  ticket_number integer,
  action        text not null,
  detail        text,
  created_at    timestamptz not null default now()
);

create index if not exists admin_activity_created_idx on admin_activity(created_at desc);
create index if not exists admin_activity_ticket_idx on admin_activity(ticket_id, created_at);
create index if not exists admin_activity_admin_idx on admin_activity(admin_id, created_at desc);
