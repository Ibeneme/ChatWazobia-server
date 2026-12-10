import { Schema, model } from 'mongoose';

/** One player's standing in one game. Scores only ever go up. */
export interface IGameScore {
  userId: string;
  game: string;
  score: number;
  updatedAt: Date;
}

const gameScoreSchema = new Schema<IGameScore>(
  {
    userId: { type: String, required: true },
    game: { type: String, required: true },
    score: { type: Number, required: true, default: 0 },
  },
  { timestamps: { createdAt: false, updatedAt: true } },
);

gameScoreSchema.index({ userId: 1, game: 1 }, { unique: true });
gameScoreSchema.index({ game: 1, score: -1, updatedAt: 1 });

export const GameScoreModel = model<IGameScore>('GameScore', gameScoreSchema);
