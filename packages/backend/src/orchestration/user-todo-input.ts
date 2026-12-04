import { REMOTE_ERROR_CODES, REMOTE_USER_TODO_CONTRACT } from "@agentkib/runtime-protocol";
import { z } from "zod";
import type { EndpointTool } from "../orchestration-endpoint";

const fields = {
  title: z.string().trim().min(1).max(160),
  body: z
    .string()
    .min(1)
    .max(4000)
    .refine((value) => !!value.trim() && !value.includes("\0")),
  leadNote: z.string().min(1).max(4000),
  urgency: z.enum(["normal", "blocking"]),
  blocks: z.string().min(1).max(400),
  options: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(64),
        label: z.string().trim().min(1).max(160),
        detail: z.string().min(1).max(800).optional(),
      }),
    )
    .min(2)
    .max(6),
  recommended: z.strictObject({
    optionId: z.string().min(1).max(64),
    reason: z.string().min(1).max(800),
  }),
};
const kind = z.enum(["decision", "authorize", "action", "forward"]);
const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)
  .transform((value) => value.toLowerCase());
const revision = z.number().int().positive();
const content = z.strictObject(fields).partial();
const addInput = content.extend({
  action: z.literal("add"),
  kind,
  title: fields.title,
  body: fields.body,
  onBehalfOf: z
    .strictObject({
      label: z.string().trim().min(1).max(160),
      worker: z.string().min(1).max(256).optional(),
    })
    .optional(),
});
const updateInput = content.extend({ action: z.literal("update"), id: uuid, revision });
const withdrawInput = z.strictObject({ action: z.literal("withdraw"), id: uuid, revision });
const listInput = z.strictObject({ action: z.literal("list") });
const toolInput = z.discriminatedUnion("action", [addInput, updateInput, withdrawInput, listInput]);

export const userTodoTool: EndpointTool = {
  name: REMOTE_USER_TODO_CONTRACT.tool,
  readOnly: false,
  description:
    "List, add, update, or withdraw a todo for the person. Choose decision or authorize with 2–6 options, or action or forward without options. Use blocking only for work waiting on the person. Give update or withdraw the item's current revision. Add on behalf of a Worker with its assigned name and a label.",
  inputSchema: {
    type: "object",
    properties: {
      action: { enum: ["list", "add", "update", "withdraw"] },
      kind: { enum: kind.options },
      ...z.toJSONSchema(content).properties,
      id: { type: "string", format: "uuid" },
      revision: { type: "integer", minimum: 1 },
      onBehalfOf: {
        type: "object",
        properties: { label: { type: "string" }, worker: { type: "string" } },
        required: ["label"],
        additionalProperties: false,
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

const entryKey = { id: uuid, revision, requestId: uuid };
const choice = { action: z.literal("choose"), ...entryKey };
const mutation = z.union([
  z.strictObject({ ...choice, optionId: z.string().min(1).max(64) }),
  z.strictObject({ ...choice, text: fields.body }),
  z.strictObject({ action: z.enum(["close", "reopen"]), ...entryKey }),
  z.strictObject({ action: z.literal("defer"), ...entryKey, on: z.boolean() }),
]);
const history = z.strictObject({
  workspaceId: z.string().min(1).max(256),
  kind: kind.optional(),
  number: z.number().int().positive().optional(),
  cursor: z.string().min(1).max(1024).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

function read<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new Error(REMOTE_ERROR_CODES.invalidInput);
  return result.data;
}

export const readUserTodoTool = (input: unknown) => read(toolInput, input);
export const readUserTodoMutation = (input: unknown) => read(mutation, input);
export const readUserTodoHistory = (input: unknown) => read(history, input);
