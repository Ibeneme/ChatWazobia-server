import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { api, connect, signIn, startServer, type Client, type TestServer } from './harness';
import { metresBetween } from '../src/services/tapconnect';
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
    // Abuja, a few metres apart.
    await ask(bayoSocket, 'tap:here', { lat: 9.0765, lng: 7.3986, accuracy: 8 });
    await ask(chiSocket, 'tap:here', { lat: 9.07652, lng: 7.3986, accuracy: 8 });

    const seen = await ask<TapPerson[]>(adaSocket, 'tap:open', { fields: ['name', 'phone', 'photo', 'username'], spot: { lat: 9.07651, lng: 7.3986, accuracy: 8 } });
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

  test('with locations, only people within 50 m match', async () => {
    const dayo = await signIn(server.base, 'Dayo');
    const ebi = await signIn(server.base, 'Ebi');
    const fola = await signIn(server.base, 'Fola');
    const dayoSocket = await connect(server.base, dayo.accessToken);
    const ebiSocket = await connect(server.base, ebi.accessToken);
    const folaSocket = await connect(server.base, fola.accessToken);
    sockets.push(dayoSocket, ebiSocket, folaSocket);
    // Lagos: Ebi about 30 m from Dayo, Fola about 2 km away (all on the test's one network).
    const here = { lat: 6.5244, lng: 3.3792, accuracy: 10 };
    await ask(ebiSocket, 'tap:here', { lat: 6.52467, lng: 3.3792, accuracy: 10 });
    await ask(folaSocket, 'tap:here', { lat: 6.5424, lng: 3.3792, accuracy: 10 });
    const seen = await ask<TapPerson[]>(dayoSocket, 'tap:open', { fields: ['name'], spot: here });
    const ids = (seen.data ?? []).map((person) => person.userId);
    assert.ok(ids.includes(ebi.user._id), 'Ebi is 30 m away');
    assert.ok(!ids.includes(fola.user._id), 'Fola is 2 km away, though on the same network');
    const far = await ask(dayoSocket, 'tap:request', { to: fola.user._id, fields: ['name'] });
    assert.equal(far.ok, false);
  });

  test('distance maths', () => {
    const metres = metresBetween({ lat: 6.5244, lng: 3.3792, accuracy: 0 }, { lat: 6.52467, lng: 3.3792, accuracy: 0 });
    assert.ok(metres > 25 && metres < 35, String(metres));
  });
});
