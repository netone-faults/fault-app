-- محادثة لكل بلاغ: رسايل العميل من ناحية، وردود الإدارة من ناحية.
-- القناة بتبقى app (من صفحة المتابعة)، أو whatsapp (لما الربط يشتغل)، أو system (الرد التلقائي).
create table if not exists ticket_messages (
  id                   bigserial primary key,
  ticket_id            bigint not null references tickets(id) on delete cascade,
  direction            text not null check (direction in ('in','out')),
  channel              text not null default 'app' check (channel in ('app','whatsapp','system')),
  author_type          text not null default 'customer' check (author_type in ('customer','admin','technician','system')),
  author_name          text,
  body                 text not null,
  wa_message_id        text,
  attachment_id        bigint references attachments(id) on delete set null,
  read_by_business_at  timestamptz,
  read_by_customer_at  timestamptz,
  created_at           timestamptz not null default now()
);

create index if not exists ticket_messages_ticket_idx on ticket_messages(ticket_id, created_at);
create unique index if not exists ticket_messages_wa_uidx
  on ticket_messages(wa_message_id) where wa_message_id is not null;
create index if not exists ticket_messages_unread_idx
  on ticket_messages(ticket_id) where direction = 'in' and read_by_business_at is null;
