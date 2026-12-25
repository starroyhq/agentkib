import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const observer = fileURLToPath(new URL("./process-exit-witness.py", import.meta.url));

async function beforeDeadline(promise, deadline, description) {
  const controller = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(Math.max(0, deadline - performance.now()), undefined, {
        signal: controller.signal,
      }).then(() => {
        throw new Error(`${description} exceeded the deadline`);
      }),
    ]);
  } finally {
    controller.abort();
  }
}

export async function waitForPipeClose(closed, deadline) {
  await beforeDeadline(closed, deadline, "Fixture output EOF");
  if (performance.now() > deadline) throw new Error("Fixture output EOF exceeded the deadline");
}

export async function waitForFixtureExit(witness, closed, deadline) {
  const results = await Promise.allSettled([
    witness.waitUntil(deadline),
    waitForPipeClose(closed, deadline),
  ]);
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length) {
    throw new AggregateError(errors, errors.map((error) => error.message).join("\n"));
  }
  return results[0].value;
}

export async function armProcessExit({ group, pids }) {
  const child = spawn("python3", [observer, JSON.stringify({ group, pids })], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const output = createInterface({ input: child.stdout });
  const lines = output[Symbol.asyncIterator]();
  const closed = once(child, "close").catch(() => undefined);
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (data) => {
    stderr = (stderr + data).slice(-4_000);
  });
  child.stdin.on("error", () => {
    // If the observer exits before reading the deadline, its output explains why.
  });

  async function close() {
    child.stdin.destroy();
    child.kill("SIGKILL");
    output.close();
    await closed;
  }

  async function readReply() {
    const message = await lines.next();
    if (message.done) {
      await closed;
      throw new Error(`Process exit observer closed without evidence: ${stderr.trim()}`);
    }
    return JSON.parse(message.value);
  }

  try {
    const { members } = await beforeDeadline(
      readReply(),
      performance.now() + 3_000,
      "Process exit observer",
    );
    return {
      members,
      async waitUntil(deadline) {
        const nativeDeadline =
          process.hrtime.bigint() + BigInt(Math.floor((deadline - performance.now()) * 1_000_000));
        child.stdin.end(String(nativeDeadline) + "\n");
        // Allow delivery of the observer's failure snapshot. Its kernel wait
        // uses the remaining time, so this grace cannot make a late exit pass.
        const { pending, rows } = await beforeDeadline(
          readReply(),
          deadline + 1_200,
          "Process exit evidence",
        );
        const live = rows.filter((row) => !row.state.startsWith("Z"));
        if (pending.length || live.length) {
          throw new Error(
            `Fixture processes outlasted the deadline: ${JSON.stringify({ pending, rows })}`,
          );
        }
        return rows;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
