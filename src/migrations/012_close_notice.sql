-- 012_close_notice.sql — رسالة واتساب للعميل لما البلاغ يتقفل
-- الرسالة بتروح مرة واحدة بس لكل بلاغ، وعلى رقم صاحب البلاغ.
-- قبل الإرسال بنحجز الصف (fixed_notice_claimed_at) عشان لو اتنين قفلوا البلاغ
-- في نفس اللحظة تطلع رسالة واحدة. وقت الإرسال الفعلي بيتسجل في
-- fixed_notice_sent_at، ولو الإرسال فشل بنفك الحجز ونسجّل السبب في
-- fixed_notice_error عشان تتحاول تاني.
alter table tickets add column if not exists fixed_notice_sent_at timestamptz;
alter table tickets add column if not exists fixed_notice_claimed_at timestamptz;
alter table tickets add column if not exists fixed_notice_error text;
