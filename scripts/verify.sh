#!/usr/bin/env bash
# The merge gate, run on the developer's machine (there is no hosted CI).
#
#   pnpm verify            everything: static checks, unit, integration, build + e2e, security
#   pnpm verify --fast     static checks, unit tests and security only (no database, no build)
#
# Integration and e2e run against a throwaway PostgreSQL started here on a free
# port (initdb in a temp dir, removed on exit), never against a shared or
# production database. The app under e2e also gets a free port.
set -euo pipefail

cd "$(dirname "$0")/.."

FAST=0
for arg in "$@"; do
  case "$arg" in
    --fast) FAST=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

free_port() {
  node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'
}

step "install (frozen lockfile)"
pnpm install --frozen-lockfile
pnpm prisma generate

step "lint"
pnpm lint

step "typecheck"
pnpm typecheck

step "unit tests"
pnpm test

step "dependency advisories (high and critical fail)"
pnpm audit --audit-level high

step "secrets in this branch's commits"
if command -v gitleaks >/dev/null 2>&1; then
  base="$(git merge-base HEAD origin/main 2>/dev/null || true)"
  if [ -n "$base" ] && [ "$base" != "$(git rev-parse HEAD)" ]; then
    gitleaks git --no-banner --log-opts="${base}..HEAD" .
  else
    echo "no commits ahead of origin/main"
  fi
else
  echo "gitleaks is not installed (brew install gitleaks)" >&2
  exit 1
fi

if [ "$FAST" = 1 ]; then
  step "fast gate passed (integration, build and e2e skipped)"
  exit 0
fi

# ---- throwaway PostgreSQL -------------------------------------------------
# UTC for the database and the app, like the hosted CI this replaces: raw SQL
# now() against timestamp columns is off by the local offset otherwise.
export TZ=UTC
PG_BIN="${PG_BIN:-}"
if [ -z "$PG_BIN" ]; then
  for v in 17 16; do
    if [ -x "/opt/homebrew/opt/postgresql@$v/bin/initdb" ]; then PG_BIN="/opt/homebrew/opt/postgresql@$v/bin"; break; fi
  done
fi
if [ -z "$PG_BIN" ] && command -v initdb >/dev/null 2>&1; then PG_BIN="$(dirname "$(command -v initdb)")"; fi
[ -n "$PG_BIN" ] || { echo "PostgreSQL (initdb) not found; set PG_BIN" >&2; exit 1; }

WORK="$(mktemp -d)"
PG_PORT="$(free_port)"
APP_PID=""
cleanup() {
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null || true
  "$PG_BIN/pg_ctl" -D "$WORK/pg" -m fast stop >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

"$PG_BIN/initdb" -D "$WORK/pg" -U atnative --auth=trust >/dev/null
"$PG_BIN/pg_ctl" -D "$WORK/pg" -o "-p $PG_PORT -k $WORK -c listen_addresses=127.0.0.1 -c timezone=UTC" -l "$WORK/pg.log" -w start >/dev/null

fresh_db() {
  "$PG_BIN/dropdb" -h 127.0.0.1 -p "$PG_PORT" -U atnative --if-exists "$1"
  "$PG_BIN/createdb" -h 127.0.0.1 -p "$PG_PORT" -U atnative "$1"
  export DATABASE_URL="postgresql://atnative@127.0.0.1:$PG_PORT/$1?schema=public"
  pnpm prisma migrate deploy
  pnpm db:seed
}

# ≥24 chars: the production server refuses shorter secrets (src/lib/security.ts).
export AUTH_SECRET="local-verify-secret-not-used-anywhere-0000"
export AUTH_TRUST_HOST=true
export ALLOW_LOCAL_DB=1

step "integration tests (fresh database)"
fresh_db atnative_it
RUN_DB_IT=1 pnpm test:it

step "production build"
APP_PORT="$(free_port)"
export NEXT_PUBLIC_SITE_URL="http://localhost:$APP_PORT"
# The e2e suite reads emailed links from the app log: EMAIL_LOG_ONLY=1 sends
# nothing (and lets the production build boot without GETMAILER_API_KEY).
export EMAIL_LOG_ONLY=1 EMAIL_LOG_BODY=1
# Seller of record, so invoice PDFs render (test values that pass the MOD11
# checks; not a real company's bank account).
export SELLER_ORG_NUMBER="974760673" SELLER_VAT_NUMBER="NO 974760673 MVA"
export SELLER_ADDRESS_LINE1="Testveien 1" SELLER_POSTAL_CODE="0150" SELLER_BANK_ACCOUNT="12345678903"
fresh_db atnative_e2e
# A clean build: Next keeps its data cache in .next/cache across builds, and
# pages prerendered from it would carry ids from an earlier seed.
rm -rf .next
pnpm build

step "e2e against the built app (port $APP_PORT)"
pnpm exec playwright-core install chromium >/dev/null
pnpm exec next start -p "$APP_PORT" > "$WORK/next.log" 2>&1 &
APP_PID=$!
for _ in $(seq 1 60); do
  curl -fsS "http://localhost:$APP_PORT/api/health" >/dev/null 2>&1 && break
  sleep 2
done
curl -fsS "http://localhost:$APP_PORT/api/health" >/dev/null || { echo "app did not become healthy"; cat "$WORK/next.log"; exit 1; }
if ! E2E_BASE_URL="http://localhost:$APP_PORT" E2E_APP_LOG="$WORK/next.log" pnpm test:e2e; then
  echo "---- app log ----"; tail -200 "$WORK/next.log"; exit 1
fi

step "verify passed"
