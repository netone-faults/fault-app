-- 015_call_requests.sql — العميل يدوس «كلمني» فالإدارة تترن عليه وترد بنفسها
-- مفيش أي رد آلي: الطلب بيوصل كإشعار برنة على موبايل الإدارة، والإدارة بتتصل بالعميل.
create table if not exists call_requests (
  id          bigserial primary key,
  name        text,
  phone       text not null,
  ticket_id   bigint references tickets(id) on delete set null,
  note        text,
  created_at  timestamptz not null default now(),
  called_at   timestamptz,
  called_by   text
);

create index if not exists call_requests_open_idx
  on call_requests (created_at desc) where called_at is null;
