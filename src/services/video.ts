import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import ffmpegPath from 'ffmpeg-static';
import { AppError } from '../utils/errors';
import { logger } from '../utils/logger';

export interface VideoInfo {
  durationMs: number;
  width: number | null;
  height: number | null;
  hasAudio: boolean;
}

function binary(): string {
  if (!ffmpegPath) throw new AppError(503, 'AI_UNAVAILABLE', 'Video processing is not available on this server.');
  return ffmpegPath;
}

/** Runs ffmpeg. `tolerateExit` is for `ffmpeg -i` alone, which exits non-zero but still prints the stream details. */
function run(args: string[], timeoutMs = 60_000, tolerateExit = false): Promise<{ stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(binary(), args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, _stdout, stderr) => {
      if (error && !tolerateExit) reject(Object.assign(error, { stderr: String(stderr) }));
      else resolve({ stderr: String(stderr) });
    });
  });
}

const probeArgs = (input: string) => ['-hide_banner', '-i', input];

/** Writes the video to a private temp folder, runs the work, and always cleans up. */
async function withTempVideo<T>(data: Buffer, work: (input: string, dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-video-'));
  const input = path.join(dir, `input-${crypto.randomUUID()}`);
  try {
    await fs.writeFile(input, data);
    return await work(input, dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function parseInfo(stderr: string): VideoInfo {
  const duration = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const durationMs = duration
    ? Math.round((Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])) * 1000)
    : 0;
  const size = /Stream #[^\n]*Video:[^\n]*?\s(\d{2,5})x(\d{2,5})[\s,]/.exec(stderr);
  // Phones record portrait video as landscape frames plus a rotation flag.
  const rotated = /rotation of -?90(\.0+)? degrees|rotate\s*:\s*-?90/.test(stderr);
  const w = size ? Number(size[1]) : null;
  const h = size ? Number(size[2]) : null;
  return {
    durationMs,
    width: rotated ? h : w,
    height: rotated ? w : h,
    hasAudio: /Stream #[^\n]*Audio:/.test(stderr),
  };
}

export async function probeVideo(data: Buffer): Promise<VideoInfo> {
  return withTempVideo(data, async (input) => parseInfo((await run(probeArgs(input), 30_000, true)).stderr));
}

/** A JPEG poster frame from about a third of a second in, for chat previews. */
export async function videoPoster(data: Buffer): Promise<Buffer> {
  return withTempVideo(data, async (input, dir) => {
    const output = path.join(dir, 'poster.jpg');
    await run(['-hide_banner', '-loglevel', 'error', '-ss', '0.3', '-i', input, '-frames:v', '1', '-vf', 'scale=720:-2', '-q:v', '4', '-y', output]).catch(
      // Very short clips have nothing at 0.3 s; take the first frame instead.
      () => run(['-hide_banner', '-loglevel', 'error', '-i', input, '-frames:v', '1', '-vf', 'scale=720:-2', '-q:v', '4', '-y', output]),
    );
    return fs.readFile(output);
  });
}

/**
 * What a vision model needs to understand a clip: evenly spaced still frames and, when the clip
 * has sound, its audio track as M4A for transcription.
 */
export async function videoForAnalysis(
  data: Buffer,
  frameCount = 6,
): Promise<{ info: VideoInfo; frames: Buffer[]; audio: Buffer | null }> {
  return withTempVideo(data, async (input, dir) => {
    const info = parseInfo((await run(probeArgs(input), 30_000, true)).stderr);
    const seconds = Math.max(info.durationMs / 1000, 0.5);
    const frames: Buffer[] = [];
    for (let index = 0; index < frameCount; index += 1) {
      const at = ((index + 0.5) * seconds) / frameCount;
      const output = path.join(dir, `frame-${index}.jpg`);
      try {
        await run(['-hide_banner', '-loglevel', 'error', '-ss', at.toFixed(2), '-i', input, '-frames:v', '1', '-vf', 'scale=768:-2', '-q:v', '5', '-y', output]);
        frames.push(await fs.readFile(output));
      } catch (error) {
        logger.warn(`Could not extract frame ${index} at ${at.toFixed(2)}s`, error);
      }
    }
    let audio: Buffer | null = null;
    if (info.hasAudio) {
      const output = path.join(dir, 'audio.m4a');
      try {
        await run(['-hide_banner', '-loglevel', 'error', '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'aac', '-b:a', '64k', '-y', output], 120_000);
        audio = await fs.readFile(output);
      } catch (error) {
        logger.warn('Could not extract the audio track', error);
      }
    }
    if (frames.length === 0) throw new AppError(400, 'UPLOAD_INVALID', 'This video could not be read.');
    return { info, frames, audio };
  });
}
