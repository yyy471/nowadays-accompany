import { z } from "zod";

export function validExtensionComponent(value: string) {
  return /^[a-z0-9][a-z0-9._-]*$/i.test(value) && !value.endsWith(".") &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}
export const extIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/).refine(validExtensionComponent);
