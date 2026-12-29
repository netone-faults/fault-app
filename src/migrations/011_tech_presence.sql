-- 011_tech_presence.sql — الفني أونلاين ولا أوفلاين
-- صفحة الفني بتبعت نبضة وهي مفتوحة، وآخر نبضة جديدة معناها إنه أونلاين
-- (صفحته مفتوحة والإشعار هيوصله). مفيش نبضة = الصفحة اتقفلت = أوفلاين.
-- صف واحد لكل فني، وبيتحدّث في مكانه (on conflict) عشان الجدول ميكبرش.
create table if not exists tech_presence (
  technician_id bigint primary key references technicians(id) on delete cascade,
  last_seen_at  timestamptz not null default now(),
  -- «قفل الصفحة» بيتسجل هنا على طول بدل ما نستنى النبضة تقدم.
  away_at       timestamptz,
  user_agent    text,
  device        text
);

create index if not exists tech_presence_seen_idx on tech_presence (last_seen_at desc);
