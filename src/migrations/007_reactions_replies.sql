-- رد على رسالة معيّنة (اقتباس) + تفاعل على الرسايل.
alter table ticket_messages add column if not exists reply_to_id bigint references ticket_messages(id) on delete set null;

create table if not exists message_reactions (
  id bigserial primary key,
  message_id bigint not null references ticket_messages(id) on delete cascade,
  actor_role text not null check (actor_role in ('admin', 'tech', 'customer')),
  actor_id bigint not null,
  emoji text not null default '👍',
  created_at timestamptz not null default now(),
  unique (message_id, actor_role, actor_id)
);

create index if not exists message_reactions_message_idx on message_reactions (message_id);
