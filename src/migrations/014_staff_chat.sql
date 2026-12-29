-- 014_staff_chat.sql — شات مباشر بين الإدارة والفني (مش مربوط ببلاغ)
-- الفني بيسأل الإدارة أو يبلّغها بحاجة من غير ما يفتح بلاغ، والإدارة ترد عليه.
create table if not exists staff_messages (
  id              bigserial primary key,
  technician_id   bigint not null references technicians(id) on delete cascade,
  from_role       text not null check (from_role in ('admin','tech')),
  author_name     text,
  body            text not null,
  read_by_admin_at timestamptz,
  read_by_tech_at  timestamptz,
  created_at      timestamptz not null default now()
);

create index if not exists staff_messages_tech_idx
  on staff_messages (technician_id, created_at desc);
