-- 020 — ربط المايكروتك: جهاز في المكتب بيقرأ من الراوتر ويبعت لنا مين متصل ومين واقع.
create table if not exists router_subscribers (
  id         bigserial primary key,
  username   text unique not null,
  name       text,
  phone      text,
  profile    text,
  online     boolean not null default false,
  address    text,
  uptime     text,
  last_seen  timestamptz,
  updated_at timestamptz not null default now()
);
create index if not exists router_subscribers_online_idx on router_subscribers(online);
