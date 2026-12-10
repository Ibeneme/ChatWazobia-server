import mongoose from 'mongoose';
import { env } from './env';
import { logger } from '../utils/logger';

let memoryServer: { stop: () => Promise<boolean> } | null = null;

export async function connectDatabase(): Promise<void> {
  mongoose.set('strictQuery', true);
  let uri = env.MONGO_URI;

  if (env.USE_MEMORY_DB || !uri) {
    // Development convenience: an ephemeral MongoDB so the API runs with zero setup.
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    const server = await MongoMemoryServer.create();
    memoryServer = server;
    uri = server.getUri('chatwazobia');
    logger.warn('Using an in-memory MongoDB. Data is lost when the server stops. Set MONGO_URI to persist.');
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15_000 });
  logger.info('Connected to MongoDB');
}

export async function disconnectDatabase(): Promise<void> {
  await mongoose.disconnect();
  if (memoryServer) await memoryServer.stop();
  memoryServer = null;
}
