#!/usr/bin/env bash
# BEAP Coordination Service - Safe Podman Deploy
#
# RETIRED for new deployments. This script deployed the relay on its SQLite store, as the container
# beap-coordination on main. The relay is now PostgreSQL only and is provisioned by hostctl
# (scripts/ops/hostctl, relay role). The existing container is the way back and needs no deploy: it keeps
# running from its image. Before it touches anything this script now refuses
#   - unless relay.optirando.com resolves to an address of the host it runs on (once the record
#     points at the new relay, no deploy here may replace the way back), and
#   - after updating to origin/<BRANCH>, when that commit has no SQLite store (any commit after the
#     store was removed): an image built from it would not start without PostgreSQL settings and
#     would replace the way back. An emergency fix of the old relay is deployed from a branch of
#     the last commit with the store: packages/coordination-service/RUNBOOK.md.
# The rest of this file is the deploy as it was, for the record.
#
# Run on the relay server. The canonical copy lives in the repository at
# code/scripts/ops/deploy-podman.sh.
#
# Conservative deploy:
# - pulls origin/<BRANCH> (default: main)
# - verifies pnpm build approvals in pnpm-workspace.yaml
# - builds image with Podman
# - stops old container only after successful image build
# - re-runs itself from the updated repository copy when that copy differs from the running one
#   (bash keeps executing the file it opened; without this the first deploy after a change to
#   this script would still run the old version)
# - creates the relay database key once (podman secret, root-only, never printed)
# - creates the relay routing key file once (podman secret, root-only, never printed; decision D-A)
# - encrypts an existing plaintext relay database once (one-time migration: backup first, row
#   counts per table verified, atomic swap, automatic restore if verification fails)
# - backs up the relay database while the container is stopped (encrypted copies only)
# - starts new container with the key secret mounted read-only for the relay user
# - stamps the image with the commit and build time; /health must report that commit
# - /health must report "storage_encrypted":true (read from the opened database)
# - after a verified deploy, removes plaintext coordination.db.bak-* files and lists them
# - requires final HTTP 200 health result
# - prints green Success 200 banner on success
# - prints red Failed to Deploy banner on failure
#
# This script does NOT modify repository files.
# This script does NOT patch Dockerfile.
# This script does NOT run git diff.
# This script does NOT use Python.
#
# Overrides (environment variables): BRANCH, CODE_DIR, COORD_OIDC_ISSUER,
# COORD_OIDC_JWKS_URL, COORD_OIDC_AUDIENCE.
#
# Run as root (rootful podman): the relay database key is a root-only podman secret.

set -Eeuo pipefail

# The script file as it was when this run started (see "Self-update" below).
SELF_PATH="$(readlink -f "${BASH_SOURCE[0]}")"
SELF_SHA="$(sha256sum "$SELF_PATH" | cut -d' ' -f1)"

# --- Configuration ---
CODE_DIR="${CODE_DIR:-/opt/beap/code}"
BRANCH="${BRANCH:-main}"

CONTAINER="beap-coordination"
IMAGE_NAME="beap-coordination"
IMAGE_LATEST="${IMAGE_NAME}:latest"
IMAGE_PREVIOUS="${IMAGE_NAME}:previous"

PORT="51249"
HEALTH_URL="http://localhost:${PORT}/health"

DOCKERFILE_PATH="packages/coordination-service/Dockerfile"

DATA_VOLUME="beap-coordination-data"

# Relay database key: 32 random bytes (64 hex) in a podman secret, created once on this server.
# Mounted into the container at /run/secrets/${DB_KEY_TARGET}, mode 0400, owned by the relay user.
DB_KEY_SECRET="beap-coordination-db-key"
DB_KEY_TARGET="coord_db_key"
# Relay routing keys (decision D-A: e-mail fingerprints): JSON {"active":1,"keys":{"1":"<base64>"}}
# in a podman secret, created once, mounted like the database key. Not in the database or its
# backups. Rotation: add a version and make it active; drop the old one 7 days later.
ROUTING_KEY_SECRET="beap-coordination-routing-keys"
ROUTING_KEY_TARGET="coord_routing_keys"
DB_STORAGE_CLI="packages/coordination-service/dist/dbStorageCli.js"
MIGRATED_THIS_DEPLOY=0
MIGRATION_BACKUP=""

# The app signs in at auth.optirando.com (src/auth/oidcConfig.ts); Keycloak puts that
# host into the token's `iss`, and the relay verifies `iss` exactly. auth.wrdesk.com
# (pre-rebrand) is no longer reachable.
OIDC_ISSUER="${COORD_OIDC_ISSUER:-https://auth.optirando.com/realms/wrdesk}"
OIDC_JWKS_URL="${COORD_OIDC_JWKS_URL:-${OIDC_ISSUER}/protocol/openid-connect/certs}"
OIDC_AUDIENCE="${COORD_OIDC_AUDIENCE:-wrdesk-orchestrator}"

HEALTH_RETRIES=15
HEALTH_INTERVAL=2

PNPM_VERSION="10.28.2"

REQUIRED_ALLOW_BUILDS=(
  "better-sqlite3"
  "canvas"
  "esbuild"
  "electron"
)

# --- Colors / banners ---
GREEN=$'\033[32m'
RED=$'\033[31m'
YELLOW=$'\033[33m'
NC=$'\033[0m'

SUCCESS_LINE="----------------------------------------------------------------------------------------------------------- Success 200 ------------------------------------------------------------------------"
FAILED_LINE="------------------------------------------------------------- Failed to Deploy ------------------------------------------------------------------"

DEPLOY_FINISHED=0

print_success_banner() {
  echo ""
  echo "${GREEN}${SUCCESS_LINE}${NC}"
  echo ""
}

print_failed_banner() {
  echo ""
  echo "${RED}${FAILED_LINE}${NC}"
  echo ""
}

# --- Logging ---
log()  { echo "[deploy] $*"; }
warn() { echo "${YELLOW}[deploy][WARN] $*${NC}" >&2; }
err()  { echo "${RED}[deploy][ERROR] $*${NC}" >&2; }

fail() {
  err "$*"
  print_failed_banner
  DEPLOY_FINISHED=1
  exit 1
}

on_error() {
  local exit_code=$?
  if [[ "$DEPLOY_FINISHED" -eq 0 ]]; then
    err "Unexpected deploy failure. Exit code: ${exit_code}"
    print_failed_banner
  fi
  exit "$exit_code"
}

trap on_error ERR

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is not installed"
}

# --- Health check with visible HTTP status ---
health_check() {
  local attempt
  local status="000"
  local body_file="/tmp/beap-coordination-health-body.txt"

  rm -f "$body_file"

  for attempt in $(seq 1 "$HEALTH_RETRIES"); do
    status="$(curl -sS -o "$body_file" -w "%{http_code}" "$HEALTH_URL" 2>/dev/null || echo "000")"

    log "Health check attempt ${attempt}/${HEALTH_RETRIES}: HTTP ${status}"

    if [[ "$status" == "200" ]]; then
      log "Health check passed: HTTP 200"
      log "Health response body:"
      cat "$body_file" || true
      echo ""
      return 0
    fi

    sleep "$HEALTH_INTERVAL"
  done

  err "Health check failed. Last HTTP status: ${status}"
  err "Last health response body:"
  cat "$body_file" >&2 || true
  echo "" >&2

  return 1
}

# --- Build failure diagnostics ---
show_build_failure_help() {
  local build_log="$1"

  if grep -q "ERR_PNPM_IGNORED_BUILDS" "$build_log"; then
    err ""
    err "Detected ERR_PNPM_IGNORED_BUILDS."
    err "pnpm blocked native/tooling build scripts."
    err "Fix must be committed in code/pnpm-workspace.yaml under allowBuilds."
    err "Expected allowBuilds entries: ${REQUIRED_ALLOW_BUILDS[*]}"
  fi

  if grep -q "ERR_PNPM_LOCKFILE_CONFIG_MISMATCH\|ERR_PNPM_OUTDATED_LOCKFILE" "$build_log"; then
    err ""
    err "Detected pnpm lockfile/config mismatch."
    err "Regenerate/update pnpm-lock.yaml on dev with the same pnpm version and commit it."
    err "Expected pnpm version: ${PNPM_VERSION}"
  fi

  if grep -q "Cannot find module\|MODULE_NOT_FOUND" "$build_log"; then
    err ""
    err "Detected module resolution failure during build."
  fi

  if grep -q "node-gyp\|gyp ERR" "$build_log"; then
    err ""
    err "Detected native module build failure."
  fi
}

# --- Run container ---
# The relay user of an image (USER beap) owns the mounted key file; nobody else can read it.
key_secret_mount() {
  local image="$1"
  local uid gid
  uid="$(podman run --rm --entrypoint id "$image" -u)" || return 1
  gid="$(podman run --rm --entrypoint id "$image" -g)" || return 1
  echo "${DB_KEY_SECRET},type=mount,target=${DB_KEY_TARGET},uid=${uid},gid=${gid},mode=0400"
}

routing_key_secret_mount() {
  local image="$1"
  local uid gid
  uid="$(podman run --rm --entrypoint id "$image" -u)" || return 1
  gid="$(podman run --rm --entrypoint id "$image" -g)" || return 1
  echo "${ROUTING_KEY_SECRET},type=mount,target=${ROUTING_KEY_TARGET},uid=${uid},gid=${gid},mode=0400"
}

# Storage commands of the relay (dbStorageCli.js) in a one-off container: same volume, same key.
db_storage() {
  local image="$1"
  shift
  local mount
  mount="$(key_secret_mount "$image")" || return 1
  podman run --rm \
    -v "${DATA_VOLUME}:/data" \
    --secret "$mount" \
    -e COORD_DB_PATH=/data/coordination.db \
    -e COORD_DB_KEY_FILE="/run/secrets/${DB_KEY_TARGET}" \
    --entrypoint node \
    "$image" "$DB_STORAGE_CLI" "$@"
}

run_container() {
  local image="$1"
  local mount routing_mount
  mount="$(key_secret_mount "$image")" || return 1
  routing_mount="$(routing_key_secret_mount "$image")" || return 1

  podman run -d \
    --name "$CONTAINER" \
    --restart=always \
    -p "${PORT}:${PORT}" \
    -v "${DATA_VOLUME}:/data" \
    --secret "$mount" \
    --secret "$routing_mount" \
    -e COORD_HOST=0.0.0.0 \
    -e COORD_PORT="$PORT" \
    -e COORD_DB_PATH=/data/coordination.db \
    -e COORD_DB_KEY_FILE="/run/secrets/${DB_KEY_TARGET}" \
    -e COORD_ROUTING_KEY_FILE="/run/secrets/${ROUTING_KEY_TARGET}" \
    -e COORD_OIDC_ISSUER="$OIDC_ISSUER" \
    -e COORD_OIDC_JWKS_URL="$OIDC_JWKS_URL" \
    -e COORD_OIDC_AUDIENCE="$OIDC_AUDIENCE" \
    "$image" >/dev/null
}

# --- Database backup (container stopped, so the copy is consistent) ---
# Only an encrypted database (or none) is copied: every backup is an encrypted copy.
backup_database() {
  local image="$1"
  local stamp
  stamp="$(date +%Y%m%d-%H%M%S)"

  db_storage "$image" assert-encrypted \
    || fail "Relay database is not encrypted with the server key; no backup written. Old container is stopped; start it again with: podman start ${CONTAINER}"

  log "Backing up relay database in volume ${DATA_VOLUME} (encrypted copy, suffix .bak-${stamp})..."
  podman run --rm \
    -v "${DATA_VOLUME}:/data" \
    --entrypoint sh \
    "$image" -c "
      found=0
      for f in /data/coordination.db /data/coordination.db-wal /data/coordination.db-shm; do
        if [ -f \"\$f\" ]; then cp \"\$f\" \"\$f.bak-${stamp}\"; found=1; fi
      done
      if [ \"\$found\" = 1 ]; then ls -l /data | grep 'bak-${stamp}'; else echo 'No database file yet (fresh relay).'; fi
    " || fail "Database backup failed. Old container is stopped; start it again with: podman start ${CONTAINER}"
  log "Restore if ever needed: stop the container, copy coordination.db.bak-${stamp} back to coordination.db in the volume."
}

# --- Rollback ---
rollback_previous() {
  if [[ "$MIGRATED_THIS_DEPLOY" -eq 1 ]]; then
    # The previous image cannot open the encrypted database, and restoring the plaintext copy
    # would be a fallback to plaintext. Stay down; nothing is lost.
    err "This deploy encrypted the relay database; no automatic rollback (no fallback to plaintext)."
    err "The encrypted database is in place. The plaintext backup was NOT removed: ${MIGRATION_BACKUP}"
    err "Fix forward and deploy again, or restore by hand (container stopped):"
    err "  podman run --rm -v ${DATA_VOLUME}:/data --entrypoint sh ${IMAGE_NAME}:<old> -c 'rm -f /data/coordination.db-wal /data/coordination.db-shm && cp ${MIGRATION_BACKUP} /data/coordination.db.restore && mv -f /data/coordination.db.restore /data/coordination.db'"
    return 1
  fi

  warn "Attempting rollback to previous image: $IMAGE_PREVIOUS"

  podman stop "$CONTAINER" 2>/dev/null || true
  podman rm "$CONTAINER" 2>/dev/null || true

  if ! podman image exists "$IMAGE_PREVIOUS"; then
    err "No previous image available for rollback."
    return 1
  fi

  run_container "$IMAGE_PREVIOUS"
  sleep 2

  if ! podman ps --filter "name=$CONTAINER" --format '{{.Names}}' | grep -q "^${CONTAINER}$"; then
    err "Rollback container failed to stay running."
    podman logs --tail 100 "$CONTAINER" >&2 || true
    return 1
  fi

  if ! health_check; then
    err "Rollback container failed health check."
    podman logs --tail 150 "$CONTAINER" >&2 || true
    return 1
  fi

  warn "Rollback succeeded. Previous image is running."
  return 0
}

# --- Preflight ---
log "=== BEAP COORDINATION DEPLOY ==="
log "Code dir: $CODE_DIR"
log "Branch: $BRANCH"
log "Container: $CONTAINER"
log "Image latest: $IMAGE_LATEST"
log "Image previous: $IMAGE_PREVIOUS"
log "Port: $PORT"
log "Health URL: $HEALTH_URL"
log "Dockerfile: $DOCKERFILE_PATH"
log "Data volume: $DATA_VOLUME"
log "OIDC issuer: $OIDC_ISSUER"
log "OIDC JWKS: $OIDC_JWKS_URL"
log "OIDC audience: $OIDC_AUDIENCE"
log "pnpm version build arg: $PNPM_VERSION"

require_cmd git
require_cmd podman
require_cmd curl
require_cmd sha256sum

# The database key secret must be readable only by root: rootful podman keeps secrets in
# /var/lib/containers/storage/secrets (root, 0600). A rootless store belongs to a normal user.
if [[ "$(podman info --format '{{.Host.Security.Rootless}}' 2>/dev/null)" != "false" ]]; then
  fail "podman is not running rootful. The relay database key must be a root-only secret: run this deploy as root."
fi

[[ -d "$CODE_DIR" ]] || fail "Code dir does not exist: $CODE_DIR"
cd "$CODE_DIR"

# --- Guards: nothing below may replace the way back (see the header) ---
RELAY_NAME="relay.optirando.com"
require_cmd getent
require_cmd ip
RELAY_ADDRS="$(getent ahosts "$RELAY_NAME" 2>/dev/null | awk '{print $1}' | sort -u || true)"
[[ -n "$RELAY_ADDRS" ]] || fail "${RELAY_NAME} does not resolve. Refusing to deploy: this script may only replace the relay that ${RELAY_NAME} points at."
HOST_ADDRS="$(ip -o addr show | awk '{print $4}' | cut -d/ -f1 | sort -u)"
RELAY_HERE=0
while read -r a; do
  if [[ -n "$a" ]] && grep -qxF "$a" <<<"$HOST_ADDRS"; then RELAY_HERE=1; fi
done <<<"$RELAY_ADDRS"
if [[ "$RELAY_HERE" -ne 1 ]]; then
  fail "${RELAY_NAME} resolves to $(tr '\n' ' ' <<<"$RELAY_ADDRS")- not to this host. The relay has moved; the container ${CONTAINER} here is the way back and stays as it is. Refusing to deploy."
fi
log "${RELAY_NAME} resolves to this host"

# The relay must be able to fetch the signing keys, otherwise it rejects every token.
JWKS_STATUS="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 10 "$OIDC_JWKS_URL" 2>/dev/null || echo "000")"
[[ "$JWKS_STATUS" == "200" ]] || fail "OIDC JWKS not reachable from this server (HTTP ${JWKS_STATUS}): $OIDC_JWKS_URL"
log "OIDC JWKS reachable: HTTP 200"

# --- Repo update ---
log "Updating repository from origin/${BRANCH}..."

git fetch origin "$BRANCH"
git checkout -B "$BRANCH" "origin/${BRANCH}" >/dev/null
git reset --hard "origin/${BRANCH}"

# --- Self-update: run the deploy script of the commit that is being deployed ---
# bash keeps reading the script file it started with; after the reset above the repository copy
# may be newer (that is how a deploy once ran without the build stamp and reported "unknown").
REPO_SCRIPT="${CODE_DIR}/scripts/ops/deploy-podman.sh"
if [[ -f "$REPO_SCRIPT" ]]; then
  REPO_SHA="$(sha256sum "$REPO_SCRIPT" | cut -d' ' -f1)"
  if [[ "$REPO_SHA" != "$SELF_SHA" ]]; then
    [[ "${DEPLOY_SELF_UPDATED:-0}" == "1" ]] && fail "Deploy script changed again after re-exec; refusing to loop."
    log "Deploy script differs from the running copy; re-running the copy from origin/${BRANCH}."
    export DEPLOY_SELF_UPDATED=1 BRANCH CODE_DIR
    exec bash "$REPO_SCRIPT" "$@"
  fi
fi

# The deployed commit must still have the SQLite store (see the header). Checked after the update
# and the self-update, so that an emergency fix branched from the last commit with the store
# (packages/coordination-service/RUNBOOK.md) runs its own copy of this script and deploys.
if [[ ! -f "packages/coordination-service/src/sqliteRelayStore.ts" ]]; then
  fail "origin/${BRANCH} at $(git rev-parse --short HEAD) has no SQLite store: the relay is PostgreSQL only and is provisioned by its own tool. An image built from it would not start here and would replace the way back. The container ${CONTAINER} is left as it is. Refusing to deploy. An emergency fix of this relay: packages/coordination-service/RUNBOOK.md."
fi

COMMIT="$(git rev-parse --short HEAD)"
FULL_COMMIT="$(git rev-parse HEAD)"
BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
NEW_IMAGE="${IMAGE_NAME}:${COMMIT}"

log "Repo commit: $FULL_COMMIT"
log "Recent commits:"
git log --oneline -5

# --- Required files ---
[[ -f "$DOCKERFILE_PATH" ]] || fail "Dockerfile not found: $DOCKERFILE_PATH"
[[ -f "package.json" ]] || fail "Workspace root package.json not found"
[[ -f "pnpm-lock.yaml" ]] || fail "pnpm-lock.yaml not found"
[[ -f "pnpm-workspace.yaml" ]] || fail "pnpm-workspace.yaml not found"

# --- Relay database key (created once, never printed) ---
if podman secret inspect "$DB_KEY_SECRET" >/dev/null 2>&1; then
  log "Database key secret present: ${DB_KEY_SECRET} (value not shown)"
else
  log "Creating database key secret ${DB_KEY_SECRET}: 32 random bytes from /dev/urandom (value not shown)..."
  ( umask 077; head -c 32 /dev/urandom | od -An -v -tx1 | tr -d ' \n' | podman secret create "$DB_KEY_SECRET" - >/dev/null ) \
    || fail "Could not create the database key secret ${DB_KEY_SECRET}."
  log "Database key secret created. Keep an offline copy: without it the relay database cannot be read."
fi

# --- Relay routing keys (created once, never printed) ---
if podman secret inspect "$ROUTING_KEY_SECRET" >/dev/null 2>&1; then
  log "Routing key secret present: ${ROUTING_KEY_SECRET} (value not shown)"
else
  log "Creating routing key secret ${ROUTING_KEY_SECRET}: 32 random bytes from /dev/urandom (value not shown)..."
  ( umask 077; printf '{"active":1,"keys":{"1":"%s"}}' "$(head -c 32 /dev/urandom | base64 -w0)" \
      | podman secret create "$ROUTING_KEY_SECRET" - >/dev/null ) \
    || fail "Could not create the routing key secret ${ROUTING_KEY_SECRET}."
  log "Routing key secret created. Losing it only stops delivery to parties not yet matched by account (at most 7 days)."
fi

# --- Validate pnpm-workspace.yaml allowBuilds ---
log "Checking pnpm-workspace.yaml allowBuilds..."

grep -q "^allowBuilds:" pnpm-workspace.yaml \
  || fail "pnpm-workspace.yaml does not contain top-level allowBuilds."

for dep in "${REQUIRED_ALLOW_BUILDS[@]}"; do
  grep -q "^[[:space:]]*${dep}:[[:space:]]*true[[:space:]]*$" pnpm-workspace.yaml \
    || fail "pnpm-workspace.yaml missing allowBuilds entry: ${dep}: true"
done

log "pnpm-workspace.yaml allowBuilds contains: ${REQUIRED_ALLOW_BUILDS[*]}"

# package.json pnpm.onlyBuiltDependencies is not authoritative for this deploy,
# but warn if missing because it can still be useful documentation.
if ! grep -q '"onlyBuiltDependencies"' package.json; then
  warn "package.json has no pnpm.onlyBuiltDependencies block. Continuing because pnpm-workspace.yaml allowBuilds is present."
fi

# --- Validate Dockerfile basics, without modifying it ---
log "Checking Dockerfile basics..."

grep -q "pnpm install" "$DOCKERFILE_PATH" \
  || fail "Dockerfile does not appear to run pnpm install."

if ! grep -q "PNPM_VERSION" "$DOCKERFILE_PATH"; then
  warn "Dockerfile does not reference PNPM_VERSION."
  warn "The build arg PNPM_VERSION=${PNPM_VERSION} may be ignored."
  warn "Continuing because this deploy script must not modify repo files."
fi

log "Relevant Dockerfile lines:"
grep -n "FROM\|PNPM_VERSION\|corepack\|pnpm install\|frozen-lockfile" "$DOCKERFILE_PATH" || true

# --- Build new image first ---
BUILD_LOG="/tmp/beap-coordination-build-${COMMIT}-$(date +%Y%m%d-%H%M%S).log"

log "Building new image first. Old container remains running during build."
log "New image: $NEW_IMAGE"
log "Build log: $BUILD_LOG"

if ! podman build \
  --no-cache \
  --build-arg "PNPM_VERSION=${PNPM_VERSION}" \
  --build-arg "WRDESK_BUILD_COMMIT=${FULL_COMMIT}" \
  --build-arg "WRDESK_BUILD_TIME=${BUILD_TIME}" \
  -t "$NEW_IMAGE" \
  -f "$DOCKERFILE_PATH" \
  . 2>&1 | tee "$BUILD_LOG"; then

  err "Build failed."
  err "Old container was not stopped."
  err "Last 120 build log lines:"
  tail -120 "$BUILD_LOG" >&2 || true

  show_build_failure_help "$BUILD_LOG"
  fail "Image build failed."
fi

log "Build succeeded: $NEW_IMAGE"

# --- Preflight with the new image, before anything is stopped: the relay user can read the key ---
KEY_MOUNT="$(key_secret_mount "$NEW_IMAGE")" || fail "Cannot determine the relay user of ${NEW_IMAGE}."
podman run --rm --secret "$KEY_MOUNT" --entrypoint sh "$NEW_IMAGE" -c \
  "test -r /run/secrets/${DB_KEY_TARGET} && test \"\$(tr -d '[:space:]' < /run/secrets/${DB_KEY_TARGET} | wc -c)\" -eq 64" \
  || fail "The relay user cannot read a 64-hex database key from secret ${DB_KEY_SECRET} (podman secret mount uid/gid/mode support?). Old container was not stopped."
log "Database key secret readable by the relay user only (mode 0400); value not shown."

# --- Prepare rollback image ---
if podman image exists "$IMAGE_LATEST"; then
  log "Tagging current latest image as rollback image: $IMAGE_PREVIOUS"
  podman tag "$IMAGE_LATEST" "$IMAGE_PREVIOUS" || warn "Could not tag previous image."
else
  warn "No existing latest image found. Rollback image will not be available."
fi

# --- Replace running container ---
log "Stopping old container..."
podman stop "$CONTAINER" 2>/dev/null || true

# --- One-time encryption of a plaintext relay database (no-op when encrypted or fresh) ---
log "Relay database encryption check / one-time migration..."
if ! MIGRATION_OUT="$(db_storage "$NEW_IMAGE" migrate 2>&1)"; then
  echo "$MIGRATION_OUT" >&2
  podman start "$CONTAINER" >/dev/null 2>&1 || true
  fail "Relay database migration failed (the tool restored the original if it had swapped). Old container restarted if it could be."
fi
echo "$MIGRATION_OUT"
MIGRATION_RESULT="$(sed -n 's/^\[DB_STORAGE\] MIGRATION_RESULT=//p' <<<"$MIGRATION_OUT")"
case "$MIGRATION_RESULT" in
  migrated)
    MIGRATED_THIS_DEPLOY=1
    MIGRATION_BACKUP="$(sed -n 's/^\[DB_STORAGE\] MIGRATION_BACKUP=//p' <<<"$MIGRATION_OUT")"
    log "Relay database encrypted. Plaintext backup kept until the new relay is verified: ${MIGRATION_BACKUP}"
    ;;
  already_encrypted) log "Relay database is already encrypted." ;;
  fresh) log "No relay database yet (fresh relay); it is created encrypted." ;;
  *)
    podman start "$CONTAINER" >/dev/null 2>&1 || true
    fail "Unexpected migration result: '${MIGRATION_RESULT}'"
    ;;
esac

backup_database "$NEW_IMAGE"

podman rm "$CONTAINER" 2>/dev/null || true

log "Starting new container from image: $NEW_IMAGE"
run_container "$NEW_IMAGE"

sleep 2

if ! podman ps --filter "name=$CONTAINER" --format '{{.Names}}' | grep -q "^${CONTAINER}$"; then
  err "New container failed to stay running."
  err "Container logs:"
  podman logs --tail 150 "$CONTAINER" >&2 || true

  rollback_previous || fail "Deploy failed and rollback failed."
  fail "Deploy failed. Rollback was attempted."
fi

# --- Health check ---
log "Running health check: $HEALTH_URL"

if ! health_check; then
  err "New container failed health check."
  err "Container logs:"
  podman logs --tail 150 "$CONTAINER" >&2 || true

  rollback_previous || fail "Deploy failed and rollback failed."
  fail "Deploy failed. Rollback was attempted."
fi

# --- The running relay must report the commit that was just built ---
DEPLOYED_HEALTH_BODY="$(curl -sS --max-time 10 "$HEALTH_URL" 2>/dev/null || true)"
if ! grep -q "\"commit\":\"${FULL_COMMIT}\"" <<<"$DEPLOYED_HEALTH_BODY"; then
  err "Health does not report the deployed commit ${FULL_COMMIT}."
  err "Health body: ${DEPLOYED_HEALTH_BODY}"
  rollback_previous || fail "Deploy failed and rollback failed."
  fail "Deploy failed. Rollback was attempted."
fi
log "Health reports deployed commit: ${FULL_COMMIT} (built ${BUILD_TIME})"

# --- The running relay must report encrypted storage (read from its opened database) ---
if ! grep -q '"storage_encrypted":true' <<<"$DEPLOYED_HEALTH_BODY"; then
  err "Health does not report storage_encrypted:true."
  err "Health body: ${DEPLOYED_HEALTH_BODY}"
  rollback_previous || fail "Deploy failed and rollback failed."
  fail "Deploy failed. Rollback was attempted."
fi
log "Health reports storage_encrypted: true"

# --- Verified: remove plaintext backups (coordination.db.bak-* that are plain SQLite) ---
log "Removing plaintext relay database backups from volume ${DATA_VOLUME}..."
if ! REMOVE_OUT="$(db_storage "$NEW_IMAGE" remove-plaintext-backups 2>&1)"; then
  echo "$REMOVE_OUT" >&2
  fail "Could not remove plaintext backups (relay is running and verified; nothing was rolled back)."
fi
echo "$REMOVE_OUT"
log "Backups left in the volume (all encrypted):"
podman run --rm -v "${DATA_VOLUME}:/data" --entrypoint sh "$NEW_IMAGE" -c "ls -l /data | grep 'bak-' || echo '(none)'"

# --- Promote image after successful health ---
log "Promoting $NEW_IMAGE to $IMAGE_LATEST"
podman tag "$NEW_IMAGE" "$IMAGE_LATEST"

# --- Final HTTP 200 verification ---
FINAL_HEALTH_BODY="/tmp/beap-coordination-final-health-body.txt"
FINAL_HTTP_STATUS="$(curl -sS -o "$FINAL_HEALTH_BODY" -w "%{http_code}" "$HEALTH_URL" 2>/dev/null || echo "000")"

log ""
log "=== FINAL HEALTH RESULT ==="
log "Health URL: $HEALTH_URL"
log "Final HTTP status: $FINAL_HTTP_STATUS"

if [[ "$FINAL_HTTP_STATUS" != "200" ]]; then
  err "FINAL RESULT: FAILED - expected HTTP 200, got HTTP ${FINAL_HTTP_STATUS}"
  err "Final health response body:"
  cat "$FINAL_HEALTH_BODY" >&2 || true
  echo "" >&2
  fail "Final health verification failed."
fi

log "FINAL RESULT: HTTP 200 OK"
log "Final health response body:"
cat "$FINAL_HEALTH_BODY" || true
echo ""

# --- Final report ---
log ""
log "=== DEPLOY COMPLETE ==="
log "Commit: $FULL_COMMIT"
log "Running image: $NEW_IMAGE"
log "Latest tag: $IMAGE_LATEST"
log "Container: $CONTAINER"
log "Port: $PORT"
log "Health: $HEALTH_URL"
log "OIDC issuer: $OIDC_ISSUER"
log "Build log: $BUILD_LOG"
echo ""

podman ps --filter "name=$CONTAINER"

echo ""
log "Last container logs:"
podman logs --tail 30 "$CONTAINER"

DEPLOY_FINISHED=1
print_success_banner
exit 0
