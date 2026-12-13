#!/usr/bin/env bash
# Run in a second WSL terminal while MCP and the tunnel are running.
# Does not print env values, cookies, logs, or container inspect output.
set -euo pipefail
printf '\n=== Time ===\n'; date -Is
printf '\n=== WSL/Linux memory ===\n'; free -h
printf '\n=== Container stats (container cgroup, NOT total WSL usage) ===\n'
mapfile -t ids < <(podman --remote=false ps -q --filter label=io.ozon-mcp.backend=http-only)
if ((${#ids[@]})); then
  podman --remote=false stats --no-stream "${ids[@]}"
else
  printf 'No running Ozon containers. Start the tunnel first.\n'
fi
printf '\n=== Host helpers RSS in KiB; ps CPU is a lifetime average ===\n'
ps -C tunnel-client,conmon,slirp4netns,pasta -o pid,comm,rss,pcpu || true
printf '\n=== Image storage (not RAM) ===\n'
podman --remote=false images localhost/ozon-http --format '{{.Repository}}:{{.Tag}}  {{.Size}}'
printf '\nWindows total WSL memory: inspect VmmemWSL/vmmem in Task Manager.\n'
printf 'Do not add container stats to VmmemWSL: that would count the container twice.\n'
