-- 013_ring_without_ticket.sql — رنة على الفني من غير بلاغ
-- الإدارة بترن على الفني من تاب «الفريق» (زي «تعالى» أو «فينك»)، مش بس من جوه بلاغ.
-- عشان كده ticket_id بقى يقدر يكون فاضي، والرنة بتفضل شغالة بنفس الجدول والوقت.
alter table ticket_rings alter column ticket_id drop not null;
