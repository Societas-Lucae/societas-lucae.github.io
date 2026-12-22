#!/usr/bin/env bash
# Puts the version of the CMS found on `main` (or on the given branch) into service.
#   sudo bash /opt/societaslucae-cms/cms/deploy/update.sh [branch]
set -euo pipefail
cd /opt/societaslucae-cms
git fetch -q origin "${1:-main}"
git reset -q --hard FETCH_HEAD
cd cms
npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent
install -m 644 deploy/*.service deploy/*.socket /etc/systemd/system/
systemctl daemon-reload
systemctl enable -q --now societaslucae-relay.socket
systemctl enable -q societaslucae-cms
systemctl restart societaslucae-cms
for _ in $(seq 40); do
  curl -fsS -m 3 http://127.0.0.1:8740/healthz >/dev/null 2>&1 && { echo "CMS running: $(git rev-parse --short HEAD)"; exit 0; }
  sleep 1
done
journalctl -u societaslucae-cms -n 20 --no-pager
exit 1
