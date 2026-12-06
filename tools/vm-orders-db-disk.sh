#!/bin/bash
# One-time, on the world VM: give orders-db a 4 GiB disk of its own (an ext4 image, loop-mounted
# at /srv/orders-db, in /etc/fstab), and copy the current database onto it. After this,
# docker-compose.vm.yml runs orders-db from /srv/orders-db/pgdata. Safe to re-run.
set -euo pipefail
cd "$(dirname "$0")/.."
IMG=/srv/orders-db.img
MNT=/srv/orders-db
if ! mountpoint -q "$MNT"; then
  sudo mkdir -p "$MNT"
  [ -f "$IMG" ] || { sudo fallocate -l 4G "$IMG"; sudo mkfs.ext4 -q -L orders-db "$IMG"; }
  grep -q "^$IMG " /etc/fstab || echo "$IMG $MNT ext4 loop,defaults,nofail 0 2" | sudo tee -a /etc/fstab >/dev/null
  sudo mount "$MNT"
fi
if [ ! -f "$MNT/pgdata/PG_VERSION" ]; then
  echo "copying the database onto $MNT (orders-db and its clients stop for a minute)"
  docker compose stop checkout-api order-workers fault-agent orders-db
  SRC=$(docker volume inspect world_orders-db-data --format '{{.Mountpoint}}')
  sudo mkdir -p "$MNT/pgdata"
  sudo cp -a "$SRC/." "$MNT/pgdata/"
  sudo chown --reference="$SRC" "$MNT/pgdata"
  sudo chmod 700 "$MNT/pgdata"
fi
df -h "$MNT"
