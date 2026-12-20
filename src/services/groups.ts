import { randomBytes } from 'crypto';

import { FEATURE_VERSIONS } from '../utils/appVersion';
import { ConversationModel } from '../models/Conversation';
import { GroupModel, MAX_GROUP_MEMBERS, groupChatId, type GroupDoc, type GroupRole } from '../models/Group';
import { MessageModel } from '../models/Message';
import { UserModel } from '../models/User';
import { UserContactsModel } from '../models/UserContacts';
import { emitToUser, emitToUsers } from '../socket/hub';
import type { GroupDetail, GroupInvitation, GroupInvitePreview, GroupSummary } from '../types/shared';
import { badRequest, forbidden, notFound } from '../utils/errors';
import { handleRemovedFromGroup } from './groupCalls';
import { notifyConversation, toPeer } from './chat';
import { pushText, pushToUser } from './push';

const RANK: Record<GroupRole, number> = { owner: 3, admin: 2, member: 1 };

const memberIds = (group: GroupDoc): string[] => group.members.map((member) => member.userId);
const roleOf = (group: GroupDoc, userId: string): GroupRole | null => group.members.find((member) => member.userId === userId)?.role ?? null;

async function loadGroup(groupId: string): Promise<GroupDoc> {
  const group = /^[a-f0-9]{24}$/.test(groupId) ? await GroupModel.findById(groupId) : null;
  if (!group) throw notFound('CONVERSATION_NOT_FOUND', 'Group not found.');
  return group;
}

function requireRole(group: GroupDoc, userId: string, least: GroupRole): GroupRole {
  const role = roleOf(group, userId);
  if (!role) throw forbidden('You are not in this group.');
  if (RANK[role] < RANK[least]) throw forbidden('Only group admins can do that.');
  return role;
}

export async function groupSummary(group: GroupDoc, userId: string): Promise<GroupSummary> {
  const parent = group.parentGroupId ? await GroupModel.findById(group.parentGroupId).select('name') : null;
  return {
    _id: String(group._id),
    name: group.name,
    memberCount: group.members.length,
    myRole: roleOf(group, userId) ?? 'member',
    parentGroupId: group.parentGroupId,
    parentName: parent?.name ?? null,
  };
}

/** Existing user ids out of a list, without duplicates or the caller. */
async function realUsers(ids: string[], except: string): Promise<string[]> {
  const unique = [...new Set(ids)].filter((id) => id !== except && /^[a-f0-9]{24}$/.test(id));
  const found = await UserModel.find({ _id: { $in: unique }, deletedAt: null }).select('_id');
  return found.map((user) => String(user._id));
}

/** Keeps the group's conversation participants in step with its members and tells everyone. */
async function syncConversation(group: GroupDoc, alsoTell: string[] = []): Promise<void> {
  const messagesArrayID = groupChatId(String(group._id));
  await ConversationModel.updateOne(
    { messagesArrayID },
    { $set: { participants: memberIds(group).sort() }, $setOnInsert: { messagesArrayID, lastMessageAt: new Date() } },
    { upsert: true },
  );
  await notifyConversation(messagesArrayID, memberIds(group));
  const removed = alsoTell.filter((id) => !memberIds(group).includes(id));
  if (removed.length) emitToUsers(removed, 'conversationRemoved', { messagesArrayID });
}

export async function createGroup(
  userId: string,
  input: { name: string; description?: string; memberIds: string[]; parentGroupId?: string },
): Promise<GroupDetail> {
  let others = await realUsers(input.memberIds, userId);
  if (input.parentGroupId) {
    const parent = await loadGroup(input.parentGroupId);
    if (parent.parentGroupId) throw badRequest('VALIDATION_ERROR', 'Teams cannot have their own teams.');
    requireRole(parent, userId, 'admin');
    // Team members come from the parent group.
    const inParent = new Set(memberIds(parent));
    others = others.filter((id) => inParent.has(id));
  }
  // In a new group (not a team), people whose setting asks first get an invitation instead.
  const { direct, ask } = input.parentGroupId ? { direct: others, ask: [] as string[] } : await splitByPolicy(userId, others);
  others = direct;
  if (others.length + 1 > MAX_GROUP_MEMBERS) throw badRequest('VALIDATION_ERROR', `A group can have up to ${MAX_GROUP_MEMBERS} members.`);
  const now = new Date();
  const group = await GroupModel.create({
    name: input.name.trim(),
    description: input.description?.trim() ?? '',
    parentGroupId: input.parentGroupId ?? null,
    createdBy: userId,
    members: [{ userId, role: 'owner', joinedAt: now }, ...others.map((id) => ({ userId: id, role: 'member' as const, joinedAt: now }))],
    invites: ask.map((id) => ({ userId: id, invitedBy: userId, invitedAt: now })),
  });
  await syncConversation(group);
  void tellInvited(group, ask, userId);
  if (group.parentGroupId) await tellParent(group.parentGroupId);
  return getGroup(userId, String(group._id));
}

/** Refreshes the parent group's info for its members, so its team list stays current. */
async function tellParent(parentGroupId: string): Promise<void> {
  const parent = await GroupModel.findById(parentGroupId);
  if (parent) emitToUsers(memberIds(parent), 'groupUpdated', { groupId: parentGroupId });
}

export async function getGroup(userId: string, groupId: string): Promise<GroupDetail> {
  const group = await loadGroup(groupId);
  if (!roleOf(group, userId)) throw forbidden('You are not in this group.');
  const admin = RANK[roleOf(group, userId)!] >= RANK.admin;
  const requestIds = admin ? group.requests.flatMap((request) => [request.userId, request.requestedBy]) : [];
  const [users, teams, summary] = await Promise.all([
    UserModel.find({ _id: { $in: [...memberIds(group), ...requestIds] } }),
    group.parentGroupId ? Promise.resolve([]) : GroupModel.find({ parentGroupId: String(group._id) }).sort({ createdAt: 1 }),
    groupSummary(group, userId),
  ]);
  const byId = new Map(users.map((user) => [String(user._id), user]));
  const members = [...group.members]
    .sort((a, b) => RANK[b.role] - RANK[a.role] || a.joinedAt.getTime() - b.joinedAt.getTime())
    .map((member) => ({ user: toPeer(byId.get(member.userId) ?? null, member.userId), role: member.role, joinedAt: member.joinedAt.toISOString() }));
  return {
    ...summary,
    messagesArrayID: groupChatId(String(group._id)),
    description: group.description,
    avatarUrl: group.avatarUrl,
    members,
    teams: teams.map((team) => ({
      _id: String(team._id),
      messagesArrayID: groupChatId(String(team._id)),
      name: team.name,
      memberCount: team.members.length,
      isMember: team.members.some((member) => member.userId === userId),
    })),
    approveMembers: Boolean(group.approveMembers),
    requests: admin
      ? group.requests.map((request) => ({
          user: toPeer(byId.get(request.userId) ?? null, request.userId),
          requestedBy: { _id: request.requestedBy, name: byId.get(request.requestedBy)?.username ?? '' },
          requestedAt: request.requestedAt.toISOString(),
        }))
      : [],
    createdAt: group.createdAt.toISOString(),
  };
}

export async function updateGroup(userId: string, groupId: string, input: { name?: string; description?: string; approveMembers?: boolean }): Promise<GroupDetail> {
  const group = await loadGroup(groupId);
  requireRole(group, userId, 'admin');
  if (input.name !== undefined) group.name = input.name.trim();
  if (input.description !== undefined) group.description = input.description.trim();
  if (input.approveMembers !== undefined) group.approveMembers = input.approveMembers;
  await group.save();
  await syncConversation(group);
  if (group.parentGroupId) await tellParent(group.parentGroupId);
  else {
    const teams = await GroupModel.find({ parentGroupId: groupId });
    await Promise.all(teams.map((team) => syncConversation(team)));
  }
  return getGroup(userId, groupId);
}

/**
 * Adds people. Admins add straight away; other members too, unless the group approves new members,
 * in which case their picks wait as requests for an admin. Returns how many were added and requested.
 */
export async function addMembers(userId: string, groupId: string, ids: string[]): Promise<GroupDetail & { added: number; requested: number; invited: number }> {
  const group = await loadGroup(groupId);
  const mine = requireRole(group, userId, 'member');
  let fresh = (await realUsers(ids, userId)).filter((id) => !memberIds(group).includes(id));
  if (group.parentGroupId) {
    const parent = await loadGroup(group.parentGroupId);
    const inParent = new Set(memberIds(parent));
    fresh = fresh.filter((id) => inParent.has(id));
  }
  if (group.members.length + fresh.length > MAX_GROUP_MEMBERS) throw badRequest('VALIDATION_ERROR', `A group can have up to ${MAX_GROUP_MEMBERS} members.`);
  const now = new Date();
  if (group.approveMembers && RANK[mine] < RANK.admin) {
    const waiting = new Set(group.requests.map((request) => request.userId));
    const asked = fresh.filter((id) => !waiting.has(id));
    group.requests.push(...asked.map((id) => ({ userId: id, requestedBy: userId, requestedAt: now })));
    await group.save();
    tellAdmins(group);
    return { ...(await getGroup(userId, groupId)), added: 0, requested: asked.length, invited: 0 };
  }
  const { direct, ask } = group.parentGroupId ? { direct: fresh, ask: [] as string[] } : await splitByPolicy(userId, fresh);
  const invited = addInvites(group, ask, userId, now);
  group.members.push(...direct.map((id) => ({ userId: id, role: 'member' as const, joinedAt: now })));
  // Anyone added directly no longer needs a request or an invitation.
  group.requests = group.requests.filter((request) => !direct.includes(request.userId));
  group.invites = group.invites.filter((invite) => !direct.includes(invite.userId));
  await group.save();
  if (direct.length) await syncConversation(group);
  void tellInvited(group, invited, userId);
  if (group.parentGroupId && direct.length) await tellParent(group.parentGroupId);
  return { ...(await getGroup(userId, groupId)), added: direct.length, requested: 0, invited: invited.length };
}

/** Lets the group's admins see new requests at once. */
function tellAdmins(group: GroupDoc): void {
  const admins = group.members.filter((member) => RANK[member.role] >= RANK.admin).map((member) => member.userId);
  emitToUsers(admins, 'groupUpdated', { groupId: String(group._id) });
}

/** An admin accepts or declines someone waiting to join. */
export async function answerRequest(userId: string, groupId: string, targetId: string, accept: boolean): Promise<GroupDetail> {
  const group = await loadGroup(groupId);
  requireRole(group, userId, 'admin');
  if (!group.requests.some((request) => request.userId === targetId)) throw notFound('USER_NOT_FOUND', 'That request is no longer waiting.');
  const request = group.requests.find((entry) => entry.userId === targetId)!;
  group.requests = group.requests.filter((entry) => entry.userId !== targetId);
  let joining = accept && !memberIds(group).includes(targetId);
  // Added by a member (not asked by themselves through a link): their own setting still applies.
  if (joining && !group.parentGroupId && request.requestedBy !== targetId) {
    const { ask } = await splitByPolicy(request.requestedBy, [targetId]);
    if (ask.length) {
      joining = false;
      const invited = addInvites(group, ask, request.requestedBy, new Date());
      void tellInvited(group, invited, request.requestedBy);
    }
  }
  if (joining) {
    if (group.members.length + 1 > MAX_GROUP_MEMBERS) throw badRequest('VALIDATION_ERROR', `A group can have up to ${MAX_GROUP_MEMBERS} members.`);
    group.members.push({ userId: targetId, role: 'member', joinedAt: new Date() });
  }
  await group.save();
  if (joining) {
    await syncConversation(group);
    if (group.parentGroupId) await tellParent(group.parentGroupId);
  }
  tellAdmins(group);
  return getGroup(userId, groupId);
}

export async function setRole(userId: string, groupId: string, targetId: string, role: 'admin' | 'member'): Promise<GroupDetail> {
  const group = await loadGroup(groupId);
  const mine = requireRole(group, userId, 'admin');
  const target = group.members.find((member) => member.userId === targetId);
  if (!target) throw notFound('USER_NOT_FOUND', 'This person is not in the group.');
  if (target.role === 'owner') throw forbidden('The owner’s role cannot be changed.');
  if (target.role === 'admin' && mine !== 'owner') throw forbidden('Only the owner can change an admin.');
  target.role = role;
  await group.save();
  await syncConversation(group);
  return getGroup(userId, groupId);
}

/** Takes someone out of a group (an admin removing them, or leaving yourself), and out of its teams. */
export async function removeMember(userId: string, groupId: string, targetId: string): Promise<GroupDetail | null> {
  const group = await loadGroup(groupId);
  const leaving = userId === targetId;
  const mine = requireRole(group, userId, leaving ? 'member' : 'admin');
  const target = group.members.find((member) => member.userId === targetId);
  if (!target) throw notFound('USER_NOT_FOUND', 'This person is not in the group.');
  if (!leaving && RANK[target.role] >= RANK[mine]) throw forbidden('You cannot remove someone with the same or a higher role.');

  group.members = group.members.filter((member) => member.userId !== targetId);
  if (group.members.length === 0) {
    await deleteGroupTree(group);
    return null;
  }
  // A group always keeps an owner: the longest-serving admin, or else member, takes over.
  if (target.role === 'owner') {
    const next = [...group.members].sort((a, b) => RANK[b.role] - RANK[a.role] || a.joinedAt.getTime() - b.joinedAt.getTime())[0]!;
    next.role = 'owner';
  }
  await group.save();
  await syncConversation(group, [targetId]);
  handleRemovedFromGroup(targetId, String(group._id));

  if (group.parentGroupId) await tellParent(group.parentGroupId);
  else {
    const teams = await GroupModel.find({ parentGroupId: groupId, 'members.userId': targetId });
    for (const team of teams) await removeMember(targetId, String(team._id), targetId).catch(() => undefined);
  }
  return leaving ? null : getGroup(userId, groupId);
}

async function deleteGroupTree(group: GroupDoc): Promise<void> {
  const teams = group.parentGroupId ? [] : await GroupModel.find({ parentGroupId: String(group._id) });
  for (const doomed of [...teams, group]) {
    const messagesArrayID = groupChatId(String(doomed._id));
    const conversation = await ConversationModel.findOne({ messagesArrayID });
    await Promise.all([MessageModel.deleteMany({ messagesArrayID }), ConversationModel.deleteOne({ messagesArrayID }), doomed.deleteOne()]);
    if (conversation) emitToUsers(conversation.participants, 'conversationRemoved', { messagesArrayID });
  }
  if (group.parentGroupId) await tellParent(group.parentGroupId);
}

/** Joins a team of a group you are in; anyone in the parent group may join its teams. */
export async function joinTeam(userId: string, teamId: string): Promise<GroupDetail> {
  const team = await loadGroup(teamId);
  if (!team.parentGroupId) throw badRequest('VALIDATION_ERROR', 'Only teams can be joined this way.');
  const parent = await loadGroup(team.parentGroupId);
  if (!roleOf(parent, userId)) throw forbidden('Join the group first.');
  if (!roleOf(team, userId)) {
    team.members.push({ userId, role: 'member', joinedAt: new Date() });
    await team.save();
    await syncConversation(team);
    await tellParent(team.parentGroupId);
  }
  return getGroup(userId, teamId);
}

/* -------------------------------------------------------------------------- */
/* Who can add me, invitations and invite links                               */
/* -------------------------------------------------------------------------- */

/**
 * Splits people into those the adder may put in a group straight away and those whose setting
 * ("contacts" when the adder isn't in their contacts, or "nobody") asks them first.
 */
export async function splitByPolicy(adderId: string, ids: string[]): Promise<{ direct: string[]; ask: string[] }> {
  if (ids.length === 0) return { direct: [], ask: [] };
  const users = await UserModel.find({ _id: { $in: ids } }).select('groupAdds');
  const policy = new Map(users.map((user) => [String(user._id), user.groupAdds ?? 'everyone']));
  const contactsOnly = ids.filter((id) => policy.get(id) === 'contacts');
  let knowsAdder = new Set<string>();
  if (contactsOnly.length) {
    const books = await UserContactsModel.find({ userId: { $in: contactsOnly }, 'contacts.contactUserId': adderId }).select('userId');
    knowsAdder = new Set(books.map((book) => String(book.userId)));
  }
  const direct: string[] = [];
  const ask: string[] = [];
  for (const id of ids) {
    const setting = policy.get(id) ?? 'everyone';
    if (setting === 'everyone' || (setting === 'contacts' && knowsAdder.has(id))) direct.push(id);
    else ask.push(id);
  }
  return { direct, ask };
}

/** Records invitations for people not yet invited; returns who is newly invited. */
function addInvites(group: GroupDoc, ids: string[], invitedBy: string, at: Date): string[] {
  const waiting = new Set(group.invites.map((invite) => invite.userId));
  const fresh = ids.filter((id) => !waiting.has(id) && !memberIds(group).includes(id));
  group.invites.push(...fresh.map((id) => ({ userId: id, invitedBy, invitedAt: at })));
  return fresh;
}

/** Tells newly invited people at once, and with a push if the app is closed. */
async function tellInvited(group: GroupDoc, ids: string[], invitedBy: string): Promise<void> {
  if (ids.length === 0) return;
  const inviter = await UserModel.findById(invitedBy).select('username');
  const name = inviter?.username ?? '';
  for (const id of ids) {
    emitToUser(id, 'groupInvitations');
    void pushToUser(id, (language) => ({
      title: group.name,
      body: pushText(language, 'groupInvite', name),
      data: { kind: 'announcement', route: '/groups/invitations' },
      channelId: 'messages',
      collapseId: `group-invite-${String(group._id)}`,
    }), { minAppVersion: FEATURE_VERSIONS.groupInvitations });
  }
}

/** A group as an invite shows it, with no phone numbers: anyone holding the link sees this. */
async function previewOf(group: GroupDoc, userId: string): Promise<GroupInvitePreview> {
  const sampleIds = group.members.slice(0, 5).map((member) => member.userId);
  const users = await UserModel.find({ _id: { $in: sampleIds } });
  const byId = new Map(users.map((user) => [String(user._id), user]));
  return {
    groupId: String(group._id),
    messagesArrayID: groupChatId(String(group._id)),
    name: group.name,
    description: group.description,
    avatarUrl: group.avatarUrl,
    memberCount: group.members.length,
    sample: sampleIds.map((id) => ({ ...toPeer(byId.get(id) ?? null, id), phoneNumber: '' })),
    isMember: Boolean(roleOf(group, userId)),
    needsApproval: Boolean(group.approveMembers),
    requested: group.requests.some((request) => request.userId === userId),
  };
}

async function groupByCode(code: string): Promise<GroupDoc> {
  const group = /^[A-Za-z0-9_-]{8,32}$/.test(code) ? await GroupModel.findOne({ inviteCode: code }) : null;
  if (!group) throw notFound('NOT_FOUND', 'This invite link is no longer valid.');
  return group;
}

/** What the website shows for a group invite link to someone not signed in: no member details. */
export async function publicGroupInvite(code: string): Promise<{ name: string; description: string; avatarUrl: string | null; memberCount: number; needsApproval: boolean }> {
  const group = await groupByCode(code);
  return { name: group.name, description: group.description ?? '', avatarUrl: group.avatarUrl ?? null, memberCount: group.members.length, needsApproval: Boolean(group.approveMembers) };
}

/** The group's invite link code; any member can share it, only admins can make a new one. */
export async function groupInviteCode(userId: string, groupId: string, reset: boolean): Promise<string> {
  const group = await loadGroup(groupId);
  requireRole(group, userId, reset ? 'admin' : 'member');
  if (!group.inviteCode || reset) {
    group.inviteCode = randomBytes(9).toString('base64url');
    await group.save();
  }
  return group.inviteCode!;
}

export async function previewInvite(userId: string, code: string): Promise<GroupInvitePreview> {
  return previewOf(await groupByCode(code), userId);
}

/** Joins through a link: straight in, or as a request when the group approves new members. */
export async function joinByInvite(userId: string, code: string): Promise<GroupInvitePreview & { status: 'joined' | 'requested' }> {
  const group = await groupByCode(code);
  if (roleOf(group, userId)) return { ...(await previewOf(group, userId)), status: 'joined' };
  if (group.approveMembers) {
    if (!group.requests.some((request) => request.userId === userId)) {
      group.requests.push({ userId, requestedBy: userId, requestedAt: new Date() });
      await group.save();
      tellAdmins(group);
    }
    return { ...(await previewOf(group, userId)), status: 'requested' };
  }
  if (group.members.length + 1 > MAX_GROUP_MEMBERS) throw badRequest('VALIDATION_ERROR', `A group can have up to ${MAX_GROUP_MEMBERS} members.`);
  group.members.push({ userId, role: 'member', joinedAt: new Date() });
  group.invites = group.invites.filter((invite) => invite.userId !== userId);
  await group.save();
  await syncConversation(group);
  return { ...(await previewOf(group, userId)), status: 'joined' };
}

/** Groups waiting for my yes, newest first. */
export async function listInvitations(userId: string): Promise<GroupInvitation[]> {
  const groups = await GroupModel.find({ 'invites.userId': userId }).limit(50);
  const inviterIds = groups.map((group) => group.invites.find((invite) => invite.userId === userId)!.invitedBy);
  const inviters = await UserModel.find({ _id: { $in: inviterIds } }).select('username');
  const names = new Map(inviters.map((user) => [String(user._id), user.username ?? '']));
  const list = await Promise.all(
    groups.map(async (group) => {
      const invite = group.invites.find((entry) => entry.userId === userId)!;
      return {
        group: await previewOf(group, userId),
        invitedBy: { _id: invite.invitedBy, name: names.get(invite.invitedBy) ?? '' },
        invitedAt: invite.invitedAt.toISOString(),
      };
    }),
  );
  return list.sort((a, b) => b.invitedAt.localeCompare(a.invitedAt));
}

/** Accepts (joins) or declines a group invitation. */
export async function answerInvitation(userId: string, groupId: string, accept: boolean): Promise<GroupInvitePreview> {
  const group = await loadGroup(groupId);
  if (!group.invites.some((invite) => invite.userId === userId)) throw notFound('NOT_FOUND', 'This invitation is no longer waiting.');
  group.invites = group.invites.filter((invite) => invite.userId !== userId);
  const joining = accept && !roleOf(group, userId);
  if (joining) {
    if (group.members.length + 1 > MAX_GROUP_MEMBERS) throw badRequest('VALIDATION_ERROR', `A group can have up to ${MAX_GROUP_MEMBERS} members.`);
    group.members.push({ userId, role: 'member', joinedAt: new Date() });
    group.requests = group.requests.filter((request) => request.userId !== userId);
  }
  await group.save();
  if (joining) await syncConversation(group);
  emitToUser(userId, 'groupInvitations');
  return previewOf(group, userId);
}
