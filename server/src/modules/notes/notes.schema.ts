import { z } from "zod";

/**
 * Teilnehmernamen eines Mitschnitts: maximal 50 Namen, je maximal 120 Zeichen.
 * Leere Eingaben (z. B. ein leeres Formularfeld) werden verworfen.
 */
const participantsSchema = z
  .array(z.string().trim().max(120))
  .max(50)
  .transform((names) => names.filter((name) => name.length > 0));

const mitschnittFields = {
  isMitschnitt: z.boolean().optional(),
  occasion: z.string().trim().max(200).nullable().optional(),
  participants: participantsSchema.optional(),
};

export const createNoteSchema = z
  .object({
    kind: z.enum(["text", "audio"]),
    title: z.string().trim().min(1).max(200).optional(),
    body: z.string().max(20_000).optional(),
    ...mitschnittFields,
  })
  .refine((value) => value.kind === "audio" || (value.body ?? "").trim().length > 0, {
    message: "Text-Notizen brauchen einen Text",
    path: ["body"],
  })
  .refine(
    (value) =>
      value.kind === "audio" ||
      (value.isMitschnitt === undefined && value.occasion === undefined && value.participants === undefined),
    {
      message: "Mitschnitt-Angaben sind nur für Audio-Notizen erlaubt",
      path: ["isMitschnitt"],
    }
  );

export const updateNoteSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  body: z.string().max(20_000).nullable().optional(),
  ...mitschnittFields,
});

export const listNotesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.coerce.number().int().optional(),
  q: z.string().trim().max(200).optional(),
  filter: z.enum(["all", "open"]).default("all"),
  mitschnitt: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
});
