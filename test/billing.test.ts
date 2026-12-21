import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import { api, signIn, startServer, type TestServer } from './harness';
import { CreditAccountModel } from '../src/models/CreditAccount';
import type { CreditBalance } from '../src/types/shared';

let server: TestServer;
let call: ReturnType<typeof api>;

before(async () => {
  server = await startServer();
  call = api(server.base);
});

after(async () => {
  await server.stop();
});

/** Sends a webhook signed the way Paystack signs it (or not, with `sign: false`). */
async function webhook(event: string, data: unknown, sign = true): Promise<number> {
  const body = JSON.stringify({ event, data });
  const signature = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY ?? '').update(body).digest('hex');
  const response = await fetch(`${server.base}/api/billing/paystack/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(sign ? { 'x-paystack-signature': signature } : {}) },
    body,
  });
  return response.status;
}

const credits = async (token: string) => (await call<{ credits: CreditBalance }>('GET', '/api/credits', { token })).data!.credits;

describe('subscriptions', () => {
  test('a paid month turns Plus on once, renewals add a month, cancelling keeps the time', async () => {
    const person = await signIn(server.base, 'Payer');
    const userId = person.user._id;
    assert.equal((await credits(person.accessToken)).plan, 'free');

    const first = { reference: 'ref-1', status: 'success', amount: 250_000, paid_at: new Date().toISOString(), metadata: { userId, plan: 'plus' }, customer: { customer_code: 'CUS_1' } };
    assert.equal(await webhook('charge.success', first, false), 401, 'an unsigned webhook is refused');
    assert.equal((await credits(person.accessToken)).plan, 'free');

    assert.equal(await webhook('charge.success', first), 200);
    const plus = await credits(person.accessToken);
    assert.equal(plus.plan, 'plus');
    assert.equal(plus.allowance, 250);
    assert.equal(plus.balance, 250);
    assert.equal(plus.renewing, true);
    const until = new Date(plus.planUntil!).getTime();
    assert.ok(until > Date.now() + 28 * 86_400_000 && until < Date.now() + 34 * 86_400_000, 'about a month');

    // The same payment again (Paystack retries) changes nothing.
    await webhook('charge.success', first);
    assert.equal((await credits(person.accessToken)).planUntil, plus.planUntil);

    // A renewal carries no metadata: the customer code finds the account and a month is added.
    await webhook('charge.success', { ...first, reference: 'ref-2', metadata: null });
    const renewed = new Date((await credits(person.accessToken)).planUntil!).getTime();
    assert.ok(renewed - until > 27 * 86_400_000, 'a second month on top');

    await webhook('subscription.not_renew', { customer: { customer_code: 'CUS_1' } });
    const cancelled = await credits(person.accessToken);
    assert.equal(cancelled.renewing, false);
    assert.equal(cancelled.plan, 'plus', 'paid time stays');
  });

  test('a plan that runs out goes back to free', async () => {
    const person = await signIn(server.base, 'Lapsed');
    await webhook('charge.success', { reference: 'ref-vip', status: 'success', amount: 999_900, metadata: { userId: person.user._id, plan: 'vip' }, customer: { customer_code: 'CUS_2' } });
    assert.equal((await credits(person.accessToken)).plan, 'vip');
    assert.equal((await credits(person.accessToken)).allowance, 2500);
    await CreditAccountModel.updateOne({ userId: person.user._id }, { $set: { planUntil: new Date(Date.now() - 1000) } });
    const back = await credits(person.accessToken);
    assert.equal(back.plan, 'free');
    assert.equal(back.balance, 50);
  });

  test('an unknown amount buys nothing', async () => {
    const person = await signIn(server.base, 'Odd');
    await webhook('charge.success', { reference: 'ref-odd', status: 'success', amount: 100, metadata: { userId: person.user._id }, customer: { customer_code: 'CUS_3' } });
    assert.equal((await credits(person.accessToken)).plan, 'free');
  });
});
