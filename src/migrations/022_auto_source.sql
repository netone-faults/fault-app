-- 022 — مصدر جديد للبلاغات اللي بتتفتح لوحدها من قراءة الراوتر.
-- نفس أسلوب 018: بنشيل القيد ونضيفه من جديد بالقيمة الجديدة.
alter table tickets drop constraint if exists tickets_source_check;
alter table tickets add constraint tickets_source_check
  check (source in ('web', 'whatsapp', 'admin', 'auto'));
