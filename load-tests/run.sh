#!/usr/bin/env bash
# Single entry point for the load-test stack and k6 runs.
#
#   ./run.sh up                 build + start backend, Postgres, Prometheus, Grafana
#   ./run.sh seed               wipe the load-test DB and insert the seed dataset
#   ./run.sh <test> [k6 args]   run tests/<test>.js (smoke, load, stress, spike, soak, …)
#   ./run.sh stats              live CPU / memory of backend + Postgres
#   ./run.sh logs               follow backend logs
#   ./run.sh psql               open psql on the load-test DB
#   ./run.sh down               stop the stack (data kept)
#   ./run.sh clean              stop the stack and delete all its data (DB, Prometheus, Grafana)
#
# Every test run gets a unique testid (e.g. load-20261022-213000). It is attached
# to every metric so Grafana can show one run or compare several.
set -euo pipefail
cd "$(dirname "$0")"

# ── CPU layout ───────────────────────────────────────────────────────────────
# One core for the backend, one for Postgres, the rest for k6 and the monitoring.
# These values fit a 6-core / 12-thread CPU where thread N and N+6 share a core, so
# 10 and 11 (the twins of 4 and 5) stay unused. On another machine, look at the CPU and
# CORE columns of `lscpu -e`, change the defaults, and run ./run.sh up again.
export LT_BACKEND_CPU="${LT_BACKEND_CPU:-4}"
export LT_POSTGRES_CPU="${LT_POSTGRES_CPU:-5}"
export LT_LOADGEN_CPUS="${LT_LOADGEN_CPUS:-0-3,6-9}"

COMPOSE=(docker compose -f docker-compose.loadtest.yml)

# k6 waits for every open dashboard tab before it exits, and only then writes the JSON
# summary (Ctrl+C while it waits loses it). So the tab talks to a proxy on :5665 instead of k6.
# k6 writes the HTML report when the test is over: that is the signal to close the proxy,
# which drops the tab and lets k6 finish.
K6_PORT=5666

stop_proxy() {
  # `|| true`: they have usually ended already, and a failing kill would replace k6's exit code.
  kill "$watcher_pid" 2>/dev/null || true
  # Negative pid = the whole process group: socat forks one child per connection.
  kill -- "-$proxy_pid" 2>/dev/null || true
}

start_proxy() {
  local report="$1"
  setsid socat TCP-LISTEN:5665,bind=127.0.0.1,fork,reuseaddr "TCP:127.0.0.1:$K6_PORT" 2>/dev/null &
  proxy_pid=$!
  (
    until [[ -s "$report" ]]; do sleep 1; done
    sleep 2 # let k6 finish writing the report
    kill -- "-$proxy_pid" 2>/dev/null
  ) &
  watcher_pid=$!
  trap stop_proxy EXIT
}

usage() { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; }

case "${1:-}" in
  up)
    "${COMPOSE[@]}" up -d --build
    echo
    echo "Backend    http://localhost:4001/api/health"
    echo "Grafana    http://localhost:3001"
    echo "Prometheus http://localhost:9090"
    ;;
  down)  "${COMPOSE[@]}" down ;;
  clean) "${COMPOSE[@]}" down -v ;;
  seed)  docker exec lt-postgres psql -U chatapp -d chatapp_loadtest -q -f /seed/seed.sql ;;
  psql)  docker exec -it lt-postgres psql -U chatapp -d chatapp_loadtest ;;
  logs)  docker logs -f --tail 50 lt-backend ;;
  stats) docker stats lt-backend lt-postgres ;;
  "" | -h | --help) usage ;;
  *)
    test="$1"
    shift
    script="tests/${test}.js"
    if [[ ! -f "$script" ]]; then
      echo "No such test: $script" >&2
      exit 1
    fi

    testid="${test}-$(date +%Y%m%d-%H%M%S)"
    mkdir -p results
    if command -v socat >/dev/null; then
      start_proxy "results/${testid}.html"
      live="http://localhost:5665"
    else
      K6_PORT=-1 # no live page; the HTML report is still saved
      live="off (install socat to get it)"
    fi
    echo "testid: $testid   live dashboard: $live   Grafana: http://localhost:3001"

    # Web dashboard: live charts at :5665 during the run, HTML report saved at the end.
    # Summary export: the end-of-test numbers as JSON, for comparing runs later.
    # Prometheus remote write: latency as native histograms → correct per-window percentiles.
    # taskset keeps k6 off the two cores under test.
    status=0
    K6_WEB_DASHBOARD=true \
    K6_WEB_DASHBOARD_PORT="$K6_PORT" \
    K6_WEB_DASHBOARD_EXPORT="results/${testid}.html" \
    K6_PROMETHEUS_RW_SERVER_URL="${K6_PROMETHEUS_RW_SERVER_URL:-http://localhost:9090/api/v1/write}" \
    K6_FEATURES=native-histograms \
    K6_PROMETHEUS_RW_STALE_MARKERS=true \
      taskset -c "$LT_LOADGEN_CPUS" k6 run \
        --tag testid="$testid" \
        -e TESTID="$testid" \
        --summary-export "results/${testid}.json" \
        -o experimental-prometheus-rw \
        "$script" "$@" || status=$?

    [[ -s "results/${testid}.json" ]] || echo "WARNING: results/${testid}.json was not saved" >&2
    exit "$status" # 99 = a threshold failed
    ;;
esac
