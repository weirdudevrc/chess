#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="${CHESS_DIR:-$HOME/Desktop/chess}"
PORT="${PORT:-3000}"
BRANCH="${GIT_BRANCH:-main}"
ENABLE_FUNNEL="${ENABLE_FUNNEL:-1}"

SERVER_PID=""
FUNNEL_PID=""
CLEANED=0

cleanup() {
  if [ "$CLEANED" -eq 1 ]; then
    return
  fi
  CLEANED=1

  echo ""
  echo "Stopping chess server and Tailscale Funnel..."

  if [ -n "$FUNNEL_PID" ] && kill -0 "$FUNNEL_PID" 2>/dev/null; then
    kill -TERM "$FUNNEL_PID" 2>/dev/null || true
    wait "$FUNNEL_PID" 2>/dev/null || true
  fi

  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi

  if command -v tailscale >/dev/null 2>&1; then
    tailscale funnel off 2>/dev/null || true
  fi
}

trap cleanup EXIT INT TERM HUP

cd "$REPO_DIR"

if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  BEFORE_DEPS_HASH="$(sha256sum package.json package-lock.json 2>/dev/null || true)"
  git fetch origin "$BRANCH"
  git checkout "$BRANCH"
  git reset --hard "origin/${BRANCH}"
  AFTER_DEPS_HASH="$(sha256sum package.json package-lock.json 2>/dev/null || true)"

  if [ "$BEFORE_DEPS_HASH" != "$AFTER_DEPS_HASH" ] || [ ! -d node_modules ]; then
    echo "Installing dependencies..."
    npm ci || npm install
  fi
fi

if command -v fuser >/dev/null 2>&1; then
  fuser -k "${PORT}/tcp" >/dev/null 2>&1 || true
elif command -v pkill >/dev/null 2>&1; then
  pkill -f "node.*server.js" >/dev/null 2>&1 || true
fi

export PORT
echo "Starting chess server on http://127.0.0.1:${PORT} ..."
npm start &
SERVER_PID=$!

for _ in $(seq 1 30); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "Chess server exited early." >&2
    exit 1
  fi
  if (echo >/dev/tcp/127.0.0.1/"${PORT}") 2>/dev/null; then
    break
  fi
  sleep 0.2
done

if [ "$ENABLE_FUNNEL" = "1" ]; then
  if command -v tailscale >/dev/null 2>&1; then
    echo "Starting Tailscale Funnel -> http://127.0.0.1:${PORT} ..."
    if ! tailscale funnel --yes "http://127.0.0.1:${PORT}" & then
      echo "Warning: failed to launch Tailscale Funnel." >&2
    else
      FUNNEL_PID=$!
    fi
  else
    echo "Warning: tailscale CLI not found; running local server only." >&2
  fi
fi

wait "$SERVER_PID" 2>/dev/null || true
