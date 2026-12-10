import http from 'http';
import { createApp } from './app';
import { connectDatabase, disconnectDatabase } from './config/db';
import { env } from './config/env';
import { closeStaleCalls } from './services/calls';
import { stopAyo } from './services/ayo';
import { startScheduleReminders, stopScheduleReminders } from './services/schedule';
import { startMarketing, stopMarketing } from './services/marketing';
import { aiConfigured } from './services/openai';
import { initStorage } from './services/storage';
import { initializeSocket } from './socket';
import { logger } from './utils/logger';

async function main(): Promise<void> {
  await connectDatabase();
  await closeStaleCalls();
  await initStorage();

  const server = http.createServer(createApp());
  const io = initializeSocket(server);
  startScheduleReminders();
  startMarketing();

  server.listen(env.PORT, () => {
    logger.info(`ChatWazobia server listening on port ${env.PORT} (${env.NODE_ENV})`);
    logger.info(`Reachable from devices on this network at ${env.publicBaseUrl}`);
    if (!aiConfigured()) logger.warn('OPENAI_API_KEY is not set: translation, transcription and AI features are disabled.');
    if (env.SMS_PROVIDER === 'console') logger.warn('SMS_PROVIDER=console: verification codes are printed here, not sent by SMS.');
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${signal} received, shutting down`);
    stopScheduleReminders();
    stopMarketing();
    stopAyo();
    void io.close();
    server.close(() => {
      void disconnectDatabase().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

process.on('unhandledRejection', (reason) => logger.error('Unhandled promise rejection', reason));

main().catch((error: unknown) => {
  logger.error('Server failed to start', error);
  process.exit(1);
});
