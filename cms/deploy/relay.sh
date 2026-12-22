#!/usr/bin/env bash
# Relay between the CMS and GitHub. The CMS, which is reachable from the Internet, holds no
# GitHub credential: it hands over its commit (git bundle on stdin) through a local socket.
# This script pushes it only when it is one commit on top of `main` that touches nothing
# but the content and the media. Answers "ok", or the reason of the refusal.
set -uo pipefail
REPO=${RELAY_REPO:-/var/lib/societaslucae-relais/repo}
REMOTE=${RELAY_REMOTE:-https://github.com/Societas-Lucae/societas-lucae.github.io.git}
export GIT_TERMINAL_PROMPT=0
say() { echo "$1"; exit 0; }

exec 9>"$REPO.lock"
flock -w 60 9 || say "busy"
bundle=$(mktemp)
trap 'rm -f "$bundle"' EXIT
head -c 200000000 >"$bundle"

[ -d "$REPO" ] || git clone -q --bare "$REMOTE" "$REPO" || say "clone failed"
cd "$REPO" || say "no repository"
git fetch -q "$REMOTE" +refs/heads/main:refs/heads/main || say "fetch from GitHub failed"
git fetch -q "$bundle" +refs/cms/publish:refs/cms/publish || say "unreadable commit"

main=$(git rev-parse refs/heads/main)
new=$(git rev-parse refs/cms/publish)
[ "$(git rev-list --parents -n1 "$new")" = "$new $main" ] || say "rejected: not based on the current version"
git diff --name-only -z "$main" "$new" | while IFS= read -r -d '' file; do
  case "$file" in
    src/content/*.md | src/content/*.json | src/assets/uploads/* | public/files/*.pdf) ;;
    *) exit 1 ;;
  esac
done || say "refused: this commit touches something else than the content"
# Ordinary files only: no symbolic link, no submodule, no executable.
git diff --raw "$main" "$new" | awk '$2 != "100644" && $2 != "000000" { bad = 1 } END { exit bad }' ||
  say "refused: unexpected type of file"

git push -q "$REMOTE" "$new:refs/heads/main" || say "rejected: push refused by GitHub"
say "ok"
