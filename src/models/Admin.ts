import bcrypt from 'bcrypt';
import { Schema, model, type Model } from 'mongoose';

export interface IAdmin {
  email: string;
  password: string;
}

interface AdminMethods {
  comparePassword(candidate: string): Promise<boolean>;
}

const adminSchema = new Schema<IAdmin, Model<IAdmin, object, AdminMethods>, AdminMethods>({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  password: { type: String, required: true },
});

adminSchema.pre('save', async function hashPassword() {
  if (!this.isModified('password')) return;
  this.password = await bcrypt.hash(this.password, 12);
});

adminSchema.method('comparePassword', function comparePassword(candidate: string) {
  return bcrypt.compare(candidate, this.password);
});

export const AdminModel = model<IAdmin, Model<IAdmin, object, AdminMethods>>('Admin', adminSchema);

export interface IWaitlist {
  email: string;
  subscribedAt: Date;
}

const waitlistSchema = new Schema<IWaitlist>({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  subscribedAt: { type: Date, default: Date.now },
});

export const WaitlistModel = model<IWaitlist>('Waitlist', waitlistSchema);
