import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { api, connect, send, signIn, startServer, type Client, type TestServer } from './harness';
import type { Ack, AuthSession, Conversation, Message, User } from '../src/types/shared';

let server: TestServer;
let call: ReturnType<typeof api>;
const sockets: Client[] = [];

before(async () => {
  server = await startServer();
  call = api(server.base);
});

after(async () => {
  for (const socket of sockets) socket.disconnect();
  // Let the server finish its disconnect clean-up (presence, calls, pushes) before the database closes.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await server.stop();
});

/** Two people with a chat between them and one message in it. */
async function pair() {
  const ada = await signIn(server.base, 'Ada');
  const bayo = await signIn(server.base, 'Bayo');
  const opened = await call<{ conversation: Conversation }>('POST', '/api/messages/conversations/direct', {
    token: ada.accessToken,
    body: { userId: bayo.user._id },
  });
  assert.ok(opened.data, `could not open a chat: ${opened.message}`);
  const chatId = opened.data.conversation.messagesArrayID;
  const adaSocket = await connect(server.base, ada.accessToken);
  const bayoSocket = await connect(server.base, bayo.accessToken);
  sockets.push(adaSocket, bayoSocket);
  const first = await send(adaSocket, chatId, 'How far?');
  assert.ok(first.ok, `first message failed: ${first.code}`);
  return { ada, bayo, chatId, adaSocket, bayoSocket };
}

const listIds = async (who: AuthSession) =>
  (await call<{ conversations: Conversation[] }>('GET', '/api/messages/conversations', { token: who.accessToken })).data?.conversations.map(
    (conversation) => conversation.messagesArrayID,
  ) ?? [];

const hiddenIds = async (who: AuthSession, phrase?: string) => {
  const result = await call<{ conversations: Conversation[] }>('POST', '/api/messages/chats/hidden', {
    token: who.accessToken,
    body: phrase ? { phrase } : {},
  });
  return { ...result, ids: result.data?.conversations.map((conversation) => conversation.messagesArrayID) ?? [] };
};

const messagesOf = async (who: AuthSession, chatId: string) =>
  (await call<{ messages: Message[] }>('GET', `/api/messages/get-messages/${chatId}`, { token: who.accessToken })).data?.messages ?? [];

describe('hiding a chat', () => {
  test('moves it from my list to Hidden chats, and only for me', async () => {
    const { ada, bayo, chatId } = await pair();
    const hidden = await call<{ user: User }>('PUT', `/api/messages/chats/${chatId}/hide`, { token: ada.accessToken });
    assert.equal(hidden.status, 200);
    assert.equal(hidden.data?.user.hiddenChatCount, 1);

    assert.ok(!(await listIds(ada)).includes(chatId), 'still in my chat list');
    assert.deepEqual((await hiddenIds(ada)).ids, [chatId]);
    assert.ok((await listIds(bayo)).includes(chatId), 'the other person lost the chat');
  });

  test('keeps the messages, and a new message does not bring it back', async () => {
    const { ada, chatId, bayoSocket } = await pair();
    await call('PUT', `/api/messages/chats/${chatId}/hide`, { token: ada.accessToken });
    assert.ok((await send(bayoSocket, chatId, 'You there?')).ok);

    assert.ok(!(await listIds(ada)).includes(chatId), 'a new message put it back in my list');
    assert.deepEqual((await hiddenIds(ada)).ids, [chatId]);
    const texts = (await messagesOf(ada, chatId)).map((message) => message.text);
    assert.ok(texts.includes('How far?') && texts.includes('You there?'), `messages lost: ${texts.join(', ')}`);
  });

  test('unhiding puts it back in my list', async () => {
    const { ada, chatId } = await pair();
    await call('PUT', `/api/messages/chats/${chatId}/hide`, { token: ada.accessToken });
    const back = await call<{ user: User }>('DELETE', `/api/messages/chats/${chatId}/hide`, { token: ada.accessToken });
    assert.equal(back.data?.user.hiddenChatCount, 0);
    assert.ok((await listIds(ada)).includes(chatId));
    assert.deepEqual((await hiddenIds(ada)).ids, []);
  });
});

describe('secret phrase', () => {
  async function hiddenWithPhrase(phrase: string) {
    const people = await pair();
    await call('PUT', `/api/messages/chats/${people.chatId}/hide`, { token: people.ada.accessToken });
    const set = await call<{ user: User }>('PUT', '/api/messages/hidden-phrase', { token: people.ada.accessToken, body: { phrase } });
    assert.equal(set.status, 200, set.message);
    assert.equal(set.data?.user.hasHiddenPhrase, true);
    return people;
  }

  test('is never sent back to the app', async () => {
    const { ada } = await hiddenWithPhrase('blue moon');
    const me = await call<{ user: Record<string, unknown> }>('GET', '/api/auth/me', { token: ada.accessToken });
    const body = JSON.stringify(me.data ?? {});
    assert.ok(!body.includes('hiddenPhrase"'), 'the phrase hash leaked into the user');
  });

  test('locks Hidden chats until the right phrase is given', async () => {
    const { ada, chatId } = await hiddenWithPhrase('blue moon');
    const none = await hiddenIds(ada);
    assert.equal(none.status, 401);
    assert.equal(none.code, 'PHRASE_REQUIRED');

    const wrong = await hiddenIds(ada, 'red sun');
    assert.equal(wrong.code, 'PHRASE_INCORRECT');

    // Capitals and extra spaces don't matter.
    assert.deepEqual((await hiddenIds(ada, '  Blue   MOON ')).ids, [chatId]);
  });

  test('rejects phrases shorter than 4 characters', async () => {
    const ada = await signIn(server.base, 'Ada');
    const short = await call('PUT', '/api/messages/hidden-phrase', { token: ada.accessToken, body: { phrase: 'abc' } });
    assert.equal(short.status, 400);
  });

  test('changing or removing it needs the current phrase', async () => {
    const { ada } = await hiddenWithPhrase('blue moon');
    const noCurrent = await call('PUT', '/api/messages/hidden-phrase', { token: ada.accessToken, body: { phrase: 'green tea' } });
    assert.equal(noCurrent.code, 'PHRASE_REQUIRED');
    const changed = await call<{ user: User }>('PUT', '/api/messages/hidden-phrase', {
      token: ada.accessToken,
      body: { phrase: 'green tea', current: 'blue moon' },
    });
    assert.equal(changed.status, 200);
    assert.equal((await hiddenIds(ada, 'blue moon')).code, 'PHRASE_INCORRECT');
    assert.equal((await hiddenIds(ada, 'green tea')).status, 200);

    const removed = await call<{ user: User }>('PUT', '/api/messages/hidden-phrase', { token: ada.accessToken, body: { phrase: null, current: 'green tea' } });
    assert.equal(removed.data?.user.hasHiddenPhrase, false);
    assert.equal((await hiddenIds(ada)).status, 200);
  });

  test('five wrong tries lock it, even for the right phrase', async () => {
    const { ada } = await hiddenWithPhrase('blue moon');
    for (let attempt = 0; attempt < 4; attempt += 1) assert.equal((await hiddenIds(ada, `wrong ${attempt}`)).code, 'PHRASE_INCORRECT');
    assert.equal((await hiddenIds(ada, 'wrong 4')).code, 'PHRASE_LOCKED');
    assert.equal((await hiddenIds(ada, 'blue moon')).code, 'PHRASE_LOCKED');
  });

  test('typed in the search, it shows hidden chats; other searches show nothing and never lock', async () => {
    const { ada, chatId } = await hiddenWithPhrase('blue moon');
    const probe = (phrase: string) =>
      call<{ conversations: Conversation[] }>('POST', '/api/messages/chats/hidden', { token: ada.accessToken, body: { phrase, probe: true } });

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const miss = await probe(`ordinary search ${attempt}`);
      assert.equal(miss.status, 200);
      assert.deepEqual(miss.data?.conversations, []);
    }
    const hit = await probe('Blue Moon');
    assert.deepEqual(hit.data?.conversations.map((conversation) => conversation.messagesArrayID), [chatId]);
    // Eight ordinary searches did not count as wrong tries.
    assert.equal((await hiddenIds(ada, 'blue moon')).status, 200);
  });

  test('forgot it: reset removes the phrase and clears the hidden chats on my side only', async () => {
    const { ada, bayo, chatId } = await hiddenWithPhrase('blue moon');
    const reset = await call<{ user: User }>('POST', '/api/messages/hidden-phrase/reset', { token: ada.accessToken });
    assert.equal(reset.status, 200);
    assert.equal(reset.data?.user.hasHiddenPhrase, false);
    assert.equal(reset.data?.user.hiddenChatCount, 0);

    assert.deepEqual((await hiddenIds(ada)).ids, []);
    assert.ok(!(await listIds(ada)).includes(chatId), 'the cleared chat came back in my list');
    assert.deepEqual(await messagesOf(ada, chatId), []);
    assert.equal((await messagesOf(bayo, chatId)).length, 1, 'the other person lost their messages');
  });
});

describe('blocking', () => {
  test('stops messages both ways, and unblocking allows them again', async () => {
    const { ada, bayo, chatId, adaSocket, bayoSocket } = await pair();
    const blocked = await call('POST', `/api/moderation/blocked/${bayo.user._id}`, { token: ada.accessToken });
    assert.equal(blocked.status, 200);

    assert.equal((await send(bayoSocket, chatId, 'hello?')).code, 'BLOCKED');
    assert.equal((await send(adaSocket, chatId, 'hello?')).code, 'BLOCKED');

    await call('DELETE', `/api/moderation/blocked/${bayo.user._id}`, { token: ada.accessToken });
    assert.ok((await send(bayoSocket, chatId, 'hello again')).ok);
  });
});

describe('screen capture alerts', () => {
  test('the other person is told, once per burst', async () => {
    const { chatId, adaSocket, bayoSocket } = await pair();
    const heard: { name: string; kind: string }[] = [];
    bayoSocket.on('captureAttempt', (payload) => heard.push({ name: payload.name, kind: payload.kind }));
    const report = () =>
      new Promise<void>((resolve) => adaSocket.emit('captureAttempt', { groupId: chatId, kind: 'screenshot' }, () => resolve()));
    await report();
    await report();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(heard, [{ name: 'Ada', kind: 'screenshot' }]);
  });

  test('nobody outside the chat can send one', async () => {
    const { chatId } = await pair();
    const stranger = await signIn(server.base, 'Chidi');
    const socket = await connect(server.base, stranger.accessToken);
    sockets.push(socket);
    const ack = await new Promise<{ ok: boolean }>((resolve) =>
      socket.emit('captureAttempt', { groupId: chatId, kind: 'recording' }, (result: { ok: boolean }) => resolve(result)),
    );
    assert.equal(ack.ok, false);
  });
});

describe('screen capture notices', () => {
  test('a notice is posted in the chat for the other person', async () => {
    const { chatId, adaSocket, bayoSocket } = await pair();
    const notices: string[] = [];
    bayoSocket.on('newMessage', (message) => {
      if (message.captureNotice) notices.push(message.captureNotice.kind);
    });
    await new Promise<void>((resolve) => adaSocket.emit('captureAttempt', { groupId: chatId, kind: 'recording' }, () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(notices, ['recording']);
  });

  test('everyone in a group is told and sees the notice', async () => {
    const ada = await signIn(server.base, 'Ada');
    const bayo = await signIn(server.base, 'Bayo');
    const chidi = await signIn(server.base, 'Chidi');
    const made = await call<{ group: { _id: string } }>('POST', '/api/groups', {
      token: ada.accessToken,
      body: { name: 'Family', memberIds: [bayo.user._id, chidi.user._id] },
    });
    assert.ok(made.data, `could not make a group: ${made.message}`);
    const chatId = `g${made.data.group._id}`;
    const adaSocket = await connect(server.base, ada.accessToken);
    const bayoSocket = await connect(server.base, bayo.accessToken);
    const chidiSocket = await connect(server.base, chidi.accessToken);
    sockets.push(adaSocket, bayoSocket, chidiSocket);
    const alerted = new Set<string>();
    const noticed = new Set<string>();
    for (const [who, socket] of [['bayo', bayoSocket], ['chidi', chidiSocket]] as const) {
      socket.on('captureAttempt', () => alerted.add(who));
      socket.on('newMessage', (message) => {
        if (message.captureNotice?.kind === 'screenshot') noticed.add(who);
      });
    }
    await new Promise<void>((resolve) => adaSocket.emit('captureAttempt', { groupId: chatId, kind: 'screenshot' }, () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual([...alerted].sort(), ['bayo', 'chidi']);
    assert.deepEqual([...noticed].sort(), ['bayo', 'chidi']);
  });
});

describe('calls: switching to video and sharing a screen', () => {
  const ask = <T,>(socket: Client, event: string, payload: object) =>
    new Promise<Ack<T>>((resolve) => (socket.emit as (e: string, p: object, a: (r: Ack<T>) => void) => void)(event, payload, resolve));
  const next = <T,>(socket: Client, event: string) => new Promise<T>((resolve) => (socket.once as (e: string, l: (p: T) => void) => void)(event, resolve));

  test('video needs the other person to accept, and only the caller shares without asking', async () => {
    const { bayo, adaSocket, bayoSocket } = await pair();
    const callId = crypto.randomUUID();
    const rung = next(bayoSocket, 'call:incoming');
    assert.ok((await ask(adaSocket, 'call:initiate', { callId, calleeId: bayo.user._id, type: 'audio' })).ok);
    await rung;
    assert.ok((await ask(bayoSocket, 'call:accept', { callId })).ok);

    // A voice call shares no screens.
    const early = await ask<{ status: string }>(adaSocket, 'call:screenRequest', { callId });
    assert.equal(early.ok, false);

    // Ada asks for video; Bayo is asked and accepts; Ada hears yes.
    const asked = next<{ userId: string }>(bayoSocket, 'call:videoAsk');
    const answered = next<{ allow: boolean }>(adaSocket, 'call:videoAnswer');
    assert.ok((await ask(adaSocket, 'call:videoRequest', { callId })).ok);
    await asked;
    assert.ok((await ask(bayoSocket, 'call:videoAnswer', { callId, allow: true })).ok);
    assert.equal((await answered).allow, true);

    // The caller shares straight away.
    const mine = await ask<{ status: string }>(adaSocket, 'call:screenRequest', { callId });
    assert.ok(mine.ok && mine.data.status === 'granted');

    // Bayo must ask; he cannot simply start.
    assert.equal((await ask(bayoSocket, 'call:screen', { callId, on: true })).ok, false);
    const prompt = next<{ userId: string }>(adaSocket, 'call:screenAsk');
    const his = await ask<{ status: string }>(bayoSocket, 'call:screenRequest', { callId });
    assert.ok(his.ok && his.data.status === 'asked');
    assert.equal((await prompt).userId, bayo.user._id);
    const allowed = next<{ allow: boolean }>(bayoSocket, 'call:screenAnswer');
    assert.ok((await ask(adaSocket, 'call:screenAnswer', { callId, userId: bayo.user._id, allow: true })).ok);
    assert.equal((await allowed).allow, true);
    assert.ok((await ask(bayoSocket, 'call:screen', { callId, on: true })).ok);

    // One screen at a time.
    const busy = await ask(adaSocket, 'call:screenRequest', { callId });
    assert.equal(busy.ok, false);
    assert.ok((await ask(adaSocket, 'call:end', { callId })).ok);
  });
});
