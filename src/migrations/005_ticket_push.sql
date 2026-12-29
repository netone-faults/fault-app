-- اشتراك إشعارات العميل على بلاغ معيّن.
-- العميل مالوش حساب، فالاشتراك مربوط بالبلاغ نفسه (ticket_id) ومش مربوط بمستخدم.
create table if not exists ticket_subscriptions (
  id bigserial primary key,
  ticket_id bigint not null references tickets(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  user_agent text,
  device text,
  created_at timestamptz not null default now(),
  last_ok_at timestamptz,
  last_error text
);

create index if not exists ticket_subscriptions_ticket_idx on ticket_subscriptions (ticket_id);
