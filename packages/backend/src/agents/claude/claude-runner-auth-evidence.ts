import { frameOrigin } from "./claude-frame-policy";
import { object, type JsonObject } from "./claude-managed-io";
import { claudeFrameMatchesHostInput } from "./claude-runner-result";

export type ClaudeTurnAuthFailure = "before-execution" | "after-progress" | "execution-unknown";

const benignSystemFrames = ["init", "api_retry", "commands_changed"];
const tokenCounters = [
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
];

function streamedExecution(event: JsonObject): boolean {
  if (event.type === "message_start")
    return typeof event.message?.model === "string" && event.message.model.length > 0;
  if (event.type === "content_block_start") {
    const { type, text, thinking } = event.content_block ?? {};
    return type === "tool_use" || !!text?.length || !!thinking?.length;
  }
  if (event.type !== "content_block_delta") return false;
  const { text, thinking, partial_json } = event.delta ?? {};
  return [text, thinking, partial_json].some(
    (value) => typeof value === "string" && value.length > 0,
  );
}

/** Evidence from the live native stream only. Never used to project or persist a snapshot. */
export class ClaudeRunnerAuthEvidence {
  #execution: "none" | "progress" | "unknown" = "none";
  #reported = false;
  #rejection = false;
  #syntheticStream = false;
  failure: ClaudeTurnAuthFailure | null = null;

  get reported(): boolean {
    return this.#reported;
  }

  #uncertain() {
    if (this.#execution === "none") this.#execution = "unknown";
  }

  observe(frame: JsonObject, turnId: string) {
    const { type } = frame;
    if (this.#execution === "progress" && type !== "assistant") return;
    if (
      type === "result" ||
      type === "command_lifecycle" ||
      type === "keep_alive" ||
      type === "rate_limit_event" ||
      type === "auth_status" ||
      (type === "system" &&
        (benignSystemFrames.includes(frame.subtype) ||
          (frame.subtype === "status" && [null, "requesting"].includes(frame.status))))
    )
      return;
    if (frameOrigin(frame).kind !== "main" || !claudeFrameMatchesHostInput(frame, turnId)) {
      this.#uncertain();
      return;
    }
    if (type === "assistant") {
      if (frame.error === "authentication_failed") {
        this.#reported = true;
        if (
          frame.is_api_error_message === true &&
          frame.message?.model === "<synthetic>" &&
          Array.isArray(frame.message.content) &&
          frame.message.content.every((block: unknown) => object(block) && block.type === "text")
        )
          this.#rejection = true;
        else this.#uncertain();
      } else if (
        typeof frame.message?.model === "string" &&
        frame.message.model &&
        frame.message.model !== "<synthetic>" &&
        !frame.error
      ) {
        this.#execution = "progress";
      } else this.#uncertain();
    } else if (type === "stream_event") {
      if (frame.event?.type === "message_start")
        this.#syntheticStream = frame.event.message?.model === "<synthetic>";
      if (!this.#syntheticStream && object(frame.event) && streamedExecution(frame.event))
        this.#execution = "progress";
      else this.#uncertain();
    } else if (
      (type === "control_request" && frame.request?.subtype === "can_use_tool") ||
      (type === "user" &&
        Array.isArray(frame.message?.content) &&
        frame.message.content.some(
          (block: unknown) =>
            object(block) && block.type === "tool_result" && typeof block.tool_use_id === "string",
        ))
    ) {
      this.#execution = "progress";
    } else if (
      type !== "user" ||
      frame.isReplay !== true ||
      frame.uuid !== turnId ||
      (typeof frame.message?.content === "string" &&
        frame.message.content.includes("<local-command-stdout>"))
    ) {
      this.#uncertain();
    }
  }

  finish(frame: JsonObject, hostInput: string | false, verified: boolean) {
    if (!verified || (!this.#reported && frame.api_error_status !== 401)) return;
    const usage = frame.usage;
    if (
      this.#execution === "progress" ||
      (typeof frame.total_cost_usd === "number" && frame.total_cost_usd > 0) ||
      (object(usage) &&
        tokenCounters.some((key) => typeof usage[key] === "number" && usage[key] > 0))
    ) {
      this.failure = "after-progress";
      return;
    }
    // A bare 401 or an incomplete stream can establish a hold, but cannot prove safe replay.
    this.failure =
      hostInput &&
      this.#execution === "none" &&
      this.#rejection &&
      frame.is_error === true &&
      frame.terminal_reason === "api_error" &&
      (frame.api_error_status == null || frame.api_error_status === 401) &&
      frame.num_turns === 1
        ? "before-execution"
        : "execution-unknown";
  }
}
