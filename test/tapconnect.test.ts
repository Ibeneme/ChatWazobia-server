import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { api, connect, signIn, startServer, type Client, type TestServer } from './harness';
import type { TapPerson, TapRequest } from '../src/types/shared';

let server: TestServer;
let call: ReturnType<typeof api>;
const sockets: Client[] = [];

before(async () => {
  server = await startServer();
  call = api(server.base);
});

after(async () => {
  for (const socket of sockets) socket.disconnect();
  await server.stop();
});

type Ack<T> = { ok: boolean; data?: T; code?: string };
const ask = <T>(socket: Client, event: string, payload: unknown) =>
  new Promise<Ack<T>>((resolve) => (socket.emit as (...args: unknown[]) => void)(event, payload, (result: Ack<T>) => resolve(result)));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('TapConnect nearby', () => {
  test('people with the app open are found without opening TapConnect, unless they turned it off', async () => {
    const ada = await signIn(server.base, 'Ada');
    const bayo = await signIn(server.base, 'Bayo');
    const chi = await signIn(server.base, 'Chi');
    await call('PUT', '/api/auth/update', { token: chi.accessToken, body: { tapDiscoverable: false } });
    const adaSocket = await connect(server.base, ada.accessToken);
    const bayoSocket = await connect(server.base, bayo.accessToken);
    const chiSocket = await connect(server.base, chi.accessToken);
    sockets.push(adaSocket, bayoSocket, chiSocket);
    await pause(100);

    const seen = await ask<TapPerson[]>(adaSocket, 'tap:open', { fields: ['name', 'phone', 'photo', 'username'] });
    const ids = (seen.data ?? []).map((person) => person.userId);
    assert.ok(ids.includes(bayo.user._id), 'Bayo has the app open and is findable');
    assert.ok(!ids.includes(chi.user._id), 'Chi turned it off');
    assert.equal(seen.data?.find((person) => person.userId === bayo.user._id)?.phoneTail, null, 'no digits of a passive number');

    const incoming = new Promise<TapRequest>((resolve) => bayoSocket.once('tap:incoming', resolve));
    const sent = await ask<{ requestId: string }>(adaSocket, 'tap:request', { to: bayo.user._id, fields: ['name'] });
    assert.ok(sent.ok, sent.code);
    assert.equal((await incoming).from.userId, ada.user._id, 'Bayo hears the request without TapConnect open');

    const refused = await ask(adaSocket, 'tap:request', { to: chi.user._id, fields: ['name'] });
    assert.equal(refused.ok, false);
  });
});
