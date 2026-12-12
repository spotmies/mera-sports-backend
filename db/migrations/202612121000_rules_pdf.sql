-- Rules & Regulations can carry a PDF as well as text.
--   events.rules_pdf_url  null (every existing event) = no PDF, nothing changes
alter table public.events
    add column if not exists rules_pdf_url text;
