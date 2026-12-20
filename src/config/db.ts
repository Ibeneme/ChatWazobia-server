import mongoose from 'mongoose';
import { env } from './env';
import { logger } from '../utils/logger';
import { repairAnnouncementIndex } from '../models/Marketing';

let memoryServer: { stop: () => Promise<boolean> } | null = null;

export async function connectDatabase(): Promise<void> {
  mongoose.set('strictQuery', true);
  let uri = env.MONGO_URI;

  if (env.USE_MEMORY_DB || !uri) {
    // Development convenience: an ephemeral MongoDB so the API runs with zero setup.
    // A dev-only package: loaded by name so production builds don't need it installed.
    const devOnly = 'mongodb-memory-server';
    const { MongoMemoryServer } = (await import(devOnly)) as { MongoMemoryServer: { create(): Promise<{ getUri(db: string): string; stop(): Promise<boolean> }> } };
    const server = await MongoMemoryServer.create();
    memoryServer = server;
    uri = server.getUri('chatwazobia');
    logger.warn('Using an in-memory MongoDB. Data is lost when the server stops. Set MONGO_URI to persist.');
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15_000 });
  logger.info('Connected to MongoDB');
  await repairAnnouncementIndex().catch((error: unknown) => logger.error('Announcement index repair failed', error));
}

export async function disconnectDatabase(): Promise<void> {
  await mongoose.disconnect();
  if (memoryServer) await memoryServer.stop();
  memoryServer = null;
}
