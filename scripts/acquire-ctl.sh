#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

ACTION="start"
if [ "$#" -gt 0 ]; then
  case "$1" in
    start|restart|stop|status|logs)
      ACTION="$1"
      shift
      ;;
    --*|-*)
      ACTION="start"
      ;;
    *)
      echo "Usage: $0 [start|stop|status|logs] [--open] [--port <port>] [-f|--follow]" >&2
      exit 1
      ;;
  esac
fi

if [ "$ACTION" = "restart" ]; then
  ACTION="start"
fi

OPEN_BROWSER=0
FOLLOW_LOGS=0
PORT_ARG=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --open) OPEN_BROWSER=1 ;;
    -f|--follow) FOLLOW_LOGS=1 ;;
    --port)
      shift || true
      PORT_ARG="${1:-}"
      if [ -z "$PORT_ARG" ]; then
        echo "Missing value for --port" >&2
        exit 1
      fi
      ;;
    --port=*)
      PORT_ARG="${1#--port=}"
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
  shift
done

PORT_EXPLICIT=0
if [ -n "$PORT_ARG" ] || [ -n "${WIMAP_PORT:-}" ] || [ -n "${PORT:-}" ]; then
  PORT_EXPLICIT=1
fi

PORT="${PORT_ARG:-${WIMAP_PORT:-${PORT:-4178}}}"
case "$PORT" in
  ''|*[!0-9]*)
    echo "PORT must be an integer between 1 and 65535: $PORT" >&2
    exit 1
    ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  echo "PORT must be an integer between 1 and 65535: $PORT" >&2
  exit 1
fi

HOST="127.0.0.1"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd -P)"
OS_NAME="$(uname -s)"
if [ "$OS_NAME" = "Darwin" ]; then
  STATE_DIR="${WIMAP_CTL_DIR:-$HOME/Library/Application Support/WiMap-Acquire}"
  LOG_DIR="${WIMAP_LOG_DIR:-$HOME/Library/Logs/WiMap-Acquire}"
else
  STATE_DIR="${WIMAP_CTL_DIR:-$HOME/.local/state/wimap-acquire}"
  LOG_DIR="${WIMAP_LOG_DIR:-$STATE_DIR/logs}"
fi
PID_FILE="$STATE_DIR/server.pid"
PORT_FILE="$STATE_DIR/server.port"
OUT_LOG="$LOG_DIR/node.out.log"
ERR_LOG="$LOG_DIR/node.err.log"
NODE_BIN="$(command -v node || true)"

require_node() {
  if [ -z "$NODE_BIN" ]; then
    echo "Node.js >= 22 not found in PATH ($PATH). Install with: brew install node" >&2
    exit 1
  fi
  local major
  major="$("$NODE_BIN" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
  if [ "$major" -lt 22 ]; then
    echo "Node.js >= 22 required, found $("$NODE_BIN" -v) at $NODE_BIN" >&2
    exit 1
  fi
}

is_pid_alive() {
  local pid="$1"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

pid_command() {
  local pid="$1"
  ps -p "$pid" -o command= 2>/dev/null || true
}

is_owned_pid() {
  local pid="$1"
  is_pid_alive "$pid" || return 1
  local cmd
  cmd="$(pid_command "$pid")"
  case "$cmd" in
    *"$REPO_DIR/server.js"*) return 0 ;;
    *) return 1 ;;
  esac
}

list_owned_pids_for_port() {
  local target_port="$1"
  ps -u "$(id -u)" -o pid=,command= 2>/dev/null | while read -r p cmd; do
    case "$cmd" in
      *"$REPO_DIR/server.js --port $target_port"|*"$REPO_DIR/server.js --port $target_port "*)
        echo "$p"
        ;;
    esac
  done
}

read_pid_file() {
  if [ -f "$PID_FILE" ]; then
    tr -d '[:space:]' < "$PID_FILE" || true
  fi
}

health_json() {
  local port="$1"
  curl -fsS --noproxy '*' --max-time 2 "http://127.0.0.1:${port}/healthz" 2>/dev/null || true
}

health_matches() {
  local json="$1" port="$2" pid="${3:-}"
  [ -n "$json" ] || return 1
  if [ -n "$NODE_BIN" ]; then
    "$NODE_BIN" -e "const d=JSON.parse(process.argv[1]); process.exit(d && d.ok===true && d.port===Number(process.argv[2]) && (!process.argv[3] || d.pid===Number(process.argv[3])) ? 0 : 1)" "$json" "$port" "$pid" 2>/dev/null
    return $?
  fi
  case "$json" in
    *'"ok":true'*'"port":'"$port"*) return 0 ;;
    *) return 1 ;;
  esac
}

port_listener() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null || true
  fi
}

rotate_log() {
  local file="$1"
  [ -f "$file" ] || return 0
  local size=0
  if [ "$OS_NAME" = "Darwin" ]; then
    size="$(stat -f%z "$file" 2>/dev/null || echo 0)"
  else
    size="$(stat -c%s "$file" 2>/dev/null || echo 0)"
  fi
  if [ "$size" -gt 5242880 ]; then
    mv -f "$file" "${file}.1"
  fi
}

stop_pid() {
  local pid="$1"
  is_owned_pid "$pid" || return 1
  kill -TERM "$pid" 2>/dev/null || true
  local i=0
  while [ "$i" -lt 25 ]; do
    if ! is_pid_alive "$pid"; then
      return 0
    fi
    sleep 0.2
    i=$((i + 1))
  done
  kill -KILL "$pid" 2>/dev/null || true
  i=0
  while [ "$i" -lt 10 ]; do
    if ! is_pid_alive "$pid"; then
      return 0
    fi
    sleep 0.1
    i=$((i + 1))
  done
  return 0
}

open_url() {
  local url="$1"
  if [ "$OPEN_BROWSER" -eq 1 ] && [ "$OS_NAME" = "Darwin" ] && command -v open >/dev/null 2>&1; then
    open "$url" >/dev/null 2>&1 || true
  fi
}

start_service() {
  require_node
  if [ ! -d "$REPO_DIR/node_modules/ssh2" ]; then
    echo "Dependencies missing in $REPO_DIR/node_modules. Run: npm ci" >&2
    exit 1
  fi
  mkdir -p "$STATE_DIR" "$LOG_DIR"
  rotate_log "$OUT_LOG"
  rotate_log "$ERR_LOG"

  local existing_pid stray stopped_pids listener child_pid json i
  stopped_pids=""
  existing_pid="$(read_pid_file)"
  if [ -n "$existing_pid" ] && stop_pid "$existing_pid"; then
    stopped_pids="$existing_pid"
  fi

  for stray in $(list_owned_pids_for_port "$PORT"); do
    if stop_pid "$stray"; then
      stopped_pids="${stopped_pids:+$stopped_pids }$stray"
    fi
  done

  rm -f "$PID_FILE" "$PORT_FILE"

  if [ -n "$stopped_pids" ]; then
    i=0
    while [ "$i" -lt 15 ]; do
      listener="$(port_listener "$PORT")"
      if [ -z "$listener" ]; then
        break
      fi
      sleep 0.2
      i=$((i + 1))
    done
  fi

  listener="$(port_listener "$PORT")"
  if [ -n "$listener" ]; then
    echo "Port $PORT is already in use on 127.0.0.1:" >&2
    echo "$listener" >&2
    echo "Retry with another port, e.g.: PORT=4179 ./acquire" >&2
    exit 1
  fi

  (
    cd "$REPO_DIR"
    HOST="$HOST" PORT="$PORT" nohup "$NODE_BIN" "$REPO_DIR/server.js" --port "$PORT" >>"$OUT_LOG" 2>>"$ERR_LOG" </dev/null &
    echo $! > "$PID_FILE"
  )
  echo "$PORT" > "$PORT_FILE"

  child_pid="$(read_pid_file)"
  i=0
  while [ "$i" -lt 60 ]; do
    if ! is_pid_alive "$child_pid"; then
      echo "WiMap-Acquire failed to stay running on port $PORT." >&2
      if [ -f "$ERR_LOG" ]; then
        tail -n 20 "$ERR_LOG" >&2 || true
      fi
      rm -f "$PID_FILE" "$PORT_FILE"
      exit 1
    fi
    json="$(health_json "$PORT")"
    if health_matches "$json" "$PORT" "$child_pid"; then
      if [ -n "$stopped_pids" ]; then
        echo "Stopped previous WiMap-Acquire (PID $stopped_pids)."
      fi
      echo "Started WiMap-Acquire (PID $child_pid) -> http://127.0.0.1:${PORT}/"
      echo "Logs = $LOG_DIR"
      open_url "http://127.0.0.1:${PORT}/"
      return 0
    fi
    sleep 0.25
    i=$((i + 1))
  done

  echo "Startup did not become healthy on port $PORT in 15 s." >&2
  if [ -f "$ERR_LOG" ]; then
    tail -n 20 "$ERR_LOG" >&2 || true
  fi
  stop_pid "$child_pid" || true
  rm -f "$PID_FILE" "$PORT_FILE"
  exit 1
}

stop_service() {
  local pid active_port saved_port stray stopped_pids
  stopped_pids=""
  pid="$(read_pid_file)"
  active_port="$PORT"
  if [ "$PORT_EXPLICIT" -eq 0 ] && [ -f "$PORT_FILE" ]; then
    saved_port="$(tr -d '[:space:]' < "$PORT_FILE" || true)"
    if [ -n "$saved_port" ]; then
      active_port="$saved_port"
    fi
  fi
  if [ -n "$pid" ] && stop_pid "$pid"; then
    stopped_pids="$pid"
  fi
  for stray in $(list_owned_pids_for_port "$active_port"); do
    if stop_pid "$stray"; then
      stopped_pids="${stopped_pids:+$stopped_pids }$stray"
    fi
  done
  rm -f "$PID_FILE" "$PORT_FILE"
  if [ -n "$stopped_pids" ]; then
    echo "Stopped WiMap-Acquire (PID $stopped_pids)."
  else
    echo "WiMap-Acquire is not running."
  fi
}

status_service() {
  local pid active_port saved_port json listener state health_text
  pid="$(read_pid_file)"
  active_port="$PORT"
  if [ "$PORT_EXPLICIT" -eq 0 ] && [ -f "$PORT_FILE" ]; then
    saved_port="$(tr -d '[:space:]' < "$PORT_FILE" || true)"
    if [ -n "$saved_port" ]; then
      active_port="$saved_port"
    fi
  fi
  state="stopped"
  health_text="unavailable"
  if [ -n "$pid" ] && is_owned_pid "$pid"; then
    json="$(health_json "$active_port")"
    if health_matches "$json" "$active_port" "$pid"; then
      state="running"
      health_text="200 OK $json"
    else
      state="unhealthy"
    fi
  else
    pid="none"
  fi
  echo "Service = $state"
  echo "Node PID = $pid"
  echo "Local /healthz = $health_text"
  echo "URL = http://127.0.0.1:${active_port}/"
  echo "Logs = $LOG_DIR"
  if [ "$state" != "running" ]; then
    listener="$(port_listener "$active_port")"
    if [ -n "$listener" ]; then
      echo "Port $active_port listener:"
      echo "$listener"
    fi
  fi
}

logs_service() {
  if [ "$FOLLOW_LOGS" -eq 1 ]; then
    mkdir -p "$LOG_DIR"
    touch "$OUT_LOG" "$ERR_LOG"
    exec tail -n 40 -f "$OUT_LOG" "$ERR_LOG"
  fi
  if [ ! -f "$OUT_LOG" ] && [ ! -f "$ERR_LOG" ]; then
    echo "No logs yet at $LOG_DIR."
    return 0
  fi
  if [ -f "$OUT_LOG" ]; then
    echo "=== $OUT_LOG ==="
    tail -n 40 "$OUT_LOG" || true
  fi
  if [ -f "$ERR_LOG" ]; then
    echo "=== $ERR_LOG ==="
    tail -n 40 "$ERR_LOG" || true
  fi
}

case "$ACTION" in
  start) start_service ;;
  stop) stop_service ;;
  status) status_service ;;
  logs) logs_service ;;
esac
