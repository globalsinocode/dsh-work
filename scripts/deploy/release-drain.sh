#!/usr/bin/env bash
# Sourced by release.sh, backup.sh and run-server.sh.
#
# Before a release stops the server, new work stays queued and running Attempts get a bounded time
# to finish. Best effort: a failure or timeout never blocks the release, it only means running
# Attempts are interrupted as before. MARKER exists exactly while this script holds the Runtime in
# `draining`; whoever finds one left behind (killed release, power loss) hands it back.

# drain_runtime SERVICE_TARGET NODE_BIN DRAIN_JS MARKER SECONDS LIVE_URL
drain_runtime() {
  local service_target=$1 node_bin=$2 drain_js=$3 marker=$4 wait_seconds=$5 live_url=$6
  ((wait_seconds > 0)) || return 0
  # Without a running server nothing is executing; `running` rows would be leftovers of a crash.
  launchctl print "${service_target}" >/dev/null 2>&1 || return 0
  # Liveness only: /health also probes DSH and containers, and a slow or degraded server may still be running tasks.
  if ! curl --silent --fail --noproxy '*' --max-time 5 --retry 2 --retry-delay 1 --retry-connrefused "${live_url}" >/dev/null; then
    echo "the service is not responding; continuing without waiting for running tasks" >&2
    return 0
  fi
  if ! "${node_bin}" "${drain_js}" begin "${marker}"; then
    echo "could not pause scheduling; continuing without waiting for running tasks" >&2
    return 0
  fi
  local held=false
  [[ ! -f "${marker}" ]] || held=true
  local deadline=$((SECONDS + wait_seconds)) running='' reported=''
  while true; do
    # The server crashed and its restart resumed scheduling (run-server.sh): pause it again.
    if [[ "${held}" == true && ! -f "${marker}" ]]; then
      "${node_bin}" "${drain_js}" begin "${marker}" || echo "could not pause scheduling again" >&2
    fi
    if ! running=$("${node_bin}" "${drain_js}" running) || [[ ! "${running}" =~ ^[0-9]+$ ]]; then
      echo "could not read running tasks; continuing without waiting" >&2
      return 0
    fi
    if ((running == 0)); then
      echo "no task is running; stopping the service"
      return 0
    fi
    if ((SECONDS >= deadline)); then
      echo "${running} task(s) still running after ${wait_seconds}s; the release will interrupt them" >&2
      return 0
    fi
    if [[ "${running}" != "${reported}" ]]; then
      echo "waiting up to ${wait_seconds}s for ${running} running task(s); new tasks stay queued"
      reported=${running}
    fi
    # Short sleeps: bash runs the EXIT trap (which resumes scheduling) only after the current child exits.
    sleep 2
  done
}

# resume_runtime NODE_BIN DRAIN_JS MARKER RETRY_SECONDS
resume_runtime() {
  local node_bin=$1 drain_js=$2 marker=$3 deadline=$((SECONDS + $4))
  while [[ -f "${marker}" ]]; do
    if "${node_bin}" "${drain_js}" resume "${marker}"; then return 0; fi
    if ((SECONDS >= deadline)); then
      echo "could not resume scheduling: new tasks stay queued until the Runtime is set back to 接收任务 in the admin console (${marker})" >&2
      return 1
    fi
    sleep 1
  done
}
