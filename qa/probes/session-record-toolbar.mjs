// With normal motion, pass the activity button and record locators.
// The record is opened twice in the same wide conversation.
import assert from "node:assert/strict";

export async function checkRecordToolbar(page, activity, record, { filesAllowed = false } = {}) {
  const slot = page.locator("[data-session-window-files-slot]");
  assert.equal(await slot.locator("button").count(), Number(filesAllowed));
  const measure = () =>
    slot.evaluate(async (end) => {
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const row = end.parentElement;
      const buttons = [...row.querySelectorAll("button")].filter(
        (b) => b.offsetWidth && !end.contains(b),
      );
      const last = buttons.at(-1);
      const button = last.getBoundingClientRect();
      const line = end.querySelector("[data-session-panel-divider]");
      const rect = line.getBoundingClientRect();
      let { left, right } = rect;
      for (let el = line.parentElement; el; el = el.parentElement) {
        if (getComputedStyle(el).overflowX === "visible") continue;
        const clip = el.getBoundingClientRect();
        left = Math.max(left, clip.left);
        right = Math.min(right, clip.right);
      }
      const panel = document.getElementById("conversation-files");
      return {
        button: button.right,
        width: panel?.getBoundingClientRect().width,
        slides: panel?.getAnimations().filter((animation) => animation.effect.target === panel)
          .length,
        hit: last.contains(
          document.elementFromPoint(button.left + button.width / 2, button.top + button.height / 2),
        ),
        line: rect.left,
        visible: Math.max(0, right - left),
        opacity: Number(getComputedStyle(line).opacity),
        handle: panel?.previousElementSibling.getBoundingClientRect().left,
      };
    });

  for (const visit of [1, 2]) {
    await activity.click();
    await record.waitFor();
    const before = await measure();
    const panel = page.locator("#conversation-files");
    assert.equal(before.handle, undefined);
    const freezeSlide = () =>
      page.evaluate(() => {
        const observer = new MutationObserver(() => {
          const dock = document.getElementById("conversation-files");
          const slide = dock?.getAnimations().find((a) => a.effect.target === dock);
          if (!slide) return;
          observer.disconnect();
          slide.pause();
          slide.currentTime = 0;
        });
        observer.observe(document.body, { childList: true, attributes: true, subtree: true });
      });
    const seek = (time) =>
      panel.evaluate((el, ms) => {
        const slide = el.getAnimations().find((a) => a.effect.target === el);
        if (ms === null) slide?.finish();
        else slide.currentTime = ms;
      }, time);

    // Freeze the first Web Animation before paint, without replacing layout rectangles.
    await freezeSlide();
    await record.click();
    await panel.waitFor({ state: "attached" });
    try {
      const first = await measure();
      assert.equal(first.button, before.button, `visit ${visit}: toolbar jumped at 0 ms`);
      assert.equal(first.width, 0, `visit ${visit}: column did not start from zero`);
      assert.equal(first.slides, 1, `visit ${visit}: expected one column animation`);
      let visible = false;
      for (const time of [2, 3, 5, 26, 27, 28, 29, 30, 35, 60, 130, 259]) {
        await seek(time);
        const frame = await measure();
        if (frame.handle + 1 <= before.button) {
          assert.equal(frame.visible, 1, `divider clipped at ${time} ms`);
          assert.ok(frame.opacity > 0, `divider hidden at ${time} ms`);
        }
        if (frame.visible < 1 || !frame.opacity) continue;
        visible = true;
        assert.ok(Math.abs(frame.line - frame.handle) <= 0.01, `divider off axis at ${time} ms`);
      }
      assert.ok(visible);
    } finally {
      await seek(null);
    }
    const open = await measure();
    assert.equal(open.hit, true);
    assert.equal(open.visible, 1);
    assert.equal(open.opacity, 1);
    assert.equal(open.line - open.button, 12);
    assert.ok(Math.abs(open.line - open.handle) <= 0.01);
    const heading = panel.locator("h3");
    const title = await heading.textContent();
    await freezeSlide();
    await panel.getByRole("button", { name: /^(Back|返回|戻る)$/ }).click();
    const firstExit = await measure();
    assert.equal(firstExit.button, open.button, `visit ${visit}: toolbar jumped on Back`);
    assert.equal(firstExit.width, open.width);
    assert.equal(firstExit.slides, 1);
    try {
      for (const time of [26, 60, 130, 259]) {
        await seek(time);
        const frame = await measure();
        assert.ok(frame.width < open.width);
        assert.ok(frame.button >= open.button && frame.button <= before.button);
        if (frame.visible === 1 && frame.opacity) {
          assert.ok(Math.abs(frame.line - frame.handle) <= 0.01);
          assert.equal(frame.line - frame.button, 12);
        }
        assert.equal(await heading.textContent(), title);
        assert.equal(await panel.getByRole("tab").count(), 0);
      }
    } finally {
      await seek(null);
    }
    await panel.waitFor({ state: "detached" });
    assert.equal((await measure()).button, before.button);
  }
}
