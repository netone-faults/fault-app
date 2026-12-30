-- 016 — بعد ما الإدارة ترد على رسالة في «رسائل تانيه» المحادثة تفضل ظاهرة،
-- بس تتحول من «جديدة» لـ«اترد عليها» بدل ما تختفي.
alter table wa_inbox drop constraint if exists wa_inbox_status_check;
alter table wa_inbox add constraint wa_inbox_status_check
  check (status in ('new', 'converted', 'ignored', 'handled'));
