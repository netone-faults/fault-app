-- 021 — أكتر من راوتر: كل مشترك بيتسجل تحت الراوتر بتاعه.
alter table router_subscribers add column if not exists router text;
update router_subscribers set router = 'الراوتر' where router is null or router = '';
alter table router_subscribers alter column router set not null;
alter table router_subscribers drop constraint if exists router_subscribers_username_key;
create unique index if not exists router_subscribers_router_username_key
  on router_subscribers(router, username);
create index if not exists router_subscribers_router_idx on router_subscribers(router);
