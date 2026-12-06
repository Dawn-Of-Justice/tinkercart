// Charging with the provider's retry advice (provider client v7, "retry once on provider 503").
//
// When the provider answers 503 with Retry-After, wait that long and try the charge once more.
export async function chargeWithRetry(callGateway, job, { sleep, log, worker }) {
  let result = await callGateway(job);
  if (!result.ok && result.retryAfter > 0) {
    log.warn('payment provider unavailable, retrying after Retry-After', {
      order: job.orderId, worker, retry_after_s: result.retryAfter, error: result.error,
    });
    await sleep(Math.min(result.retryAfter, 30) * 1000); // cap: never hold a job for an hour
    result = await callGateway(job);
  }
  return result;
}
