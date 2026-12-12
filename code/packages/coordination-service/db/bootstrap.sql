-- BEAP coordination relay: database roles and database-level rights.
--
-- Run once per cluster and database by a superuser, connected to the relay database, before the
-- first migration. Safe to run again. Sets no password: the provisioning tool gives each role
-- that logs in its password (ALTER ROLE ... LOGIN PASSWORD) from its root-only secret file.
--
-- Roles (supplement S6.2):
--   relay_owner    owns the schema; used only to run migrations
--   relay_app      the relay application: owns nothing, creates/alters/drops nothing; reads tables
--                  and changes data only through the functions of schema relay
--   relay_monitor  read-only monitoring (pg_monitor)
--   relay_backup   records backup results (relay.record_backup) for /health
-- The replication role belongs to the cluster manager (Patroni) and is not created here.

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['relay_owner', 'relay_app', 'relay_monitor', 'relay_backup'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', r);
    END IF;
    EXECUTE format('ALTER ROLE %I NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT', r);
  END LOOP;
END
$$;

-- Monitoring reads the statistics views; it inherits only pg_monitor.
ALTER ROLE relay_monitor INHERIT;
GRANT pg_monitor TO relay_monitor;

-- Database-level rights: nobody but these roles may connect; only the owner may create schemas.
DO $$
BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('GRANT CONNECT, CREATE ON DATABASE %I TO relay_owner', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO relay_app, relay_monitor, relay_backup', current_database());
END
$$;

-- Nothing for anyone in schema public.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
