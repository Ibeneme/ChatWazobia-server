import { Schema, model, type HydratedDocument } from 'mongoose';
import type { Message as MessageDto, MessageStatus, MessageTranslation, MessageType } from '../types/shared';

export interface IMessage {
  messageId: string;
  messagesArrayID: string;
  type: MessageType;
  text: string;
  senderId: string;
  receiverId: string[];
  status: string;
  reactions: { reactorId: string; reaction: string }[];
  repliedMessageId?: string | null;
  repliedMessage?: string | null;
  media?: {
    url: string;
    path: string;
    mimeType: string;
    size: number;
    durationMs?: number | null;
    waveform: number[];
    width?: number | null;
    height?: number | null;
    posterUrl?: string | null;
    posterPath?: string | null;
  } | null;
  transcription?: { status: 'pending' | 'done' | 'failed'; text: string; language?: string | null } | null;
  /** language code -> { text, audioUrl }. Mixed because legacy documents hold arrays here. */
  translations: Record<string, unknown>;
  reactionTrue: boolean;
  editingTrue: boolean;
  deleteTrue: boolean;
  deletedAt?: Date | null;
  /** A deleted text message's words, kept for its sender to edit and resend within an hour. */
  deletedText?: string | null;
  /** The words a deleted message had, kept for accounts allowed to read deleted messages. */
  keptText?: string | null;
  replyTrue: boolean;
  /** Set on a copy of a team message announced to its parent group. */
  fromTeam: { groupId: string; name: string } | null;
  forwarded: boolean;
  gameInvite: { game: 'ayo'; code: string } | null;
  credits: { transferId: string; amount: number; recipients?: { userId: string; name: string }[] } | null;
  profileCard: { userId: string; name: string; handle: string | null; title: string; profilePictureUrl: string | null } | null;
  contactCard: { name: string; phoneNumber: string; userId: string | null; profilePictureUrl: string | null } | null;
  callLog: { callId: string; type: 'audio' | 'video'; outcome: 'missed' | 'declined' | 'completed'; durationSeconds: number } | null;
  captureNotice: { kind: 'screenshot' | 'recording' } | null;
  viewOnce: boolean;
  openedBy: string[];
  deliveredAt?: Date | null;
  readAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type MessageDoc = HydratedDocument<IMessage>;

const messageSchema = new Schema<IMessage>(
  {
    messageId: { type: String, required: true },
    messagesArrayID: { type: String, required: true },
    type: { type: String, enum: ['text', 'voice', 'image', 'video'], default: 'text' },
    text: { type: String, default: '' },
    senderId: { type: String, required: true },
    receiverId: [{ type: String }],
    status: { type: String, default: 'sent' },
    reactions: [{ _id: false, reactorId: { type: String }, reaction: { type: String } }],
    repliedMessageId: { type: String, default: null },
    repliedMessage: { type: String, default: null },
    media: {
      type: new Schema(
        {
          url: { type: String, required: true },
          path: { type: String, required: true },
          mimeType: { type: String, required: true },
          size: { type: Number, required: true },
          durationMs: { type: Number, default: null },
          waveform: { type: [Number], default: [] },
          width: { type: Number, default: null },
          height: { type: Number, default: null },
          posterUrl: { type: String, default: null },
          posterPath: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    transcription: {
      type: new Schema(
        {
          status: { type: String, enum: ['pending', 'done', 'failed'], required: true },
          text: { type: String, default: '' },
          language: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    translations: { type: Schema.Types.Mixed, default: {} },
    reactionTrue: { type: Boolean, default: false },
    editingTrue: { type: Boolean, default: false },
    deleteTrue: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
    deletedText: { type: String, default: null },
    keptText: { type: String, default: null },
    replyTrue: { type: Boolean, default: false },
    fromTeam: { type: new Schema({ groupId: String, name: String }, { _id: false }), default: null },
    forwarded: { type: Boolean, default: false },
    gameInvite: { type: new Schema({ game: { type: String, enum: ['ayo'] }, code: String }, { _id: false }), default: null },
    credits: {
      type: new Schema({ transferId: String, amount: Number, recipients: { type: [new Schema({ userId: String, name: String }, { _id: false })], default: undefined } }, { _id: false }),
      default: null,
    },
    profileCard: {
      type: new Schema({ userId: String, name: String, handle: { type: String, default: null }, title: String, profilePictureUrl: { type: String, default: null } }, { _id: false }),
      default: null,
    },
    contactCard: {
      type: new Schema({ name: String, phoneNumber: String, userId: { type: String, default: null }, profilePictureUrl: { type: String, default: null } }, { _id: false }),
      default: null,
    },
    captureNotice: {
      type: new Schema({ kind: { type: String, enum: ['screenshot', 'recording'] } }, { _id: false }),
      default: null,
    },
    callLog: {
      type: new Schema({ callId: String, type: { type: String, enum: ['audio', 'video'] }, outcome: { type: String, enum: ['missed', 'declined', 'completed'] }, durationSeconds: Number }, { _id: false }),
      default: null,
    },
    viewOnce: { type: Boolean, default: false },
    openedBy: { type: [String], default: [] },
    deliveredAt: { type: Date, default: null },
    readAt: { type: Date, default: null },
  },
  { timestamps: true, minimize: false },
);

// The previous server stored one copy per direction with the same messageId,
// so uniqueness is scoped to the conversation.
messageSchema.index({ messagesArrayID: 1, messageId: 1 }, { unique: true });
messageSchema.index({ messagesArrayID: 1, createdAt: -1 });
messageSchema.index({ receiverId: 1, status: 1 });

export const MessageModel = model<IMessage>('Message', messageSchema);

const STATUSES: readonly MessageStatus[] = ['pending', 'sent', 'delivered', 'read'];

function normalizeTranslations(value: unknown): Record<string, MessageTranslation> {
  const result: Record<string, MessageTranslation> = {};
  if (!value || typeof value !== 'object') return result;
  for (const [language, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const { text, audioUrl, voices } = entry as { text?: unknown; audioUrl?: unknown; voices?: unknown };
      if (typeof text === 'string') {
        const voiced: MessageTranslation['voices'] = {};
        if (voices && typeof voices === 'object') {
          for (const voice of ['aunty', 'uncle'] as const) {
            const url = (voices as Record<string, unknown>)[voice];
            if (typeof url === 'string') voiced[voice] = url;
          }
        }
        result[language] = { text, audioUrl: typeof audioUrl === 'string' ? audioUrl : null, voices: voiced };
      }
    }
  }
  return result;
}

/** A sender can take back a deleted text message, to edit and resend it, for this long. */
export const RECALL_WINDOW_MS = 60 * 60 * 1000;

export function toMessageDto(message: MessageDoc | (IMessage & { _id: unknown }), options: { revealDeleted?: boolean } = {}): MessageDto {
  const createdAt = message.createdAt ?? new Date();
  const status = STATUSES.includes(message.status as MessageStatus) ? (message.status as MessageStatus) : 'delivered';
  const deleted = Boolean(message.deleteTrue);
  // A view-once file is only handed out by openViewOnce, never with the message itself.
  const sealed = Boolean(message.viewOnce);
  return {
    _id: String(message._id),
    messageId: message.messageId,
    messagesArrayID: message.messagesArrayID,
    type: message.type ?? 'text',
    text: deleted ? '' : message.text ?? '',
    senderId: message.senderId,
    receiverId: message.receiverId ?? [],
    status,
    deliveredAt: message.deliveredAt ? new Date(message.deliveredAt).toISOString() : null,
    readAt: message.readAt ? new Date(message.readAt).toISOString() : null,
    reactions: deleted ? [] : (message.reactions ?? []).map(({ reactorId, reaction }) => ({ reactorId, reaction })),
    repliedMessageId: message.repliedMessageId || null,
    repliedMessage: message.repliedMessage || null,
    media:
      message.media && !deleted
        ? {
            url: sealed ? '' : message.media.url,
            path: sealed ? '' : message.media.path,
            mimeType: message.media.mimeType,
            size: message.media.size,
            durationMs: message.media.durationMs ?? null,
            waveform: message.media.waveform ?? [],
            width: message.media.width ?? null,
            height: message.media.height ?? null,
            posterUrl: sealed ? null : (message.media.posterUrl ?? null),
          }
        : null,
    transcription:
      message.transcription && !deleted
        ? {
            status: message.transcription.status,
            text: message.transcription.text ?? '',
            language: message.transcription.language ?? null,
          }
        : null,
    translations: deleted ? {} : normalizeTranslations(message.translations),
    reactionTrue: Boolean(message.reactionTrue),
    editingTrue: Boolean(message.editingTrue),
    deleteTrue: deleted,
    deletedAt: deleted && message.deletedAt ? message.deletedAt.toISOString() : null,
    // Only whether the sender may still take it back; the words themselves go out only to the sender, on request.
    recallUntil:
      deleted && message.deletedText && message.deletedAt ? new Date(message.deletedAt.getTime() + RECALL_WINDOW_MS).toISOString() : null,
    deletedOriginal:
      deleted && options.revealDeleted
        ? {
            text: message.keptText ?? message.deletedText ?? '',
            media:
              message.media && message.media.url
                ? {
                    url: message.media.url,
                    path: message.media.path,
                    mimeType: message.media.mimeType,
                    size: message.media.size,
                    durationMs: message.media.durationMs ?? null,
                    waveform: message.media.waveform ?? [],
                    width: message.media.width ?? null,
                    height: message.media.height ?? null,
                    posterUrl: message.media.posterUrl ?? null,
                  }
                : null,
          }
        : null,
    replyTrue: Boolean(message.replyTrue),
    viewOnce: sealed,
    openedBy: message.openedBy ?? [],
    gameInvite: message.gameInvite?.code ? { game: 'ayo', code: message.gameInvite.code } : null,
    credits:
      message.credits?.transferId && !deleted
        ? {
            transferId: message.credits.transferId,
            amount: message.credits.amount,
            ...(message.credits.recipients?.length ? { recipients: message.credits.recipients.map((r) => ({ userId: r.userId, name: r.name })) } : {}),
          }
        : null,
    profileCard:
      message.profileCard?.userId && !deleted
        ? {
            userId: message.profileCard.userId,
            name: message.profileCard.name ?? '',
            handle: message.profileCard.handle ?? null,
            title: message.profileCard.title ?? '',
            profilePictureUrl: message.profileCard.profilePictureUrl ?? null,
          }
        : null,
    contactCard:
      message.contactCard?.phoneNumber && !deleted
        ? {
            name: message.contactCard.name ?? '',
            phoneNumber: message.contactCard.phoneNumber,
            userId: message.contactCard.userId ?? null,
            profilePictureUrl: message.contactCard.profilePictureUrl ?? null,
          }
        : null,
    callLog: message.callLog?.callId
      ? { callId: message.callLog.callId, type: message.callLog.type, outcome: message.callLog.outcome, durationSeconds: message.callLog.durationSeconds ?? 0 }
      : null,
    captureNotice: message.captureNotice?.kind ? { kind: message.captureNotice.kind } : null,
    forwarded: Boolean(message.forwarded),
    fromTeam: message.fromTeam?.groupId ? { groupId: message.fromTeam.groupId, name: message.fromTeam.name } : null,
    createdAt: createdAt.toISOString(),
    updatedAt: (message.updatedAt ?? createdAt).toISOString(),
    timestamp: createdAt.getTime(),
  };
}
