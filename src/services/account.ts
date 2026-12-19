import { AssistantMessageModel, AssistantThreadModel, CreationModel, StudioJobModel, StudioUsageModel } from '../models/Assistant';
import { MessageModel } from '../models/Message';
import { OtpModel } from '../models/Otp';
import { RefreshTokenModel } from '../models/RefreshToken';
import { ScheduledCallModel } from '../models/ScheduledCall';
import { UploadModel } from '../models/Upload';
import { UserModel } from '../models/User';
import { UserContactsModel } from '../models/UserContacts';
import { emitToUser } from '../socket/hub';
import { notFound } from '../utils/errors';
import { logger } from '../utils/logger';
import { removeCredits } from './credits';
import { ProProfileModel } from '../models/ProProfile';
import { removeAllPushTokens } from './push';
import { removeFile } from './storage';

/**
 * Deletes a user and everything linked to them: profile, contacts, chats (for both people in
 * them), files, call history, scheduled calls, Aunty Sabi topics and Studio pictures.
 */
export async function deleteAccount(userId: string): Promise<void> {
  const user = await UserModel.findById(userId);
  if (!user) throw notFound('USER_NOT_FOUND', 'User not found');

  // Photos, videos and voice notes already sent stay, so the people they went to can still see them.
  const sent = new Set(
    (await MessageModel.find({ senderId: userId, 'media.path': { $nin: [null, ''] } }).select('media.path media.posterPath').lean()).flatMap(
      (message) => [message.media?.path, message.media?.posterPath].filter((path): path is string => Boolean(path)),
    ),
  );
  const uploads = await UploadModel.find({ userId });
  for (const upload of uploads) {
    if (sent.has(upload.path)) continue;
    for (const path of [upload.path, upload.posterPath]) {
      if (path) await removeFile(path).catch((error: unknown) => logger.warn('Could not remove a file while deleting an account', error));
    }
  }

  const scheduled = await ScheduledCallModel.find({ status: 'scheduled', $or: [{ organizerId: userId }, { inviteeId: userId }] });

  await Promise.all([
    removeAllPushTokens(userId),
    removeCredits(userId),
    ProProfileModel.deleteOne({ userId }),
    UploadModel.deleteMany({ userId }),
    CreationModel.deleteMany({ userId }),
    StudioJobModel.deleteMany({ userId }),
    StudioUsageModel.deleteMany({ userId }),
    AssistantMessageModel.deleteMany({ userId }),
    AssistantThreadModel.deleteMany({ userId }),
    ScheduledCallModel.deleteMany({ $or: [{ organizerId: userId }, { inviteeId: userId }] }),
    UserContactsModel.deleteOne({ userId }),
    RefreshTokenModel.deleteMany({ userId }),
    OtpModel.deleteMany({ phoneNumber: user.phoneNumber }),
  ]);
  // Other people's address books keep the number, but no longer point at this account.
  await UserContactsModel.updateMany(
    { 'contacts.contactUserId': userId },
    { $set: { 'contacts.$[entry].contactUserId': null, 'contacts.$[entry].messagesArrayID': null } },
    { arrayFilters: [{ 'entry.contactUserId': userId }] },
  );
  // Chats and call history stay with the other people in them; the account itself becomes a nameplate
  // with no number, email, picture or sign-in, so the number can sign up again from scratch.
  await UserModel.updateOne(
    { _id: userId },
    {
      $set: { phoneNumber: `deleted:${userId}`, profilePictureUrl: null, transferPin: null, hasTransferPin: false, deletedAt: new Date(), lastSeen: null },
      $unset: { email: 1, handle: 1 },
    },
  );

  for (const call of scheduled) {
    const other = call.organizerId === userId ? call.inviteeId : call.organizerId;
    if (other) emitToUser(other, 'schedule:changed', { id: String(call._id), scheduledCall: null });
  }
  logger.info(`Account ${userId} deleted`);
}
