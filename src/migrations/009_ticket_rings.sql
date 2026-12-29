-- رنة الفني: الإدارة تدوس «رن» على البلاغ، فمّوبايل الفني يرن زي مكالمة جاية
-- لحد ما يفتح البلاغ أو يقفل الرنة.
--
-- الرنة نفسها سطر في الجدول ده. الإشعار اللي بيرن الموبايل بيمشي على نفس مسار
-- الإشعارات الموجود (notifications ← web push)، والجدول ده بيمسك حالة الرنة:
-- لسه بترن، ات رد عليها، اتقفلت، ولا خلص وقتها.
create table if not exists ticket_rings (
  id            bigserial primary key,
  ticket_id     bigint not null references tickets(id) on delete cascade,
  technician_id bigint not null references technicians(id) on delete cascade,
  admin_id      bigint,
  admin_name    text,
  created_at    timestamptz not null default now(),
  answered_at   timestamptz,
  dismissed_at  timestamptz,
  -- بعد الوقت ده الرنة بتبطل، عشان رنة قديمة متفضلش ترن على الفني بعد ساعة.
  expires_at    timestamptz not null default now() + interval '5 minutes'
);

-- أحدث رنة لكل فني (الاستعلام اللي الفني بيسأل بيه: فيه رنة لسه مفتوحة؟).
create index if not exists ticket_rings_tech_idx
  on ticket_rings (technician_id, created_at desc);

-- أحدث رنة لكل بلاغ (عشان الإدارة تشوف رد الفني ولا لسه).
create index if not exists ticket_rings_ticket_idx
  on ticket_rings (ticket_id, created_at desc);
