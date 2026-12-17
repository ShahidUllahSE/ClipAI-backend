import { Schema, model, type Document, type InferSchemaType } from 'mongoose'
import { CAPTION_POSITIONS, CAPTION_PRESET_IDS, CAPTION_SIZES } from './caption.schema'

/** A caption look a user saved as their brand style. */
const captionStyleSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    look: {
      preset: { type: String, enum: CAPTION_PRESET_IDS, required: true },
      position: { type: String, enum: CAPTION_POSITIONS, required: true },
      size: { type: String, enum: CAPTION_SIZES, required: true },
      accent: { type: String, required: true },
      highlight: { type: String, required: true },
    },
  },
  { timestamps: true, versionKey: false },
)

export type CaptionStyleDocument = Document & InferSchemaType<typeof captionStyleSchema>
export const CaptionStyleModel = model<CaptionStyleDocument>('CaptionStyle', captionStyleSchema)

/** Keeps each user's saved styles to a sensible number. */
export const MAX_SAVED_CAPTION_STYLES = 30
