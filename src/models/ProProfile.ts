import { Schema, model, type HydratedDocument } from 'mongoose';

import type { ProProfile } from '../types/shared';

export interface IProProfile {
  userId: string;
  title: string;
  bio: string;
  website: string | null;
  socials: { label: string; url: string }[];
  phone: string | null;
  email: string | null;
  fields: { label: string; value: string }[];
  createdAt: Date;
  updatedAt: Date;
}

export type ProProfileDoc = HydratedDocument<IProProfile>;

const pair = (a: string, b: string) => new Schema({ [a]: { type: String, required: true }, [b]: { type: String, required: true } }, { _id: false });

const proProfileSchema = new Schema<IProProfile>(
  {
    userId: { type: String, required: true, unique: true },
    title: { type: String, required: true, maxlength: 80 },
    bio: { type: String, default: '', maxlength: 500 },
    website: { type: String, default: null },
    socials: { type: [pair('label', 'url')], default: [] },
    phone: { type: String, default: null },
    email: { type: String, default: null },
    fields: { type: [pair('label', 'value')], default: [] },
  },
  { timestamps: true },
);

export const ProProfileModel = model<IProProfile>('ProProfile', proProfileSchema);

export function toProProfileDto(profile: ProProfileDoc | IProProfile): ProProfile {
  return {
    title: profile.title,
    bio: profile.bio ?? '',
    website: profile.website ?? null,
    socials: (profile.socials ?? []).map(({ label, url }) => ({ label, url })),
    phone: profile.phone ?? null,
    email: profile.email ?? null,
    fields: (profile.fields ?? []).map(({ label, value }) => ({ label, value })),
    updatedAt: (profile.updatedAt ?? new Date(0)).toISOString(),
  };
}
