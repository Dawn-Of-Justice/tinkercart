// Release settings that switch code paths at runtime, without a restart.
//
// A release writes its settings to the Redis hash `config:<service>` (for checkout-api:
// `release` and `pricing_rules_client`); a rollback writes the previous ones back. Each process
// re-reads the hash every 5 s and logs when it changes, so the log shows when a release took
// effect.
const POLL_MS = 5000;

export function watchReleaseConfig(redis, service, log, defaults) {
  let current = { ...defaults };
  let firstRead = true;
  async function poll() {
    try {
      const fromRedis = await redis.hgetall(`config:${service}`);
      const next = { ...defaults, ...fromRedis };
      const changed = Object.keys(next).filter((k) => next[k] !== current[k]);
      if (changed.length || firstRead) {
        log.info(firstRead ? 'release config loaded' : 'release config changed', next);
      }
      current = next;
      firstRead = false;
    } catch (e) {
      // Keep the last settings if Redis blips.
    }
  }
  poll();
  setInterval(poll, POLL_MS).unref();
  return { get: (key) => current[key] };
}
