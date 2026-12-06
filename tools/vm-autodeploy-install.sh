#!/bin/bash
# One-time, on the world VM, from the folder docker compose runs in (~/tinkercart/world):
# make it a checkout of tinkercart main, start it, and run tools/vm-autodeploy.py every 20 s
# (systemd service). From then on, a merge to main is deployed within about a minute, and a
# fault's bug that was fixed on main is put back when that fault is started.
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

# An always-on service (it waits on Redis, so a restore on Start begins at once). Replaces the
# 20 s timer of the first version.
sudo systemctl disable --now tinkercart-autodeploy.timer 2>/dev/null || true
sudo rm -f /etc/systemd/system/tinkercart-autodeploy.timer
sudo tee /etc/systemd/system/tinkercart-autodeploy.service >/dev/null <<EOF
[Unit]
Description=TinkerCart: deploy tinkercart main; put a fault's bug back on Start
After=docker.service network-online.target
Wants=docker.service

[Service]
Type=simple
User=$(id -un)
WorkingDirectory=$DIR
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/python3 -u $DIR/tools/vm-autodeploy.py
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable tinkercart-autodeploy.service
sudo systemctl restart tinkercart-autodeploy.service
systemctl is-active tinkercart-autodeploy.service
grep -q '^TINKERCART_GITHUB_TOKEN=.' .env && echo "GitHub token: set" || echo "GitHub token: NOT set (needed to put a fixed bug back on Start)"
