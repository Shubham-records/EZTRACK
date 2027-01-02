#!/usr/bin/env bash
# Run the full backend test suite in parallel parts on a temporary Postgres.
# The server uses port 9432 and fsync=off. It holds test data only. The main Postgres does not change.
# Usage (Git Bash): backend/scripts/run_tests_fast.sh [parts]      Default: 4 parts (fastest on 4 logical CPUs).
# Logs and summary.txt: $LOCALAPPDATA/Temp/eztrack_fast_tests
# The parts get the test files by measured time (scripts/test_times.txt). A run with no failure
# writes new times to the log folder. The next run uses them. Copy that file to scripts/ to save it.
set -u
PARTS=${1:-4}
PORT=9432
cd "$(dirname "$0")/.." || exit 1
OUT=${EZTRACK_TEST_OUT:-"$(cygpath -m "$LOCALAPPDATA")/Temp/eztrack_fast_tests"}
PGBIN=$(ls -d "/c/Program Files/PostgreSQL/"*/bin | tail -1)
mkdir -p "$OUT"
rm -f "$OUT"/part_*.log "$OUT"/part_*.xml "$OUT/summary.txt"
echo "RUNNING since $(date '+%F %T')" > "$OUT/summary.txt"

[ -f "$OUT/pg/PG_VERSION" ] || "$PGBIN/initdb.exe" -D "$OUT/pg" -U ez -A trust -E UTF8 --no-sync > "$OUT/initdb.log" 2>&1
if ! "$PGBIN/pg_isready.exe" -q -h localhost -p $PORT; then
  "$PGBIN/pg_ctl.exe" -D "$OUT/pg" -l "$OUT/pg.log" -w -t 60 \
    -o "-p $PORT -c listen_addresses=localhost -c fsync=off -c synchronous_commit=off -c full_page_writes=off" \
    start > /dev/null 2>&1 < /dev/null
fi

PY=${PYTHON:-venv/Scripts/python.exe}
TIMES="$OUT/test_times.txt"
[ -f "$TIMES" ] || TIMES=scripts/test_times.txt
mapfile -t SPLIT < <("$PY" scripts/split_tests.py split "$PARTS" "$TIMES" | tr -d '\r')
[ "${#SPLIT[@]}" -eq "$PARTS" ] || { echo "FAILED: no test split" >> "$OUT/summary.txt"; exit 1; }
export ALLOWED_ORIGINS=http://localhost:3000
for ((p = 0; p < PARTS; p++)); do
  read -r -a mine <<< "${SPLIT[p]}"
  db="${EZTRACK_TEST_DB_PREFIX:-eztrack_fast}_$p"
  # A new database each time: the tests do not change an old schema.
  "$PGBIN/dropdb.exe" --if-exists --force -h localhost -p $PORT -U ez "$db" > /dev/null 2>&1
  "$PGBIN/createdb.exe" -h localhost -p $PORT -U ez "$db" || { echo "FAILED: no database $db" >> "$OUT/summary.txt"; exit 1; }
  (
    TEST_DATABASE_URL="postgresql://ez:ez@localhost:$PORT/$db" "$PY" -u -m pytest "${mine[@]}" \
      -v -p no:cacheprovider --durations=25 --junitxml="$OUT/part_$p.xml" > "$OUT/part_$p.log" 2>&1
    echo "part $p exit $?: $(tail -1 "$OUT/part_$p.log")" >> "$OUT/summary.txt"
  ) &
done
wait
if [ "$(grep -c " exit 0:" "$OUT/summary.txt")" -eq "$PARTS" ]; then
  "$PY" scripts/split_tests.py save "$OUT/test_times.txt" "$OUT"/part_*.xml
fi
"$PGBIN/pg_ctl.exe" -D "$OUT/pg" -m fast -w stop > /dev/null 2>&1
echo "DONE $(date '+%F %T')" >> "$OUT/summary.txt"
cat "$OUT/summary.txt"
