/** Starts a real server (HTTP and sockets) on a free port against a throwaway in-memory MongoDB. */
import './env';

import crypto from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';

import { io, type Socket } from 'socket.io-client';

import { createApp } from '../src/app';
import { connectDatabase, disconnectDatabase } from '../src/config/db';
import { initializeSocket } from '../src/socket';
import type { ApiEnvelope, AuthSession, ClientToServerEvents, Message, ServerToClientEvents } from '../src/types/shared';


export type Client = Socket<ServerToClientEvents, ClientToServerEvents>;

export interface TestServer {
  base: string;
  stop(): Promise<void>;
}

export async function startServer(): Promise<TestServer> {
  await connectDatabase();
  const server = http.createServer(createApp());
  const sockets = initializeSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    async stop() {
      await sockets.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await disconnectDatabase();
    },
  };
}

export function api(base: string) {
  // Tests act as the current app unless they pass another version (null: a build before 1.2.0).
  return async function call<T>(method: string, path: string, options: { token?: string; body?: unknown; appVersion?: string | null } = {}) {
    const headers: Record<string, string> = {};
    const version = options.appVersion === undefined ? '1.2.0' : options.appVersion;
    if (version) headers['X-App-Version'] = version;
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    return { status: response.status, ...((await response.json()) as ApiEnvelope<T>) };
  };
}

let phoneCounter = 0;
/** A fresh Nigerian test number each time: +234 801 000 0xxx. */
export function nextPhone(): string {
  phoneCounter += 1;
  return `+234801000${String(1000 + phoneCounter).slice(-4)}`;
}

export async function signIn(base: string, username: string): Promise<AuthSession> {
  const call = api(base);
  const phoneNumber = nextPhone();
  const sent = await call<{ devOtp?: string }>('POST', '/api/auth/send-otp', { body: { phoneNumber } });
  const otp = sent.data?.devOtp;
  if (!otp) throw new Error(`send-otp gave no code: ${sent.message}`);
  const verified = await call<AuthSession>('POST', '/api/auth/verify-otp', { body: { phoneNumber, otp } });
  if (!verified.data) throw new Error(`verify-otp failed: ${verified.message}`);
  const updated = await call<{ user: AuthSession['user'] }>('PUT', '/api/auth/update', { token: verified.data.accessToken, body: { username } });
  return { ...verified.data, user: updated.data?.user ?? verified.data.user };
}

export function connect(base: string, token: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket: Client = io(base, { transports: ['websocket'], auth: { token }, reconnection: false });
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

type Ack<T> = { ok: boolean; data?: T; code?: string; message?: string };

export function send(socket: Client, groupId: string, message: string): Promise<Ack<Message>> {
  return new Promise((resolve) => {
    socket.emit('sendMessage', { messageId: crypto.randomUUID(), groupId, message }, ((result: Ack<Message>) => resolve(result)) as never);
  });
}
