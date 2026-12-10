import { Router } from 'express';
import { z } from 'zod';

import { authenticate, userIdOf } from '../middleware/auth';
import { parseBody, parseParams } from '../middleware/validate';
import { addMembers,
  answerRequest, createGroup, getGroup, joinTeam, removeMember, setRole, updateGroup } from '../services/groups';
import { asyncHandler, sendSuccess } from '../utils/response';

const router = Router();
router.use(authenticate);

const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const groupParams = z.object({ groupId: objectId });
const memberParams = z.object({ groupId: objectId, userId: objectId });
const name = z.string().trim().min(1).max(60);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const body = parseBody(
      req,
      z.object({ name, description: z.string().max(300).optional(), memberIds: z.array(objectId).max(255), parentGroupId: objectId.optional() }),
    );
    sendSuccess(res, 'Group created', { group: await createGroup(userIdOf(req), body) });
  }),
);

router.get(
  '/:groupId',
  asyncHandler(async (req, res) => {
    const { groupId } = parseParams(req, groupParams);
    sendSuccess(res, 'Group', { group: await getGroup(userIdOf(req), groupId) });
  }),
);

router.patch(
  '/:groupId',
  asyncHandler(async (req, res) => {
    const { groupId } = parseParams(req, groupParams);
    const body = parseBody(req, z.object({ name: name.optional(), description: z.string().max(300).optional(), approveMembers: z.boolean().optional() }));
    sendSuccess(res, 'Group updated', { group: await updateGroup(userIdOf(req), groupId, body) });
  }),
);

router.post(
  '/:groupId/members',
  asyncHandler(async (req, res) => {
    const { groupId } = parseParams(req, groupParams);
    const { userIds } = parseBody(req, z.object({ userIds: z.array(objectId).min(1).max(255) }));
    const { added, requested, ...group } = await addMembers(userIdOf(req), groupId, userIds);
    sendSuccess(res, requested ? 'Sent for approval' : 'Members added', { group, added, requested });
  }),
);

/** POST /api/groups/:groupId/requests/:userId { accept } → an admin accepts or declines a join request. */
router.post(
  '/:groupId/requests/:userId',
  asyncHandler(async (req, res) => {
    const { groupId, userId } = parseParams(req, memberParams);
    const { accept } = parseBody(req, z.object({ accept: z.boolean() }));
    sendSuccess(res, accept ? 'Accepted' : 'Declined', { group: await answerRequest(userIdOf(req), groupId, userId, accept) });
  }),
);

router.patch(
  '/:groupId/members/:userId',
  asyncHandler(async (req, res) => {
    const { groupId, userId } = parseParams(req, memberParams);
    const { role } = parseBody(req, z.object({ role: z.enum(['admin', 'member']) }));
    sendSuccess(res, 'Role changed', { group: await setRole(userIdOf(req), groupId, userId, role) });
  }),
);

router.delete(
  '/:groupId/members/:userId',
  asyncHandler(async (req, res) => {
    const { groupId, userId } = parseParams(req, memberParams);
    sendSuccess(res, 'Member removed', { group: await removeMember(userIdOf(req), groupId, userId) });
  }),
);

router.post(
  '/:groupId/join',
  asyncHandler(async (req, res) => {
    const { groupId } = parseParams(req, groupParams);
    sendSuccess(res, 'Joined team', { group: await joinTeam(userIdOf(req), groupId) });
  }),
);

export default router;
