import { Schema, model } from 'mongoose';

export interface IConversation {
  /** Sorted participant ids joined together (48 hex characters). */
  messagesArrayID: string;
  participants: string[];
  lastMessageId?: string | null;
  lastMessageAt: Date;
  /** userId -> number of unread messages. */
  unread: Map<string, number>;
}

const conversationSchema = new Schema<IConversation>(
  {
    messagesArrayID: { type: String, required: true, unique: true },
    participants: { type: [String], required: true, index: true },
    lastMessageId: { type: String, default: null },
    lastMessageAt: { type: Date, default: Date.now },
    unread: { type: Map, of: Number, default: {} },
  },
  { timestamps: true },
);

conversationSchema.index({ participants: 1, lastMessageAt: -1 });

export const ConversationModel = model<IConversation>('Conversation', conversationSchema);
