#!/bin/bash
# One-time, on the world VM, from the folder docker compose runs in (~/tinkercart/world):
# make it a checkout of tinkercart main, start it, and run tools/vm-autodeploy.py every 20 s
# (systemd timer). From then on, a merge to main is deployed within about a minute.
# Safe to re-run. Logs: journalctl -u tinkercart-autodeploy -f
set -euo pipefail
cd "$(dirname "$0")/.."
DIR=$(pwd)
URL=https://github.com/Dawn-Of-Justice/tinkercart.git
if [ ! -d .git ]; then
  git init -q -b main
  git remote add origin "$URL"
fi
git fetch -q origin main
git reset -q --hard origin/main   # also takes over the files a tarball deploy left untracked
git checkout -q -B main origin/main
echo "checked out $(git log -1 --format='%h %s')"
docker compose up -d --build --remove-orphans 2>&1 | tail -3
git rev-parse HEAD > .git/tinkercart-deployed
docker compose exec -T order-queue redis-cli SET deploy:commit "$(git rev-parse HEAD)" >/dev/null
docker compose exec -T order-queue redis-cli SET deploy:subject "$(git log -1 --format=%s)" >/dev/null

sudo tee /etc/systemd/system/tinkercart-autodeploy.service >/dev/null <<EOF
[Unit]
Description=TinkerCart: deploy tinkercart main, revert fixes after resolved faults
After=docker.service network-online.target

[Service]
Type=oneshot
User=$(id -un)
WorkingDirectory=$DIR
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/python3 $DIR/tools/vm-autodeploy.py
TimeoutStartSec=900
EOF
sudo tee /etc/systemd/system/tinkercart-autodeploy.timer >/dev/null <<EOF
[Unit]
Description=Run tinkercart-autodeploy every 20 s

[Timer]
OnBootSec=60
OnUnitInactiveSec=20
AccuracySec=1

[Install]
WantedBy=timers.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now tinkercart-autodeploy.timer
systemctl list-timers tinkercart-autodeploy.timer --no-pager | head -3
grep -q '^TINKERCART_GITHUB_TOKEN=.' .env && echo "revert token: set" || echo "revert token: NOT set (add TINKERCART_GITHUB_TOKEN to .env to restore bugs after a fix)"
