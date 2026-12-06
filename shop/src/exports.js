// Support exports: the aggregates the support dashboard downloads.
//
// orders_by_region: orders and revenue per region per day for the last `days` days. It walks
// every region at once and pauses between days so it does not hammer the primary. It is
// served by checkout-api (POST /internal/exports/orders-by-region) and reads through the pool
// it is given.
export const EXPORT_REGIONS = [
  'north', 'south', 'west', 'east', 'north-east', 'central',
  'metro-delhi', 'metro-mumbai', 'metro-bengaluru', 'metro-chennai', 'metro-kolkata', 'metro-hyderabad',
];

export async function ordersByRegion(pool, log, { days = 30, throttleMs = 3000, requestedBy = 'unknown' } = {}) {
  const started = Date.now();
  log.info('export orders_by_region started', { regions: EXPORT_REGIONS.length, days, requested_by: requestedBy });
  const results = await Promise.allSettled(EXPORT_REGIONS.map(async (region) => {
    const client = await pool.connect();
    try {
      const rows = [];
      for (let d = 0; d < days; d++) {
        const { rows: [r] } = await client.query(
          `SELECT count(*)::int AS orders, coalesce(sum(amount_paise), 0)::bigint AS paise
             FROM orders
            WHERE region = $1
              AND created_at >= now() - ($2 + 1) * interval '1 day'
              AND created_at <  now() - $2 * interval '1 day' /* support export: orders_by_region */`,
          [region, d],
        );
        rows.push({ day: d, ...r });
        await client.query('SELECT pg_sleep($1) /* support export: orders_by_region (throttle) */', [throttleMs / 1000]);
      }
      return { region, rows };
    } finally {
      client.release();
    }
  }));
  const failed = results.filter((r) => r.status === 'rejected');
  for (const f of failed.slice(0, 3)) log.error('export orders_by_region region failed', { requested_by: requestedBy }, f.reason);
  log.info('export orders_by_region finished', {
    ms: Date.now() - started, regions_ok: results.length - failed.length, regions_failed: failed.length,
  });
  return results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
}
