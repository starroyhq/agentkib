import {
  sessionProviderDeclaration,
  type ConversationQuestionnaire,
} from "@agentkib/runtime-protocol";
import { z } from "zod";
import { sanitizeSessionText } from "../../session-handoff";
import { truncateUtf8 } from "../../session-event-values";

const historyQuestionText = z.string().max(16 * 1024);
const historyQuestionsSchema = z
  .array(
    z.object({
      id: z.string().min(1).max(128),
      question: historyQuestionText,
      header: historyQuestionText.optional(),
      multiSelect: z.boolean(),
      options: z
        .array(
          z.object({
            label: historyQuestionText,
            description: historyQuestionText.optional(),
          }),
        )
        .max(20),
      answer: z.object({
        selected: z.array(historyQuestionText).max(20),
        custom: historyQuestionText.optional(),
      }),
    }),
  )
  .min(1)
  .max(8);

function displayQuestionText(value: string, maxBytes: number): string {
  const { content, truncated } = truncateUtf8(sanitizeSessionText(value, { value: 0 }), maxBytes);
  return truncated ? `${content}…` : content;
}

/** Old plugins omit this projection. A malformed projection cannot hide the ordinary tool row. */
export function historyQuestionnaire(value: unknown): ConversationQuestionnaire | undefined {
  if (value === undefined || !sessionProviderDeclaration("deepseek-harness")?.history.questionnaire)
    return;
  const result = historyQuestionsSchema.safeParse(value);
  if (!result.success) return;
  return {
    status: "answered",
    questions: result.data.map((question) => ({
      id: question.id,
      question: displayQuestionText(question.question, 4096),
      ...(question.header !== undefined
        ? { header: displayQuestionText(question.header, 8192) }
        : {}),
      multiSelect: question.multiSelect,
      options: question.options.map((option) => ({
        label: displayQuestionText(option.label, 1024),
        ...(option.description !== undefined
          ? { description: displayQuestionText(option.description, 8192) }
          : {}),
      })),
      answer: {
        selected: question.answer.selected.map((label) => displayQuestionText(label, 1024)),
        ...(question.answer.custom !== undefined
          ? { custom: displayQuestionText(question.answer.custom, 8192) }
          : {}),
      },
    })),
  };
}
