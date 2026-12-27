-- 001_init.sql — الشكل الأساسي لتطبيق الأعطال
-- كل الجداول تُنشأ مرة واحدة؛ الترحيلات بعد كده تعدّل عليها.

create sequence if not exists ticket_number_seq start with 1041 increment by 1;

create table if not exists customers (
  id          bigserial primary key,
  phone       text not null unique,          -- E.164 بدون + (مثال 201012345678)
  name        text,
  created_at  timestamptz not null default now()
);

create table if not exists admins (
  id            bigserial primary key,
  username      text not null unique,
  name          text not null default 'صاحب الشغل',
  password_hash text not null,
  created_at    timestamptz not null default now()
);

create table if not exists technicians (
  id            bigserial primary key,
  name          text not null,
  phone         text,
  username      text not null unique,
  password_hash text not null,
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz
);

create table if not exists tickets (
  id            bigserial primary key,
  number        integer not null unique default nextval('ticket_number_seq'),
  customer_id   bigint references customers(id) on delete set null,
  name          text not null,
  phone         text not null,               -- E.164 بدون +
  line_no       text,                        -- رقم الخط أو الاشتراك
  problem       text not null default 'other' check (problem in ('outage','slow','router','other')),
  note          text,
  status        text not null default 'new' check (status in ('new','dispatched','working','fixed')),
  source        text not null default 'web' check (source in ('web','whatsapp','admin')),
  technician_id bigint references technicians(id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  dispatched_at timestamptz,
  closed_at     timestamptz
);
create index if not exists tickets_status_idx on tickets(status, created_at desc);
create index if not exists tickets_phone_idx  on tickets(phone, created_at desc);
create index if not exists tickets_tech_idx   on tickets(technician_id, status);

create table if not exists attachments (
  id          bigserial primary key,
  ticket_id   bigint not null references tickets(id) on delete cascade,
  kind        text not null default 'audio' check (kind in ('audio','image','document')),
  mime        text not null,
  byte_size   integer not null,
  duration_ms integer,
  data        bytea not null,
  source      text not null default 'app' check (source in ('app','whatsapp','web')),
  created_by  text,
  created_at  timestamptz not null default now()
);
create index if not exists attachments_ticket_idx on attachments(ticket_id);

create table if not exists ticket_events (
  id                  bigserial primary key,
  ticket_id           bigint not null references tickets(id) on delete cascade,
  type                text not null check (type in ('created','status','note','audio','assign','whatsapp','photo')),
  status              text,
  body                text,
  actor_type          text not null default 'system' check (actor_type in ('customer','admin','technician','system','whatsapp')),
  actor_id            bigint,
  actor_name          text,
  attachment_id       bigint references attachments(id) on delete set null,
  visible_to_customer boolean not null default true,
  created_at          timestamptz not null default now()
);
create index if not exists ticket_events_ticket_idx on ticket_events(ticket_id, created_at);

create table if not exists settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists sessions (
  token_hash   text primary key,
  role         text not null check (role in ('admin','tech')),
  subject_id   bigint not null,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  last_seen_at timestamptz not null default now()
);
create index if not exists sessions_expiry_idx on sessions(expires_at);

create table if not exists push_subscriptions (
  id          bigserial primary key,
  role        text not null check (role in ('admin','tech')),
  subject_id  bigint not null,
  endpoint    text not null unique,
  p256dh      text not null,
  auth        text not null,
  user_agent  text,
  created_at  timestamptz not null default now(),
  last_ok_at  timestamptz,
  last_error  text
);

create table if not exists notifications (
  id          bigserial primary key,
  kind        text not null,
  ticket_id   bigint references tickets(id) on delete cascade,
  target_role text not null check (target_role in ('admin','tech')),
  target_id   bigint,
  title       text not null,
  body        text,
  url         text,
  sound       text,
  sent_count  integer not null default 0,
  last_error  text,
  created_at  timestamptz not null default now(),
  sent_at     timestamptz
);
create index if not exists notifications_pending_idx on notifications(created_at) where sent_at is null;

create table if not exists wa_messages (
  id            bigserial primary key,
  wa_message_id text unique,
  direction     text not null check (direction in ('in','out')),
  phone         text,
  type          text,
  body          text,
  media_id      text,
  attachment_id bigint references attachments(id) on delete set null,
  ticket_id     bigint references tickets(id) on delete set null,
  status        text,
  error         text,
  created_at    timestamptz not null default now()
);
create index if not exists wa_messages_phone_idx on wa_messages(phone, created_at desc);
