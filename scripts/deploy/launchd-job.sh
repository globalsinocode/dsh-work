#!/usr/bin/env bash
# Sourced by backup.sh, release.sh and restore.sh.
#
# stop_launchd_job SERVICE_TARGET
#   Boots the launchd job out and waits until it has left the domain. `launchctl bootout` returns
#   before the process has exited (see install-launchd.sh), so a caller that goes straight on to
#   pg_dump, tar or dropdb would race the server's own shutdown writes. Returns non-zero when the
#   job is still loaded after DSH_WORK_LAUNCHD_UNLOAD_WAIT_SECONDS (default 30). Keep that above
#   ExitTimeOut in the launchd template (25): with less, a slow shutdown aborts the release and
#   leaves the service stopped.
stop_launchd_job() {
  local service_target=$1
  local wait_seconds=${DSH_WORK_LAUNCHD_UNLOAD_WAIT_SECONDS:-30}
  if [[ ! "${wait_seconds}" =~ ^[0-9]{1,4}$ ]]; then
    echo "DSH_WORK_LAUNCHD_UNLOAD_WAIT_SECONDS must be a whole number of at most 4 digits: ${wait_seconds}" >&2
    return 1
  fi
  wait_seconds=$((10#${wait_seconds}))
  launchctl print "${service_target}" >/dev/null 2>&1 || return 0
  local bootout_status=0
  launchctl bootout "${service_target}" || bootout_status=$?
  local deadline=$((SECONDS + wait_seconds))
  while launchctl print "${service_target}" >/dev/null 2>&1; do
    if ((SECONDS >= deadline)); then
      echo "launchd job ${service_target} is still loaded ${wait_seconds}s after bootout (bootout exit status ${bootout_status})" >&2
      return 1
    fi
    sleep 1
  done
}
