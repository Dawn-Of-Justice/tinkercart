// Order pricing: item subtotal plus delivery, in paise.
//
// v1: one national rule (free delivery from ₹499, otherwise ₹49).
// v2: regional rules from the pricing rules service (release v42). The rules come as
//     pricing-rules.json, one entry per delivery region. Regions move to v2 in batches
//     (PRC-212), so the file does not list every region yet.
import { readFileSync } from 'node:fs';

const NATIONAL = { currency: 'INR', delivery_fee_paise: 4900, free_delivery_from_paise: 49900 };

let rulesV2 = null;
function loadRulesV2() {
  if (!rulesV2) rulesV2 = JSON.parse(readFileSync(new URL('./pricing-rules.json', import.meta.url), 'utf8'));
  return rulesV2;
}

function delivery(subtotal, rule) {
  return subtotal >= rule.free_delivery_from_paise ? 0 : rule.delivery_fee_paise;
}

function priceV1(order) {
  const fee = delivery(order.amount_paise, NATIONAL);
  return { currency: NATIONAL.currency, subtotal_paise: order.amount_paise, delivery_paise: fee, total_paise: order.amount_paise + fee };
}

function applyRegionalPricing(order, rules) {
  // Regions not migrated yet (PRC-212) keep the national rule.
  const regional = rules.regions[order.delivery?.region] || NATIONAL;
  const fee = delivery(order.amount_paise, regional);
  return { currency: regional.currency, subtotal_paise: order.amount_paise, delivery_paise: fee, total_paise: order.amount_paise + fee };
}

export function priceOrder(order, client = 'v1') {
  if (client === 'v2') return applyRegionalPricing(order, loadRulesV2());
  return priceV1(order);
}
