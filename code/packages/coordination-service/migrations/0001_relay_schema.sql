-- BEAP coordination relay: initial schema (PostgreSQL 18).
--
-- Run by the migration runner as relay_owner, in one transaction. Forward-only.
--
-- Table classes (supplement S6.1/S6.2):
--   (a) written once, never changed: relay.capsule, relay.removal_log, relay.handshake_closed
--       relay_app may SELECT (not removal_log); rows are added by functions; a trigger refuses
--       UPDATE, DELETE and TRUNCATE for every role except the table owner.
--   (b) changed after written: relay.capsule_state, relay.ingest_ack_route, relay.handshake,
--       relay.pairing_code, relay.health_report, relay.monthly_quota, relay.ops_status
--       relay_app may SELECT; every change goes through one narrow function below.
-- Removal of rows: one function per rule; each writes what it removed to relay.removal_log
-- (except the removal of old removal_log rows itself).
-- What the relay does not keep: no e-mail address (decision D-A: a side not known by its account
-- yet is named by a keyed fingerprint, "efp<version>:<hex>"), no token cache (validated tokens are
-- cached in the relay's memory only).
-- Retention: a capsule until its ACK (deleted with its content at the ACK) or its expiry; the
-- forwarding stub of an acknowledged capsule until its ingest ack is forwarded, at most one hour;
-- a handshake registration is not removed by inactivity; it is removed by a revoke from a party,
-- or when its side is still an e-mail fingerprint 365 days after the invitation closed (an
-- invitation is open 30 days, renewable by the initiator); a closed handshake id is refused for 730
-- days; quota rows of months before last month; removal_log rows 90 days.
-- Who may change a handshake row: only a party (an account already on one side), and only its own
-- side; an account id on a side is never replaced; an invited side is taken only by the account
-- whose verified address has its fingerprint, while the invitation is open (relay.register_handshake).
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

-- ── (b) delivery state of a capsule: handed out until the ACK, which deletes the capsule ─────
CREATE TABLE relay.capsule_state (
  capsule_id text PRIMARY KEY REFERENCES relay.capsule (id) ON DELETE CASCADE,
  pushed_at timestamptz,
  -- The receiver's beap_ingest_ack for this capsule was forwarded to the sender.
  ingest_ack_forwarded boolean NOT NULL DEFAULT false
);

-- ── (b) what is left of an acknowledged capsule whose ingest ack was not forwarded yet ──────
-- Only the fields needed to forward the beap_ingest_ack; no content. Removed when the ack is
-- forwarded, at the latest one hour after the ACK.
CREATE TABLE relay.ingest_ack_route (
  capsule_id text PRIMARY KEY,
  handshake_id text NOT NULL,
  sender_user_id text NOT NULL,
  sender_device_id text,
  recipient_user_id text NOT NULL,
  acknowledged_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ingest_ack_route_acknowledged ON relay.ingest_ack_route (acknowledged_at);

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
  -- While a side is an e-mail fingerprint: when the invitation closes; otherwise NULL.
  invitation_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX handshake_created ON relay.handshake (created_at);
CREATE INDEX handshake_invitation_expires ON relay.handshake (invitation_expires_at)
  WHERE invitation_expires_at IS NOT NULL;

-- ── (a) closed handshake ids: never registered again while kept (730 days) ──────────────────
-- id_hash is relay.closed_key(handshake id), not the id. Handshake ids carry a random UUID, so the
-- hash cannot be turned back into an id; no key is involved.
CREATE TABLE relay.handshake_closed (
  id_hash text PRIMARY KEY CHECK (id_hash ~ '^[0-9a-f]{64}$'),
  reason text NOT NULL CHECK (reason IN ('revoked', 'invitation_expired')),
  closed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX handshake_closed_at ON relay.handshake_closed (closed_at);

-- The value kept for a closed handshake id (the relay computes the same in closedHandshakeKey).
CREATE FUNCTION relay.closed_key(p_handshake_id text) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT encode(sha256(convert_to('wrdesk-relay/handshake-closed/v1:' || p_handshake_id, 'UTF8')), 'hex');
$$;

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
CREATE TRIGGER handshake_closed_written_once BEFORE UPDATE OR DELETE ON relay.handshake_closed
  FOR EACH ROW EXECUTE FUNCTION relay.refuse_change_of_written_once_row();
CREATE TRIGGER handshake_closed_written_once_truncate BEFORE TRUNCATE ON relay.handshake_closed
  FOR EACH STATEMENT EXECUTE FUNCTION relay.refuse_change_of_written_once_row();

-- ── close a handshake: the row and its health reports go, the id is recorded as closed ──────
-- Called only by other functions (relay.store_capsule for a revoke). Serialized with the
-- registrations of the same handshake. The log keeps the closed key, not the id.
CREATE FUNCTION relay.close_handshake(p_handshake_id text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_key text := relay.closed_key(p_handshake_id);
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('relay.handshake:' || p_handshake_id, 0));
  WITH gone AS (
    DELETE FROM relay.handshake WHERE handshake_id = p_handshake_id RETURNING 1
  ), reports AS (
    DELETE FROM relay.health_report WHERE handshake_id = p_handshake_id RETURNING reporter_device_id
  )
  INSERT INTO relay.removal_log (table_name, row_key, rule)
  SELECT 'handshake', v_key, p_reason FROM gone
  UNION ALL
  SELECT 'health_report', v_key || '/' || reporter_device_id, 'handshake_removed' FROM reports;
  INSERT INTO relay.handshake_closed (id_hash, reason) VALUES (v_key, p_reason)
  ON CONFLICT (id_hash) DO NOTHING;
END
$$;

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
-- p_close_reason ('revoked': a revoke from a party): once the capsule is stored, the handshake is
-- closed in the same transaction (relay.close_handshake). Not stored: nothing changes.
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
  p_quota_limit integer,
  p_close_reason text DEFAULT NULL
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
  IF p_close_reason IS NOT NULL THEN
    PERFORM relay.close_handshake(p_handshake_id, p_close_reason);
  END IF;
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

-- sender_device_id of a stored capsule body, or NULL (as the relay reads it for routing).
CREATE FUNCTION relay.capsule_sender_device_id(p_capsule_json text) RETURNS text
LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN NULLIF(btrim((p_capsule_json::json) ->> 'sender_device_id', E' \t\r\n'), '');
EXCEPTION WHEN others THEN
  RETURN NULL;
END
$$;

-- The ACK: only capsules addressed to one of p_recipients (the account id and its e-mail routes)
-- are touched. Each is deleted with its content at once. If the receiver's ingest ack was not
-- forwarded yet, a stub with the forwarding fields is kept (relay.ingest_ack_route). The state row
-- is locked first, so a concurrent relay.mark_ingest_ack_forwarded either runs before (no stub) or
-- after (it removes the stub). Returns the ids that matched.
CREATE FUNCTION relay.acknowledge_capsules(p_ids text[], p_recipients text[]) RETURNS SETOF text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH acked AS (
    SELECT c.id, c.handshake_id, c.sender_user_id, c.recipient_user_id, c.capsule_json,
           s.ingest_ack_forwarded
      FROM relay.capsule c JOIN relay.capsule_state s ON s.capsule_id = c.id
     WHERE c.id = ANY (p_ids)
       AND c.recipient_user_id = ANY (p_recipients)
       FOR UPDATE OF s
  ), stub AS (
    INSERT INTO relay.ingest_ack_route (capsule_id, handshake_id, sender_user_id, sender_device_id,
                                        recipient_user_id, acknowledged_at)
    SELECT a.id, a.handshake_id, a.sender_user_id, relay.capsule_sender_device_id(a.capsule_json),
           a.recipient_user_id, now()
      FROM acked a
     WHERE NOT a.ingest_ack_forwarded
    ON CONFLICT (capsule_id) DO NOTHING
    RETURNING 1
  ), gone AS (
    DELETE FROM relay.capsule c USING acked a WHERE c.id = a.id RETURNING c.id
  ), logged AS (
    INSERT INTO relay.removal_log (table_name, row_key, rule)
    SELECT 'capsule', g.id, 'acknowledged' FROM gone g RETURNING row_key
  )
  SELECT l.row_key FROM logged l;
END
$$;

-- The receiver's ingest ack was forwarded: remember it while the capsule is stored (so the ACK
-- keeps no stub), and remove the stub if the ACK came first. Two statements, so the second sees
-- a stub that a concurrent ACK committed while the first waited for its row lock.
CREATE FUNCTION relay.mark_ingest_ack_forwarded(p_capsule_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE relay.capsule_state SET ingest_ack_forwarded = true WHERE capsule_id = p_capsule_id;
  WITH gone AS (
    DELETE FROM relay.ingest_ack_route WHERE capsule_id = p_capsule_id RETURNING capsule_id
  )
  INSERT INTO relay.removal_log (table_name, row_key, rule)
  SELECT 'ingest_ack_route', capsule_id, 'ingest_ack_forwarded' FROM gone;
END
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

-- The stub of an acknowledged capsule whose ingest ack was never forwarded: one hour after the ACK.
CREATE FUNCTION relay.remove_ingest_ack_routes() RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM relay.ingest_ack_route WHERE acknowledged_at < now() - interval '1 hour'
    RETURNING capsule_id
  ), logged AS (
    INSERT INTO relay.removal_log (table_name, row_key, rule)
    SELECT 'ingest_ack_route', capsule_id, 'acknowledged_1h' FROM gone RETURNING 1
  )
  SELECT count(*)::integer FROM logged;
$$;

-- An invitation closed 365 days ago whose side is still an e-mail fingerprint: the row goes with its
-- health reports, and the id is recorded as closed ('invitation_expired'). The log keeps the
-- closed key, not the id. A registration of the same row waits for the row lock and then finds
-- the id closed.
CREATE FUNCTION relay.remove_closed_invitations() RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM relay.handshake
     WHERE invitation_expires_at < now() - interval '365 days'
       AND (relay.is_email_route(initiator_user_id) OR relay.is_email_route(acceptor_user_id))
    RETURNING handshake_id, relay.closed_key(handshake_id) AS k
  ), reports AS (
    DELETE FROM relay.health_report r USING gone g WHERE r.handshake_id = g.handshake_id
    RETURNING g.k, r.reporter_device_id
  ), closed AS (
    INSERT INTO relay.handshake_closed (id_hash, reason)
    SELECT k, 'invitation_expired' FROM gone
    ON CONFLICT (id_hash) DO NOTHING
    RETURNING 1
  ), logged AS (
    INSERT INTO relay.removal_log (table_name, row_key, rule)
    SELECT 'handshake', k, 'invitation_closed_365d' FROM gone
    UNION ALL
    SELECT 'health_report', k || '/' || reporter_device_id, 'handshake_removed' FROM reports
    RETURNING table_name
  )
  SELECT count(*)::integer FROM logged WHERE table_name = 'handshake';
$$;

-- Closed handshake ids older than 730 days.
CREATE FUNCTION relay.remove_old_closed_handshakes() RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM relay.handshake_closed WHERE closed_at < now() - interval '730 days' RETURNING id_hash
  ), logged AS (
    INSERT INTO relay.removal_log (table_name, row_key, rule)
    SELECT 'handshake_closed', id_hash, 'closed_730d' FROM gone RETURNING 1
  )
  SELECT count(*)::integer FROM logged;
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
-- The rule (the relay applies the same in decideRegistration, handshakeRegistry.ts):
-- - No row: a closed id is refused ('handshake_closed', with o_closed_reason). Otherwise the row is
--   created as given (the relay checked that the caller is named on one side); a side that is an
--   e-mail fingerprint makes the row an invitation, open for 30 days.
-- - A row: the caller must be a party, i.e. its sub is the account on one side ('issuer_mismatch'
--   when the issuer recorded for that side differs). A party changes only its own side, and only
--   where the body names it there: device id, role and name; the issuer once. Everything else the
--   body sends that differs from the row is not applied and listed in o_ignored.
-- - Not a party: only an invited side can be taken, by naming oneself on it, while the invitation
--   is open ('invitation_expired' after), with a verified address whose fingerprint is the side's
--   (p_caller_email_routes: the fingerprints under every key version; 'email_not_verified',
--   'email_route_mismatch'). Otherwise 'handshake_not_party'.
-- - p_renew_invitation: the initiator, while the acceptor side is an invitation, sets its end to
--   now + 30 days; otherwise listed in o_ignored.
-- p_initiator_iss / p_acceptor_iss: the issuer stamped on the caller's side(s) of a new row.
-- Registrations of one handshake are serialized.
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
  p_caller_email_verified boolean,
  p_renew_invitation boolean,
  OUT o_outcome text,
  OUT o_ignored text[],
  OUT o_invitation_expires_at timestamptz,
  OUT o_initiator_user_id text,
  OUT o_acceptor_user_id text,
  OUT o_closed_reason text
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  r relay.handshake%ROWTYPE;
  n relay.handshake%ROWTYPE;
  v_recorded text;
  v_own_ini boolean;
  v_own_acc boolean;
  v_took text;
  v_invited text;
BEGIN
  o_ignored := '{}'::text[];
  PERFORM pg_advisory_xact_lock(hashtextextended('relay.handshake:' || p_handshake_id, 0));
  SELECT * INTO r FROM relay.handshake WHERE handshake_id = p_handshake_id FOR UPDATE;
  IF NOT FOUND THEN
    SELECT c.reason INTO o_closed_reason FROM relay.handshake_closed c
     WHERE c.id_hash = relay.closed_key(p_handshake_id);
    IF FOUND THEN
      o_outcome := 'handshake_closed';
      RETURN;
    END IF;
    INSERT INTO relay.handshake (
      handshake_id, initiator_user_id, acceptor_user_id,
      initiator_device_id, acceptor_device_id, initiator_device_role, acceptor_device_role,
      initiator_device_name, acceptor_device_name, initiator_iss, acceptor_iss,
      invitation_expires_at, created_at)
    VALUES (
      p_handshake_id, p_initiator_user_id, p_acceptor_user_id,
      p_initiator_device_id, p_acceptor_device_id, p_initiator_device_role, p_acceptor_device_role,
      p_initiator_device_name, p_acceptor_device_name, p_initiator_iss, p_acceptor_iss,
      CASE WHEN relay.is_email_route(p_initiator_user_id) OR relay.is_email_route(p_acceptor_user_id)
           THEN now() + interval '30 days' END,
      now())
    RETURNING invitation_expires_at INTO o_invitation_expires_at;
    IF coalesce(p_renew_invitation, false) THEN
      o_ignored := array_append(o_ignored, 'renew_invitation');
    END IF;
    o_outcome := 'ok';
    o_initiator_user_id := p_initiator_user_id;
    o_acceptor_user_id := p_acceptor_user_id;
    RETURN;
  END IF;

  IF p_caller_sub IS NOT NULL AND p_caller_iss IS NOT NULL THEN
    v_recorded := CASE WHEN r.initiator_user_id = p_caller_sub THEN r.initiator_iss END;
    IF v_recorded IS NULL AND r.acceptor_user_id = p_caller_sub THEN
      v_recorded := r.acceptor_iss;
    END IF;
    IF v_recorded IS NOT NULL AND v_recorded <> '' AND v_recorded <> p_caller_iss THEN
      o_outcome := 'issuer_mismatch';
      RETURN;
    END IF;
  END IF;

  n := r;
  v_own_ini := p_caller_sub IS NOT NULL AND r.initiator_user_id = p_caller_sub;
  v_own_acc := p_caller_sub IS NOT NULL AND r.acceptor_user_id = p_caller_sub;

  IF NOT v_own_ini AND NOT v_own_acc THEN
    -- Not a party: only an invited side can be taken.
    IF p_caller_sub IS NOT NULL AND relay.is_email_route(r.initiator_user_id) AND p_initiator_user_id = p_caller_sub THEN
      v_took := 'initiator';
      v_invited := r.initiator_user_id;
    ELSIF p_caller_sub IS NOT NULL AND relay.is_email_route(r.acceptor_user_id) AND p_acceptor_user_id = p_caller_sub THEN
      v_took := 'acceptor';
      v_invited := r.acceptor_user_id;
    ELSE
      o_outcome := 'handshake_not_party';
      RETURN;
    END IF;
    IF r.invitation_expires_at IS NOT NULL AND r.invitation_expires_at <= now() THEN
      o_outcome := 'invitation_expired';
      RETURN;
    END IF;
    IF NOT coalesce(p_caller_email_verified, false) THEN
      o_outcome := 'email_not_verified';
      RETURN;
    END IF;
    IF NOT (v_invited = ANY (coalesce(p_caller_email_routes, '{}'::text[]))) THEN
      o_outcome := 'email_route_mismatch';
      RETURN;
    END IF;
    IF v_took = 'initiator' THEN
      n.initiator_user_id := p_caller_sub;
      n.initiator_iss := p_caller_iss;
      v_own_ini := true;
    ELSE
      n.acceptor_user_id := p_caller_sub;
      n.acceptor_iss := p_caller_iss;
      v_own_acc := true;
    END IF;
    IF NOT relay.is_email_route(n.initiator_user_id) AND NOT relay.is_email_route(n.acceptor_user_id) THEN
      n.invitation_expires_at := NULL;
    END IF;
  END IF;

  -- Initiator side.
  IF v_own_ini AND p_initiator_user_id = p_caller_sub THEN
    n.initiator_iss := coalesce(nullif(n.initiator_iss, ''), p_caller_iss);
    n.initiator_device_id := coalesce(p_initiator_device_id, n.initiator_device_id);
    n.initiator_device_role := coalesce(p_initiator_device_role, n.initiator_device_role);
    n.initiator_device_name := coalesce(p_initiator_device_name, n.initiator_device_name);
  ELSE
    IF p_initiator_user_id IS DISTINCT FROM n.initiator_user_id THEN
      o_ignored := array_append(o_ignored, 'initiator_user_id');
    END IF;
    IF p_initiator_device_id IS NOT NULL AND p_initiator_device_id IS DISTINCT FROM n.initiator_device_id THEN
      o_ignored := array_append(o_ignored, 'initiator_device_id');
    END IF;
    IF p_initiator_device_role IS NOT NULL AND p_initiator_device_role IS DISTINCT FROM n.initiator_device_role THEN
      o_ignored := array_append(o_ignored, 'initiator_device_role');
    END IF;
    IF p_initiator_device_name IS NOT NULL AND p_initiator_device_name IS DISTINCT FROM n.initiator_device_name THEN
      o_ignored := array_append(o_ignored, 'initiator_device_name');
    END IF;
  END IF;

  -- Acceptor side.
  IF v_own_acc AND p_acceptor_user_id = p_caller_sub THEN
    n.acceptor_iss := coalesce(nullif(n.acceptor_iss, ''), p_caller_iss);
    n.acceptor_device_id := coalesce(p_acceptor_device_id, n.acceptor_device_id);
    n.acceptor_device_role := coalesce(p_acceptor_device_role, n.acceptor_device_role);
    n.acceptor_device_name := coalesce(p_acceptor_device_name, n.acceptor_device_name);
  ELSE
    IF p_acceptor_user_id IS DISTINCT FROM n.acceptor_user_id THEN
      o_ignored := array_append(o_ignored, 'acceptor_user_id');
    END IF;
    IF p_acceptor_device_id IS NOT NULL AND p_acceptor_device_id IS DISTINCT FROM n.acceptor_device_id THEN
      o_ignored := array_append(o_ignored, 'acceptor_device_id');
    END IF;
    IF p_acceptor_device_role IS NOT NULL AND p_acceptor_device_role IS DISTINCT FROM n.acceptor_device_role THEN
      o_ignored := array_append(o_ignored, 'acceptor_device_role');
    END IF;
    IF p_acceptor_device_name IS NOT NULL AND p_acceptor_device_name IS DISTINCT FROM n.acceptor_device_name THEN
      o_ignored := array_append(o_ignored, 'acceptor_device_name');
    END IF;
  END IF;

  IF coalesce(p_renew_invitation, false) THEN
    IF v_took IS NULL AND v_own_ini AND p_initiator_user_id = p_caller_sub AND relay.is_email_route(n.acceptor_user_id) THEN
      n.invitation_expires_at := now() + interval '30 days';
    ELSE
      o_ignored := array_append(o_ignored, 'renew_invitation');
    END IF;
  END IF;

  UPDATE relay.handshake SET
    initiator_user_id = n.initiator_user_id,
    acceptor_user_id = n.acceptor_user_id,
    initiator_device_id = n.initiator_device_id,
    acceptor_device_id = n.acceptor_device_id,
    initiator_device_role = n.initiator_device_role,
    acceptor_device_role = n.acceptor_device_role,
    initiator_device_name = n.initiator_device_name,
    acceptor_device_name = n.acceptor_device_name,
    initiator_iss = n.initiator_iss,
    acceptor_iss = n.acceptor_iss,
    invitation_expires_at = n.invitation_expires_at
  WHERE handshake_id = p_handshake_id;
  o_outcome := 'ok';
  o_invitation_expires_at := n.invitation_expires_at;
  o_initiator_user_id := n.initiator_user_id;
  o_acceptor_user_id := n.acceptor_user_id;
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

GRANT SELECT ON relay.capsule, relay.capsule_state, relay.ingest_ack_route, relay.handshake,
  relay.handshake_closed, relay.pairing_code, relay.health_report, relay.monthly_quota,
  relay.ops_status TO relay_app;
GRANT EXECUTE ON FUNCTION
  relay.store_capsule(text, text, text, text, text, text, integer, integer, text, text, integer, text),
  relay.consume_monthly_quota(text, text, integer),
  relay.mark_pushed(text),
  relay.acknowledge_capsules(text[], text[]),
  relay.mark_ingest_ack_forwarded(text),
  relay.capsule_sender_device_id(text),
  relay.remove_expired_capsules(),
  relay.remove_ingest_ack_routes(),
  relay.remove_closed_invitations(),
  relay.remove_old_closed_handshakes(),
  relay.closed_key(text),
  relay.remove_past_quota_months(),
  relay.remove_orphaned_health_reports(),
  relay.remove_old_removal_log(),
  relay.register_handshake(text, text, text, text, text, text, text, text, text, text, text, text, text, text[], boolean, boolean),
  relay.register_pairing_code(text, text, text, text),
  relay.upsert_health_report(text, text, text, text, text, text)
TO relay_app;

GRANT SELECT ON relay.ops_status TO relay_monitor;
GRANT EXECUTE ON FUNCTION relay.record_backup(boolean, timestamptz) TO relay_backup;
