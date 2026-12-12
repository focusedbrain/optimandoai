-- BEAP coordination relay: initial schema (PostgreSQL 18).
--
-- Run by the migration runner as relay_owner, in one transaction. Forward-only.
--
-- Table classes (supplement S6.1/S6.2):
--   (a) written once, never changed: relay.capsule, relay.removal_log
--       relay_app may SELECT (capsule only); rows are added by functions; a trigger refuses
--       UPDATE, DELETE and TRUNCATE for every role except the table owner.
--   (b) changed after written: relay.capsule_state, relay.handshake, relay.pairing_code,
--       relay.health_report, relay.monthly_quota, relay.ops_status
--       relay_app may SELECT; every change goes through one narrow function below.
-- Removal of rows: one function per rule; each writes what it removed to relay.removal_log
-- (except the removal of old removal_log rows itself).
-- What the relay does not keep: no e-mail address (decision D-A: a side not known by its account
-- yet is named by a keyed fingerprint, "efp<version>:<hex>"), no token cache (validated tokens are
-- cached in the relay's memory only).
-- Retention: capsules until one hour after the ACK, or expiry; a handshake registration until handshake_ttl_seconds
-- after its last use (day granularity); an unmatched e-mail route 7 days after registration;
-- quota rows of months before last month; removal_log rows 90 days.
-- Invariants that must hold under concurrency are enforced here (constraints, a transaction
-- advisory lock per key, single statements), not only in the relay's code.

CREATE SCHEMA relay;
REVOKE ALL ON SCHEMA relay FROM PUBLIC;
GRANT USAGE ON SCHEMA relay TO relay_app, relay_monitor, relay_backup;
ALTER DEFAULT PRIVILEGES IN SCHEMA relay REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ── (a) capsules: stored exactly once ───────────────────────────────────────────────────────
CREATE TABLE relay.capsule (
  -- Accept order: delivery is oldest first by seq (no ties).
  seq bigint GENERATED ALWAYS AS IDENTITY,
  id text PRIMARY KEY,
  handshake_id text NOT NULL,
  sender_user_id text NOT NULL,
  recipient_user_id text NOT NULL,
  recipient_device_id text,
  -- The request body exactly as received (text, not jsonb: it is relayed byte for byte).
  capsule_json text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CONSTRAINT capsule_seq_unique UNIQUE (seq),
  CONSTRAINT capsule_expires_after_received CHECK (expires_at > received_at)
);
CREATE INDEX capsule_recipient_seq ON relay.capsule (recipient_user_id, seq);
CREATE INDEX capsule_expires ON relay.capsule (expires_at);

-- ── (b) delivery state of a capsule: handed out until ACK, the ACK only moves forward ───────
CREATE TABLE relay.capsule_state (
  capsule_id text PRIMARY KEY REFERENCES relay.capsule (id) ON DELETE CASCADE,
  pushed_at timestamptz,
  acknowledged_at timestamptz
);
CREATE INDEX capsule_state_acknowledged ON relay.capsule_state (acknowledged_at)
  WHERE acknowledged_at IS NOT NULL;

-- ── (b) handshake registry ──────────────────────────────────────────────────────────────────
CREATE TABLE relay.handshake (
  handshake_id text PRIMARY KEY,
  -- An account id (OIDC sub), or "efp<v>:<hex>" for a party known only by its e-mail address.
  initiator_user_id text NOT NULL,
  acceptor_user_id text NOT NULL,
  initiator_device_id text,
  acceptor_device_id text,
  initiator_device_role text,
  acceptor_device_role text,
  initiator_device_name text,
  acceptor_device_name text,
  -- OIDC issuer per side: once recorded, never changed.
  initiator_iss text,
  acceptor_iss text,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Day of the last registration, capsule or health report; the retention rule counts from it.
  last_used_day date NOT NULL DEFAULT current_date
);
CREATE INDEX handshake_created ON relay.handshake (created_at);
CREATE INDEX handshake_last_used ON relay.handshake (last_used_day);

-- An e-mail fingerprint as stored by the relay (decision D-A).
CREATE FUNCTION relay.is_email_route(p_value text) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_value ~ '^efp[0-9]+:[0-9a-f]{64}$';
$$;

-- ── (b) pairing codes: one code per device, one device per code ─────────────────────────────
CREATE TABLE relay.pairing_code (
  user_id text NOT NULL,
  pairing_code text NOT NULL,
  instance_id text NOT NULL,
  device_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, pairing_code),
  CONSTRAINT pairing_code_one_per_device UNIQUE (user_id, instance_id),
  CONSTRAINT pairing_code_six_digits CHECK (pairing_code ~ '^[0-9]{6}$')
);

-- ── (b) per-device handshake health snapshots ───────────────────────────────────────────────
CREATE TABLE relay.health_report (
  handshake_id text NOT NULL,
  reporter_device_id text NOT NULL,
  reporter_user_id text NOT NULL,
  health_tier text NOT NULL,
  reason text,
  endpoint_kind text,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (handshake_id, reporter_device_id)
);

-- ── (b) monthly quota per sender (decision F5: survives a restart); only ever rises ────────
CREATE TABLE relay.monthly_quota (
  user_id text NOT NULL,
  month_key text NOT NULL CHECK (month_key ~ '^[0-9]{4}-[0-9]{2}$'),
  used integer NOT NULL CHECK (used >= 1),
  PRIMARY KEY (user_id, month_key)
);

-- ── (a) append-only record of removed rows ──────────────────────────────────────────────────
CREATE TABLE relay.removal_log (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  removed_at timestamptz NOT NULL DEFAULT now(),
  table_name text NOT NULL,
  row_key text NOT NULL,
  rule text NOT NULL
);

-- ── (b) facts recorded by the provisioning tool, shown in /health ───────────────────────────
CREATE TABLE relay.ops_status (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  data_volume_encrypted boolean,
  volume_recorded_at timestamptz,
  backup_repository_configured boolean,
  last_backup_at timestamptz,
  backup_recorded_at timestamptz
);

-- ── written-once tables: refuse UPDATE, DELETE and TRUNCATE except by the table owner ───────
CREATE FUNCTION relay.refuse_change_of_written_once_row() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'relay.%: rows are written once; % is refused', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TRIGGER capsule_written_once BEFORE UPDATE OR DELETE ON relay.capsule
  FOR EACH ROW EXECUTE FUNCTION relay.refuse_change_of_written_once_row();
CREATE TRIGGER capsule_written_once_truncate BEFORE TRUNCATE ON relay.capsule
  FOR EACH STATEMENT EXECUTE FUNCTION relay.refuse_change_of_written_once_row();
CREATE TRIGGER removal_log_written_once BEFORE UPDATE OR DELETE ON relay.removal_log
  FOR EACH ROW EXECUTE FUNCTION relay.refuse_change_of_written_once_row();
CREATE TRIGGER removal_log_written_once_truncate BEFORE TRUNCATE ON relay.removal_log
  FOR EACH STATEMENT EXECUTE FUNCTION relay.refuse_change_of_written_once_row();

-- ── monthly quota: +1 while below the limit, in one statement ───────────────────────────────
CREATE FUNCTION relay.consume_monthly_quota(p_user_id text, p_month_key text, p_limit integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_used integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 THEN
    RETURN false;
  END IF;
  INSERT INTO relay.monthly_quota AS q (user_id, month_key, used)
  VALUES (p_user_id, p_month_key, 1)
  ON CONFLICT (user_id, month_key) DO UPDATE SET used = q.used + 1
    WHERE q.used < p_limit
  RETURNING q.used INTO v_used;
  RETURN v_used IS NOT NULL;
END
$$;

-- ── store a capsule: limits checked and the row written in one transaction ──────────────────
-- Returns 'stored', 'recipient_full' (the recipient already holds p_max_pending unacknowledged
-- capsules) or 'monthly_quota' (the sender's monthly quota is used up). Stores for one recipient
-- are serialized by a transaction advisory lock, so a limit can never be passed by racing.
CREATE FUNCTION relay.store_capsule(
  p_id text,
  p_handshake_id text,
  p_sender_user_id text,
  p_recipient_user_id text,
  p_recipient_device_id text,
  p_capsule_json text,
  p_retention_days integer,
  p_max_pending integer,
  p_quota_user_id text,
  p_quota_month_key text,
  p_quota_limit integer
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_pending bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('relay.recipient:' || p_recipient_user_id, 0));
  IF p_max_pending IS NOT NULL THEN
    SELECT count(*) INTO v_pending
      FROM relay.capsule c JOIN relay.capsule_state s ON s.capsule_id = c.id
     WHERE c.recipient_user_id = p_recipient_user_id
       AND s.acknowledged_at IS NULL
       AND c.expires_at > now();
    IF v_pending >= p_max_pending THEN
      RETURN 'recipient_full';
    END IF;
  END IF;
  IF p_quota_limit IS NOT NULL THEN
    IF NOT relay.consume_monthly_quota(p_quota_user_id, p_quota_month_key, p_quota_limit) THEN
      RETURN 'monthly_quota';
    END IF;
  END IF;
  INSERT INTO relay.capsule (id, handshake_id, sender_user_id, recipient_user_id, recipient_device_id,
                             capsule_json, received_at, expires_at)
  VALUES (p_id, p_handshake_id, p_sender_user_id, p_recipient_user_id, p_recipient_device_id,
          p_capsule_json, now(), now() + make_interval(days => p_retention_days));
  INSERT INTO relay.capsule_state (capsule_id) VALUES (p_id);
  UPDATE relay.handshake SET last_used_day = current_date
   WHERE handshake_id = p_handshake_id AND last_used_day < current_date;
  RETURN 'stored';
END
$$;

-- ── delivery state transitions ──────────────────────────────────────────────────────────────
-- pushed_at: set or moved forward, never back.
CREATE FUNCTION relay.mark_pushed(p_capsule_id text) RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE relay.capsule_state SET pushed_at = GREATEST(pushed_at, now()) WHERE capsule_id = p_capsule_id;
$$;

-- acknowledged_at: set or moved forward, never back to NULL or earlier. Only capsules addressed to
-- one of p_recipients (the account id and its e-mail routes) are touched. Returns the ids that
-- matched. The capsule stays one hour after the ACK: a beap_ingest_ack sent after the ACK still
-- finds its route (pinned by the contract suite).
CREATE FUNCTION relay.acknowledge_capsules(p_ids text[], p_recipients text[]) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE relay.capsule_state s SET acknowledged_at = GREATEST(s.acknowledged_at, now())
    FROM relay.capsule c
   WHERE c.id = s.capsule_id
     AND c.id = ANY (p_ids)
     AND c.recipient_user_id = ANY (p_recipients)
  RETURNING s.capsule_id;
$$;

-- ── removal: one function per rule, each logged ─────────────────────────────────────────────
CREATE FUNCTION relay.remove_expired_capsules() RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM relay.capsule WHERE expires_at < now() RETURNING id
  ), logged AS (
    INSERT INTO relay.removal_log (table_name, row_key, rule)
    SELECT 'capsule', id, 'expired' FROM gone RETURNING 1
  )
  SELECT count(*)::integer FROM logged;
$$;

CREATE FUNCTION relay.remove_acknowledged_capsules() RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM relay.capsule c
     USING relay.capsule_state s
     WHERE s.capsule_id = c.id
       AND s.acknowledged_at IS NOT NULL
       AND s.acknowledged_at < now() - interval '1 hour'
    RETURNING c.id
  ), logged AS (
    INSERT INTO relay.removal_log (table_name, row_key, rule)
    SELECT 'capsule', id, 'acknowledged_1h' FROM gone RETURNING 1
  )
  SELECT count(*)::integer FROM logged;
$$;

-- A handshake registration not used (registration, capsule, health report) for p_ttl_seconds,
-- counted in whole days from its last use; its health reports go with it.
CREATE FUNCTION relay.remove_stale_handshakes(p_ttl_seconds integer) RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM relay.handshake
     WHERE last_used_day < (now() - make_interval(secs => GREATEST(p_ttl_seconds, 0)))::date
    RETURNING handshake_id
  ), reports AS (
    DELETE FROM relay.health_report r USING gone g WHERE r.handshake_id = g.handshake_id
    RETURNING r.handshake_id, r.reporter_device_id
  ), logged AS (
    INSERT INTO relay.removal_log (table_name, row_key, rule)
    SELECT 'handshake', handshake_id, 'unused_for_ttl' FROM gone
    UNION ALL
    SELECT 'health_report', handshake_id || '/' || reporter_device_id, 'handshake_removed' FROM reports
    RETURNING table_name
  )
  SELECT count(*)::integer FROM logged WHERE table_name = 'handshake';
$$;

-- A side still named by an e-mail fingerprint p_ttl_seconds after registration was never taken
-- over by its account (decision D-A): the registration goes, with its health reports.
CREATE FUNCTION relay.remove_unmatched_email_routes(p_ttl_seconds integer) RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM relay.handshake
     WHERE created_at < now() - make_interval(secs => GREATEST(p_ttl_seconds, 0))
       AND (relay.is_email_route(initiator_user_id) OR relay.is_email_route(acceptor_user_id))
    RETURNING handshake_id
  ), reports AS (
    DELETE FROM relay.health_report r USING gone g WHERE r.handshake_id = g.handshake_id
    RETURNING r.handshake_id, r.reporter_device_id
  ), logged AS (
    INSERT INTO relay.removal_log (table_name, row_key, rule)
    SELECT 'handshake', handshake_id, 'email_route_unmatched' FROM gone
    UNION ALL
    SELECT 'health_report', handshake_id || '/' || reporter_device_id, 'handshake_removed' FROM reports
    RETURNING table_name
  )
  SELECT count(*)::integer FROM logged WHERE table_name = 'handshake';
$$;

-- Quota rows of months before last month (the month key is "YYYY-MM"). The log keeps the month,
-- not the account.
CREATE FUNCTION relay.remove_past_quota_months() RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM relay.monthly_quota
     WHERE month_key < to_char(date_trunc('month', now()) - interval '1 month', 'YYYY-MM')
    RETURNING month_key
  ), logged AS (
    INSERT INTO relay.removal_log (table_name, row_key, rule)
    SELECT 'monthly_quota', month_key, 'month_past' FROM gone RETURNING 1
  )
  SELECT count(*)::integer FROM logged;
$$;

-- Health reports whose handshake registration no longer exists.
CREATE FUNCTION relay.remove_orphaned_health_reports() RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM relay.health_report r
     WHERE NOT EXISTS (SELECT 1 FROM relay.handshake h WHERE h.handshake_id = r.handshake_id)
    RETURNING r.handshake_id, r.reporter_device_id
  ), logged AS (
    INSERT INTO relay.removal_log (table_name, row_key, rule)
    SELECT 'health_report', handshake_id || '/' || reporter_device_id, 'handshake_gone' FROM gone RETURNING 1
  )
  SELECT count(*)::integer FROM logged;
$$;

-- removal_log rows older than 90 days (this removal is not itself logged).
CREATE FUNCTION relay.remove_old_removal_log() RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM relay.removal_log WHERE removed_at < now() - interval '90 days' RETURNING 1
  )
  SELECT count(*)::integer FROM gone;
$$;

-- ── handshake registration ──────────────────────────────────────────────────────────────────
-- p_caller_sub / p_caller_iss are the caller's trimmed sub and issuer (NULL when empty);
-- p_initiator_iss / p_acceptor_iss the issuer stamped on the caller's side(s). A recorded issuer
-- is never replaced; a registration whose caller conflicts with the issuer recorded for its side
-- is refused ('issuer_mismatch'). Registrations of one handshake are serialized.
-- E-mail routes (decision D-A), per side: an account id is never replaced by an e-mail route; an
-- e-mail route is replaced by an account id, and when the caller names itself on that side, only
-- if its verified address has that fingerprint (p_caller_email_routes: the fingerprints under
-- every key version): otherwise 'email_not_verified' or 'email_route_mismatch'.
CREATE FUNCTION relay.register_handshake(
  p_handshake_id text,
  p_initiator_user_id text,
  p_acceptor_user_id text,
  p_initiator_device_id text,
  p_acceptor_device_id text,
  p_initiator_device_role text,
  p_acceptor_device_role text,
  p_initiator_device_name text,
  p_acceptor_device_name text,
  p_initiator_iss text,
  p_acceptor_iss text,
  p_caller_sub text,
  p_caller_iss text,
  p_caller_email_routes text[],
  p_caller_email_verified boolean
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  r relay.handshake%ROWTYPE;
  v_recorded text;
  v_side integer;
  v_existing text;
  v_incoming text;
  v_ini text := p_initiator_user_id;
  v_acc text := p_acceptor_user_id;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('relay.handshake:' || p_handshake_id, 0));
  SELECT * INTO r FROM relay.handshake WHERE handshake_id = p_handshake_id;
  IF FOUND THEN
    IF p_caller_sub IS NOT NULL AND p_caller_iss IS NOT NULL THEN
      v_recorded := CASE WHEN r.initiator_user_id = p_caller_sub THEN r.initiator_iss END;
      IF v_recorded IS NULL AND r.acceptor_user_id = p_caller_sub THEN
        v_recorded := r.acceptor_iss;
      END IF;
      IF v_recorded IS NOT NULL AND v_recorded <> '' AND v_recorded <> p_caller_iss THEN
        RETURN 'issuer_mismatch';
      END IF;
    END IF;
    FOR v_side IN 1..2 LOOP
      v_existing := CASE v_side WHEN 1 THEN r.initiator_user_id ELSE r.acceptor_user_id END;
      v_incoming := CASE v_side WHEN 1 THEN p_initiator_user_id ELSE p_acceptor_user_id END;
      IF v_existing <> v_incoming THEN
        IF NOT relay.is_email_route(v_existing) AND relay.is_email_route(v_incoming) THEN
          v_incoming := v_existing;
        ELSIF relay.is_email_route(v_existing) AND NOT relay.is_email_route(v_incoming)
              AND v_incoming = p_caller_sub THEN
          IF NOT coalesce(p_caller_email_verified, false) THEN
            RETURN 'email_not_verified';
          END IF;
          IF NOT (v_existing = ANY (coalesce(p_caller_email_routes, '{}'::text[]))) THEN
            RETURN 'email_route_mismatch';
          END IF;
        END IF;
      END IF;
      IF v_side = 1 THEN v_ini := v_incoming; ELSE v_acc := v_incoming; END IF;
    END LOOP;
  END IF;
  INSERT INTO relay.handshake AS h (
    handshake_id, initiator_user_id, acceptor_user_id,
    initiator_device_id, acceptor_device_id, initiator_device_role, acceptor_device_role,
    initiator_device_name, acceptor_device_name, initiator_iss, acceptor_iss, created_at, last_used_day)
  VALUES (
    p_handshake_id, v_ini, v_acc,
    p_initiator_device_id, p_acceptor_device_id, p_initiator_device_role, p_acceptor_device_role,
    p_initiator_device_name, p_acceptor_device_name, p_initiator_iss, p_acceptor_iss, now(), current_date)
  ON CONFLICT (handshake_id) DO UPDATE SET
    initiator_user_id = EXCLUDED.initiator_user_id,
    acceptor_user_id = EXCLUDED.acceptor_user_id,
    last_used_day = current_date,
    initiator_device_id = COALESCE(EXCLUDED.initiator_device_id, h.initiator_device_id),
    acceptor_device_id = COALESCE(EXCLUDED.acceptor_device_id, h.acceptor_device_id),
    initiator_device_role = COALESCE(EXCLUDED.initiator_device_role, h.initiator_device_role),
    acceptor_device_role = COALESCE(EXCLUDED.acceptor_device_role, h.acceptor_device_role),
    initiator_device_name = COALESCE(EXCLUDED.initiator_device_name, h.initiator_device_name),
    acceptor_device_name = COALESCE(EXCLUDED.acceptor_device_name, h.acceptor_device_name),
    initiator_iss = COALESCE(h.initiator_iss, EXCLUDED.initiator_iss),
    acceptor_iss = COALESCE(h.acceptor_iss, EXCLUDED.acceptor_iss);
  RETURN 'ok';
END
$$;

-- ── pairing codes ───────────────────────────────────────────────────────────────────────────
-- 'inserted': the code was free; the device's previous code (if any) is removed and logged.
-- 'idempotent': the code already belongs to this device (its name is refreshed).
-- 'collision': the code belongs to another device of this user.
-- Registrations of one user are serialized.
CREATE FUNCTION relay.register_pairing_code(
  p_user_id text, p_instance_id text, p_pairing_code text, p_device_name text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_instance text;
  v_name text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('relay.pairing:' || p_user_id, 0));
  SELECT instance_id, device_name INTO v_instance, v_name
    FROM relay.pairing_code WHERE user_id = p_user_id AND pairing_code = p_pairing_code;
  IF FOUND THEN
    IF v_instance = p_instance_id THEN
      IF v_name IS DISTINCT FROM p_device_name THEN
        UPDATE relay.pairing_code SET device_name = p_device_name
         WHERE user_id = p_user_id AND pairing_code = p_pairing_code;
      END IF;
      RETURN 'idempotent';
    END IF;
    RETURN 'collision';
  END IF;
  WITH gone AS (
    DELETE FROM relay.pairing_code WHERE user_id = p_user_id AND instance_id = p_instance_id
    RETURNING instance_id
  )
  INSERT INTO relay.removal_log (table_name, row_key, rule)
  SELECT 'pairing_code', instance_id, 'replaced_by_new_code' FROM gone;
  INSERT INTO relay.pairing_code (user_id, pairing_code, instance_id, device_name, created_at)
  VALUES (p_user_id, p_pairing_code, p_instance_id, p_device_name, now());
  RETURN 'inserted';
END
$$;

-- ── handshake health reports (last report per device wins) ──────────────────────────────────
CREATE FUNCTION relay.upsert_health_report(
  p_handshake_id text, p_reporter_device_id text, p_reporter_user_id text,
  p_health_tier text, p_reason text, p_endpoint_kind text
) RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  INSERT INTO relay.health_report AS r (handshake_id, reporter_device_id, reporter_user_id,
                                        health_tier, reason, endpoint_kind, updated_at)
  VALUES (p_handshake_id, p_reporter_device_id, p_reporter_user_id, p_health_tier, p_reason,
          p_endpoint_kind, now())
  ON CONFLICT (handshake_id, reporter_device_id) DO UPDATE SET
    reporter_user_id = EXCLUDED.reporter_user_id,
    health_tier = EXCLUDED.health_tier,
    reason = EXCLUDED.reason,
    endpoint_kind = EXCLUDED.endpoint_kind,
    updated_at = EXCLUDED.updated_at;
  UPDATE relay.handshake SET last_used_day = current_date
   WHERE handshake_id = p_handshake_id AND last_used_day < current_date;
$$;

-- ── facts for /health, recorded by the provisioning tool ────────────────────────────────────
-- The data volume's encryption, as verified by the provisioning tool on the database host.
CREATE FUNCTION relay.record_volume_status(p_encrypted boolean) RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  INSERT INTO relay.ops_status AS o (singleton, data_volume_encrypted, volume_recorded_at)
  VALUES (true, p_encrypted, now())
  ON CONFLICT (singleton) DO UPDATE SET
    data_volume_encrypted = EXCLUDED.data_volume_encrypted,
    volume_recorded_at = EXCLUDED.volume_recorded_at;
$$;

-- A backup result: whether a repository is configured and when the last successful backup ended.
-- The time only moves forward.
CREATE FUNCTION relay.record_backup(p_repository_configured boolean, p_last_backup_at timestamptz)
RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  INSERT INTO relay.ops_status AS o (singleton, backup_repository_configured, last_backup_at, backup_recorded_at)
  VALUES (true, p_repository_configured, p_last_backup_at, now())
  ON CONFLICT (singleton) DO UPDATE SET
    backup_repository_configured = EXCLUDED.backup_repository_configured,
    last_backup_at = GREATEST(o.last_backup_at, EXCLUDED.last_backup_at),
    backup_recorded_at = EXCLUDED.backup_recorded_at;
$$;

-- ── rights ──────────────────────────────────────────────────────────────────────────────────
REVOKE ALL ON ALL TABLES IN SCHEMA relay FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA relay FROM PUBLIC;

GRANT SELECT ON relay.capsule, relay.capsule_state, relay.handshake,
  relay.pairing_code, relay.health_report, relay.monthly_quota, relay.ops_status TO relay_app;
GRANT EXECUTE ON FUNCTION
  relay.store_capsule(text, text, text, text, text, text, integer, integer, text, text, integer),
  relay.consume_monthly_quota(text, text, integer),
  relay.mark_pushed(text),
  relay.acknowledge_capsules(text[], text[]),
  relay.remove_expired_capsules(),
  relay.remove_acknowledged_capsules(),
  relay.remove_stale_handshakes(integer),
  relay.remove_unmatched_email_routes(integer),
  relay.remove_past_quota_months(),
  relay.remove_orphaned_health_reports(),
  relay.remove_old_removal_log(),
  relay.register_handshake(text, text, text, text, text, text, text, text, text, text, text, text, text, text[], boolean),
  relay.register_pairing_code(text, text, text, text),
  relay.upsert_health_report(text, text, text, text, text, text)
TO relay_app;

GRANT SELECT ON relay.ops_status TO relay_monitor;
GRANT EXECUTE ON FUNCTION relay.record_backup(boolean, timestamptz) TO relay_backup;
