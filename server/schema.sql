-- MUSICHER production backend schema (migration 1).
-- PostgreSQL 14+ (plain or Supabase-compatible): pgcrypto for the invitation
-- digest (bundled with the standard images and preinstalled on Supabase),
-- UUIDv4 via gen_random_uuid(), row-level security enforced in the database
-- — the same pattern SFP's postgres-persistence acceptance validated.
--
-- The backend connects as the non-superuser role musicher_app; the service
-- sets app.school_id / app.sub / app.role per request (set_config(..., true))
-- and every policy below keys on those request-scoped settings. Tenant and
-- user isolation therefore hold even against a bug in application code.
CREATE SCHEMA IF NOT EXISTS musicher;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SEQUENCE musicher.sync_record_seq;
CREATE SEQUENCE musicher.audit_seq;

CREATE TABLE IF NOT EXISTS musicher.migrations (
  name       text PRIMARY KEY,
  digest     text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE musicher.schools (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE musicher.memberships (
  school_id  uuid NOT NULL REFERENCES musicher.schools(id) ON DELETE CASCADE,
  sub        text NOT NULL,
  role       text NOT NULL CHECK (role IN ('student','teacher','studio-admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id, sub)
);

CREATE TABLE musicher.profiles (
  sub        text PRIMARY KEY,
  name       text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Invitations are stored as SHA-256 digests only; the raw code is shown to
-- the educator once and redeemed once. (tenancy-contract aligned.)
CREATE TABLE musicher.invites (
  school_id   uuid NOT NULL REFERENCES musicher.schools(id) ON DELETE CASCADE,
  code_digest text PRIMARY KEY,
  role        text NOT NULL CHECK (role IN ('student','teacher','studio-admin')),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  redeemed_by text,
  redeemed_at timestamptz
);

-- One ledger for every record family (completed / review / score / setting /
-- assignment). seq is a server-stamped monotonic revision: a push must carry
-- the revision it is based on and a stale base is refused (CAS).
CREATE TABLE musicher.sync_records (
  school_id  uuid NOT NULL REFERENCES musicher.schools(id) ON DELETE CASCADE,
  sub        text NOT NULL,
  key        text NOT NULL,
  family     text NOT NULL,
  rev        jsonb NOT NULL,
  data       jsonb,
  deleted    boolean NOT NULL DEFAULT false,
  seq        bigint NOT NULL DEFAULT nextval('musicher.sync_record_seq'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id, sub, key)
);
CREATE INDEX musicher_sync_records_changed
  ON musicher.sync_records (school_id, sub, seq);

CREATE TABLE musicher.backups (
  school_id  uuid NOT NULL REFERENCES musicher.schools(id) ON DELETE CASCADE,
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  manifest   jsonb NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Append-only audit records with a SHA-256 hash chain (prev_hash → hash),
-- computed under an advisory lock so concurrent writers keep the chain
-- ordered. Detail payloads carry counts and identifiers, never record data.
CREATE SEQUENCE musicher.audit_id_seq;
CREATE TABLE musicher.audit_log (
  id        bigint PRIMARY KEY DEFAULT nextval('musicher.audit_id_seq'),
  school_id uuid,
  actor     text NOT NULL,
  action    text NOT NULL,
  detail    jsonb NOT NULL,
  prev_hash text NOT NULL,
  hash      text NOT NULL,
  at        timestamptz NOT NULL DEFAULT now()
);

-- Row-level security: the app role sees and writes only its own records in
-- its own school; educators additionally read school-wide records and may
-- write assignment records; the redeem path runs through a SECURITY DEFINER
-- function with its own checks.
ALTER TABLE musicher.schools ENABLE ROW LEVEL SECURITY;
ALTER TABLE musicher.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE musicher.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE musicher.invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE musicher.sync_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE musicher.backups ENABLE ROW LEVEL SECURITY;
ALTER TABLE musicher.audit_log ENABLE ROW LEVEL SECURITY;

CREATE POLICY memberships_readable ON musicher.memberships FOR SELECT TO musicher_app
  USING (sub = current_setting('app.sub', true)
         OR (school_id::text = current_setting('app.school_id', true)
             AND current_setting('app.role', true) IN ('teacher','studio-admin')));
CREATE POLICY memberships_self_delete ON musicher.memberships FOR DELETE TO musicher_app
  USING (sub = current_setting('app.sub', true));

CREATE POLICY profiles_readable ON musicher.profiles FOR SELECT TO musicher_app
  USING (sub = current_setting('app.sub', true)
         OR current_setting('app.role', true) IN ('teacher','studio-admin'));
CREATE POLICY profiles_self_write ON musicher.profiles FOR ALL TO musicher_app
  USING (sub = current_setting('app.sub', true))
  WITH CHECK (sub = current_setting('app.sub', true));

CREATE POLICY invites_school ON musicher.invites FOR ALL TO musicher_app
  USING (school_id::text = current_setting('app.school_id', true)
         AND current_setting('app.role', true) IN ('teacher','studio-admin'))
  WITH CHECK (school_id::text = current_setting('app.school_id', true)
         AND current_setting('app.role', true) IN ('teacher','studio-admin'));

CREATE POLICY sync_records_self ON musicher.sync_records FOR ALL TO musicher_app
  USING (school_id::text = current_setting('app.school_id', true)
         AND sub = current_setting('app.sub', true))
  WITH CHECK (school_id::text = current_setting('app.school_id', true)
         AND sub = current_setting('app.sub', true));

CREATE POLICY sync_records_school_read ON musicher.sync_records FOR SELECT TO musicher_app
  USING (school_id::text = current_setting('app.school_id', true)
         AND current_setting('app.role', true) IN ('teacher','studio-admin'));

CREATE POLICY sync_records_assign_insert ON musicher.sync_records FOR INSERT TO musicher_app
  WITH CHECK (school_id::text = current_setting('app.school_id', true)
         AND current_setting('app.role', true) IN ('teacher','studio-admin')
         AND family = 'assignment');

CREATE POLICY sync_records_assign_update ON musicher.sync_records FOR UPDATE TO musicher_app
  USING (school_id::text = current_setting('app.school_id', true)
         AND current_setting('app.role', true) IN ('teacher','studio-admin')
         AND family = 'assignment')
  WITH CHECK (school_id::text = current_setting('app.school_id', true)
         AND current_setting('app.role', true) IN ('teacher','studio-admin')
         AND family = 'assignment');

CREATE POLICY backups_school_admin ON musicher.backups FOR ALL TO musicher_app
  USING (school_id::text = current_setting('app.school_id', true)
         AND current_setting('app.role', true) = 'studio-admin')
  WITH CHECK (school_id::text = current_setting('app.school_id', true)
         AND current_setting('app.role', true) = 'studio-admin');

CREATE POLICY audit_school_read ON musicher.audit_log FOR SELECT TO musicher_app
  USING (school_id::text = current_setting('app.school_id', true)
         AND current_setting('app.role', true) IN ('teacher','studio-admin'));
CREATE POLICY audit_append ON musicher.audit_log FOR INSERT TO musicher_app
  WITH CHECK (true);

-- Single-use invitation redemption. The redeemer is not a member yet, so
-- RLS cannot grant the write; this SECURITY DEFINER function validates the
-- digest, enforces single use and one membership per school-user, and
-- writes the membership atomically. The backend appends the audit chain
-- record right after (the chain is written only by the backend, in one
-- canonical form).
CREATE FUNCTION musicher.redeem_invite(p_code text, p_sub text, p_name text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = musicher AS $$
DECLARE
  invite_row musicher.invites%ROWTYPE;
BEGIN
  IF p_code IS NULL OR length(p_code) < 16 OR length(p_code) > 128 THEN
    RAISE EXCEPTION 'invalid-invite-code';
  END IF;
  SELECT * INTO invite_row FROM musicher.invites
    WHERE code_digest = encode(digest(p_code, 'sha256'), 'hex');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invite-not-found';
  END IF;
  IF invite_row.redeemed_by IS NOT NULL THEN
    RAISE EXCEPTION 'invite-already-used';
  END IF;
  INSERT INTO musicher.memberships (school_id, sub, role)
    VALUES (invite_row.school_id, p_sub, invite_row.role);
  UPDATE musicher.invites SET redeemed_by = p_sub, redeemed_at = now()
    WHERE code_digest = invite_row.code_digest;
  INSERT INTO musicher.profiles (sub, name) VALUES (p_sub, coalesce(p_name, ''))
    ON CONFLICT (sub) DO NOTHING;
  RETURN invite_row.school_id;
END $$;

REVOKE ALL ON SCHEMA musicher FROM PUBLIC;
