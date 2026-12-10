import { Schema, model, type Types } from 'mongoose';

export interface IStoredContact {
  contactName: string;
  /** E.164 where the number could be parsed, otherwise the cleaned input. */
  phoneNumber: string;
  recordID: string;
  contactUserId: string | null;
  messagesArrayID: string | null;
  updatedAt: Date;
}

export interface IUserContacts {
  userId: Types.ObjectId;
  contacts: IStoredContact[];
}

const contactSchema = new Schema<IStoredContact>(
  {
    contactName: { type: String, default: '' },
    phoneNumber: { type: String, required: true },
    recordID: { type: String, required: true },
    contactUserId: { type: String, default: null },
    messagesArrayID: { type: String, default: null },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const userContactsSchema = new Schema<IUserContacts>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  contacts: { type: [contactSchema], default: [] },
});

userContactsSchema.index({ 'contacts.phoneNumber': 1 });

export const UserContactsModel = model<IUserContacts>('UserContacts', userContactsSchema);
