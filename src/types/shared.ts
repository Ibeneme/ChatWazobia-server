/**
 * Wire contract shared by the ChatWazobia server and mobile app.
 * This file is kept byte-identical in both projects:
 *   ChatWazobia-server/src/types/shared.ts
 *   ChatWazobia/src/types/shared.ts
 */

// ───────────────────────── REST envelope ─────────────────────────

export interface ApiEnvelope<T = unknown> {
  success: boolean;
  message: string;
  data: T | null;
  /** Human readable error detail (null on success). */
  error: string | null;
  /** Stable machine code used by the app for localisation. */
  code: ErrorCode | null;
  statusCode: number;
}

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'TOKEN_EXPIRED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'INVALID_PHONE'
  | 'OTP_INVALID'
  | 'OTP_EXPIRED'
  | 'OTP_TOO_MANY_ATTEMPTS'
  | 'OTP_COOLDOWN'
  | 'SMS_FAILED'
  | 'USER_NOT_FOUND'
  | 'USERNAME_TAKEN'
  | 'CONVERSATION_NOT_FOUND'
  | 'MESSAGE_NOT_FOUND'
  | 'NOT_ON_CHATWAZOBIA'
  | 'UPLOAD_INVALID'
  | 'NOTHING_HEARD'
  | 'BILLING_UNAVAILABLE'
  | 'BILLING_FAILED'
  | 'CANNOT_FORWARD'
  | 'RECALL_EXPIRED'
  | 'ACCOUNT_DELETED'
  | 'PHRASE_REQUIRED'
  | 'PHRASE_INCORRECT'
  | 'PHRASE_LOCKED'
  | 'UPLOAD_TOO_LARGE'
  | 'AI_UNAVAILABLE'
  | 'AI_FAILED'
  | 'CALL_NOT_FOUND'
  | 'CALL_BUSY'
  | 'SCREEN_BUSY'
  | 'CALL_UNAVAILABLE'
  | 'CALL_FULL'
  | 'DAILY_LIMIT_REACHED'
  | 'CREDITS_EXHAUSTED'
  | 'GAME_NOT_FOUND'
  | 'GAME_FULL'
  | 'NOT_YOUR_TURN'
  | 'ILLEGAL_MOVE'
  | 'ALREADY_OPENED'
  | 'HANDLE_TAKEN'
  | 'HANDLE_INVALID'
  | 'CANNOT_SEND_SELF'
  | 'CREDITS_INSUFFICIENT'
  | 'SEND_LIMIT_REACHED'
  | 'UNLIMITED_PLAN_SHARE'
  | 'PROFILE_NOT_SET'
  | 'PIN_REQUIRED'
  | 'PIN_INCORRECT'
  | 'PIN_LOCKED'
  | 'BLOCKED'
  | 'ALREADY_REPORTED'
  | 'PHONE_TAKEN'
  | 'EMAIL_TAKEN'
  | 'EMAIL_DISPOSABLE'
  | 'EMAIL_UNAVAILABLE'
  | 'SAME_VALUE'
  | 'NO_CHANGE_PENDING'
  | 'INTERNAL_ERROR';

// ───────────────────────── Domain models ─────────────────────────

export type AppLanguage = 'en' | 'fr' | 'es' | 'de' | 'yo' | 'ig' | 'ha' | 'pcm';

export interface User {
  _id: string;
  phoneNumber: string;
  /** Display name. Mirrors `username` (kept for backwards compatibility). */
  name: string;
  username: string;
  /** Unique @username (stored lowercase, without the @); null until chosen. */
  handle: string | null;
  /** A PIN is needed to send coins. */
  transferPinSet: boolean;
  /** Verified email, if added. */
  email: string | null;
  profilePictureUrl: string | null;
  role: 'user' | 'admin';
  newUser: boolean;
  /** Interface language. */
  language: AppLanguage;
  /** Language incoming messages and voice notes are translated into. */
  translationLanguage: string;
  /** Others see when I've read their messages (blue ticks). Off works both ways. */
  readReceipts: boolean;
  /** Who reads translated messages aloud. */
  readAloudVoice: SabiVoice;
  /** Promotional pushes from the team (tips, games); people can switch them off. */
  promoPushes: boolean;
  /** Can use the admin tools: pushes, reports, the daily plan. */
  isAdmin: boolean;
  autoTranslate: boolean;
  /** Chats kept at the top of the list, newest pin first. */
  pinnedChats: string[];
  /** Starred chats, for the Favourites filter. */
  favouriteChats: string[];
  /** Chats moved out of the main list into Archived. */
  archivedChats: string[];
  /** People whose calls stay at the top of the call log. */
  pinnedCallPeers: string[];
  /** People starred in the call log. */
  favouriteCallPeers: string[];
  /** People to chat with or call at once in an emergency, in my order (at most 5). */
  emergencyContacts: string[];
  /** Who may add me to a group straight away; anyone else sends an invitation I accept or decline. */
  groupAdds: GroupAddPolicy;
  /** People nearby may find me in TapConnect while the app is open. */
  tapDiscoverable: boolean;
  /** Hidden chats open only with my secret phrase. */
  hasHiddenPhrase: boolean;
  hiddenChatCount: number;
  /** Chats with message notifications off: chat id → ISO time the mute ends. */
  mutedChats: Record<string, string>;
  lastSeen: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSession {
  accessToken: string;
  refreshToken: string;
  user: User;
}

export interface LanguageOption {
  code: string;
  name: string;
  nativeName: string;
  /** Where it is spoken: GLOBAL, a country code (NG, GH, ZA, CM, BJ…) or an area (WA, NAF, SAF, AF). */
  regions?: string[];
}

export interface LanguagePerson {
  name: string;
  /** One short line on who they are. */
  note: string;
}

/** The details sheet about a language, written in the reader's app language. */
export interface LanguageDetails {
  /** Countries, and main states or regions, where it is spoken. */
  places: string[];
  speakers: string;
  origin: string;
  today: string;
  people: LanguagePerson[];
}

export interface DeviceContact {
  contactName: string;
  phoneNumber: string;
  recordID: string;
}

export interface ContactEntry extends DeviceContact {
  /** Set when the phone number belongs to a registered user. */
  contactUserId: string | null;
  /** Conversation id with that user (null when not registered). */
  messagesArrayID: string | null;
  contactImage: string | null;
  online: boolean;
  lastSeen: string | null;
}

/** OpenGraph details of a shared link. Any field may be missing; `domain` always exists. */
export interface LinkPreview {
  url: string;
  domain: string;
  title: string | null;
  description: string | null;
  image: string | null;
  siteName: string | null;
}

export interface GameInvite {
  game: 'ayo';
  code: string;
}

export type MessageType = 'text' | 'voice' | 'image' | 'video';
export type MessageStatus = 'pending' | 'sent' | 'delivered' | 'read';

export interface MessageReaction {
  reactorId: string;
  reaction: string;
}

export interface MessageMedia {
  url: string;
  path: string;
  mimeType: string;
  size: number;
  durationMs: number | null;
  /** 0..1 amplitude samples used to draw the voice-note waveform. */
  waveform: number[];
  width: number | null;
  height: number | null;
  /** First frame of a video. */
  posterUrl: string | null;
}

export interface MessageTranslation {
  text: string;
  /** Synthesised speech of the translation (created on demand). Older, plain voice. */
  audioUrl: string | null;
  /** The translation read aloud by Aunty Sabi or Uncle Sabi, made on demand. */
  voices: Partial<Record<SabiVoice, string>>;
}

/** Who reads translations aloud: Aunty Sabi (a Nigerian woman) or Uncle Sabi (a Nigerian man). */
export type SabiVoice = 'aunty' | 'uncle';

export interface Message {
  _id: string;
  messageId: string;
  messagesArrayID: string;
  type: MessageType;
  text: string;
  senderId: string;
  receiverId: string[];
  status: MessageStatus;
  reactions: MessageReaction[];
  repliedMessageId: string | null;
  repliedMessage: string | null;
  media: MessageMedia | null;
  /** Speech-to-text of a voice note. `status` tracks the async job. */
  transcription: {
    status: 'pending' | 'done' | 'failed';
    text: string;
    language: string | null;
  } | null;
  /** Keyed by language code. */
  translations: Record<string, MessageTranslation>;
  reactionTrue: boolean;
  editingTrue: boolean;
  deleteTrue: boolean;
  replyTrue: boolean;
  /** Set when a team message was also announced to its parent group. */
  fromTeam: { groupId: string; name: string } | null;
  /** Shown as "Forwarded" above the message. */
  forwarded: boolean;
  deletedAt?: string | null;
  /** Until then its sender can take a deleted text message back to edit and resend. */
  recallUntil?: string | null;
  /** A deleted message's original words and file, sent only to accounts allowed to read deleted messages. */
  deletedOriginal?: { text: string; media: MessageMedia | null } | null;
  /** An invitation to an online game table; the text says the same for older apps and previews. */
  gameInvite: GameInvite | null;
  /** ChatWazobia Coins sent with this message; posted only by the server after a transfer. */
  /** A coin transfer card. `amount` is what each person got; `recipients` is set in groups. */
  credits: { transferId: string; amount: number; recipients?: { userId: string; name: string }[] } | null;
  /** A professional profile card; a snapshot taken when it was shared. */
  profileCard: ProfileCard | null;
  /** A phone contact shared in the chat; userId is set when they're on ChatWazobia. */
  contactCard?: ContactCard | null;
  /** A call between the two people, logged in their chat: missed, declined, or how long it lasted. */
  callLog: CallLog | null;
  /** Someone in the chat tried to screenshot or record it; shown to everyone as a notice. */
  captureNotice?: { kind: 'screenshot' | 'recording' } | null;
  /** A photo or video each receiver can open once. Its address is never sent with the message. */
  viewOnce: boolean;
  /** Receivers who have opened a view-once message. */
  openedBy: string[];
  /** When it reached the other side, and when it was read (null until then). */
  deliveredAt: string | null;
  readAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** createdAt in epoch milliseconds. */
  timestamp: number;
}

export interface ConversationPeer {
  _id: string;
  name: string;
  phoneNumber: string;
  profilePictureUrl: string | null;
  online: boolean;
  lastSeen: string | null;
  /** Their account was deleted: the chat can be read, not written to or called. */
  deleted?: boolean;
}

export interface Conversation {
  messagesArrayID: string;
  /** For a group, `peer` describes the group itself (its id, name and picture). */
  peer: ConversationPeer;
  group: GroupSummary | null;
  lastMessage: Message | null;
  unreadCount: number;
  updatedAt: string;
}

export type CallType = 'audio' | 'video';
export interface CallLog {
  callId: string;
  type: 'audio' | 'video';
  outcome: 'missed' | 'declined' | 'completed';
  durationSeconds: number;
}

export type CallStatus =
  | 'ringing'
  | 'active'
  | 'ended'
  | 'missed'
  | 'rejected'
  | 'cancelled'
  | 'busy';

export interface CallRecord {
  _id: string;
  callId: string;
  type: CallType;
  status: CallStatus;
  callerId: string;
  calleeId: string;
  /** Direction relative to the requesting user. */
  direction: 'incoming' | 'outgoing';
  peer: ConversationPeer;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSeconds: number;
}

export interface CallSession {
  callId: string;
  type: CallType;
  status: CallStatus;
  callerId: string;
  calleeId: string;
  peer: ConversationPeer;
  startedAt: string;
}

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface UploadResult {
  url: string;
  path: string;
  mimeType: string;
  size: number;
  /** Videos only: a JPEG preview frame. */
  posterUrl?: string | null;
  /** Videos only. */
  durationMs?: number | null;
  width?: number | null;
  height?: number | null;
}

export type UploadKind = 'image' | 'voice' | 'avatar' | 'video';

export interface AssistantAttachment {
  kind: 'image' | 'video';
  url: string;
  posterUrl: string | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
}

/** One Aunty Sabi conversation, shown as a topic tab. */
export interface AssistantThread {
  _id: string;
  /** Empty until the first question names it. */
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface AssistantMessage {
  _id: string;
  threadId: string;
  role: 'user' | 'assistant';
  content: string;
  attachments: AssistantAttachment[];
  createdAt: string;
}

/** Studio image allowance for the current UTC day. */
export interface StudioQuota {
  used: number;
  limit: number;
  remaining: number;
  resetsAt: string;
}

export interface Creation {
  _id: string;
  prompt: string;
  url: string;
  createdAt: string;
}

/**
 * A Studio image still being made. It runs on the server, so the app may leave the Studio or close
 * while it works; the finished picture then appears in the user's creations.
 */
export interface StudioJob {
  _id: string;
  kind: 'generate' | 'edit';
  prompt: string;
  /** painting: the AI is drawing; saving: the picture is being stored. */
  stage: 'painting' | 'saving';
  startedAt: string;
}

// ───────────────────────── Socket.io contract ─────────────────────────

export type Ack<T = undefined> =
  | { ok: true; data: T }
  | { ok: false; code: ErrorCode; message: string };

export type AckFn<T = undefined> = (response: Ack<T>) => void;

export interface ContactCard {
  name: string;
  phoneNumber: string;
  userId: string | null;
  profilePictureUrl: string | null;
}

export interface SendMessagePayload {
  /** Client generated UUID; makes retries idempotent. */
  messageId: string;
  groupId: string;
  type?: MessageType;
  message?: string;
  /** Result of POST /api/uploads for voice and image messages. */
  media?: {
    path: string;
    durationMs?: number;
    waveform?: number[];
    width?: number;
    height?: number;
  };
  repliedMessageId?: string;
  gameInvite?: GameInvite;
  /** Share my professional profile as a card (needs a profile set up). */
  shareProfile?: boolean;
  /** Photos and videos only. */
  viewOnce?: boolean;
  /** In a team: also post this message to the parent group. Admins only. */
  alsoToParent?: boolean;
  /** Sends a copy of a message from a chat I'm in; type, text and media come from it. */
  forward?: { messagesArrayID: string; messageId: string };
  /** Share someone from my phone contacts as a card. */
  shareContact?: { name: string; phoneNumber: string; userId?: string };
}

// ───────────────────────── Credits ─────────────────────────

/** Free: Starter. Plus: Wazobia Plus ($9.99/mo). VIP: unlimited ($19.99/mo). */
export type CreditPlan = 'free' | 'plus' | 'vip';

/** Features that use credits. Games, plain chats and calls are always free. */
export type CreditAction = 'translate' | 'captions' | 'assistant' | 'studio';

export interface CreditBalance {
  plan: CreditPlan;
  /** Credits left today; null on an unlimited plan. */
  balance: number | null;
  /** Credits given each day; null on an unlimited plan. */
  allowance: number | null;
  /** ISO time of the next refill: midnight in Lagos (00:00 WAT). */
  resetsAt: string;
  costs: Record<CreditAction, number>;
  /** ChatWazobia Coins (CWC) received from others. They never reset and are used once today's credits run out. */
  coins: number;
  /** What can be sent to someone right now: today's credits plus coins, within the daily sending limit. */
  shareable: number;
  /** Most CWC that can be sent per Lagos day. */
  dailySendLimit: number;
  /** ISO time a paid plan ends unless it renews; null on free. */
  planUntil?: string | null;
  /** The paid plan renews by itself each month. */
  renewing?: boolean;
  /** Payments are switched on, so plans can be bought in the app. */
  billing?: boolean;
}

export interface CreditTransfer {
  transferId: string;
  fromUserId: string;
  toUserId: string;
  amount: number;
  createdAt: string;
}

/** Someone found by @username or phone number. */
export interface UserLookup {
  _id: string;
  name: string;
  handle: string | null;
  profilePictureUrl: string | null;
}

export interface ProfileLink {
  label: string;
  url: string;
}

export interface ProfileField {
  label: string;
  value: string;
}

/** A digital business card. */
export interface ProProfile {
  title: string;
  bio: string;
  website: string | null;
  socials: ProfileLink[];
  /** Null hides the phone number. */
  phone: string | null;
  email: string | null;
  fields: ProfileField[];
  updatedAt: string;
}

/** A profile as others see it. */
export interface PublicProProfile extends ProProfile {
  userId: string;
  name: string;
  handle: string | null;
  profilePictureUrl: string | null;
}

/** What a shared profile card shows before it is opened. */
export interface ProfileCard {
  userId: string;
  name: string;
  handle: string | null;
  title: string;
  profilePictureUrl: string | null;
}

/** What a tapped push notification opens. */
export type PushData =
  | { kind: 'message'; groupId: string }
  /** Labels let the phone ring natively, in the right language, when the app is closed. */
  | { kind: 'call'; callId: string; answerLabel?: string; declineLabel?: string; channelName?: string }
  | { kind: 'groupCall'; callId: string; groupId: string }
  | { kind: 'missedCall'; callId: string }
  | { kind: 'scheduledCall'; scheduledCallId: string }
  /** A message from the team; `route` is the screen it opens, such as /games. */
  | { kind: 'announcement'; route?: string }
  | { kind: 'warning' };

export type CallSignal =
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | {
      kind: 'candidate';
      candidate: string;
      sdpMid: string | null;
      sdpMLineIndex: number | null;
    };

export type CallEndReason =
  | 'hangup'
  | 'rejected'
  | 'cancelled'
  | 'missed'
  | 'busy'
  | 'disconnected'
  | 'failed';

/** A call inside a group or team. Everyone connects to everyone (up to GROUP_CALL_MAX people). */
export interface GroupCallSession {
  callId: string;
  /** The group's or team's conversation id ("g" + group id); empty for a conference, which has no group. */
  messagesArrayID: string;
  groupName: string;
  type: CallType;
  hostId: string;
  /** People in the call now. */
  participants: ConversationPeer[];
  /** People still being rung. */
  ringingIds: string[];
  startedAt: string;
}

export const GROUP_CALL_MAX = 8;

export interface ClientToServerEvents {
  updateContacts: (
    payload: { contacts: DeviceContact[] },
    ack?: AckFn<ContactEntry[]>,
  ) => void;
  joinGroup: (payload: { groupId: string }, ack?: AckFn) => void;
  leaveGroup: (payload: { groupId: string }) => void;
  sendMessage: (payload: SendMessagePayload, ack?: AckFn<Message>) => void;
  editMessage: (
    payload: { messageId: string; message: string },
    ack?: AckFn<Message>,
  ) => void;
  deleteMessage: (payload: { messageId: string }, ack?: AckFn) => void;
  /** A deleted text message's words, back to its sender within an hour. */
  recallMessage: (payload: { messageId: string }, ack?: AckFn<{ text: string }>) => void;
  reactToMessage: (
    payload: { messageId: string; reaction: string | null },
    ack?: AckFn<Message>,
  ) => void;
  translateMessage: (
    payload: { messageId: string; targetLanguage?: string },
    ack?: AckFn<Message>,
  ) => void;
  markDelivered: (payload: { messageIds: string[] }) => void;
  markRead: (payload: { groupId: string }) => void;
  openViewOnce: (payload: { messagesArrayID: string; messageId: string }, ack?: AckFn<{ url: string; mimeType: string }>) => void;
  /** `activity` recording: holding the mic for a voice note (shown as "recording…" instead of "typing…"). */
  typing: (payload: { groupId: string; isTyping: boolean; activity?: 'typing' | 'recording' }) => void;
  captureAttempt: (payload: { groupId: string; kind: 'screenshot' | 'recording' }, ack?: (result: Ack<void>) => void) => void;
  getPresence: (
    payload: { userIds: string[] },
    ack: AckFn<PresencePayload[]>,
  ) => void;
  'call:initiate': (
    payload: { callId: string; calleeId: string; type: CallType },
    ack?: AckFn<CallSession>,
  ) => void;
  'call:accept': (payload: { callId: string }, ack?: AckFn<CallSession>) => void;
  'gcall:start': (
    payload: { callId: string; groupId: string; type: CallType; memberIds: string[] },
    ack?: AckFn<GroupCallSession>,
  ) => void;
  /** Turns an answered one-to-one call into a conference and rings the people picked. */
  'gcall:conference': (
    payload: { callId: string; fromCallId: string; type: CallType; memberIds: string[] },
    ack?: AckFn<GroupCallSession>,
  ) => void;
  /** Rings more people into a group call or conference I'm in. */
  'gcall:invite': (payload: { callId: string; memberIds: string[] }, ack?: AckFn<GroupCallSession>) => void;
  'gcall:join': (payload: { callId: string }, ack?: AckFn<GroupCallSession>) => void;
  'gcall:decline': (payload: { callId: string }) => void;
  'gcall:leave': (payload: { callId: string }) => void;
  'gcall:signal': (payload: { callId: string; to: string; signal: CallSignal }) => void;
  'gcall:media': (payload: { callId: string; muted: boolean; cameraOff: boolean }) => void;
  'call:reaction': (payload: { callId: string; emoji: string }, ack?: (result: Ack<void>) => void) => void;
  'gcall:reaction': (payload: { callId: string; emoji: string }, ack?: (result: Ack<void>) => void) => void;
  'call:screen': (payload: { callId: string; on: boolean }, ack?: (result: Ack<void>) => void) => void;
  'gcall:screen': (payload: { callId: string; on: boolean }, ack?: (result: Ack<void>) => void) => void;
  'call:videoRequest': (payload: { callId: string }, ack?: (result: Ack<void>) => void) => void;
  'call:videoAnswer': (payload: { callId: string; allow: boolean }, ack?: (result: Ack<void>) => void) => void;
  'call:screenRequest': (payload: { callId: string }, ack?: (result: Ack<{ status: 'granted' | 'asked' }>) => void) => void;
  'gcall:screenRequest': (payload: { callId: string }, ack?: (result: Ack<{ status: 'granted' | 'asked' }>) => void) => void;
  'call:screenAnswer': (payload: { callId: string; userId: string; allow: boolean }, ack?: (result: Ack<void>) => void) => void;
  'gcall:screenAnswer': (payload: { callId: string; userId: string; allow: boolean }, ack?: (result: Ack<void>) => void) => void;
  'gcall:current': (payload: { groupId: string }, ack?: AckFn<GroupCallSession | null>) => void;
  'call:reject': (payload: { callId: string }) => void;
  'call:cancel': (payload: { callId: string }) => void;
  'call:end': (payload: { callId: string }) => void;
  /** Sent every few seconds while connected, so a call that silently broke is closed. */
  'call:heartbeat': (payload: { callId: string }) => void;
  /** Sent after (re)connecting: the call this app is really on, or null. Others of mine are closed. */
  'call:sync': (payload: { callId: string | null }) => void;
  'call:signal': (payload: { callId: string; signal: CallSignal }) => void;
  'call:media': (payload: {
    callId: string;
    muted: boolean;
    cameraOff: boolean;
  }) => void;
  /** Turns captions of the other person's speech on or off for me. */
  'call:captions': (payload: { callId: string; on: boolean }) => void;
  /** Something I said, transcribed on my phone: partial while I talk, final at each pause. */
  'call:caption': (payload: { callId: string; segmentId: string; text: string; final: boolean }) => void;
  /** Online Ayo: wait for the next free player. */
  'ayo:quick': (payload: Record<string, never>, ack?: AckFn<AyoMatch>) => void;
  /** Online Ayo: open a private table and get a code to share. */
  'ayo:create': (payload: Record<string, never>, ack?: AckFn<AyoMatch>) => void;
  /** Online Ayo: sit at a friend's table using their code. */
  'ayo:join': (payload: { code: string }, ack?: AckFn<AyoMatch>) => void;
  'ayo:move': (payload: { matchId: string; pit: number }, ack?: AckFn<AyoMatch>) => void;
  /** Stops waiting, or resigns a game in progress. */
  'ayo:leave': (payload: { matchId: string }, ack?: AckFn) => void;
  /** The game I am in, if any (after reopening the app). */
  'ayo:current': (payload: Record<string, never>, ack?: AckFn<AyoMatch | null>) => void;
  /** The app moved to the foreground (true) or the background (false); decides who gets push notifications. */
  'app:state': (payload: { active: boolean }) => void;
  /** TapConnect: show me to people nearby and list them. */
  /** `spot`: where this phone is, so only people within 50 m match. Kept in memory, never shown. */
  'tap:open': (payload: { fields: TapField[]; spot?: TapSpot }, ack?: AckFn<TapPerson[]>) => void;
  /** This phone's location, sent while the app is open so people nearby can find it. */
  'tap:here': (payload: TapSpot, ack?: AckFn) => void;
  'tap:close': (payload: Record<string, never>, ack?: AckFn) => void;
  /** Ask someone nearby to exchange details; they must accept first. */
  'tap:request': (payload: { to: string; fields: TapField[] }, ack?: AckFn<{ requestId: string }>) => void;
  /** Accept (sharing my chosen details back) or decline; accepting returns the sender's card. */
  'tap:respond': (payload: { requestId: string; accept: boolean; fields: TapField[] }, ack?: AckFn<TapCard | null>) => void;
  'tap:cancel': (payload: { requestId: string }, ack?: AckFn) => void;
}

/** A detail someone can choose to share through TapConnect. */
/** A phone's location for TapConnect: degrees, and how sure it is in metres. */
export interface TapSpot {
  lat: number;
  lng: number;
  accuracy: number;
}

export type TapField = 'name' | 'phone' | 'photo' | 'username';

/** How a person with TapConnect open appears to people nearby. */
export interface TapPerson {
  userId: string;
  name: string;
  username: string | null;
  photoUrl: string | null;
  /** Last four digits of their phone, only when they chose to share their number. */
  phoneTail: string | null;
}

/** The details someone shared after both people approved; only the chosen ones are set. */
export interface TapCard {
  userId: string;
  fields: TapField[];
  name?: string;
  username?: string | null;
  photoUrl?: string | null;
  phoneNumber?: string;
}

export interface TapRequest {
  requestId: string;
  from: TapPerson;
  fields: TapField[];
}

export interface PresencePayload {
  userId: string;
  online: boolean;
  lastSeen: string | null;
}

export interface MessageStatusPayload {
  messagesArrayID: string;
  messageIds: string[];
  status: MessageStatus;
  at: string;
}

export interface ServerToClientEvents {
  /** TapConnect: who is nearby right now. */
  'tap:nearby': (people: TapPerson[]) => void;
  'tap:incoming': (request: TapRequest) => void;
  /** The person I asked accepted (with their card) or declined, or the request timed out. */
  'tap:result': (payload: { requestId: string; accepted: boolean; card: TapCard | null }) => void;
  /** The sender cancelled a request I had not answered. */
  'tap:cancelled': (payload: { requestId: string }) => void;
  contactsUpdated: (contacts: ContactEntry[]) => void;
  /** Emitted for new messages and for any later change to a message. */
  newMessage: (message: Message) => void;
  messageDeleted: (payload: { messageId: string; messagesArrayID: string }) => void;
  messageStatus: (payload: MessageStatusPayload) => void;
  messageOpened: (payload: { messagesArrayID: string; messageId: string; userId: string }) => void;
  conversationUpdated: (conversation: Conversation) => void;
  /** You left or were removed from a group, or it was deleted. */
  conversationRemoved: (payload: { messagesArrayID: string }) => void;
  /** A group's members, roles or teams changed. */
  groupUpdated: (payload: { groupId: string }) => void;
  /** My group invitations changed (a new one, or one answered elsewhere). */
  groupInvitations: () => void;
  typing: (payload: { groupId: string; userId: string; isTyping: boolean; activity?: 'typing' | 'recording' }) => void;
  /** Someone in this chat tried to screenshot or record it. */
  captureAttempt: (payload: { groupId: string; userId: string; name: string; kind: 'screenshot' | 'recording' }) => void;
  presence: (payload: PresencePayload) => void;
  userUpdated: (user: User) => void;
  /** A new message from the official ChatWazobia AI chat. */
  'official:message': (message: OfficialMessage) => void;
  /** The official chat was made public or private, or a message was removed: load it again. */
  'official:changed': () => void;
  'studio:progress': (job: StudioJob) => void;
  /** Sent after credits are spent or refilled. */
  'credits:update': (payload: CreditBalance) => void;
  /** A new warning about my behaviour. */
  'warning:new': (warning: AccountWarning) => void;
  'studio:done': (payload: { jobId: string; creation: Creation; quota: StudioQuota }) => void;
  'studio:failed': (payload: { jobId: string; code: ErrorCode; message: string; quota: StudioQuota }) => void;
  'call:incoming': (session: CallSession) => void;
  'gcall:incoming': (session: GroupCallSession) => void;
  /** Who is in a group's call changed; null when it ended. Sent to every member of the group. */
  'gcall:state': (payload: { messagesArrayID: string; session: GroupCallSession | null }) => void;
  'gcall:joined': (payload: { callId: string; peer: ConversationPeer }) => void;
  'gcall:left': (payload: { callId: string; userId: string }) => void;
  'gcall:signal': (payload: { callId: string; from: string; signal: CallSignal }) => void;
  'gcall:media': (payload: { callId: string; userId: string; muted: boolean; cameraOff: boolean }) => void;
  /** Someone in the call reacted with a quick emoji. */
  'call:reaction': (payload: { callId: string; userId: string; emoji: string }) => void;
  'gcall:reaction': (payload: { callId: string; userId: string; emoji: string }) => void;
  'call:screen': (payload: { callId: string; userId: string; on: boolean }) => void;
  'gcall:screen': (payload: { callId: string; userId: string; on: boolean }) => void;
  'call:screenAsk': (payload: { callId: string; userId: string }) => void;
  'call:videoAsk': (payload: { callId: string; userId: string }) => void;
  'call:videoAnswer': (payload: { callId: string; allow: boolean }) => void;
  'gcall:screenAsk': (payload: { callId: string; userId: string }) => void;
  'call:screenAnswer': (payload: { callId: string; allow: boolean }) => void;
  'gcall:screenAnswer': (payload: { callId: string; allow: boolean }) => void;
  /** Stop ringing for this call (answered elsewhere, declined, timed out, or ended). */
  'gcall:stopRinging': (payload: { callId: string }) => void;
  /** The person I'm on a one-to-one call with turned it into a conference: move across. */
  'gcall:upgrade': (payload: { fromCallId: string; session: GroupCallSession }) => void;
  'call:ringing': (payload: { callId: string }) => void;
  'call:accepted': (payload: { callId: string }) => void;
  'call:ended': (payload: {
    callId: string;
    reason: CallEndReason;
    durationSeconds: number;
  }) => void;
  'call:signal': (payload: {
    callId: string;
    fromUserId: string;
    signal: CallSignal;
  }) => void;
  'call:media': (payload: {
    callId: string;
    userId: string;
    muted: boolean;
    cameraOff: boolean;
  }) => void;
  /** The other person wants captions of what I say (start or stop transcribing my microphone). */
  'call:captions': (payload: { callId: string; userId: string; on: boolean }) => void;
  'call:caption': (payload: CallCaption) => void;
  /** A scheduled call was booked with me, changed or cancelled. */
  'schedule:changed': (payload: { scheduledCall: ScheduledCall | null; id: string }) => void;
  /** A scheduled call starts soon (`soon`) or now (`due`). */
  'schedule:reminder': (payload: { scheduledCall: ScheduledCall; when: 'soon' | 'due' }) => void;
  /** Any change to an online Ayo game I am in. */
  'ayo:match': (match: AyoMatch) => void;
}

/** A call booked for later. */
export interface ScheduledCall {
  _id: string;
  type: CallType;
  /** ISO time the call is booked for. */
  at: string;
  note: string;
  /** True when I booked it; false when someone booked it with me. */
  mine: boolean;
  /** The other person. `peer` is set when they are on ChatWazobia. */
  peer: ConversationPeer | null;
  contactName: string;
  contactPhone: string;
}

/** A scheduled call as its invite link shows it. */
export interface ScheduledCallInvite {
  _id: string;
  type: CallType;
  at: string;
  note: string;
  organizer: ConversationPeer;
  /** I booked it. */
  mine: boolean;
  /** It is already in my calls. */
  accepted: boolean;
  /** Someone else already took this invitation. */
  taken: boolean;
  cancelled: boolean;
}

export interface ScheduleCallInput {
  type: CallType;
  at: string;
  note?: string;
  contactName: string;
  contactPhone: string;
  /** The contact's user id when they are on ChatWazobia. */
  inviteeId?: string | null;
}

/** A caption of the other person's speech. Partial ones show their own words; final ones are translated. */
export interface CallCaption {
  callId: string;
  segmentId: string;
  /** In the listener's translation language once final. */
  text: string;
  /** What was actually said, once final. */
  original: string | null;
  final: boolean;
}

/** Short-lived key for the phone's own speech-to-text link. */
export interface CaptionToken {
  clientSecret: string;
  expiresAt: number;
  model: string;
}

// ───────────────────────── Online Ayo ─────────────────────────

export interface AyoSeat {
  userId: string;
  name: string;
  profilePictureUrl: string | null;
}

/** The board as the referee sees it; the same shape as `AyoState` in the shared rules. */
export interface AyoBoard {
  pits: number[];
  stores: [number, number];
  turn: 0 | 1;
  plies: number;
  sinceCapture: number;
  winner: 0 | 1 | 'draw' | null;
}

export interface AyoLastMove {
  by: 0 | 1;
  pit: number;
  sown: number[];
  captured: number[];
  capturedSeeds: number;
}

export type AyoEndReason = 'score' | 'resigned' | 'timeout' | 'left';

export interface AyoMatch {
  matchId: string;
  /** Private tables only: the code a friend types to join. */
  code: string | null;
  status: 'waiting' | 'playing' | 'over';
  /** Seat 0 plays the near row first. Seat 1 is empty while waiting. */
  seats: [AyoSeat, AyoSeat | null];
  board: AyoBoard;
  lastMove: AyoLastMove | null;
  /** When the player to move runs out of time. */
  turnEndsAt: string | null;
  turnSeconds: number;
  endReason: AyoEndReason | null;
}

export type GroupRole = 'owner' | 'admin' | 'member';

/** What a conversation list needs to know about a group or team. */
export interface GroupSummary {
  _id: string;
  name: string;
  memberCount: number;
  myRole: GroupRole;
  parentGroupId: string | null;
  parentName: string | null;
}

export interface GroupMember {
  user: ConversationPeer;
  role: GroupRole;
  joinedAt: string;
}

export interface GroupTeam {
  _id: string;
  messagesArrayID: string;
  name: string;
  memberCount: number;
  isMember: boolean;
}

export interface GroupDetail extends GroupSummary {
  messagesArrayID: string;
  description: string;
  avatarUrl: string | null;
  members: GroupMember[];
  teams: GroupTeam[];
  /** Members' additions wait for an admin. */
  approveMembers: boolean;
  /** People waiting to join; only admins see them. */
  requests: GroupJoinRequest[];
  createdAt: string;
}

/** Who can add me to a group without asking: everyone, only people in my contacts, or nobody. */
export type GroupAddPolicy = 'everyone' | 'contacts' | 'nobody';

/** What an invite link or an invitation shows before you join. */
export interface GroupInvitePreview {
  groupId: string;
  messagesArrayID: string;
  name: string;
  description: string;
  avatarUrl: string | null;
  memberCount: number;
  /** A few members, for faces on the invite. */
  sample: ConversationPeer[];
  isMember: boolean;
  /** Joining waits for an admin. */
  needsApproval: boolean;
  /** I already asked to join and am waiting. */
  requested: boolean;
}

/** Someone wanted to add me to a group, but my setting asks me first. */
export interface GroupInvitation {
  group: GroupInvitePreview;
  invitedBy: { _id: string; name: string };
  invitedAt: string;
}

export interface GroupJoinRequest {
  user: ConversationPeer;
  requestedBy: { _id: string; name: string };
  requestedAt: string;
}

export type ReportReason = 'spam' | 'scam' | 'harassment' | 'hate' | 'inappropriate' | 'impersonation' | 'other';

/** A warning about my behaviour, shown in the app. */
export interface AccountWarning {
  _id: string;
  reason: ReportReason;
  message: string;
  source: 'auto' | 'team';
  read: boolean;
  createdAt: string;
}

// ---- Admin tools ----

export type AdminRoute = '/games' | '/games/ludo' | '/games/whot' | '/games/ayo' | '/games/danfo-run' | '/games/words' | '/games/scoreboard' | '/chats' | '/credits' | '/';

export interface AdminOverview {
  users: number;
  /** People with a phone that can get pushes. */
  reachable: number;
  openReports: number;
  warnings: number;
  maxPerDay: number;
  routes: AdminRoute[];
}

export interface AdminPerson {
  _id: string;
  name: string;
  handle: string | null;
  phoneNumber?: string;
  profilePictureUrl: string | null;
}

export interface AdminPush {
  _id: string;
  title: string;
  body: string;
  route: string;
  audience: 'all' | 'selected';
  reached: number;
  /** Sent by the daily plan rather than by hand. */
  automatic: boolean;
  createdAt: string;
}

export interface PlanSlot {
  slotId?: string;
  /** HH:MM, Lagos time. */
  time: string;
  /** auto: a game invitation picked each day, in each person's language. custom: the admin's text. */
  mode: 'auto' | 'custom';
  title: string;
  body: string;
  route: AdminRoute;
}

export interface MarketingPlan {
  enabled: boolean;
  timezone: string;
  slots: PlanSlot[];
}

export interface PushDraft {
  title: string;
  body: string;
  route: AdminRoute;
  time: string;
}

export interface AdminReport {
  _id: string;
  reason: ReportReason;
  note: string;
  messageText: string | null;
  status: 'open' | 'reviewed';
  createdAt: string;
  reporter: AdminPerson;
  target: AdminPerson;
  /** Reports ever made about this person, and warnings they have had. */
  targetReports: number;
  targetWarnings: number;
}

/** A message from the official ChatWazobia AI chat (read-only). */
export interface OfficialMessage {
  _id: string;
  text: string;
  createdAt: string;
}

/** The official chat as I see it: hidden until it's public, unless I'm an admin or tester. */
export interface OfficialSummary {
  visible: boolean;
  name: string;
  last: OfficialMessage | null;
  unread: number;
}

/** Admin view of the official chat's settings. */
export interface OfficialSettings {
  public: boolean;
  testers: { _id: string; name: string; handle: string | null; phoneNumber: string; profilePictureUrl: string | null }[];
}
