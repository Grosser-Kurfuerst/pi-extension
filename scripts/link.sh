#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
if [ "$AGENT_DIR" = "~" ]; then
  AGENT_DIR="$HOME"
elif [[ "$AGENT_DIR" == "~/"* ]]; then
  AGENT_DIR="$HOME/${AGENT_DIR:2}"
fi

MODE="install"
if [ "$#" -gt 1 ]; then
  echo "Usage: $0 [--unlink]" >&2
  exit 1
elif [ "$#" -eq 1 ]; then
  if [ "$1" = "--unlink" ]; then
    MODE="unlink"
  else
    echo "Unknown argument: $1" >&2
    echo "Usage: $0 [--unlink]" >&2
    exit 1
  fi
fi

LINK_SOURCES=(
  "$REPO_DIR/prompts/APPEND_SYSTEM.md"
  "$REPO_DIR/extensions"
  "$REPO_DIR/agents/reviewer.md"
  "$REPO_DIR/agents/explorer.md"
)

LINK_TARGETS=(
  "$AGENT_DIR/APPEND_SYSTEM.md"
  "$AGENT_DIR/extensions/pi-kit"
  "$AGENT_DIR/agents/reviewer.md"
  "$AGENT_DIR/agents/explorer.md"
)

resolve_link_target() {
  local dst="$1"
  local raw_target="$2"
  if [[ "$raw_target" != /* ]]; then
    raw_target="$(dirname "$dst")/$raw_target"
  fi
  realpath -m -- "$raw_target"
}

link_one() {
  local src="$1"
  local dst="$2"

  if [ ! -e "$src" ]; then
    echo "Error: source does not exist: $src" >&2
    exit 1
  fi

  mkdir -p "$(dirname "$dst")"

  if [ -L "$dst" ]; then
    local existing_target
    existing_target="$(readlink "$dst")"
    if [ "$existing_target" = "$src" ]; then
      echo "Already linked: $dst -> $src"
      return 0
    fi
    echo "Error: refusing to overwrite existing symlink pointing elsewhere: $dst -> $existing_target" >&2
    exit 1
  fi

  if [ -e "$dst" ]; then
    echo "Error: refusing to overwrite existing non-symlink path: $dst" >&2
    exit 1
  fi

  ln -s "$src" "$dst"
  echo "Linked: $dst -> $src"
}

unlink_one() {
  local src="$1"
  local dst="$2"

  if [ ! -L "$dst" ]; then
    if [ -e "$dst" ]; then
      echo "Skipped non-symlink path: $dst"
    else
      echo "Not present: $dst"
    fi
    return 0
  fi

  local existing_target
  existing_target="$(readlink "$dst")"
  local normalized_target
  normalized_target="$(resolve_link_target "$dst" "$existing_target")"

  if [ "$normalized_target" = "$src" ] || [[ "$normalized_target" == "$REPO_DIR/"* ]]; then
    rm "$dst"
    echo "Unlinked: $dst"
  else
    echo "Skipped symlink pointing outside repo: $dst -> $existing_target"
  fi
}

for i in "${!LINK_SOURCES[@]}"; do
  if [ "$MODE" = "install" ]; then
    link_one "${LINK_SOURCES[$i]}" "${LINK_TARGETS[$i]}"
  else
    unlink_one "${LINK_SOURCES[$i]}" "${LINK_TARGETS[$i]}"
  fi
done
