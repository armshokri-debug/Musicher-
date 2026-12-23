-- Migration 2 (Stage 7 security hardening).
-- 1. Students could modify or tombstone teacher-owned assignment records:
--    the blanket self policy granted UPDATE/DELETE on ALL families to the
--    record's owner. Split it: students read their own records and write
--    their own non-assignment records; assignment-family writes belong to
--    school educators only (per-operation policies).
-- 2. The application role could append audit rows, so a compromised app
--    role could forge or pollute the chain. Audit appends now happen only
--    through the owner connection (server-side, audited context), and the
--    app role's INSERT/UPDATE/DELETE on the audit log are revoked.

DROP POLICY IF EXISTS sync_records_self ON musicher.sync_records;
DROP POLICY IF EXISTS audit_append ON musicher.audit_log;

CREATE POLICY sync_records_select_self ON musicher.sync_records FOR SELECT TO musicher_app
  USING (school_id::text = current_setting('app.school_id', true)
         AND sub = current_setting('app.sub', true));

CREATE POLICY sync_records_write_self ON musicher.sync_records FOR INSERT TO musicher_app
  WITH CHECK (school_id::text = current_setting('app.school_id', true)
         AND sub = current_setting('app.sub', true)
         AND (current_setting('app.role', true) IN ('teacher','studio-admin')
              OR family <> 'assignment'));

CREATE POLICY sync_records_write_self_update ON musicher.sync_records FOR UPDATE TO musicher_app
  USING (school_id::text = current_setting('app.school_id', true)
         AND sub = current_setting('app.sub', true)
         AND (current_setting('app.role', true) IN ('teacher','studio-admin')
              OR family <> 'assignment'))
  WITH CHECK (school_id::text = current_setting('app.school_id', true)
         AND sub = current_setting('app.sub', true)
         AND (current_setting('app.role', true) IN ('teacher','studio-admin')
              OR family <> 'assignment'));

CREATE POLICY sync_records_write_self_delete ON musicher.sync_records FOR DELETE TO musicher_app
  USING (school_id::text = current_setting('app.school_id', true)
         AND sub = current_setting('app.sub', true)
         AND (current_setting('app.role', true) IN ('teacher','studio-admin')
              OR family <> 'assignment'));

CREATE POLICY sync_records_assign_manage ON musicher.sync_records FOR ALL TO musicher_app
  USING (school_id::text = current_setting('app.school_id', true)
         AND current_setting('app.role', true) IN ('teacher','studio-admin')
         AND family = 'assignment')
  WITH CHECK (school_id::text = current_setting('app.school_id', true)
         AND current_setting('app.role', true) IN ('teacher','studio-admin')
         AND family = 'assignment');

REVOKE INSERT, UPDATE, DELETE ON musicher.audit_log FROM musicher_app;
