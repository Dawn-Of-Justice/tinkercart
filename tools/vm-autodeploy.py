#!/usr/bin/env python3
"""World VM deployer: tinkercart main is what runs, and every fault run starts from its bug.

A systemd service (tools/vm-autodeploy-install.sh) in the checkout that docker compose runs from.
It waits on the Redis list demo:restore for up to 20 s, then:

- Restore (when admin.js pushed a fault name on Start because tools' repro check found its bug
  fixed in the deployed code): find the commit that fixed it, by running control/src/repro.mjs on
  each shop commit since the last commit known to have the bug (bug:baseline:<fault>, else the
  tag fault-baseline). Revert just that commit (or, if the revert does not apply, put the files
  it changed back as they were before it), check the bug is back, rebuild and restart only the
  shop services it touches, then push the revert to main. Typically 15-30 s after Start.
- Deploy (every 20 s): if origin/main moved, reset to it, docker compose up -d --build, and record
  a deploy per shop service whose code changed (POST /deploys) and deploy:commit for the agent.

Pushing needs TINKERCART_GITHUB_TOKEN in .env (fine-grained, this repository, Contents: read
and write). Standard library only. Never prints the token.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = "Dawn-Of-Justice/tinkercart"
STATE = os.path.join(ROOT, ".git", "tinkercart-deployed")
REDIS_CONTAINER = "world-order-queue-1"
CONTROL_IMAGE = "tinkercart-control:latest"
BOT = ["-c", "user.name=tinkercart-bot", "-c", "user.email=tinkercart-bot@users.noreply.github.com"]

SERVICE_FILES = {
    "checkout-api": ["shop/src/checkout-api.js", "shop/src/pricing-rules.js", "shop/src/pricing-rules.json",
                     "shop/src/exports.js", "shop/src/release-config.js"],
    "order-workers": ["shop/src/order-workers.js", "shop/src/payment-retry.js"],
    "payments-gateway": ["shop/src/payments-gateway.js"],
}
SHARED = ["shop/src/common.js", "shop/package.json", "shop/package-lock.json", "shop/Dockerfile"]
# If no single fixing commit is found: the files that hold each bug.
BUG_FILES = {
    "bad-deploy": ["shop/src/pricing-rules.js"],
    "db-pool-exhausted": ["shop/src/exports.js"],
    "workers-stall": ["shop/src/payment-retry.js"],
}


def log(msg):
    print(msg, flush=True)


def run(args, check=True, secret=None, timeout=600):
    p = subprocess.run(args, cwd=ROOT, capture_output=True, text=True, timeout=timeout)
    if check and p.returncode != 0:
        err = (p.stderr or p.stdout).strip()
        if secret:
            err = err.replace(secret, "***")
        raise RuntimeError(f"{' '.join(a for a in args[:3])}: {err[-400:]}")
    return p.stdout.strip()


def git(*args, **kw):
    return run(["git", *args], **kw)


def redis(*args, timeout=60):
    return run(["docker", "exec", REDIS_CONTAINER, "redis-cli", *args], timeout=timeout)


def env():
    out = {}
    with open(os.path.join(ROOT, ".env")) as f:
        for line in f:
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.rstrip("\n").split("=", 1)
                out[k.strip()] = v.strip()
    return out


def services_changed(files):
    if any(f in SHARED for f in files):
        return list(SERVICE_FILES)
    return [s for s, paths in SERVICE_FILES.items() if any(f in paths for f in files)]


def record_deploy(world_token, service, author, summary, commit):
    try:
        req = urllib.request.Request(
            "http://127.0.0.1:8081/deploys", method="POST",
            data=json.dumps({"service": service, "author": author, "summary": summary, "commit": commit}).encode(),
            headers={"Content-Type": "application/json", "X-World-Token": world_token})
        with urllib.request.urlopen(req, timeout=10) as r:
            log(f"recorded {json.load(r)['id']}: {summary}")
    except Exception as e:
        log(f"could not record the {service} deploy: {e}")


def compose_up(*args):
    """docker compose up, retried: the fault-agent may be restarting the same container."""
    for attempt in range(4):
        try:
            return run(["docker", "compose", "up", "-d", *args])
        except RuntimeError as e:
            if attempt == 3:
                raise
            log(f"compose up failed, retrying: {str(e)[-160:]}")
            time.sleep(3)


def push(token):
    """Push local main; on a race with a merge, rebase onto it once. True when origin has it."""
    url = f"https://x-access-token:{token}@github.com/{REPO}.git"
    for attempt in range(2):
        p = subprocess.run(["git", "push", "-q", url, "HEAD:main"], cwd=ROOT, capture_output=True, text=True)
        if p.returncode == 0:
            git("fetch", "-q", "origin", "main")
            return True
        log(f"push rejected ({(p.stderr or '').replace(token, '***').strip()[-160:]})")
        if attempt == 0:
            git("fetch", "-q", "origin", "main")
            git(*BOT, "rebase", "-q", "origin/main", check=False)
    return False


# ---- the repro check ----
def bug_present(fault, src_dir):
    """True / False / None, from control/src/repro.mjs in the control image."""
    p = subprocess.run(["docker", "run", "--rm", "--network", "none", "-v", f"{src_dir}:/shop-src:ro",
                        CONTROL_IMAGE, "node", "src/repro.mjs", fault, "/shop-src"],
                       capture_output=True, text=True, timeout=60)
    return {0: True, 1: False}.get(p.returncode)


def bug_present_at(fault, commit):
    tmp = tempfile.mkdtemp(prefix="tc-repro-")
    try:
        archive = subprocess.run(["git", "archive", commit, "shop/src"], cwd=ROOT, capture_output=True, timeout=60)
        if archive.returncode != 0:
            return None
        subprocess.run(["tar", "-x", "-C", tmp], input=archive.stdout, check=True)
        return bug_present(fault, os.path.join(tmp, "shop", "src"))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def find_fix(fault, head):
    """The newest commit that removed the bug (main is fixed, its parent had the bug), and the
    last commit known to have it. Walks back from main over shop/ commits, one check each."""
    base = redis("GET", f"bug:baseline:{fault}")
    if not base or subprocess.run(["git", "merge-base", "--is-ancestor", base, head], cwd=ROOT).returncode != 0:
        base = git("rev-parse", "-q", "--verify", "fault-baseline^{commit}", check=False)
    since = f"{base}..{head}" if base else head
    for c in git("rev-list", "--no-merges", "-n", "40", since, "--", "shop/").split():  # newest first
        if bug_present_at(fault, f"{c}^") is True:
            return c, base
    return None, base


# ---- restore a fault's bug on Start ----
def restore(fault, token, world_token):
    t0 = time.time()
    key = f"fault:restoring:{fault}"
    if not token:
        redis("HSET", key, "status", "needs-token")
        log(f"{fault}: cannot restore the bug: TINKERCART_GITHUB_TOKEN is not set in .env")
        return
    git("fetch", "-q", "origin", "main")
    head = git("rev-parse", "origin/main")
    git("checkout", "-q", "-B", "main", head)
    git("reset", "-q", "--hard", head)
    if bug_present(fault, os.path.join(ROOT, "shop", "src")):
        log(f"{fault}: the bug is already in main")
    else:
        fixer, base = find_fix(fault, head)
        subjects = []
        if fixer:
            subject = git("log", "-1", "--format=%s", fixer)
            subjects.append(subject)
            ok = subprocess.run(["git", *BOT, "revert", "--no-edit", fixer], cwd=ROOT, capture_output=True).returncode == 0
            if not ok:
                git("revert", "--abort", check=False)
                git("reset", "-q", "--hard", head)
                files = git("diff", "--name-only", f"{fixer}^", fixer, "--", "shop/").split()
                git("checkout", f"{fixer}^", "--", *files)
                git(*BOT, "commit", "-q", "-m", f'Revert "{subject}"\n\nThis reverts commit {fixer}.')
        elif base:
            git("checkout", base, "--", *BUG_FILES[fault])
            git(*BOT, "commit", "-q", "-m", f"Restore {', '.join(BUG_FILES[fault])} as of {base[:7]}")
        if not bug_present(fault, os.path.join(ROOT, "shop", "src")):
            git("reset", "-q", "--hard", head)
            redis("HSET", key, "status", "failed")
            log(f"{fault}: could not restore the bug (fix {fixer[:7] if fixer else 'not found'})")
            return
        msg = git("log", "-1", "--format=%B")
        if "tinkercart-bot" not in msg:
            git(*BOT, "commit", "-q", "--amend", "-m",
                msg.strip() + f"\n\n(tinkercart-bot: puts the {fault} bug back for a new run of that fault.)")
        new = git("rev-parse", "HEAD")
        files = git("diff", "--name-only", head, new).split()
        services = services_changed(files)
        # The fault-agent must not take this deploy for a fix.
        redis("HSET", f"fault:run:{fault}", "commit", new)
        run(["docker", "compose", "build", "-q", "checkout-api"])   # builds the one shop image
        if services:
            compose_up("--no-deps", *services)
        with open(STATE, "w") as f:
            f.write(new)
        subject = git("log", "-1", "--format=%s", new)
        redis("SET", "deploy:subject", subject)
        redis("SET", "deploy:shop-commit", new)
        redis("SET", "deploy:commit", new)
        log(f"{fault}: bug restored and deployed as {new[:7]} in {time.time() - t0:.0f}s ({' '.join(services)})")
        for s in services:
            record_deploy(world_token, s, "tinkercart-bot", subject, new)
        if not push(token):
            log(f"{fault}: the restore is deployed but not on GitHub yet; retrying on the next round")
    redis("SET", f"bug:baseline:{fault}", git("rev-parse", "HEAD"))
    redis("DEL", key)


# ---- deploy main ----
def deploy(token, world_token):
    git("fetch", "-q", "origin", "main")
    # A restore that could not be pushed yet: push it first, never deploy over it.
    if git("rev-list", "--count", "origin/main..HEAD") != "0":
        if not (token and push(token)):
            return
    new = git("rev-parse", "origin/main")
    old = open(STATE).read().strip() if os.path.exists(STATE) else ""
    if new != old:
        known = bool(old) and subprocess.run(["git", "cat-file", "-e", f"{old}^{{commit}}"],
                                             cwd=ROOT, capture_output=True).returncode == 0
        files = git("diff", "--name-only", old, new).split() if known else []
        git("checkout", "-q", "-B", "main", new)
        git("reset", "-q", "--hard", new)
        log(f"deploying {new[:7]} ({len(files)} files changed)")
        out = compose_up("--build", "--remove-orphans")
        log("\n".join(out.splitlines()[-3:]))
        # Their config is mounted, not built in: a changed file needs a restart to be read.
        for svc in ("grafana", "prometheus"):
            if any(f.startswith(f"{svc}/") for f in files):
                run(["docker", "compose", "restart", svc])
                log(f"restarted {svc} (its config changed)")
        rng = f"{old}..{new}" if known else new
        shop = git("log", "-1", "--format=%H%x09%an%x09%s", rng, "--", "shop/") if known else ""
        newest = git("log", "-1", "--format=%H%x09%an%x09%s", new)
        sha, author, subject = (shop or newest).split("\t", 2)
        with open(STATE, "w") as f:
            f.write(new)
        redis("SET", "deploy:subject", subject)
        if not known or any(f.startswith("shop/") for f in files):
            redis("SET", "deploy:shop-commit", new)
        for service in services_changed(files):
            record_deploy(world_token, service, author, subject, sha)
        if not known or "tools/vm-autodeploy.py" in files:
            redis("SET", "deploy:commit", new)
            log("this deployer changed: restarting it")
            sys.exit(0)  # systemd starts the new version
    if redis("GET", "deploy:commit") != new:
        redis("SET", "deploy:commit", new)


def settle_restores():
    """Clear the panel's "restoring" note once the running code has the bug again."""
    for fault in BUG_FILES:
        if redis("EXISTS", f"fault:restoring:{fault}") == "1" and                 redis("HGET", f"fault:restoring:{fault}", "status") == "restoring" and                 bug_present(fault, os.path.join(ROOT, "shop", "src")):
            redis("SET", f"bug:baseline:{fault}", git("rev-parse", "HEAD"))
            redis("DEL", f"fault:restoring:{fault}")


def main():
    log("autodeploy started")
    while True:
        try:
            e = env()
            token, world_token = e.get("TINKERCART_GITHUB_TOKEN", ""), e.get("WORLD_TOKEN", "")
            got = redis("BLPOP", "demo:restore", "20", timeout=40).split("\n")
            if len(got) == 2 and got[1]:
                fault = got[1].strip()
                try:
                    restore(fault, token, world_token)
                except Exception:
                    log(f"{fault}: restore: " + traceback.format_exc(limit=2).replace("\n", " | ")[-600:])
            deploy(token, world_token)
            settle_restores()
        except Exception:
            log("autodeploy: " + traceback.format_exc(limit=2).replace("\n", " | ")[-600:])
            time.sleep(10)


if __name__ == "__main__":
    sys.exit(main())
