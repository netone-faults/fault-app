-- الإشعارات بقت توصل للعميل كمان، مش للإدارة والفني بس.
alter table notifications drop constraint if exists notifications_target_role_check;
alter table notifications
  add constraint notifications_target_role_check check (target_role in ('admin', 'tech', 'customer'));
