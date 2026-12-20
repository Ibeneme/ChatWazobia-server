import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { api, signIn, startServer, type TestServer } from './harness';
import { UserModel } from '../src/models/User';
import type { OfficialMessage, OfficialSettings, OfficialSummary } from '../src/types/shared';

let server: TestServer;
let call: ReturnType<typeof api>;

before(async () => {
  server = await startServer();
  call = api(server.base);
});

after(async () => {
  await server.stop();
});

describe('official ChatWazobia AI chat', () => {
  test('testers see it while private, everyone once public, and nobody but admins can post', async () => {
    const admin = await signIn(server.base, 'Admin');
    const tester = await signIn(server.base, 'Tester');
    const other = await signIn(server.base, 'Other');
    await UserModel.updateOne({ _id: admin.user._id }, { $set: { role: 'admin' } });

    const refused = await call('POST', '/api/admin-app/official/messages', { token: other.accessToken, body: { text: 'hi' } });
    assert.equal(refused.status, 403);

    const saved = await call<OfficialSettings>('PUT', '/api/admin-app/official', { token: admin.accessToken, body: { testerIds: [tester.user._id] } });
    assert.equal(saved.data?.testers[0]?._id, tester.user._id);
    const sent = await call<{ message: OfficialMessage }>('POST', '/api/admin-app/official/messages', { token: admin.accessToken, body: { text: 'Welcome' } });
    assert.equal(sent.data?.message.text, 'Welcome');

    const seenByTester = await call<OfficialSummary>('GET', '/api/official', { token: tester.accessToken });
    assert.equal(seenByTester.data?.visible, true);
    assert.equal(seenByTester.data?.unread, 1);
    // An app before 1.2.0 never sees it, not even a tester's.
    const oldApp = await call<OfficialSummary>('GET', '/api/official', { token: tester.accessToken, appVersion: null });
    assert.equal(oldApp.data?.visible, false);
    assert.equal((await call('GET', '/api/official/messages', { token: tester.accessToken, appVersion: '1.1.0' })).status, 404);
    const hidden = await call<OfficialSummary>('GET', '/api/official', { token: other.accessToken });
    assert.equal(hidden.data?.visible, false);
    assert.equal((await call('GET', '/api/official/messages', { token: other.accessToken })).status, 404);

    await call('POST', '/api/official/read', { token: tester.accessToken });
    assert.equal((await call<OfficialSummary>('GET', '/api/official', { token: tester.accessToken })).data?.unread, 0);

    await call('PUT', '/api/admin-app/official', { token: admin.accessToken, body: { public: true } });
    const nowPublic = await call<{ messages: OfficialMessage[] }>('GET', '/api/official/messages', { token: other.accessToken });
    assert.equal(nowPublic.data?.messages[0]?.text, 'Welcome');
  });
});
