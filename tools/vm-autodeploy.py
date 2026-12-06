#!/usr/bin/env python3
"""World VM deployer: tinkercart main is what runs.

Run every 20 s by the systemd timer from tools/vm-autodeploy-install.sh, in the checkout that
docker compose runs from. Each run:

1. Reverts fixes queued by the fault-agent (Redis list demo:reverts). When a fix PR ends a fault,
   its commits under shop/ are reverted on main, so the next run of that fault breaks again.
   Needs TINKERCART_GITHUB_TOKEN in .env (fine-grained, Contents: read and write, this
   repository only); without it the request waits in demo:reverts-blocked and the panel says so.
2. Deploys main if it moved: git reset to origin/main, docker compose up -d --build, one deploy
   record per shop service whose code changed (POST /deploys on the admin API), and Redis
   deploy:commit / deploy:subject for the fault-agent.

Standard library only. Never prints the token.
"""
import json
import os
import subprocess
import sys
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = "Dawn-Of-Justice/tinkercart"
STATE = os.path.join(ROOT, ".git", "tinkercart-deployed")
BOT = ["-c", "user.name=tinkercart-bot", "-c", "user.email=tinkercart-bot@users.noreply.github.com"]

# Which shop service a changed file belongs to; shared files deploy all three.
SERVICE_FILES = {
    "checkout-api": ["shop/src/checkout-api.js", "shop/src/pricing-rules.js", "shop/src/pricing-rules.json",
                     "shop/src/exports.js", "shop/src/release-config.js"],
    "order-workers": ["shop/src/order-workers.js"],
    "payments-gateway": ["shop/src/payments-gateway.js"],
}
SHARED = ["shop/src/common.js", "shop/package.json", "shop/package-lock.json", "shop/Dockerfile"]


def log(msg):
    print(msg, flush=True)


def run(args, check=True, secret=None):
    p = subprocess.run(args, cwd=ROOT, capture_output=True, text=True)
    if check and p.returncode != 0:
        err = (p.stderr or p.stdout).strip()
        if secret:
            err = err.replace(secret, "***")
        raise RuntimeError(f"{' '.join(a if a != secret else '***' for a in args[:4])}: {err[-400:]}")
    return p.stdout.strip()


def git(*args, **kw):
    return run(["git", *args], **kw)


def redis(*args):
    return run(["docker", "compose", "exec", "-T", "order-queue", "redis-cli", *args])


def env():
    out = {}
    with open(os.path.join(ROOT, ".env")) as f:
        for line in f:
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.rstrip("\n").split("=", 1)
                out[k.strip()] = v.strip()
    return out


def record_deploy(token, service, author, summary, commit):
    req = urllib.request.Request(
        "http://127.0.0.1:8081/deploys", method="POST",
        data=json.dumps({"service": service, "author": author, "summary": summary, "commit": commit}).encode(),
        headers={"Content-Type": "application/json", "X-World-Token": token})
    with urllib.request.urlopen(req, timeout=10) as r:
        rec = json.load(r)
    log(f"recorded {rec['id']}: {summary}")


# ---- 1. revert fixes after a resolved fault ----
def revert(req, token):
    fault, start, end = req["fault"], req["from"], req["to"]
    last = f"fault:last:{fault}"
    git("fetch", "-q", "origin", "main")
    commits = git("rev-list", "--no-merges", f"{start}..{end}", "--", "shop/").split()
    if not commits:
        redis("HSET", last, "restore", "nothing-to-revert")
        log(f"{fault}: no shop/ commits between {start[:7]} and {end[:7]}")
        return
    git("checkout", "-q", "-B", "main", "origin/main")
    try:
        for c in commits:  # newest first
            git("revert", "--no-commit", c)
        subjects = [git("log", "-1", "--format=%s", c) for c in commits]
        # A plain git-style revert: it shows up in the deploy history like any other change.
        msg = ("Revert " + ", ".join(f'"{s}"' for s in subjects) + "\n\n"
               + "\n".join(f"This reverts commit {c}." for c in commits)
               + f"\n\n(tinkercart-bot: resets the code after the {fault} fault was resolved,"
               f" so the next {fault} run starts from the same code.)")
        git(*BOT, "commit", "-q", "-m", msg)
        url = f"https://x-access-token:{token}@github.com/{REPO}.git"
        run(["git", "push", "-q", url, "HEAD:main"], secret=token)
    except Exception as e:
        run(["git", "revert", "--abort"], check=False)
        git("reset", "-q", "--hard", "origin/main")
        req["attempts"] = req.get("attempts", 0) + 1
        if req["attempts"] < 3:
            redis("RPUSH", "demo:reverts", json.dumps(req))
        else:
            redis("HSET", last, "restore", "failed")
        log(f"{fault}: revert failed (attempt {req['attempts']}): {e}")
        return
    sha = git("rev-parse", "HEAD")
    redis("HSET", last, "restore", "done", "restore_commit", sha)
    log(f"{fault}: reverted {len(commits)} commit(s) as {sha[:7]}")


# ---- 2. deploy main ----
def services_changed(files):
    if any(f in SHARED for f in files):
        return list(SERVICE_FILES)
    return [s for s, paths in SERVICE_FILES.items() if any(f in paths for f in files)]


def deploy(world_token):
    git("fetch", "-q", "origin", "main")
    new = git("rev-parse", "origin/main")
    old = open(STATE).read().strip() if os.path.exists(STATE) else ""
    if new != old:
        known = bool(old) and subprocess.run(["git", "cat-file", "-e", f"{old}^{{commit}}"],
                                             cwd=ROOT, capture_output=True).returncode == 0
        files = git("diff", "--name-only", old, new).split() if known else []
        git("checkout", "-q", "-B", "main", new)
        git("reset", "-q", "--hard", new)
        log(f"deploying {new[:7]} ({len(files)} files changed)")
        out = run(["docker", "compose", "up", "-d", "--build", "--remove-orphans"])
        log("\n".join(out.splitlines()[-5:]))
        rng = f"{old}..{new}" if known else new
        shop = git("log", "-1", "--format=%H%x09%an%x09%s", rng, "--", "shop/") if known else ""
        newest = git("log", "-1", "--format=%H%x09%an%x09%s", new)
        sha, author, subject = (shop or newest).split("\t", 2)
        for service in services_changed(files):
            try:
                record_deploy(world_token, service, author, subject, sha)
            except Exception as e:
                log(f"could not record the {service} deploy: {e}")
        with open(STATE, "w") as f:
            f.write(new)
        redis("SET", "deploy:subject", subject)
    if redis("GET", "deploy:commit") != new:
        redis("SET", "deploy:commit", new)


def main():
    e = env()
    token = e.get("TINKERCART_GITHUB_TOKEN", "")
    if token:
        while redis("RPOPLPUSH", "demo:reverts-blocked", "demo:reverts"):
            pass
    while True:
        raw = redis("LPOP", "demo:reverts")
        if not raw:
            break
        req = json.loads(raw)
        if not token:
            redis("RPUSH", "demo:reverts-blocked", raw)
            redis("HSET", f"fault:last:{req['fault']}", "restore", "needs-token")
            log(f"{req['fault']}: fix not reverted: TINKERCART_GITHUB_TOKEN is not set in .env")
            break
        revert(req, token)
    deploy(e.get("WORLD_TOKEN", ""))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        log(f"autodeploy: {e}")
        sys.exit(1)
