-- 002_wa_inbox.sql — رسايل واتساب اللي مش أعطال (سلام، سؤال، أي حاجة تانية)
-- عشان ماتزحمش قائمة البلاغات، ونتيح للإدارة تحوّل أي رسالة لبلاغ بضغطة.

create table if not exists wa_inbox (
  id            bigserial primary key,
  wa_message_id text unique,
  phone         text not null,
  name          text,
  type          text not null default 'text',
  body          text,
  media_id      text,
  attachment_id bigint,
  status        text not null default 'new' check (status in ('new','converted','ignored')),
  ticket_id     bigint references tickets(id) on delete set null,
  created_at    timestamptz not null default now(),
  handled_at    timestamptz
);
create index if not exists wa_inbox_phone_idx on wa_inbox(phone, created_at desc);
create index if not exists wa_inbox_status_idx on wa_inbox(status, created_at desc);

alter table attachments alter column ticket_id drop not null;
alter table attachments add column if not exists wa_inbox_id bigint references wa_inbox(id) on delete cascade;
