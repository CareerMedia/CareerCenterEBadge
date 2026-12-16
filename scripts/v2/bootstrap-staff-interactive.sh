#!/usr/bin/env bash
# Interactive staging staff bootstrap — password is read from the TTY only.
# Does not write credentials to .env or print the password.
set -euo pipefail

ROOT="$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

if [[ ! -t 0 && ! -r /dev/tty ]]; then
  echo "Blocked: run this script in an interactive terminal." >&2
  exit 1
fi

export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [[ -s "$NVM_DIR/nvm.sh" ]]; then
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh"
  nvm use 22 >/dev/null
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "Blocked: npm not found after enabling Node 22." >&2
  exit 1
fi

printf 'Bootstrap password (min 12 chars): ' >/dev/tty
stty -echo </dev/tty
IFS= read -r BOOTSTRAP_STAFF_PASSWORD </dev/tty
stty echo </dev/tty
printf '\n' >/dev/tty

printf 'Confirm password: ' >/dev/tty
stty -echo </dev/tty
IFS= read -r _CONFIRM </dev/tty
stty echo </dev/tty
printf '\n' >/dev/tty

if [[ "$BOOTSTRAP_STAFF_PASSWORD" != "$_CONFIRM" ]]; then
  echo 'Passwords do not match.' >&2
  unset BOOTSTRAP_STAFF_PASSWORD _CONFIRM
  exit 1
fi
unset _CONFIRM

if [[ ${#BOOTSTRAP_STAFF_PASSWORD} -lt 12 ]]; then
  echo 'Password must be at least 12 characters.' >&2
  unset BOOTSTRAP_STAFF_PASSWORD
  exit 1
fi

export BOOTSTRAP_STAFF_CONFIRM=CREATE_STAGING_STAFF
export BOOTSTRAP_STAFF_EMAIL='bryce.simon@csun.edu'
export BOOTSTRAP_STAFF_DISPLAY_NAME='Bryce Simon'
export BOOTSTRAP_STAFF_PASSWORD

npm run auth:bootstrap-staff
STATUS=$?

unset BOOTSTRAP_STAFF_PASSWORD BOOTSTRAP_STAFF_CONFIRM BOOTSTRAP_STAFF_EMAIL BOOTSTRAP_STAFF_DISPLAY_NAME
exit "$STATUS"
