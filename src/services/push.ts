import { env } from '../config/env';
import { atLeast } from '../utils/appVersion';
import { PushTokenModel } from '../models/PushToken';
import { UserModel } from '../models/User';
import type { AppLanguage, PushData } from '../types/shared';
import { logger } from '../utils/logger';
import { isForeground } from './presence';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const TOKEN_PATTERN = /^Expo(nent)?PushToken\[[^\]]{10,200}\]$/;

export const isExpoPushToken = (token: string) => TOKEN_PATTERN.test(token);

export async function registerPushToken(userId: string, token: string, platform: 'ios' | 'android', appVersion: string | null = null): Promise<void> {
  // A device that changes hands (sign out, sign in as someone else) moves its token to the new user.
  await PushTokenModel.updateOne({ token }, { userId, token, platform, appVersion }, { upsert: true });
}

export async function removePushToken(userId: string, token: string): Promise<void> {
  await PushTokenModel.deleteOne({ userId, token });
}

export async function removeAllPushTokens(userId: string): Promise<void> {
  await PushTokenModel.deleteMany({ userId });
}

type Strings = Record<'voiceNote' | 'photo' | 'video' | 'viewOnce' | 'incomingAudio' | 'incomingVideo' | 'missedCall' | 'scheduledSoon' | 'scheduledNow' | 'warning' | 'answer' | 'decline' | 'callsChannel' | 'newMessage' | 'captureScreenshot' | 'captureRecording' | 'groupInvite' | 'scheduledAccepted', string>;

/** Notification text in each app language; {name} is the other person. */
const STRINGS: Record<AppLanguage, Strings> = {
  en: {
    groupInvite: "{name} wants to add you to a group. Tap to accept or decline.",
    scheduledAccepted: "{name} accepted your call invitation.",
    captureScreenshot: "{name} tried to take a screenshot of your chat.",
    captureRecording: "{name} tried to record your chat screen.",
    newMessage: 'New message',
    video: 'Video',
    viewOnce: 'View once',
    voiceNote: 'Voice note',
    photo: 'Photo',
    incomingAudio: 'Incoming voice call',
    incomingVideo: 'Incoming video call',
    missedCall: 'Missed call from {name}',
    scheduledSoon: 'Your call with {name} starts in 5 minutes',
    scheduledNow: 'Your call with {name} is starting now',
    warning: 'You have a new account warning. Open the app to read it.',
    answer: 'Answer',
    decline: 'Decline',
    callsChannel: 'Calls',
  },
  fr: {
    groupInvite: "{name} veut vous ajouter à un groupe. Touchez pour accepter ou refuser.",
    scheduledAccepted: "{name} a accepté votre invitation d’appel.",
    captureScreenshot: "{name} a tenté une capture d'écran de votre discussion.",
    captureRecording: "{name} a tenté d'enregistrer l'écran de votre discussion.",
    newMessage: 'Nouveau message',
    video: 'Vidéo',
    viewOnce: 'Vue unique',
    voiceNote: 'Message vocal',
    photo: 'Photo',
    incomingAudio: 'Appel vocal entrant',
    incomingVideo: 'Appel vidéo entrant',
    missedCall: 'Appel manqué de {name}',
    scheduledSoon: 'Votre appel avec {name} commence dans 5 minutes',
    scheduledNow: 'Votre appel avec {name} commence maintenant',
    warning: 'Vous avez un nouvel avertissement. Ouvrez l’app pour le lire.',
    answer: 'Répondre',
    decline: 'Refuser',
    callsChannel: 'Appels',
  },
  es: {
    groupInvite: "{name} quiere añadirte a un grupo. Toca para aceptar o rechazar.",
    scheduledAccepted: "{name} aceptó tu invitación a la llamada.",
    captureScreenshot: "{name} intentó hacer una captura de tu chat.",
    captureRecording: "{name} intentó grabar la pantalla de tu chat.",
    newMessage: 'Nuevo mensaje',
    video: 'Vídeo',
    viewOnce: 'Ver una vez',
    voiceNote: 'Nota de voz',
    photo: 'Foto',
    incomingAudio: 'Llamada de voz entrante',
    incomingVideo: 'Videollamada entrante',
    missedCall: 'Llamada perdida de {name}',
    scheduledSoon: 'Tu llamada con {name} empieza en 5 minutos',
    scheduledNow: 'Tu llamada con {name} empieza ahora',
    warning: 'Tienes un nuevo aviso en tu cuenta. Abre la app para leerlo.',
    answer: 'Contestar',
    decline: 'Rechazar',
    callsChannel: 'Llamadas',
  },
  de: {
    groupInvite: "{name} möchte dich zu einer Gruppe hinzufügen. Tippe, um anzunehmen oder abzulehnen.",
    scheduledAccepted: "{name} hat deine Anrufeinladung angenommen.",
    captureScreenshot: "{name} hat versucht, einen Screenshot eures Chats zu machen.",
    captureRecording: "{name} hat versucht, euren Chat aufzunehmen.",
    newMessage: 'Neue Nachricht',
    video: 'Video',
    viewOnce: 'Einmal ansehen',
    voiceNote: 'Sprachnachricht',
    photo: 'Foto',
    incomingAudio: 'Eingehender Sprachanruf',
    incomingVideo: 'Eingehender Videoanruf',
    missedCall: 'Verpasster Anruf von {name}',
    scheduledSoon: 'Dein Anruf mit {name} beginnt in 5 Minuten',
    scheduledNow: 'Dein Anruf mit {name} beginnt jetzt',
    warning: 'Du hast eine neue Verwarnung. Öffne die App, um sie zu lesen.',
    answer: 'Annehmen',
    decline: 'Ablehnen',
    callsChannel: 'Anrufe',
  },
  yo: {
    groupInvite: "{name} fẹ́ fi ọ́ kún ẹgbẹ́ kan. Tẹ̀ láti gbà tàbí kọ̀.",
    scheduledAccepted: "{name} ti gba ìpè tí o pè é sí.",
    captureScreenshot: "{name} gbìyànjú láti ya àwòrán ìjíròrò yín.",
    captureRecording: "{name} gbìyànjú láti gba ojú-ìbòjú ìjíròrò yín sílẹ̀.",
    newMessage: 'Ìfiránṣẹ́ tuntun',
    video: 'Fídíò',
    viewOnce: 'Wò lẹ́ẹ̀kan',
    voiceNote: 'Ohùn tí a gbà sílẹ̀',
    photo: 'Àwòrán',
    incomingAudio: 'Ìpè ohùn ń wọlé',
    incomingVideo: 'Ìpè fídíò ń wọlé',
    missedCall: 'Ìpè tí o kò gbà láti ọ̀dọ̀ {name}',
    scheduledSoon: 'Ìpè rẹ pẹ̀lú {name} yóò bẹ̀rẹ̀ ní ìṣẹ́jú márùn-ún',
    scheduledNow: 'Ìpè rẹ pẹ̀lú {name} ti ń bẹ̀rẹ̀ báyìí',
    warning: 'O ní ìkìlọ̀ tuntun lórí àkọọ́lẹ̀ rẹ. Ṣí áàpù láti kà á.',
    answer: 'Gbà á',
    decline: 'Kọ̀ ọ́',
    callsChannel: 'Àwọn ìpè',
  },
  ig: {
    groupInvite: "{name} chọrọ itinye gị n'otu. Pịa ka ịnabata ma ọ bụ jụ.",
    scheduledAccepted: "{name} anabatala ọkpụkpọ oku i kpọrọ ya.",
    captureScreenshot: "{name} nwara iwere foto ihuenyo nke mkparịta ụka unu.",
    captureRecording: "{name} nwara idekọ ihuenyo mkparịta ụka unu.",
    newMessage: 'Ozi ọhụrụ',
    video: 'Vidiyo',
    viewOnce: 'Lee otu ugboro',
    voiceNote: 'Ozi olu',
    photo: 'Foto',
    incomingAudio: 'Oku olu na-abata',
    incomingVideo: 'Oku vidiyo na-abata',
    missedCall: 'Oku ị tụfuru site n’aka {name}',
    scheduledSoon: 'Oku gị na {name} ga-amalite n’ime nkeji ise',
    scheduledNow: 'Oku gị na {name} na-amalite ugbu a',
    warning: 'Ị nwere ịdọ aka ná ntị ọhụrụ. Mepee ngwa ahụ ka ị gụọ ya.',
    answer: 'Zaa',
    decline: 'Jụ',
    callsChannel: 'Oku',
  },
  ha: {
    groupInvite: "{name} na son saka ka cikin rukuni. Danna don karɓa ko ƙi.",
    scheduledAccepted: "{name} ya karɓi gayyatar kiran ka.",
    captureScreenshot: "{name} ya yi ƙoƙarin ɗaukar hoton hirarku.",
    captureRecording: "{name} ya yi ƙoƙarin naɗar allon hirarku.",
    newMessage: 'Sabon saƙo',
    video: 'Bidiyo',
    viewOnce: 'Kalli sau ɗaya',
    voiceNote: 'Saƙon murya',
    photo: 'Hoto',
    incomingAudio: 'Kiran murya mai shigowa',
    incomingVideo: 'Kiran bidiyo mai shigowa',
    missedCall: 'Kiran da ba ka amsa ba daga {name}',
    scheduledSoon: 'Kiranka da {name} zai fara cikin minti biyar',
    scheduledNow: 'Kiranka da {name} yana farawa yanzu',
    warning: 'Kana da sabon gargaɗi a asusunka. Buɗe manhajar don karanta shi.',
    answer: 'Amsa',
    decline: 'Ƙi',
    callsChannel: 'Kira',
  },
  pcm: {
    groupInvite: "{name} wan add you to one group. Tap to accept or decline.",
    scheduledAccepted: "{name} don accept your call invitation.",
    captureScreenshot: "{name} try screenshot una chat.",
    captureRecording: "{name} try record una chat screen.",
    newMessage: 'New message',
    video: 'Video',
    viewOnce: 'See am once',
    voiceNote: 'Voice note',
    photo: 'Foto',
    incomingAudio: 'Voice call dey enter',
    incomingVideo: 'Video call dey enter',
    missedCall: 'You miss call from {name}',
    scheduledSoon: 'Your call with {name} go start for 5 minutes time',
    scheduledNow: 'Your call with {name} don start now',
    warning: 'You get new warning for your account. Open the app make you read am.',
    answer: 'Answer',
    decline: 'Decline',
    callsChannel: 'Calls',
  },
};

export function pushText(language: AppLanguage | undefined, key: keyof Strings, name = ''): string {
  return (STRINGS[language ?? 'en'] ?? STRINGS.en)[key].replace('{name}', name);
}

export interface PushContent {
  title: string;
  body: string;
  data: PushData;
  /** Android channel, created by the app: messages, calls or reminders. */
  channelId: 'messages' | 'calls' | 'reminders' | 'updates';
  /** Replaces an earlier notification with the same id (for example, ringing → missed). */
  collapseId?: string;
  /** Seconds the push service keeps trying; 0 for calls, which are useless once late. */
  ttl?: number;
}

interface ExpoTicket {
  status: 'ok' | 'error';
  message?: string;
  details?: { error?: string };
}

/**
 * Sends a push to every device of `userId` unless the app is open on screen there, where the
 * live connection already shows it. Never throws: a failed push must not break the action.
 */
/** `minAppVersion`: only devices on that app version or newer (for pushes that open a newer screen). */
export async function pushToUser(userId: string, build: (language: AppLanguage) => PushContent, options: { evenIfOpen?: boolean; minAppVersion?: string } = {}): Promise<void> {
  try {
    if (!options.evenIfOpen && isForeground(userId)) return;
    const all = await PushTokenModel.find({ userId });
    const tokens = options.minAppVersion ? all.filter((entry) => atLeast(entry.appVersion, options.minAppVersion!)) : all;
    if (tokens.length === 0) return;
    const user = await UserModel.findById(userId).select('language');
    const content = build(user?.language ?? 'en');
    const messages = tokens.map((entry) => ({
      to: entry.token,
      title: content.title,
      body: content.body,
      data: content.data,
      sound: 'default',
      priority: 'high',
      channelId: content.channelId,
      ...(content.collapseId ? { collapseId: content.collapseId, tag: content.collapseId } : {}),
      ...(content.ttl !== undefined ? { ttl: content.ttl } : {}),
      ...(content.channelId === 'calls' ? { interruptionLevel: 'time-sensitive' } : {}),
    }));
    const response = await fetch(EXPO_PUSH_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${env.EXPO_ACCESS_TOKEN}` } : {}),
      },
      body: JSON.stringify(messages),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      logger.warn(`Expo push failed with status ${response.status}`);
      return;
    }
    const result = (await response.json()) as { data?: ExpoTicket[] };
    // Tokens of uninstalled apps are reported straight away; stop sending to them.
    const stale = (result.data ?? [])
      .map((ticket, index) => (ticket.details?.error === 'DeviceNotRegistered' ? tokens[index]?.token : null))
      .filter((token): token is string => Boolean(token));
    if (stale.length > 0) await PushTokenModel.deleteMany({ token: { $in: stale } });
  } catch (error) {
    logger.warn('Push notification could not be sent', error);
  }
}
