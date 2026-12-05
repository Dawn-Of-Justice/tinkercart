# world/

Person A's half: the TinkerCart shop, its monitoring, faults and written history.
Brief: [../docs/person-a-world.md](../docs/person-a-world.md). Interfaces: [../docs/contract.md](../docs/contract.md).

## What runs

| Service | Port | What it does |
|---|---|---|
| `checkout-api` | 8080 | `POST /orders` waits up to 10 s for payment confirmation, then `504`; workers skip the abandoned job |
| `order-queue` | – | Redis list of jobs |
| `order-workers` | – (metrics 9101 inside) | take a job, charge it, confirm it |
| `orders-db` | – | Postgres |
| `payments-gateway` | – | simulated provider: ~140 ms, 1% declined, rare 503 |
| `loadgen` | – | ~5 orders/s with a daily shape; retries once after a `504` |
| `admin` | 8081 | world admin API (contract section 5) |
| `prometheus` | 9090 | scrapes every 5 s |
| `grafana` | 3000 | dashboard "TinkerCart — shop overview" (anonymous view) |

All ports are published on `127.0.0.1` only.

## Run it

```sh
cp .env.example .env   # then put random values in it
docker compose up -d --build
docker compose logs -f checkout-api
```

## Faults (milestone 1: `workers-stall`, `payments-slow`)

```sh
TOKEN=$(grep ^WORLD_TOKEN= .env | cut -d= -f2)
curl -s -H "X-World-Token: $TOKEN" localhost:8081/faults
curl -s -X POST -H "X-World-Token: $TOKEN" -H 'Content-Type: application/json' \
     -d '{"duration_s":600}' localhost:8081/faults/workers-stall/start
curl -s -X POST -H "X-World-Token: $TOKEN" localhost:8081/faults/workers-stall/stop
```

## On the cloud VM

The world runs on the Compute Engine VM `tinkercart-world` (`asia-south1-a`). From a laptop,
open a tunnel and browse to http://localhost:3000:

```sh
gcloud compute ssh tinkercart-world --zone asia-south1-a --ssh-flag="-N"   --ssh-flag="-L 3000:localhost:3000" --ssh-flag="-L 9090:localhost:9090"   --ssh-flag="-L 8080:localhost:8080" --ssh-flag="-L 8081:localhost:8081"
```

(`--ssh-flag` rather than `-- -N -L ...`, because PowerShell swallows a bare `--`.)
