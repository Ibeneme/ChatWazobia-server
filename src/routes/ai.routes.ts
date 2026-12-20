import crypto from 'crypto';
import { Router } from 'express';
import { z } from 'zod';
import { isSupportedLanguage } from '../config/languages';
import { authenticate, userIdOf } from '../middleware/auth';
import { aiLimiter, imageLimiter } from '../middleware/rateLimit';
import { uploadSingle, validateUpload } from '../middleware/upload';
import { parseBody, parseParams, parseQuery } from '../middleware/validate';
import {
  AssistantMessageModel,
  AssistantThreadModel,
  CreationModel,
  StudioJobModel,
  StudioUsageModel,
} from '../models/Assistant';
import { UploadModel } from '../models/Upload';
import { UserModel } from '../models/User';
import {
  assistantReply,
  editImage,
  generateImage,
  topicTitle,
  transcribeAudio,
  translateText,
  type AssistantTurn,
} from '../services/openai';
import { readFile, removeFile, saveFile } from '../services/storage';
import { videoForAnalysis } from '../services/video';
import type { IAssistantAttachment } from '../models/Assistant';
import { emitToUser } from '../socket/hub';
import type { AssistantMessage, AssistantThread, Creation, ErrorCode, StudioJob, StudioQuota } from '../types/shared';
import { env } from '../config/env';
import { AppError, badRequest, notFound } from '../utils/errors';
import { logger } from '../utils/logger';
import { spendCredits, withCredits } from '../services/credits';
import { asyncHandler, sendSuccess } from '../utils/response';
import { sabiSpeech } from '../services/pronounce';

const router = Router();
router.use(authenticate);

const HISTORY_WINDOW = 20;

const toThreadDto = (t: { _id: unknown; title: string; createdAt: Date; updatedAt: Date }): AssistantThread => ({
  _id: String(t._id),
  title: t.title,
  createdAt: t.createdAt.toISOString(),
  updatedAt: t.updatedAt.toISOString(),
});

const objectId = z.string().regex(/^[a-f0-9]{24}$/, 'Invalid id');
const MAX_THREADS = 50;

/** The caller's thread, or a 404. */
async function ownThread(userId: string, threadId: string) {
  const thread = await AssistantThreadModel.findOne({ _id: threadId, userId });
  if (!thread) throw notFound('NOT_FOUND', 'Topic not found');
  return thread;
}

/**
 * Lists the user's topics, newest activity first. Messages from before topics existed are moved
 * into a "General" topic the first time, and a user with no topics gets an empty one.
 */
async function listThreads(userId: string) {
  const orphans = await AssistantMessageModel.countDocuments({ userId, threadId: null });
  if (orphans > 0) {
    const general = await AssistantThreadModel.create({ userId, title: 'General' });
    await AssistantMessageModel.updateMany({ userId, threadId: null }, { $set: { threadId: general._id } });
  }
  let threads = await AssistantThreadModel.find({ userId }).sort({ updatedAt: -1 }).limit(MAX_THREADS);
  if (threads.length === 0) threads = [await AssistantThreadModel.create({ userId, title: '' })];
  return threads;
}

const toAssistantDto = (m: {
  _id: unknown;
  threadId?: unknown;
  role: 'user' | 'assistant';
  content: string;
  attachments?: IAssistantAttachment[];
  createdAt: Date;
}): AssistantMessage => ({
  _id: String(m._id),
  threadId: String(m.threadId ?? ''),
  role: m.role,
  content: m.content,
  attachments: (m.attachments ?? []).map(({ kind, url, posterUrl, durationMs, width, height }) => ({
    kind,
    url,
    posterUrl: posterUrl ?? null,
    durationMs: durationMs ?? null,
    width: width ?? null,
    height: height ?? null,
  })),
  createdAt: m.createdAt.toISOString(),
});

/** Formats photo and video counts for the text-only copy of earlier turns. */
function describeAttachments(attachments: IAssistantAttachment[] | undefined): string {
  if (!attachments?.length) return '';
  const photos = attachments.filter((item) => item.kind === 'image').length;
  const videos = attachments.length - photos;
  const parts = [photos ? `${photos} photo${photos > 1 ? 's' : ''}` : '', videos ? `${videos} video${videos > 1 ? 's' : ''}` : ''];
  return `[The user shared ${parts.filter(Boolean).join(' and ')} here.]`;
}

const dataUrl = (data: Buffer, mimeType: string) => `data:${mimeType};base64,${data.toString('base64')}`;
const MAX_ATTACHMENTS = 4;

const toCreationDto = (c: { _id: unknown; prompt: string; url: string; createdAt: Date }): Creation => ({
  _id: String(c._id),
  prompt: c.prompt,
  url: c.url,
  createdAt: c.createdAt.toISOString(),
});

router.post(
  '/translate',
  aiLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(
      req,
      z.object({ text: z.string().trim().min(1).max(4000), targetLanguage: z.string().refine(isSupportedLanguage, 'Unsupported language') }),
    );
    const text = await withCredits(userIdOf(req), 'translate', () => translateText(body.text, body.targetLanguage));
    sendSuccess(res, 'Translated', { text, targetLanguage: body.targetLanguage });
  }),
);

router.get(
  '/assistant/threads',
  asyncHandler(async (req, res) => {
    sendSuccess(res, 'Topics', { threads: (await listThreads(userIdOf(req))).map(toThreadDto) });
  }),
);

router.post(
  '/assistant/threads',
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const { title } = parseBody(req, z.object({ title: z.string().trim().max(60).default('') }));
    if ((await AssistantThreadModel.countDocuments({ userId })) >= MAX_THREADS) {
      throw badRequest('VALIDATION_ERROR', `You can keep up to ${MAX_THREADS} topics. Delete one to start another.`);
    }
    // Reuse an untouched empty topic rather than piling up blank tabs.
    const blank = title ? null : await AssistantThreadModel.findOne({ userId, title: '' });
    if (blank && !(await AssistantMessageModel.exists({ threadId: blank._id }))) {
      sendSuccess(res, 'Topic created', { thread: toThreadDto(blank) }, 201);
      return;
    }
    const thread = await AssistantThreadModel.create({ userId, title });
    sendSuccess(res, 'Topic created', { thread: toThreadDto(thread) }, 201);
  }),
);

router.patch(
  '/assistant/threads/:id',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, z.object({ id: objectId }));
    const { title } = parseBody(req, z.object({ title: z.string().trim().min(1).max(60) }));
    const thread = await ownThread(userIdOf(req), id);
    thread.title = title;
    await thread.save();
    sendSuccess(res, 'Topic renamed', { thread: toThreadDto(thread) });
  }),
);

router.delete(
  '/assistant/threads/:id',
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const { id } = parseParams(req, z.object({ id: objectId }));
    await ownThread(userId, id);
    await AssistantMessageModel.deleteMany({ userId, threadId: id });
    await AssistantThreadModel.deleteOne({ _id: id, userId });
    sendSuccess(res, 'Topic deleted', { threads: (await listThreads(userId)).map(toThreadDto) });
  }),
);

router.get(
  '/assistant',
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const { threadId } = parseQuery(req, z.object({ threadId: objectId }));
    await ownThread(userId, threadId);
    const messages = await AssistantMessageModel.find({ userId, threadId }).sort({ createdAt: -1 }).limit(100);
    sendSuccess(res, 'Assistant history', { messages: messages.reverse().map(toAssistantDto) });
  }),
);

router.post(
  '/assistant',
  aiLimiter,
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const body = parseBody(
      req,
      z.object({
        threadId: objectId,
        message: z.string().trim().max(4000).default(''),
        attachments: z.array(z.string().min(1).max(300)).max(MAX_ATTACHMENTS).default([]),
        replyLanguage: z.string().refine(isSupportedLanguage, 'Unsupported language').nullish(),
        persona: z.enum(['aunty', 'uncle']).default('aunty'),
        /** A voice note (upload path) spoken to Sabi on the talk screen: heard and used as the question. */
        voice: z.string().min(1).max(300).optional(),
      }),
    );
    if (body.voice) {
      const note = await UploadModel.findOne({ userId: userIdOf(req), path: body.voice, kind: 'voice' });
      if (!note) throw badRequest('UPLOAD_INVALID', 'The voice note could not be found.');
      const heard = (await transcribeAudio(await readFile(note.path), 'talk.m4a', note.mimeType || 'audio/mp4')).text.trim();
      if (!heard) throw badRequest('NOTHING_HEARD', 'Sabi could not hear anything. Try again a bit closer.');
      body.message = [heard, body.message].filter(Boolean).join('\n').slice(0, 4000);
    }
    if (!body.message && body.attachments.length === 0) {
      throw badRequest('VALIDATION_ERROR', 'Write a message or add a photo or video.');
    }
    const user = await UserModel.findById(userId);
    if (!user) throw notFound('USER_NOT_FOUND', 'User not found');
    const thread = await ownThread(userId, body.threadId);

    // Only the sender's own photos and videos may be attached.
    const uploads = await UploadModel.find({ userId, path: { $in: body.attachments }, kind: { $in: ['image', 'video'] } });
    const byPath = new Map(uploads.map((upload) => [upload.path, upload]));
    if (byPath.size !== new Set(body.attachments).size) throw badRequest('UPLOAD_INVALID', 'An attachment could not be found.');
    const attachments: IAssistantAttachment[] = body.attachments.map((path) => {
      const upload = byPath.get(path)!;
      return {
        kind: upload.kind === 'video' ? 'video' : 'image',
        path: upload.path,
        url: upload.url,
        posterUrl: upload.posterUrl ?? null,
        durationMs: upload.durationMs ?? null,
        width: upload.width ?? null,
        height: upload.height ?? null,
      };
    });

    // Aunty Sabi costs credits; any failure from here on gives them back.
    const refund = await spendCredits(userId, 'assistant');
    res.once('finish', () => {
      if (res.statusCode >= 400) void refund();
    });

    // The newest question carries the actual pixels: photos whole, videos as frames plus a transcript.
    const images: NonNullable<AssistantTurn['images']> = [];
    const notes: string[] = [];
    for (const [index, attachment] of attachments.entries()) {
      const upload = byPath.get(attachment.path)!;
      const data = await readFile(attachment.path);
      if (attachment.kind === 'image') {
        images.push({ url: dataUrl(data, upload.mimeType), detail: 'auto' });
        notes.push(`Attachment ${index + 1}: a photo (image ${images.length}).`);
        continue;
      }
      const video = await videoForAnalysis(data);
      const first = images.length + 1;
      for (const frame of video.frames) images.push({ url: dataUrl(frame, 'image/jpeg'), detail: 'low' });
      let transcript = 'The video has no sound.';
      if (video.audio) {
        try {
          const heard = (await transcribeAudio(video.audio, 'video-audio.m4a', 'audio/mp4')).text;
          transcript = heard ? `Transcript of its sound: "${heard}"` : 'No speech could be heard in it.';
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          logger.warn('Could not transcribe a video for Aunty Sabi', error);
          transcript = 'Its sound could not be transcribed.';
        }
      }
      const seconds = Math.round(video.info.durationMs / 100) / 10;
      notes.push(
        `Attachment ${index + 1}: a ${seconds}-second video, shown as images ${first}-${images.length} in time order. ${transcript}`,
      );
    }

    const recent = await AssistantMessageModel.find({ userId, threadId: thread._id }).sort({ createdAt: -1 }).limit(HISTORY_WINDOW);
    const history: AssistantTurn[] = recent.reverse().map((item) => ({
      role: item.role,
      text: [item.content, describeAttachments(item.attachments)].filter(Boolean).join('\n') || '(empty)',
    }));
    const latestText = [body.message || '(The user sent only the attachments below, with no message.)', ...notes].join('\n');
    const reply = await assistantReply([...history, { role: 'user', text: latestText, images }], {
      userName: user.username ?? '',
      defaultLanguage: user.translationLanguage ?? 'pcm',
      replyLanguage: body.replyLanguage ?? null,
      persona: body.persona,
    });

    // Saved only once the reply exists, so a failed request leaves no dangling question.
    const question = await AssistantMessageModel.create({
      userId,
      threadId: thread._id,
      role: 'user',
      content: body.message,
      attachments,
    });
    const answer = await AssistantMessageModel.create({ userId, threadId: thread._id, role: 'assistant', content: reply });
    // A new topic is named after its first question; saving also moves it to the front of the list.
    if (!thread.title) {
      thread.title = (body.message && (await topicTitle(body.message))) || '';
    }
    thread.updatedAt = new Date();
    thread.markModified('updatedAt');
    await thread.save();
    sendSuccess(res, 'Assistant replied', {
      messages: [toAssistantDto(question), toAssistantDto(answer)],
      thread: toThreadDto(thread),
    });
  }),
);

router.post(
  '/assistant/speech',
  aiLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, z.object({ messageId: objectId, persona: z.enum(['aunty', 'uncle']) }));
    // Only the user's own Sabi replies are read aloud, so this cannot be used for free speech of any text.
    const reply = await AssistantMessageModel.findOne({ _id: body.messageId, userId: userIdOf(req), role: 'assistant' }).lean();
    if (!reply?.content) throw notFound('MESSAGE_NOT_FOUND', 'Message not found.');
    sendSuccess(res, 'Audio ready', { url: await sabiSpeech(body.persona, reply.content) });
  }),
);

router.delete(
  '/assistant',
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const { threadId } = parseQuery(req, z.object({ threadId: objectId }));
    await ownThread(userId, threadId);
    await AssistantMessageModel.deleteMany({ userId, threadId });
    sendSuccess(res, 'Assistant history cleared');
  }),
);

router.get(
  '/images',
  asyncHandler(async (req, res) => {
    const creations = await CreationModel.find({ userId: userIdOf(req) }).sort({ createdAt: -1 }).limit(60);
    sendSuccess(res, 'Creations retrieved', { creations: creations.map(toCreationDto) });
  }),
);

function utcDay(): { day: string; resetsAt: Date } {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  return { day: start.toISOString().slice(0, 10), resetsAt: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

async function studioQuota(userId: string): Promise<StudioQuota> {
  const { day, resetsAt } = utcDay();
  const usage = await StudioUsageModel.findOne({ userId, day });
  const used = usage?.images ?? 0;
  const limit = env.STUDIO_DAILY_IMAGE_LIMIT;
  return { used, limit, remaining: Math.max(0, limit - used), resetsAt: resetsAt.toISOString() };
}

/**
 * Takes one of today's image slots before calling the paid API. The counter only moves while it
 * is below the limit, so parallel requests cannot overshoot it.
 */
async function reserveStudioImage(userId: string): Promise<() => Promise<void>> {
  const { day } = utcDay();
  try {
    await StudioUsageModel.findOneAndUpdate(
      { userId, day, images: { $lt: env.STUDIO_DAILY_IMAGE_LIMIT } },
      { $inc: { images: 1 } },
      { upsert: true, new: true },
    );
  } catch (error) {
    // The upsert collides with today's full record when no slot is left.
    if ((error as { code?: number }).code === 11000) {
      throw new AppError(
        429,
        'DAILY_LIMIT_REACHED',
        `You can create ${env.STUDIO_DAILY_IMAGE_LIMIT} images a day. Come back tomorrow for more.`,
      );
    }
    throw error;
  }
  return async () => {
    await StudioUsageModel.updateOne({ userId, day, images: { $gt: 0 } }, { $inc: { images: -1 } });
  };
}

router.get(
  '/images/quota',
  asyncHandler(async (req, res) => {
    sendSuccess(res, 'Studio quota', { quota: await studioQuota(userIdOf(req)) });
  }),
);

async function storeCreation(userId: string, prompt: string, image: Buffer): Promise<Creation> {
  const stored = await saveFile(`creations/${userId}/${crypto.randomUUID()}.png`, image, 'image/png');
  // Registered as an upload so the picture can be used as a profile photo.
  await UploadModel.create({ userId, kind: 'image', ...stored });
  return toCreationDto(await CreationModel.create({ userId, prompt, url: stored.url, path: stored.path }));
}

/** A job older than this was cut off by a server restart. */
const STALE_JOB_MS = 5 * 60_000;

const toJobDto = (job: {
  _id: unknown;
  kind: 'generate' | 'edit';
  prompt: string;
  stage: 'painting' | 'saving';
  createdAt: Date;
}): StudioJob => ({
  _id: String(job._id),
  kind: job.kind,
  prompt: job.prompt,
  stage: job.stage,
  startedAt: job.createdAt.toISOString(),
});

/** Gives back the day's slot a job held, without going below zero. */
async function releaseSlot(userId: string, day: string) {
  await StudioUsageModel.updateOne({ userId, day, images: { $gt: 0 } }, { $inc: { images: -1 } });
}

/**
 * Takes one of today's slots, records the job and answers at once; the picture is made after the
 * response. Progress, the result or the failure reach the user over the socket, and the result is
 * kept in their creations even if the app is closed by then.
 */
async function startStudioJob(
  userId: string,
  kind: 'generate' | 'edit',
  prompt: string,
  makeImage: () => Promise<Buffer>,
): Promise<{ job: StudioJob; quota: StudioQuota }> {
  await reserveStudioImage(userId);
  const { day } = utcDay();
  let refund: () => Promise<void>;
  try {
    refund = await spendCredits(userId, 'studio');
  } catch (error) {
    await releaseSlot(userId, day);
    throw error;
  }
  const job = await StudioJobModel.create({ userId, kind, prompt, day });
  const jobId = String(job._id);

  void (async () => {
    try {
      const image = await makeImage();
      job.stage = 'saving';
      await job.save();
      emitToUser(userId, 'studio:progress', toJobDto(job));
      const creation = await storeCreation(userId, prompt, image);
      await StudioJobModel.deleteOne({ _id: job._id });
      emitToUser(userId, 'studio:done', { jobId, creation, quota: await studioQuota(userId) });
    } catch (error) {
      const known = error instanceof AppError;
      if (!known) logger.error('Studio job failed', error);
      await StudioJobModel.deleteOne({ _id: job._id }).catch(() => undefined);
      await releaseSlot(userId, day).catch(() => undefined);
      await refund();
      emitToUser(userId, 'studio:failed', {
        jobId,
        code: (known ? error.code : 'AI_FAILED') as ErrorCode,
        message: known ? error.message : 'The image could not be made. Please try again.',
        quota: await studioQuota(userId),
      });
    }
  })();

  return { job: toJobDto(job), quota: await studioQuota(userId) };
}

router.get(
  '/images/jobs',
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    // Jobs cut off by a restart never finish: drop them and give their slots back.
    const stale = await StudioJobModel.find({ userId, createdAt: { $lt: new Date(Date.now() - STALE_JOB_MS) } });
    for (const job of stale) {
      await StudioJobModel.deleteOne({ _id: job._id });
      await releaseSlot(userId, job.day);
    }
    const jobs = await StudioJobModel.find({ userId }).sort({ createdAt: -1 });
    sendSuccess(res, 'Studio jobs', { jobs: jobs.map(toJobDto), quota: await studioQuota(userId) });
  }),
);

router.post(
  '/images/generate',
  imageLimiter,
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const { prompt } = parseBody(req, z.object({ prompt: z.string().trim().min(3).max(1000) }));
    const started = await startStudioJob(userId, 'generate', prompt, () => generateImage(prompt));
    sendSuccess(res, 'Image started', started, 202);
  }),
);

router.post(
  '/images/edit',
  imageLimiter,
  uploadSingle,
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const { prompt } = parseBody(req, z.object({ prompt: z.string().trim().max(1000).default('') }));
    const { mimeType } = validateUpload('image', req.file);
    const source = req.file?.buffer ?? Buffer.alloc(0);
    const instruction = prompt || 'Create a polished, artistic variation of this image.';
    const started = await startStudioJob(userId, 'edit', instruction, () => editImage(source, mimeType, instruction));
    sendSuccess(res, 'Image started', started, 202);
  }),
);

router.delete(
  '/images/:id',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, z.object({ id: z.string().regex(/^[a-f0-9]{24}$/) }));
    const creation = await CreationModel.findOneAndDelete({ _id: id, userId: userIdOf(req) });
    if (!creation) throw notFound('NOT_FOUND', 'Image not found');
    await removeFile(creation.path);
    await UploadModel.deleteOne({ path: creation.path });
    sendSuccess(res, 'Image deleted');
  }),
);

export default router;
