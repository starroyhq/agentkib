import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { app, type BrowserWindow } from "electron";
import type { IpcRegistrar } from "./ipc/registrar";

const execFileAsync = promisify(execFile);
const MEMORY_SETTLE_MS = 1_000;

interface StartupMark {
  name: string;
  elapsedMs: number;
}

export class StartupBenchmark {
  readonly #outputPath = process.env.AGENTKIB_STARTUP_BENCHMARK_FILE;
  readonly #startedAt = performance.now();
  readonly #marks: StartupMark[] = [];
  readonly #approveQuit: () => void;
  #runtimePid?: number;
  #completed = false;
  #completionStarted = false;

  constructor(approveQuit: () => void) {
    this.#approveQuit = approveQuit;
    this.mark("electron-main-start");
  }

  get enabled(): boolean {
    return Boolean(this.#outputPath);
  }

  registerIpc(handle: IpcRegistrar["handle"], mainWindow: () => BrowserWindow | undefined): void {
    handle("agentkib:benchmark:mark", async (event, name: unknown) => {
      const window = mainWindow();
      if (!window || window.isDestroyed() || event.sender !== window.webContents) return;
      if (
        name !== "renderer-first-commit" &&
        name !== "home-data-ready" &&
        name !== "home-data-failed"
      )
        return;
      if (name === "home-data-failed") {
        if (this.enabled) {
          process.stderr.write("AgentKib benchmark failed because a required home query failed.\n");
          app.exit(1);
        }
        return;
      }
      this.mark(name);
      if (name === "renderer-first-commit") {
        this.mark("window-shown");
        window.show();
      }
      if (name === "home-data-ready") {
        await this.completeWhenReady();
      }
    });
  }

  mark(name: string): void {
    if (!this.enabled || this.#completed || this.#marks.some((mark) => mark.name === name)) return;
    this.#marks.push({ name, elapsedMs: roundMilliseconds(performance.now() - this.#startedAt) });
  }

  setRuntimePid(pid: number): void {
    this.#runtimePid = pid;
  }

  async completeWhenReady(): Promise<void> {
    if (
      this.#completionStarted ||
      !this.enabled ||
      !this.#hasMark("window-shown") ||
      !this.#hasMark("home-data-ready")
    ) {
      return;
    }
    this.#completionStarted = true;
    await this.#complete();
    if (process.env.AGENTKIB_BENCHMARK_EXIT_AFTER_READY === "1") {
      this.#approveQuit();
      app.quit();
    }
  }

  #hasMark(name: string): boolean {
    return this.#marks.some((mark) => mark.name === name);
  }

  async #complete(): Promise<void> {
    if (!this.#outputPath || this.#completed) return;
    this.mark("home-data-ready");
    this.#completed = true;
    await new Promise((resolve) => setTimeout(resolve, MEMORY_SETTLE_MS));
    const electronRssKb = app
      .getAppMetrics()
      .reduce((total, metric) => total + metric.memory.workingSetSize, 0);
    const runtimeRssKb = await processRssKb(this.#runtimePid);
    const payload = {
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      marks: this.#marks,
      memory: {
        electronRssKb,
        runtimeRssKb,
        combinedRssKb: electronRssKb + (runtimeRssKb ?? 0),
      },
    };
    await mkdir(path.dirname(this.#outputPath), { recursive: true });
    await writeFile(this.#outputPath, `${JSON.stringify(payload, null, 2)}\n`);
  }
}

async function processRssKb(pid: number | undefined): Promise<number | undefined> {
  if (!pid || process.platform === "win32") return undefined;
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "rss=", "-p", String(pid)]);
    const value = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function roundMilliseconds(value: number): number {
  return Math.round(value * 100) / 100;
}
