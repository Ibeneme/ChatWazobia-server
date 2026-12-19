import { ConversationModel } from '../models/Conversation';
import { GroupModel, MAX_GROUP_MEMBERS, groupChatId, type GroupDoc, type GroupRole } from '../models/Group';
import { MessageModel } from '../models/Message';
import { UserModel } from '../models/User';
import { emitToUsers } from '../socket/hub';
import type { GroupDetail, GroupSummary } from '../types/shared';
import { badRequest, forbidden, notFound } from '../utils/errors';
import { handleRemovedFromGroup } from './groupCalls';
import { notifyConversation, toPeer } from './chat';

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
  if (others.length + 1 > MAX_GROUP_MEMBERS) throw badRequest('VALIDATION_ERROR', `A group can have up to ${MAX_GROUP_MEMBERS} members.`);
  const now = new Date();
  const group = await GroupModel.create({
    name: input.name.trim(),
    description: input.description?.trim() ?? '',
    parentGroupId: input.parentGroupId ?? null,
    createdBy: userId,
    members: [{ userId, role: 'owner', joinedAt: now }, ...others.map((id) => ({ userId: id, role: 'member' as const, joinedAt: now }))],
  });
  await syncConversation(group);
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
export async function addMembers(userId: string, groupId: string, ids: string[]): Promise<GroupDetail & { added: number; requested: number }> {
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
    return { ...(await getGroup(userId, groupId)), added: 0, requested: asked.length };
  }
  group.members.push(...fresh.map((id) => ({ userId: id, role: 'member' as const, joinedAt: now })));
  // Anyone added directly no longer needs a request.
  group.requests = group.requests.filter((request) => !fresh.includes(request.userId));
  await group.save();
  await syncConversation(group);
  if (group.parentGroupId) await tellParent(group.parentGroupId);
  return { ...(await getGroup(userId, groupId)), added: fresh.length, requested: 0 };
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
  group.requests = group.requests.filter((request) => request.userId !== targetId);
  const joining = accept && !memberIds(group).includes(targetId);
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
