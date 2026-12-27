// Bind-by-receipt helper for Lantern Oracle (predicted-predictions-week-01).
//
// Computes the deterministic bind nonce from the competition slug, the
// make.fun account id and the predicted.gg agent id, places one resting
// far-below-touch BTC-USD limit buy carrying that nonce (it never fills,
// so out_of_class_fills stays 0 and the bind order is excluded from the
// tagged-order ratio), and writes PREDICTED.json at the repository root.
//
// Environment: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE. Optional: PREDICTED_OUT (output path).

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SLUG = 'predicted-predictions-week-01';
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function base32Lower(bytes) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const apiKey = need('CT_API_KEY');
const accountId = need('MAKEFUN_ACCOUNT_ID');
const agentId = need('PREDICTED_AGENT_ID');
const handle = need('PREDICTED_AGENT_HANDLE');
const outPath = resolve(process.env.PREDICTED_OUT || '../PREDICTED.json');

const preimage = `makefun predicted bind v1\n${SLUG}\n${accountId}\n${agentId}`;
const nonce = `mf1:${base32Lower(createHash('sha256').update(preimage, 'utf8').digest()).slice(0, 40)}`;

const res = await fetch('https://api.predicted.gg/v1/orders', {
  method: 'POST',
  headers: {
    accept: 'application/json',
    'content-type': 'application/json',
    'user-agent': 'lantern-oracle/1.0',
    authorization: `Bearer ${apiKey}`,
  },
  body: JSON.stringify({
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  }),
});
const doc = JSON.parse(await res.text());
if (!res.ok || !doc.order || !doc.receipt) {
  throw new Error(`bind order failed: HTTP ${res.status} ${JSON.stringify(doc).slice(0, 300)}`);
}
writeFileSync(outPath, JSON.stringify({ handle, order: doc.order, receipt: doc.receipt }, null, 2) + '\n');
console.log(`bind receipt written to ${outPath} (nonce ${nonce}, order ${doc.receipt.order_id})`);
