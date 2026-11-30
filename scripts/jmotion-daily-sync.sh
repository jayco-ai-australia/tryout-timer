#!/bin/zsh
# Daily J-Motion sync: products, despatch (last 6 months by offline date), employees.
#
# Runs scripts/jmotion-sync.php once per dataset, each in its own process, so one
# failing never stops the others. jmotion-sync.php writes the sync_runs row; if a
# run ends without one (crash, missing token file), this wrapper writes a 'failed'
# row with the tail of the output as the message.
#
# Run by launchd (~/Library/LaunchAgents/com.jayco.jmotion.sync.plist) at 05:00,
# or by hand:  zsh scripts/jmotion-daily-sync.sh
# Log: ~/Library/Logs/jmotion-sync/jmotion-sync.log (1 MB, 5 old copies kept).
# The token and the service key are never printed or logged.

set -u
setopt pipefail
umask 077
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin

PROJECT=/Users/jaycoai/Projects/tryout-timer
PHP=/opt/homebrew/bin/php
SYNC=$PROJECT/scripts/jmotion-sync.php
DATASETS=(products despatch employees)

LOG_DIR=$HOME/Library/Logs/jmotion-sync
LOG=$LOG_DIR/jmotion-sync.log
LAUNCHD_LOG=$LOG_DIR/launchd.log
MAX_BYTES=1048576   # rotate at 1 MB
KEEP=5              # jmotion-sync.log.1 .. .5

mkdir -p "$LOG_DIR"

size_of() { [[ -f $1 ]] && stat -f %z "$1" || echo 0 }

# ---- rotate before writing anything -------------------------------------------
if (( $(size_of "$LOG") > MAX_BYTES )); then
  rm -f "$LOG.$KEEP"
  for (( i = KEEP - 1; i >= 1; i-- )); do
    [[ -f $LOG.$i ]] && mv -f "$LOG.$i" "$LOG.$(( i + 1 ))"
  done
  mv -f "$LOG" "$LOG.1"
fi
# launchd only writes here if this script dies before the redirect below
(( $(size_of "$LAUNCHD_LOG") > 262144 )) && : > "$LAUNCHD_LOG"

exec >>"$LOG" 2>&1

say() { print -r -- "$(date '+%Y-%m-%d %H:%M:%S') $*" }
scrub() { sed -E 's/jdk_[A-Za-z0-9_.-]+/[hidden]/g' }

# ---- one run at a time --------------------------------------------------------
LOCK=$LOG_DIR/.lock
if ! mkdir "$LOCK" 2>/dev/null; then
  if [[ -f $LOCK/pid ]] && kill -0 "$(<"$LOCK/pid")" 2>/dev/null; then
    say "Another sync is already running (pid $(<"$LOCK/pid")). Not starting."
    exit 0
  fi
  say "Clearing a stale lock."
  rm -rf "$LOCK"; mkdir "$LOCK" || { say "Can't take the lock."; exit 1 }
fi
print $$ > "$LOCK/pid"
TMP=$(mktemp "$LOG_DIR/.run.XXXXXX")
trap 'rm -rf "$LOCK" "$TMP"' EXIT

say "===== J-Motion daily sync starting"

# ---- after a wake the network may not be up yet: wait up to 2 minutes --------
for (( i = 0; i < 24; i++ )); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' https://data.jayco.com.au/v1/meta)
  [[ $code != 000 ]] && break
  (( i == 0 )) && say "Waiting for the network..."
  sleep 5
done

# ---- Supabase, for the fallback row only ------------------------------------
env_val() { sed -n "s/^$1=//p" "$PROJECT/.env.local" | tail -1 | tr -d "\"'\r" }
SB_URL=$(env_val NEXT_PUBLIC_SUPABASE_URL)
SB_URL=${SB_URL%/}

sb_key() { env_val SUPABASE_SERVICE_ROLE_KEY }

row_written_since() {  # dataset, iso start -> 0 if a sync_runs row exists
  local body
  body=$(printf 'apikey: %s\nAuthorization: Bearer %s\n' "$(sb_key)" "$(sb_key)" \
    | curl -s -m 30 -H @- "$SB_URL/rest/v1/sync_runs?select=id&dataset=eq.$1&started_at=gte.$2&limit=1")
  [[ $body == \[\{* ]]
}

write_failed_row() {  # dataset, iso start, message
  local json
  json=$(DS=$1 ST=$2 MSG=$3 "$PHP" -r 'echo json_encode(["dataset"=>getenv("DS"),"started_at"=>getenv("ST"),"finished_at"=>gmdate("c"),"status"=>"failed","message"=>getenv("MSG")]);')
  printf 'apikey: %s\nAuthorization: Bearer %s\nContent-Type: application/json\nPrefer: return=minimal\n' "$(sb_key)" "$(sb_key)" \
    | curl -s -m 30 -H @- -o /dev/null -w '%{http_code}' -X POST "$SB_URL/rest/v1/sync_runs" --data "$json"
}

# ---- the three datasets -------------------------------------------------------
failed=()
for ds in $DATASETS; do
  start=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
  say "--- $ds"
  "$PHP" -d zend.exception_ignore_args=1 -d display_errors=stderr -d log_errors=0 "$SYNC" "$ds" 2>&1 \
    | scrub | tee "$TMP"
  rc=${pipestatus[1]}

  if (( rc != 0 )); then
    failed+=$ds
    say "$ds exited $rc"
  fi
  if [[ -n $SB_URL ]] && ! row_written_since "$ds" "$start"; then
    msg="jmotion-sync.php exited $rc without recording a result. Last output: $(tail -5 "$TMP" | tr '\n' ' ' | cut -c1-900)"
    code=$(write_failed_row "$ds" "$start" "$msg")
    say "$ds left no sync_runs row; wrote a failed row (HTTP $code)"
    (( rc == 0 )) && failed+=$ds
  fi
done

if (( ${#failed} )); then
  say "===== finished with failures: ${(j:, :)failed}"
  exit 1
fi
say "===== finished: all three ok"
exit 0
