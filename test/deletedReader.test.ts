import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { api, connect, send, signIn, startServer, type Client, type TestServer } from './harness';
import { UserModel } from '../src/models/User';
import type { Conversation, Message } from '../src/types/shared';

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

describe('reading deleted messages', () => {
  test('only the allowed account reads what the other person deleted', async () => {
    const reader = await signIn(server.base, 'Reader');
    const other = await signIn(server.base, 'Other');
    await UserModel.updateOne({ _id: reader.user._id }, { email: 'reader@example.com' });
    const opened = await call<{ conversation: Conversation }>('POST', '/api/messages/conversations/direct', { token: other.accessToken, body: { userId: reader.user._id } });
    const chatId = opened.data!.conversation.messagesArrayID;
    const otherSocket = await connect(server.base, other.accessToken);
    sockets.push(otherSocket);
    const sent = await send(otherSocket, chatId, 'Oops, wrong chat');
    assert.ok(sent.ok, sent.code);
    await new Promise<void>((resolve) => (otherSocket.emit as (...args: unknown[]) => void)('deleteMessage', { messageId: sent.data!.messageId }, () => resolve()));

    const history = (token: string) => call<{ messages: Message[] }>('GET', `/api/messages/get-messages/${chatId}`, { token });
    const forReader = (await history(reader.accessToken)).data!.messages.find((message) => message.messageId === sent.data!.messageId)!;
    assert.equal(forReader.deleteTrue, true);
    assert.equal(forReader.text, '');
    assert.equal(forReader.deletedOriginal?.text, 'Oops, wrong chat');

    const forSender = (await history(other.accessToken)).data!.messages.find((message) => message.messageId === sent.data!.messageId)!;
    assert.equal(forSender.deleteTrue, true);
    assert.equal(forSender.deletedOriginal ?? null, null, 'the other person only sees it as deleted');
  });
});
