#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
BRIDGE_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"

AI_WEB_TMUX_SESSION="${AI_WEB_TMUX_SESSION:-ai-web}"
CODEX_BRIDGE_PORT="${CODEX_BRIDGE_PORT:-7391}"
AGY_HUB_PORT="${AGY_HUB_PORT:-4400}"
AI_WEB_WORKDIR="${AI_WEB_WORKDIR:-$(dirname -- "$BRIDGE_DIR")}"
NODE_BIN="${NODE_BIN:-$(command -v node 2>/dev/null || printf '%s/.local/bin/node' "$HOME")}"
CODEX_BIN="${CODEX_BIN:-$(command -v codex 2>/dev/null || printf '%s/.local/bin/codex' "$HOME")}"
AGY_BIN="${AGY_BIN:-$(command -v agy 2>/dev/null || printf '%s/.gemini/bin/agy' "$HOME")}"
AI_WEB_MANAGER="${AI_WEB_MANAGER:-auto}"
CODEX_BRIDGE_SERVICE="${CODEX_BRIDGE_SERVICE:-codex-bridge.service}"
AGY_HUB_SERVICE="${AGY_HUB_SERVICE:-antigravity-hub.service}"
AGY_REMOTE_CONTROL="${AGY_REMOTE_CONTROL:-0}"
AGY_REMOTE_CONTROL_NAME="${AGY_REMOTE_CONTROL_NAME:-}"

BRIDGE_URL="http://127.0.0.1:$CODEX_BRIDGE_PORT"
HUB_URL="http://127.0.0.1:$AGY_HUB_PORT"

use_systemd() {
  case "$AI_WEB_MANAGER" in
    systemd) return 0 ;;
    tmux) return 1 ;;
    auto)
      command -v systemctl >/dev/null &&
        systemctl --user cat "$CODEX_BRIDGE_SERVICE" >/dev/null 2>&1 &&
        systemctl --user cat "$AGY_HUB_SERVICE" >/dev/null 2>&1
      ;;
    *) printf 'Invalid AI_WEB_MANAGER: %s (use auto, systemd, or tmux)\n' "$AI_WEB_MANAGER" >&2; exit 2 ;;
  esac
}

manager=tmux
if use_systemd; then manager=systemd; fi

require_tmux() {
  if ! command -v tmux >/dev/null; then
    echo 'tmux is required to manage the web services.' >&2
    exit 1
  fi
}

has_session() {
  # Exact match prevents "stop" from killing a different session with the same prefix.
  tmux has-session -t "=$AI_WEB_TMUX_SESSION" 2>/dev/null
}

has_window() {
  tmux list-windows -t "=$AI_WEB_TMUX_SESSION" -F '#{window_name}' | grep -Fx "$1" >/dev/null
}

ensure_window() {
  local name=$1 index
  shift
  # Pass an argv array to tmux so paths and environment values never become shell code.
  local -a command=(env "PATH=$HOME/.local/bin:$PATH" "$@")
  if ! has_session; then
    index=$(tmux new-session -d -s "$AI_WEB_TMUX_SESSION" -n "$name" -P -F '#{window_index}' "${command[@]}")
    if [[ -n $index && $index != 0 ]]; then
      tmux move-window -s "$AI_WEB_TMUX_SESSION:$index" -t "$AI_WEB_TMUX_SESSION:0"
    fi
  elif ! has_window "$name"; then
    tmux new-window -d -t "$AI_WEB_TMUX_SESSION:" -n "$name" "${command[@]}"
  fi
}

hub_urls() {
  if [[ $manager == systemd ]]; then
    local inv_id
    inv_id=$(systemctl --user show -p InvocationID --value "$AGY_HUB_SERVICE" 2>/dev/null || true)
    if [[ -n $inv_id ]]; then
      journalctl --user -u "$AGY_HUB_SERVICE" "_SYSTEMD_INVOCATION_ID=$inv_id" --no-pager -o cat
    else
      journalctl --user -u "$AGY_HUB_SERVICE" -n 200 --no-pager -o cat
    fi
  else
    # Join soft-wrapped lines, including long query strings.
    tmux capture-pane -t "=$AI_WEB_TMUX_SESSION:=antigravity" -p -S -200 -J 2>/dev/null
  fi |
    grep -Eo "https?://[^[:space:]<>\"']+" |
    awk '!seen[$0]++' || true
}

print_urls() {
  local urls
  urls=$(hub_urls)
  printf 'Codex Bridge Web     %s\nStreamable HTTP MCP  %s/mcp\n' "$BRIDGE_URL" "$BRIDGE_URL"
  if [[ -z $urls ]]; then
    printf 'Antigravity Hub      %s\n' "$HUB_URL"
  else
    while IFS= read -r url; do
      printf 'Antigravity Hub      %s\n' "$url"
    done <<<"$urls"
  fi
}

listening() {
  if command -v ss >/dev/null; then
    [[ -n $(ss -H -ltn "sport = :$1") ]]
  else
    ( : >"/dev/tcp/127.0.0.1/$1" ) 2>/dev/null
  fi
}

print_port() {
  local state='not listening'
  if listening "$2"; then state=listening; fi
  printf '%s port %s: %s\n' "$1" "$2" "$state"
}

health() {
  curl -fsS --noproxy 127.0.0.1 --max-time 1 "$BRIDGE_URL/health" 2>/dev/null
}

print_status() {
  local response=${1:-}
  if [[ $manager == systemd ]]; then
    local service active enabled
    for service in "$CODEX_BRIDGE_SERVICE" "$AGY_HUB_SERVICE"; do
      active=$(systemctl --user is-active "$service" 2>/dev/null || true)
      enabled=$(systemctl --user is-enabled "$service" 2>/dev/null || true)
      printf '%s: active=%s, enabled=%s\n' "$service" "$active" "$enabled"
    done
  elif has_session; then
    printf 'tmux session %s is running\n' "$AI_WEB_TMUX_SESSION"
    tmux list-windows -t "=$AI_WEB_TMUX_SESSION" -F '  #{window_index}  #{window_name}'
  else
    printf 'tmux session %s is stopped\n' "$AI_WEB_TMUX_SESSION"
  fi
  print_port 'Codex Bridge' "$CODEX_BRIDGE_PORT"
  print_port 'Antigravity Hub' "$AGY_HUB_PORT"
  if [[ -z $response ]]; then
    echo 'Bridge health unavailable'
  else
    "$NODE_BIN" -e '
      const h = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const state = backend => backend?.ok ? "ok" : "unavailable";
      console.log("Bridge health: app-server %s, exec-json %s, active jobs %d",
        state(h.appServer), state(h.execJson), h.activeJobs);
    ' <<<"$response" || echo 'Could not read bridge health'
  fi
  print_urls
}

require_curl() {
  if ! command -v curl >/dev/null; then
    echo 'curl is required to check bridge health.' >&2
    exit 1
  fi
}

wait_ready() {
  local response='' deadline=$((SECONDS + 10)) hub_wait=$1
  while (( SECONDS < deadline )); do
    if response=$(health); then break; fi
    sleep 0.25
  done
  deadline=$((SECONDS + hub_wait))
  while (( SECONDS < deadline )); do
    if listening "$AGY_HUB_PORT" || [[ -n $(hub_urls) ]]; then break; fi
    sleep 0.25
  done
  print_status "$response"
}

start_stack() {
  require_tmux
  require_curl
  local -a hub_args=(--hub --hub-port="$AGY_HUB_PORT" --app_data_dir=antigravity --add-dir="$AI_WEB_WORKDIR")
  if [[ $AGY_REMOTE_CONTROL == 1 || $AGY_REMOTE_CONTROL == true ]]; then
    hub_args+=(--remote-control)
    if [[ -n $AGY_REMOTE_CONTROL_NAME ]]; then
      hub_args+=(--remote-control-name="$AGY_REMOTE_CONTROL_NAME")
    fi
  fi
  ensure_window codex-bridge "CODEX_BIN=$CODEX_BIN" "$NODE_BIN" "$BRIDGE_DIR/bin/codex-bridge-daemon.mjs" \
    --host 127.0.0.1 --port "$CODEX_BRIDGE_PORT"
  ensure_window antigravity "$AGY_BIN" "${hub_args[@]}"
  wait_ready 5
}

stop_stack() {
  require_tmux
  if has_session; then
    tmux kill-session -t "=$AI_WEB_TMUX_SESSION"
    printf 'Stopped tmux session %s\n' "$AI_WEB_TMUX_SESSION"
  else
    printf 'tmux session %s is already stopped\n' "$AI_WEB_TMUX_SESSION"
  fi
}

show_tmux_logs() {
  require_tmux
  if ! has_session; then
    printf 'tmux session %s is stopped\n' "$AI_WEB_TMUX_SESSION"
    return
  fi
  local name
  for name in codex-bridge antigravity; do
    printf '%s:\n' "$name"
    if has_window "$name"; then
      tmux capture-pane -t "=$AI_WEB_TMUX_SESSION:=$name" -p -S -80 -J
    else
      printf '  window is not running\n'
    fi
  done
}

case "${1:-}" in
  start)
    if [[ $manager == systemd ]]; then
      require_curl
      systemctl --user start "$CODEX_BRIDGE_SERVICE" "$AGY_HUB_SERVICE"
      wait_ready 10
    else
      start_stack
    fi ;;
  stop)
    if [[ $manager == systemd ]]; then
      systemctl --user stop "$AGY_HUB_SERVICE" "$CODEX_BRIDGE_SERVICE"
      printf 'Stopped %s and %s\n' "$AGY_HUB_SERVICE" "$CODEX_BRIDGE_SERVICE"
    else
      stop_stack
    fi ;;
  restart)
    if [[ $manager == systemd ]]; then
      require_curl
      systemctl --user restart "$CODEX_BRIDGE_SERVICE" "$AGY_HUB_SERVICE"
      wait_ready 10
    else
      stop_stack
      start_stack
    fi ;;
  status)  print_status "$(health || true)" ;;
  urls)    print_urls ;;
  logs)
    shift
    if [[ $manager == systemd ]]; then
      exec journalctl --user -u "$CODEX_BRIDGE_SERVICE" -u "$AGY_HUB_SERVICE" -n 80 --no-pager "$@"
    else
      show_tmux_logs
    fi ;;
  attach)
    if [[ $manager == systemd ]]; then
      echo 'Services run under systemd --user. Use scripts/dev-stack.sh logs -f to follow logs.'
    else
      require_tmux
      exec tmux attach -t "$AI_WEB_TMUX_SESSION"
    fi ;;
  *)       printf 'Usage: %s {start|status|urls|logs|attach|restart|stop}\n' "$0" >&2; exit 2 ;;
esac
