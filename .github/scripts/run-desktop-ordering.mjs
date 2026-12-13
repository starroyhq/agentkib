// Opt-in packaged acceptance. A synthetic native transcript changes between
// launches, independently of the managed host's activity clock.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { withDesktopAcceptanceSequence } from "./desktop-acceptance-launch.mjs";
import {
  assistantRecord,
  jsonl,
  userRecord,
  writeTranscript,
} from "../../apps/desktop/test/fixtures/claude-native-session.ts";

const executable = process.argv[2];
assert.ok(
  executable && process.argv.length === 3,
  "Supply the executable of an unpacked macOS arm64 app",
);
const resetName =
  /^(Reset to activity order|恢复按活动排序|恢復依活動排序|アクティビティ順に戻す)$/;
const key = "agentkib.session-directory-order";

function project(scratch, home, name, letters) {
  const workspace = path.join(scratch, name);
  mkdirSync(path.join(workspace, ".git"), { recursive: true });
  const directory = path.join(home, ".claude", "projects", workspace.replace(/[^a-zA-Z0-9]/g, "-"));
  const ids = new Map();
  const start = Date.now() - 60_000;
  function write(label, step) {
    const id = ids.get(label) ?? randomUUID();
    ids.set(label, id);
    const at = start + step * 1000;
    const fields = { cwd: workspace, timestamp: new Date(at).toISOString() };
    const prompt = userRecord(id, {
      ...fields,
      message: { role: "user", content: name + " " + label },
    });
    const reply = assistantRecord(id, prompt.uuid, {
      ...fields,
      timestamp: new Date(at + 100).toISOString(),
    });
    writeTranscript(directory, jsonl([prompt, reply]), {
      name: id + ".jsonl",
      modified: (at + 100) / 1000,
    });
  }
  [...letters].forEach((label, i) => write(label, -i));
  return { name, workspace, write };
}

async function openGroup(page, project, expected) {
  const workspaceId = await page.evaluate(async (workspace) => {
    const api = window.agentkibDesktop;
    const row = await api.workspace.add(workspace);
    await api.workspace.refreshSessions(row.id, true);
    await api.home.refreshDiscovery(true);
    return row.id;
  }, project.workspace);
  const ids = await (
    await page.waitForFunction(
      async ({ workspaceId, name, expected }) => {
        const { sessions } = (await window.desktopConversation.request("/catalog")).body;
        const rows = sessions.filter((row) => row.workspace_id === workspaceId);
        if (rows.length !== expected.length) return false;
        rows.sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at));
        const entries = rows.map((row) => [row.title?.slice(name.length + 1), row.id]);
        return entries.map(([label]) => label).join("") === expected && Object.fromEntries(entries);
      },
      { workspaceId, name: project.name, expected },
    )
  ).jsonValue();
  const tree = page.locator(".session-directory-tree");
  const folder = tree.locator(
    "[data-directory-anchor=" + JSON.stringify("workspace:" + workspaceId) + "]",
  );
  if ((await folder.getAttribute("aria-expanded")) === "false") await folder.click();
  const row = (label) =>
    tree.locator(
      "[data-directory-anchor=" +
        JSON.stringify("session:" + ids[label]) +
        "] [data-session-entry]",
    );
  const check = async (order, saved) => {
    await page.waitForFunction(
      ({ order, ids }) => {
        const actual = Array.from(
          document.querySelectorAll(".session-directory-tree [data-session-menu-row]"),
          (el) => el.dataset.directoryAnchor.slice(8),
        ).filter((id) => Object.values(ids).includes(id));
        return (
          actual.length === order.length && [...order].every((label, i) => actual[i] === ids[label])
        );
      },
      { order, ids },
    );
    const preference = await page.evaluate(
      ({ key, workspaceId }) =>
        JSON.parse(localStorage.getItem(key) ?? "{}").sessionOrder?.[workspaceId],
      { key, workspaceId },
    );
    assert.deepEqual(preference, saved && [...saved].map((label) => ids[label]));
  };
  const menu = async (present, reset = false) => {
    await folder.click({ button: "right" });
    const popup = page.getByRole("menu");
    await popup.waitFor();
    const action = popup.getByRole("menuitem", { name: resetName });
    assert.equal(await action.count(), Number(present));
    if (reset) await action.click();
    else await page.keyboard.press("Escape");
    await popup.waitFor({ state: "hidden" });
  };
  const dragBefore = async (source, target) => {
    // A no-op and a missed drop have the same visible order. Observe the actual
    // destination even if a catalog refresh remounts the button during the drag.
    const observed = await page.evaluateHandle(() => ({
      dropped: new Promise((resolve) => {
        const signal = AbortSignal.timeout(15000);
        signal.addEventListener("abort", () => resolve(null), { once: true });
        document.addEventListener(
          "drop",
          (event) =>
            resolve(event.target.closest("[data-session-menu-row]")?.dataset.directoryAnchor),
          { once: true, capture: true, signal },
        );
      }),
    }));
    // Chromium can coalesce a single move-and-release into a click. Start the
    // drag inside the source, then cross into the upper half of the target.
    const paint = () =>
      page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done(true))),
          ),
      );
    const origin = row(source);
    await origin.hover();
    const start = await origin.boundingBox();
    const end = await row(target).boundingBox();
    assert.ok(start && end);
    assert.equal(await origin.getAttribute("draggable"), "true");
    await page.mouse.down();
    try {
      await paint();
      await page.mouse.move(start.x + 26, start.y + start.height / 2, { steps: 5 });
      await paint();
      await page.mouse.move(end.x + 40, end.y + 5, { steps: 6 });
      await page.mouse.move(end.x + 42, end.y + 5);
      await paint();
    } finally {
      await page.mouse.up();
    }
    assert.equal(await observed.evaluate(({ dropped }) => dropped), "session:" + ids[target]);
    await observed.dispose();
  };
  return { row, check, menu, dragBefore };
}

await withDesktopAcceptanceSequence({
  executables: [executable, executable, executable],
  timeoutMs: 120_000,
  prepare({ scratch, home }) {
    return {
      first: project(scratch, home, "pocket-ledger", "ABC"),
      second: project(scratch, home, "trail-notes", "XY"),
    };
  },
  afterStop({ stage, prepared }) {
    if (stage === 0) {
      prepared.first.write("C", 10);
      prepared.first.write("D", 20);
    }
  },
  async exercise({ stage, cdpUrl, prepared }) {
    const browser = await chromium.connectOverCDP(cdpUrl);
    try {
      const page = browser
        .contexts()
        .flatMap((context) => context.pages())
        .find((p) => p.url().startsWith("app://bundle/index.html"));
      assert.ok(page, "Missing desktop window");
      page.setDefaultTimeout(15_000);
      await page.waitForFunction(
        async () =>
          window.desktopConversation &&
          (await window.agentkibDesktop.account.request({ operation: "status" })).phase ===
            "signed-out",
      );
      await page
        .locator(".activity-bar-item")
        .and(page.getByRole("button", { name: /^(Workbench|工作台|ワークベンチ)$/ }))
        .click();
      const main = await openGroup(page, prepared.first, stage === 0 ? "ABC" : "DCAB");
      const other = await openGroup(page, prepared.second, "XY");
      if (stage === 0) {
        await main.check("ABC");
        await main.dragBefore("A", "B");
        await main.check("ABC");
        await main.row("A").press("Alt+ArrowUp");
        await main.check("ABC");
        await main.row("C").press("Alt+ArrowDown");
        await main.check("ABC");
        await main.menu(false);
        await main.dragBefore("B", "A");
        await main.check("BAC", "BAC");
        await main.menu(true);
        await other.row("Y").press("Alt+ArrowUp");
        await other.check("YX", "YX");
        console.log("O-A2 no-op preserved. O-A3 manual BAC and YX saved.");
      } else {
        await other.check("YX", "YX");
        if (stage === 1) {
          await main.check("DBAC", "BAC");
          await main.menu(true, true);
        }
        await main.check("DCAB");
        await main.menu(false);
        await other.check("YX", "YX");
        if (stage === 2) {
          await main.row("B").press("Alt+ArrowUp");
          await main.check("DCBA", "DCBA");
          await main.menu(true);
        }
        console.log(
          stage === 1
            ? "O-A3 DBAC after restart. O-A4 reset to DCAB, YX intact."
            : "O-A4 DCAB and YX after restart. Reordered to DCBA.",
        );
      }
    } finally {
      await browser.close();
    }
  },
});
