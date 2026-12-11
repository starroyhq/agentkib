import { z } from "zod";

const windowsDevices = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
export const managedSlotIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/);
export const sharedSlotIdSchema = managedSlotIdSchema.refine((id) => !windowsDevices.test(id));
