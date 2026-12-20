import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { api, signIn, startServer, type TestServer } from './harness';
import type { User } from '../src/types/shared';

let server: TestServer;
let call: ReturnType<typeof api>;

before(async () => {
  server = await startServer();
  call = api(server.base);
});

after(async () => {
  await server.stop();
});

type Started = { to: { old: string | null; new: string }; devCodes?: { old: string | null; new: string } };

describe('adding an email', () => {
  test('after a mistyped email, the code sent to the second email works', async () => {
    const ada = await signIn(server.base, 'Ada');
    const first = await call<Started>('POST', '/api/auth/change/start', { token: ada.accessToken, body: { kind: 'email', value: 'ada@exmaple.com' } });
    assert.ok(first.data?.devCodes, first.message);
    const second = await call<Started>('POST', '/api/auth/change/start', { token: ada.accessToken, body: { kind: 'email', value: 'ada@example.com' } });
    assert.ok(second.data?.devCodes, `second email refused: ${second.message}`);
    const done = await call<{ user: User }>('POST', '/api/auth/change/confirm', { token: ada.accessToken, body: { newCode: second.data.devCodes.new } });
    assert.equal(done.data?.user.email, 'ada@example.com', done.message);
  });

  test('after a resend, the code in the earlier email still works', async () => {
    const bayo = await signIn(server.base, 'Bayo');
    const first = await call<Started>('POST', '/api/auth/change/start', { token: bayo.accessToken, body: { kind: 'email', value: 'bayo@example.com' } });
    const again = await call<Started>('POST', '/api/auth/change/start', { token: bayo.accessToken, body: { kind: 'email', value: 'bayo@example.com' } });
    assert.ok(first.data?.devCodes && again.data?.devCodes);
    const done = await call<{ user: User }>('POST', '/api/auth/change/confirm', { token: bayo.accessToken, body: { newCode: first.data.devCodes.new } });
    assert.equal(done.data?.user.email, 'bayo@example.com', done.message);
  });
});
