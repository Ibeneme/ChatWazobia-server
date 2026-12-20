import { Schema, model, type HydratedDocument } from 'mongoose';

export type GroupRole = 'owner' | 'admin' | 'member';

export interface IGroupMember {
  userId: string;
  role: GroupRole;
  joinedAt: Date;
}

/**
 * A group chat. A team is a group whose `parentGroupId` points at the group it belongs to;
 * every team member is also a member of the parent group.
 */
export interface IJoinRequest {
  userId: string;
  requestedBy: string;
  requestedAt: Date;
}

/** Someone a member tried to add, whose setting asks them first. */
export interface IGroupInvite {
  userId: string;
  invitedBy: string;
  invitedAt: Date;
}

export interface IGroup {
  name: string;
  description: string;
  avatarUrl: string | null;
  parentGroupId: string | null;
  createdBy: string;
  members: IGroupMember[];
  /** When on, people added by members (not admins) wait for an admin to accept them. */
  approveMembers: boolean;
  requests: IJoinRequest[];
  invites: IGroupInvite[];
  /** The code in the group's invite link; null until someone first shares it. */
  inviteCode: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const memberSchema = new Schema<IGroupMember>(
  {
    userId: { type: String, required: true },
    role: { type: String, enum: ['owner', 'admin', 'member'], default: 'member' },
    joinedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const groupSchema = new Schema<IGroup>(
  {
    name: { type: String, required: true, trim: true, maxlength: 60 },
    description: { type: String, default: '', maxlength: 300 },
    avatarUrl: { type: String, default: null },
    parentGroupId: { type: String, default: null, index: true },
    createdBy: { type: String, required: true },
    members: { type: [memberSchema], default: [] },
    approveMembers: { type: Boolean, default: false },
    requests: {
      type: [new Schema<IJoinRequest>({ userId: { type: String, required: true }, requestedBy: { type: String, required: true }, requestedAt: { type: Date, default: Date.now } }, { _id: false })],
      default: [],
    },
    invites: {
      type: [new Schema<IGroupInvite>({ userId: { type: String, required: true }, invitedBy: { type: String, required: true }, invitedAt: { type: Date, default: Date.now } }, { _id: false })],
      default: [],
    },
    inviteCode: { type: String, default: null },
  },
  { timestamps: true },
);

groupSchema.index({ 'members.userId': 1 });
groupSchema.index({ 'invites.userId': 1 });
groupSchema.index({ inviteCode: 1 }, { unique: true, partialFilterExpression: { inviteCode: { $type: 'string' } } });

export type GroupDoc = HydratedDocument<IGroup>;
export const GroupModel = model<IGroup>('Group', groupSchema);

/** Conversation id of a group: "g" followed by its object id. */
export const groupChatId = (groupId: string): string => `g${groupId}`;
export const groupIdOfChat = (chatId: string): string | null => (/^g[a-f0-9]{24}$/.test(chatId) ? chatId.slice(1) : null);
export const MAX_GROUP_MEMBERS = 256;
