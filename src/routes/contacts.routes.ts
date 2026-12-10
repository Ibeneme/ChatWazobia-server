import { Router } from 'express';
import { z } from 'zod';
import { authenticate, userIdOf } from '../middleware/auth';
import { parseBody, parseParams } from '../middleware/validate';
import { addManualContact, getContacts, removeManualContact, syncContacts } from '../services/chat';
import { forbidden } from '../utils/errors';
import { asyncHandler, sendSuccess } from '../utils/response';

const router = Router();
router.use(authenticate);

const objectId = z.string().regex(/^[a-f0-9]{24}$/, 'Invalid id');

export const deviceContactSchema = z.object({
  contactName: z.string().max(200).default(''),
  phoneNumber: z.string().min(3).max(40),
  recordID: z.string().min(1).max(200),
});

export const contactsPayloadSchema = z.object({ contacts: z.array(deviceContactSchema).max(5000) });

router.get(
  '/:userId',
  asyncHandler(async (req, res) => {
    const { userId } = parseParams(req, z.object({ userId: objectId }));
    if (userId !== userIdOf(req)) throw forbidden('You can only read your own contacts.');
    sendSuccess(res, 'Contacts retrieved successfully', { contacts: await getContacts(userId) });
  }),
);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, contactsPayloadSchema.extend({ userId: objectId.optional() }));
    const userId = userIdOf(req);
    if (body.userId && body.userId !== userId) throw forbidden('You can only update your own contacts.');
    sendSuccess(res, 'Contacts updated successfully', { contacts: await syncContacts(userId, body.contacts) });
  }),
);

router.post(
  '/manual',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, z.object({ contactName: z.string().trim().max(200).default(''), phoneNumber: z.string().trim().min(3).max(40) }));
    const contacts = await addManualContact(userIdOf(req), body.contactName, body.phoneNumber);
    sendSuccess(res, 'Contact saved successfully', { contacts }, 201);
  }),
);

router.delete(
  '/manual/:recordID',
  asyncHandler(async (req, res) => {
    const { recordID } = parseParams(req, z.object({ recordID: z.string().min(1).max(200) }));
    sendSuccess(res, 'Contact removed successfully', { contacts: await removeManualContact(userIdOf(req), recordID) });
  }),
);

export default router;
