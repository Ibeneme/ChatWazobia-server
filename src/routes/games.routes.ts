import { Router } from 'express';
import { z } from 'zod';

import { authenticate } from '../middleware/auth';
import { aiLimiter } from '../middleware/rateLimit';
import { uploadSingle, validateUpload } from '../middleware/upload';
import { parseBody, parsePayload, parseQuery } from '../middleware/validate';
import { GAME_LANGUAGES, checkPronunciation, gameSpeech } from '../services/pronounce';
import { CLIENT_GAMES, SCORE_GAMES, getLeaderboard, submitScores, type ScoreGame } from '../services/scores';
import { userIdOf } from '../middleware/auth';
import { badRequest } from '../utils/errors';
import { asyncHandler, sendSuccess } from '../utils/response';

// Games are free: these endpoints spend no credits, but share the AI rate limit.
const router = Router();
router.use(authenticate);

const language = z.enum(GAME_LANGUAGES);

router.post(
  '/speech',
  aiLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, z.object({ language, text: z.string().trim().min(1).max(160) }));
    sendSuccess(res, 'Audio ready', { url: await gameSpeech(body.language, body.text) });
  }),
);

router.post(
  '/pronounce',
  aiLimiter,
  uploadSingle,
  asyncHandler(async (req, res) => {
    const { extension, mimeType } = validateUpload('voice', req.file);
    let accepted: unknown;
    try {
      accepted = JSON.parse(String(req.body?.accepted ?? ''));
    } catch {
      throw badRequest('VALIDATION_ERROR', 'accepted must be a JSON list of answers.');
    }
    const body = parsePayload(z.object({ language, accepted: z.array(z.string().trim().min(1).max(160)).min(1).max(6) }), {
      language: req.body?.language,
      accepted,
    });
    const result = await checkPronunciation(
      { buffer: req.file!.buffer, fileName: `attempt.${extension}`, mimeType },
      body.language,
      body.accepted,
    );
    sendSuccess(res, 'Checked', result);
  }),
);

const scoreValue = z.number().finite().min(0);

router.post(
  '/scores',
  asyncHandler(async (req, res) => {
    const shape = Object.fromEntries(CLIENT_GAMES.map((game) => [game, scoreValue.optional()])) as Record<ScoreGame, z.ZodOptional<typeof scoreValue>>;
    const body = parseBody(req, z.object({ scores: z.object(shape).strict() }));
    await submitScores(userIdOf(req), body.scores);
    sendSuccess(res, 'Scores saved', {});
  }),
);

router.get(
  '/leaderboard',
  asyncHandler(async (req, res) => {
    const query = parseQuery(
      req,
      z.object({
        game: z.enum(['overall', ...(Object.keys(SCORE_GAMES) as ScoreGame[])]).default('overall'),
        scope: z.enum(['everyone', 'contacts']).default('everyone'),
      }),
    );
    sendSuccess(res, 'Leaderboard', await getLeaderboard(userIdOf(req), query.game, query.scope));
  }),
);

export default router;
