import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makeStore, prepareManifest, promoteDesktopMirror, stageDesktopInstaller } from "./publish-desktop-cos.mjs";

const version = "0.37.4";
const tag = `v${version}`;
const files = {
  macArm: "macos-arm64.dmg",
  macX64: "macos-x64.dmg",
  winX64: "windows-x64.exe",
  winArm: "windows-arm64.exe",
  appImage: "linux-x86_64.AppImage",
  deb: "linux-amd64.deb",
  rpm: "linux-x86_64.rpm",
  linuxArmAppImage: "linux-arm64.AppImage",
  linuxArmDeb: "linux-arm64.deb",
};
const expected = { size: 1, sha256: createHash("sha256").update("x").digest("hex") };
const manifest = {
  schemaVersion: 1,
  channel: "release",
  version,
  assets: Object.fromEntries(Object.keys(files).map((id) => [id, expected])),
};

function mockStore({ current = null, failVerification = false } = {}) {
  const uploaded = new Set();
  const operations = [];
  return {
    operations,
    async readLatest() { return current; },
    async exists(key) { return uploaded.has(key); },
    async upload(key, body) {
      assert.equal(body.toString(), "x");
      operations.push(["upload", key]);
      uploaded.add(key);
    },
    async verify(key, asset) {
      operations.push(["verify", key]);
      assert.equal(uploaded.has(key), true);
      assert.deepEqual(asset, expected);
      if (failVerification && key.endsWith(".rpm")) throw new Error("Public RPM verification failed");
    },
    async writeLatest(value) {
      operations.push(["promote", value]);
      current = value;
    },
  };
}

async function createInstallers(t) {
  const directory = await mkdtemp(join(tmpdir(), "agentkib-desktop-cos-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  for (const suffix of Object.values(files)) {
    await writeFile(join(directory, `AgentKib_${version}_${suffix}`), "x");
  }
  return directory;
}

test("takes one immutable snapshot of the nine stable GitHub asset digests", () => {
  const assets = Object.values(files).map((suffix) => ({
    name: `AgentKib_${version}_${suffix}`, state: "uploaded", size: 1, digest: `sha256:${expected.sha256}`,
  }));
  const release = { tag_name: tag, draft: false, prerelease: false, published_at: "2026-12-02", assets };
  assert.deepEqual(prepareManifest(tag, release), manifest);
  assert.throws(() => prepareManifest(tag, { ...release, prerelease: true }), /published stable/);
  assert.throws(() => prepareManifest(tag, { ...release, assets: assets.slice(1) }), /asset or SHA-256 missing/);
});

test("validates the exact bytes in the staging job before uploading", async (t) => {
  const directory = await createInstallers(t);
  const store = mockStore();
  await writeFile(join(directory, `AgentKib_${version}_${files.macArm}`), "y");
  await assert.rejects(stageDesktopInstaller(manifest, "macArm", directory, store), /published SHA-256/);
  assert.deepEqual(store.operations, []);
});

test("staging jobs verify in parallel, and retries do not rewrite public files or the same index", async (t) => {
  const directory = await createInstallers(t);
  const store = mockStore();
  const stageAll = () => Promise.all(Object.keys(files).map((id) => stageDesktopInstaller(manifest, id, directory, store)));
  await stageAll();
  assert.equal(await store.readLatest(), null);
  const keys = Object.values(files).map((suffix) => `desktop/releases/${tag}/AgentKib_${version}_${suffix}`);
  for (const key of keys) {
    assert.deepEqual(store.operations.filter(([, target]) => target === key), [["upload", key], ["verify", key]]);
  }
  await promoteDesktopMirror(manifest, store);
  assert.deepEqual(store.operations.at(-1), ["promote", manifest]);
  store.operations.length = 0;
  await stageAll();
  await promoteDesktopMirror(manifest, store);
  assert.deepEqual(store.operations, keys.map((key) => ["verify", key]));
});

test("an unsuccessful staging job cannot change the previous index", async (t) => {
  const directory = await createInstallers(t);
  const current = { ...manifest, version: "0.37.3" };
  const store = mockStore({ current, failVerification: true });
  await assert.rejects(stageDesktopInstaller(manifest, "rpm", directory, store), /Public RPM/);
  assert.equal(await store.readLatest(), current);
  assert.equal(store.operations.some(([action]) => action === "promote"), false);
});

test("rejects old releases and different bytes for a previously published version", async () => {
  const newer = mockStore({ current: { ...manifest, version: "0.37.10" } });
  await assert.rejects(stageDesktopInstaller(manifest, "macArm", "/local/installers", newer), /refusing to move backward/);
  await assert.rejects(promoteDesktopMirror(manifest, newer), /refusing to move backward/);
  assert.deepEqual(newer.operations, []);

  const conflict = mockStore({ current: { ...manifest, assets: { ...manifest.assets, deb: { ...expected, size: 2 } } } });
  await assert.rejects(stageDesktopInstaller(manifest, "deb", "/local/installers", conflict), /different manifest/);
  await assert.rejects(promoteDesktopMirror(manifest, conflict), /different manifest/);
  assert.deepEqual(conflict.operations, []);
});

const sensitive = "https://example.test/?signature=SECRET_TOKEN";
const transportFailure = (code) => new TypeError(sensitive, { cause: { code, message: sensitive } });

test("staging retries each read phase and verifies an existing object from byte zero", async () => {
  const logs = [];
  const calls = [];
  const body = "abc";
  const asset = { size: body.length, sha256: createHash("sha256").update(body).digest("hex") };
  const store = makeStore({}, () => assert.fail("existing object must not be uploaded"), new AbortController().signal, {
    log: (line) => logs.push(line),
    wait: async () => {},
    fetch: async (url, { method, headers }) => {
      calls.push([method, new URL(url).pathname]);
      if (calls.length === 1) throw transportFailure("EAI_AGAIN");
      if (calls.length === 2) return new Response(null, { status: 404 });
      if (calls.length === 3) return new Response(null, { status: 503 });
      if (calls.length === 4) return new Response(null, { status: 200 });
      assert.equal(headers, undefined);
      if (calls.length === 5) {
        return new Response(new ReadableStream({
          pull(stream) {
            if (this.sent) stream.error(transportFailure("UND_ERR_SOCKET"));
            else {
              this.sent = true;
              stream.enqueue(Buffer.from("a"));
            }
          },
        }));
      }
      return new Response(body);
    },
  });
  await stageDesktopInstaller({ ...manifest, assets: { ...manifest.assets, macArm: asset } },
    "macArm", "/not-needed-for-existing-object", store);
  const key = `/desktop/releases/${tag}/AgentKib_${version}_${files.macArm}`;
  assert.deepEqual(calls, [
    ["GET", "/desktop/latest.json"], ["GET", "/desktop/latest.json"], ["HEAD", key],
    ["HEAD", key], ["GET", key], ["GET", key],
  ]);
  const output = logs.join("\n");
  assert.match(output, /stage=preflight-latest method=GET host=\S+ attempt=1\/3 result=retry elapsedMs=\d+ status=- code=EAI_AGAIN/);
  assert.match(output, /stage=preflight-object method=HEAD .*result=retry .*status=503 code=HTTP_STATUS/);
  assert.match(output, /stage=public-readback method=GET host=download\.agentkib\.starroy\.com .*result=retry .*status=200 code=UND_ERR_SOCKET/);
  assert.match(output, /Verified .*\(3 bytes\)/);
  assert.doesNotMatch(output, /SECRET|signature=/);
});

test("a resumed public read still rejects equal-length wrong bytes", async () => {
  let attempts = 0;
  const store = makeStore({}, null, new AbortController().signal, {
    log: () => {},
    wait: async () => {},
    fetch: async () => {
      if (++attempts === 1) throw transportFailure("ECONNRESET");
      return new Response("y");
    },
  });
  await assert.rejects(store.verify("installer", expected), /stage=public-readback .*status=200 code=INTEGRITY_MISMATCH/);
  assert.equal(attempts, 2);
});

test("read retries stop at three or on non-transient HTTP and unsafe diagnostics", async () => {
  for (const [response, code, attempts] of [
    [() => new Response(null, { status: 429 }), "HTTP_STATUS", 3],
    [() => new Response(sensitive, { status: 403 }), "HTTP_STATUS", 1],
    [() => { throw transportFailure("SECRETTOKEN"); }, "READ_FAILED", 1],
    [() => new Response(sensitive, { headers: { "content-type": "application/json" } }), "INVALID_JSON", 1],
  ]) {
    let calls = 0;
    const logs = [];
    const store = makeStore({}, null, new AbortController().signal, {
      log: (line) => logs.push(line), wait: async () => {},
      fetch: async () => { calls++; return response(); },
    });
    await assert.rejects(store.readLatest("preflight-latest"), (error) => {
      assert.match(error.message, new RegExp(`stage=preflight-latest .*attempt=${attempts}/3 result=failed .*code=${code}`));
      assert.doesNotMatch([...logs, error.message].join("\n"), /SECRET|signature=/);
      return true;
    });
    assert.equal(calls, attempts);
  }
});

for (const code of ["EHOSTUNREACH", "ENETUNREACH", "ECONNABORTED", "UND_ERR_CLOSED"]) {
  test(`HEAD retries ${code} and reports the cause without leaking its message`, async () => {
    let attempts = 0;
    const logs = [];
    const store = makeStore({}, null, new AbortController().signal, {
      log: (line) => logs.push(line), wait: async () => {},
      fetch: async () => {
        attempts++;
        throw transportFailure(code);
      },
    });
    await assert.rejects(store.exists("installer"), (error) => {
      assert.match(error.message, new RegExp(`stage=preflight-object method=HEAD .*attempt=3/3 result=failed .*code=${code}$`));
      assert.doesNotMatch(error.message, /SECRET|signature=/);
      return true;
    });
    assert.equal(attempts, 3);
    const output = logs.join("\n");
    assert.equal(logs.filter((line) => line.includes("result=retry") && line.endsWith(`code=${code}`)).length, 2);
    assert.doesNotMatch(output, /SECRET|signature=/);
  });
}

test("cancellation during a read backoff prevents another request", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const store = makeStore({}, null, controller.signal, {
    log: () => {},
    wait: async () => { controller.abort(new Error(sensitive)); },
    fetch: async () => { attempts++; throw transportFailure("ETIMEDOUT"); },
  });
  await assert.rejects(store.exists("installer"), /stage=preflight-object .*result=failed .*code=ABORTED/);
  assert.equal(attempts, 1);
});

test("index readback retries without repeating the index write", async () => {
  const logs = [];
  let reads = 0;
  let writes = 0;
  const store = makeStore({ async putObject() { writes++; } }, null, new AbortController().signal, {
    log: (line) => logs.push(line), wait: async () => {},
    fetch: async () => {
      if (++reads === 1) return new Response(null, { status: 404 });
      if (reads === 2) throw transportFailure("UND_ERR_CONNECT_TIMEOUT");
      return Response.json(manifest);
    },
  });
  await promoteDesktopMirror(manifest, store);
  assert.equal(writes, 1);
  assert.equal(reads, 3);
  assert.match(logs.join("\n"), /stage=promote-readback .*result=retry .*code=UND_ERR_CONNECT_TIMEOUT/);
});
