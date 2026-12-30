-- 017 — ميعاد زيارة الفني: عشان نبلّغ العميل قبل الميعاد بساعة.
alter table tickets add column if not exists visit_at timestamptz;
alter table tickets add column if not exists visit_reminder_at timestamptz;
