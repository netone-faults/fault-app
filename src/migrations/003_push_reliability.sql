-- إشعارات أكتر موثوقية: وقت إرسال مجدول، وعدد محاولات، وتفاصيل آخر خطأ.
alter table notifications add column if not exists send_after timestamptz not null default now();
alter table notifications add column if not exists attempts integer not null default 0;
alter table notifications add column if not exists delivered_count integer not null default 0;

create index if not exists notifications_due_idx on notifications(send_after) where sent_at is null;

alter table push_subscriptions add column if not exists device text;
alter table push_subscriptions add column if not exists last_seen_at timestamptz;
