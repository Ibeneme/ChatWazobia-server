/**
 * Checks the credit ledger against an in-memory database: daily allowance, atomic spending,
 * refunds, the midnight (WAT) refill and unlimited plans.  Run: npx tsx scripts/credits.ts
 */
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

import { CreditAccountModel } from '../src/models/CreditAccount';
import { CREDIT_COSTS, DAILY_CREDITS, getCredits, spendCredits, watDay, withCredits } from '../src/services/credits';

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: unknown, detail?: unknown) {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push(name);
    console.log(`  ✗ ${name}`, detail === undefined ? '' : JSON.stringify(detail));
  }
}

async function main() {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await CreditAccountModel.init();

  console.log('Lagos day boundaries');
  // 22:59:59 UTC on 9 Dec is 23:59:59 WAT; one second later is the 10th in Lagos.
  const before = watDay(Date.UTC(2026, 11, 9, 22, 59, 59));
  const after = watDay(Date.UTC(2026, 11, 9, 23, 0, 0));
  check('23:59 WAT is still the 9th', before.day === '2026-12-09', before);
  check('00:00 WAT is the 10th', after.day === '2026-12-10', after);
  check('refill is at 23:00 UTC', before.resetsAt.toISOString() === '2026-12-09T23:00:00.000Z', before.resetsAt);

  console.log('Allowance and spending');
  const user = new mongoose.Types.ObjectId().toString();
  const start = await getCredits(user);
  check('new user starts with the free allowance', start.balance === DAILY_CREDITS.free && start.plan === 'free', start);
  await spendCredits(user, 'studio');
  check('studio costs 10', (await getCredits(user)).balance === DAILY_CREDITS.free! - CREDIT_COSTS.studio);

  const refund = await spendCredits(user, 'assistant');
  await refund();
  await refund();
  check('refund gives credits back exactly once', (await getCredits(user)).balance === DAILY_CREDITS.free! - CREDIT_COSTS.studio);

  await withCredits(user, 'translate', async () => {
    throw new Error('AI down');
  }).catch(() => undefined);
  check('failed work costs nothing', (await getCredits(user)).balance === DAILY_CREDITS.free! - CREDIT_COSTS.studio);

  console.log('Parallel spending cannot overdraw');
  const left = (await getCredits(user)).balance!;
  const results = await Promise.allSettled(Array.from({ length: 60 }, () => spendCredits(user, 'translate')));
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  const refused = results.filter((r) => r.status === 'rejected' && (r.reason as { code?: string }).code === 'CREDITS_EXHAUSTED').length;
  check(`exactly ${left} of 60 spends succeed`, ok === left, { ok, refused });
  check('balance stops at zero', (await getCredits(user)).balance === 0);

  console.log('Midnight refill');
  await CreditAccountModel.updateOne({ userId: user }, { day: '2026-01-01' });
  const refills = await Promise.all(Array.from({ length: 5 }, () => getCredits(user)));
  check('a new day refills once', refills.every((r) => r.balance === DAILY_CREDITS.free), refills.map((r) => r.balance));
  await spendCredits(user, 'translate');
  check('spending works after the refill', (await getCredits(user)).balance === DAILY_CREDITS.free! - 1);

  console.log('Unlimited plan');
  await CreditAccountModel.updateOne({ userId: user }, { plan: 'vip' });
  for (let i = 0; i < 20; i += 1) await spendCredits(user, 'studio');
  const vip = await getCredits(user);
  check('VIP is never charged', vip.balance === null && vip.allowance === null, vip);

  await mongoose.disconnect();
  await mongo.stop();
  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
