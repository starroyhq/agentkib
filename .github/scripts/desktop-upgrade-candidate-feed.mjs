import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import path from "node:path";
import { pipeline } from "node:stream/promises";

const repository = "starroyhq/agentkib";
const releasePath = `/${repository}/releases`;

export async function serveCandidateUpdate({
  resources,
  manifest,
  architecture,
  previousVersion,
  version,
  installer,
  oldBlockmap,
  newBlockmap,
}) {
  const config = path.join(resources, "app-update.yml");
  const originalConfig = await readFile(config, "utf8");
  assert.match(originalConfig, /^provider: github\s*$/m);
  assert.match(originalConfig, /^updaterCacheDirName: (['"]?)@agentkibdesktop-updater\1\s*$/m);
  const installerName = path.basename(installer);
  const tag = `v${version}`;
  const prefix = `${releasePath}/download/${tag}/`;
  const files = new Map([
    [`${prefix}${architecture}.yml`, manifest],
    [`${prefix}${installerName}`, installer],
    [`${releasePath}/download/v${previousVersion}/${path.basename(oldBlockmap)}`, oldBlockmap],
    [`${prefix}${path.basename(newBlockmap)}`, newBlockmap],
  ]);
  const lengths = new Map(
    await Promise.all([...files.values()].map(async (file) => [file, (await stat(file)).size])),
  );
  const requests = [];
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    if (request.method === "GET" && pathname === releasePath + ".atom") {
      response
        .writeHead(200, { "Content-Type": "application/atom+xml" })
        .end(
          `<feed><entry><title>${tag}</title><link href="/${repository}/releases/tag/${tag}"/><content>Candidate</content></entry></feed>`,
        );
      return;
    }
    if (request.method === "GET" && pathname === `/api/v3/repos/${repository}/releases/latest`) {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ tag_name: tag }));
      return;
    }
    const file = files.get(pathname);
    if (!file || !["GET", "HEAD"].includes(request.method)) {
      response.writeHead(404).end();
      return;
    }
    const size = lengths.get(file);
    const range = request.headers.range;
    const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
    const start = match ? Number(match[1]) : 0;
    const end = match ? Number(match[2]) : size - 1;
    if (range && (!match || start > end || end >= size)) {
      response.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
      return;
    }
    const bytes = end - start + 1;
    const status = range ? 206 : 200;
    const entry = { pathname, method: request.method, status, range, bytes: 0 };
    requests.push(entry);
    response.setHeader("Accept-Ranges", "bytes");
    response.setHeader("Content-Length", bytes);
    if (range) response.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
    response.writeHead(status);
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    response.once("finish", () => {
      entry.bytes = bytes;
    });
    void pipeline(createReadStream(file, { start, end }), response).catch((error) => {
      entry.error = String(error.code ?? "STREAM_ERROR");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const close = () => {
    server.close();
    server.closeAllConnections();
  };
  try {
    // Override only the server address in the disposable baseline installation.
    // The installed app still uses the GitHub provider and its release layout.
    assert.doesNotMatch(originalConfig, /^(?:host|protocol):/m);
    await writeFile(
      config,
      [
        originalConfig.trimEnd(),
        `host: 127.0.0.1:${server.address().port}`,
        "protocol: http",
        "",
      ].join("\n"),
    );
  } catch (error) {
    close();
    throw error;
  }
  return { requests, close };
}

export function verifyCandidateRanges(requests, installerName, fullBytes) {
  const installerRequests = requests.filter(
    (entry) => path.posix.basename(entry.pathname) === installerName && entry.method === "GET",
  );
  const ranges = installerRequests.filter((entry) => entry.status === 206 && entry.bytes > 0);
  const fullRequests = installerRequests.filter((entry) => entry.status === 200).length;
  const downloadedBytes = ranges.reduce((sum, entry) => sum + entry.bytes, 0);
  assert.equal(fullRequests, 0, "The updater fell back to a full installer download");
  assert.equal(ranges.length, installerRequests.length, "An installer range did not finish");
  assert(downloadedBytes > 0, "The updater downloaded no installer ranges");
  assert(
    downloadedBytes < fullBytes,
    "Installer ranges used at least as many bytes as a full download",
  );
  return { rangeRequests: ranges.length, fullRequests, downloadedBytes, fullBytes };
}
