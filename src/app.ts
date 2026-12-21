import compression from 'compression';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { env } from './config/env';
import { LANGUAGES, isSupportedLanguage } from './config/languages';
import { errorHandler, notFoundHandler } from './middleware/error';
import { apiLimiter } from './middleware/rateLimit';
import aiRoutes from './routes/ai.routes';
import gamesRoutes from './routes/games.routes';
import authRoutes from './routes/auth.routes';
import linkRoutes from './routes/link.routes';
import { proProfileRouter, publicProfileRouter } from './routes/proProfile.routes';
import usersRoutes from './routes/users.routes';
import callRoutes from './routes/call.routes';
import contactsRoutes from './routes/contacts.routes';
import { adminRouter, waitlistRouter } from './routes/legacy.routes';
import messageRoutes from './routes/message.routes';
import groupRoutes from './routes/group.routes';
import pushRoutes from './routes/push.routes';
import creditsRoutes from './routes/credits.routes';
import billingRoutes, { paystackWebhook } from './routes/billing.routes';
import moderationRoutes from './routes/moderation.routes';
import uploadRoutes from './routes/upload.routes';
import { aiConfigured } from './services/openai';
import { LOCAL_UPLOAD_DIR } from './services/storage';
import publicInvitesRoutes from './routes/publicInvites.routes';
import officialRoutes from './routes/official.routes';
import appAdminRoutes from './routes/appAdmin.routes';
import { authenticate } from './middleware/auth';
import { languageDetails } from './services/languageInfo';
import { appLanguage, canMakeAppLanguage } from './services/uiLanguages';
import { badRequest } from './utils/errors';
import { asyncHandler, sendSuccess } from './utils/response';

export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  // Behind a load balancer the client IP (used for rate limiting) is in X-Forwarded-For.
  if (env.isProduction) app.set('trust proxy', 1);

  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(
    cors({
      origin: env.corsOrigins,
      methods: ['GET', 'POST', 'PUT', 'DELETE'],
      allowedHeaders: ['Authorization', 'Content-Type', 'Accept-Language', 'X-Admin-Key', 'X-App-Version'],
      maxAge: 600,
    }),
  );
  app.use(compression());
  // Paystack signs the raw body, so its webhook is read before JSON parsing.
  app.post('/api/billing/paystack/webhook', ...paystackWebhook);
  app.use(express.json({ limit: '1mb' }));

  app.get('/', (_req, res) => {
    res.send("✅ Welcome to our server — it's working!");
  });

  app.get('/health', (_req, res) => {
    const database = mongoose.connection.readyState === 1;
    res.status(database ? 200 : 503).json({
      status: database ? 'ok' : 'degraded',
      database,
      ai: aiConfigured(),
      storage: env.storageConfigured ? 'b2' : 'local',
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  if (!env.storageConfigured) {
    // Local-disk fallback for uploads when Backblaze B2 is not configured.
    app.use(
      '/uploads',
      express.static(LOCAL_UPLOAD_DIR, { index: false, dotfiles: 'deny', maxAge: '365d', immutable: true, fallthrough: false }),
    );
  }

  app.use('/api', apiLimiter);
  app.get('/api/meta/languages', (_req, res) => {
    sendSuccess(res, 'Languages', { languages: LANGUAGES });
  });
  // The app's own texts in an extra language, translated once by AI and shared by everyone.
  app.get(
    '/api/meta/app-language/:code',
    authenticate,
    asyncHandler(async (req, res) => {
      const code = String(req.params.code);
      if (!canMakeAppLanguage(code)) throw badRequest('VALIDATION_ERROR', 'That language is not available.');
      sendSuccess(res, 'App language', await appLanguage(code));
    }),
  );
  app.get(
    '/api/meta/language-details/:code',
    authenticate,
    asyncHandler(async (req, res) => {
      const code = String(req.params.code);
      if (!isSupportedLanguage(code)) throw badRequest('VALIDATION_ERROR', 'That language is not available.');
      const reader = typeof req.query.reader === 'string' ? req.query.reader : 'en';
      sendSuccess(res, 'Language details', { details: await languageDetails(code, reader) });
    }),
  );
  app.use('/api/auth', authRoutes);
  app.use('/api/contacts', contactsRoutes);
  app.use('/api/messages', messageRoutes);
  app.use('/api/link-preview', linkRoutes);
  app.use('/api/users', usersRoutes);
  app.use('/api/pro-profile', proProfileRouter);
  app.use('/api/public/profiles', publicProfileRouter);
  app.use('/api/public/invites', publicInvitesRoutes);
  app.use('/api/groups', groupRoutes);
  app.use('/api/uploads', uploadRoutes);
  app.use('/api/calls', callRoutes);
  app.use('/api/push', pushRoutes);
  app.use('/api/credits', creditsRoutes);
  app.use('/api/billing', billingRoutes);
  app.use('/api/moderation', moderationRoutes);
  app.use('/api/admin-app', appAdminRoutes);
  app.use('/api/official', officialRoutes);
  app.use('/api/ai', aiRoutes);
  app.use('/api/games', gamesRoutes);
  app.use('/api/waitlist', waitlistRouter);
  app.use('/api/admin', adminRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
