import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { extractReleaseNotes } from "./extract-release-notes.mjs";

const { parseDocument } = createRequire(
  new URL("../../apps/desktop/package.json", import.meta.url),
)("yaml");
const source = await readFile(new URL("../workflows/release-desktop.yml", import.meta.url), "utf8");
const document = parseDocument(source);
assert.deepEqual(document.errors, []);
const workflow = document.toJS();
const { jobs } = workflow;

function expression(value) {
  return value
    ?.replace(/^\s*\$\{\{\s*|\s*\}\}\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function checkout(job) {
  return job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
}

function named(job, name) {
  const step = job.steps.find((item) => item.name === name);
  assert.ok(step, `Missing step: ${name}`);
  return step;
}

const selectedSha = "needs.preflight.outputs.release_sha";
const selectedJobs = [
  "selected-desktop-tests",
  "selected-safety-tests",
  "selected-web-tests",
  "selected-checks",
];
const collectorRun = "needs.preflight.outputs.collector_run_id";
const shouldPublish = "needs.preflight.outputs.should_publish == 'true'";
const signOnMac = "runner.os == 'macOS' && env.SHOULD_PUBLISH == 'true'";

test("revision selection grants publication only for a verified version tag on main", () => {
  assert.deepEqual(workflow.on.push.tags, ["v*.*.*"]);
  const { release_tag: requestedTag } = workflow.on.workflow_dispatch.inputs;
  assert.equal(requestedTag.required, false);
  assert.equal(requestedTag.type, "string");
  const preflight = jobs.preflight;
  assert.equal(expression(checkout(preflight).with.ref), "inputs.release_tag || github.sha");
  assert.equal(checkout(preflight).with["fetch-depth"], 0);
  const version = preflight.steps.find((step) => step.id === "version");
  assert.match(version.run, /apps\/desktop\/package\.json/);
  const release = preflight.steps.find((step) => step.id === "release");
  const pushedTag = expression(release.env.PUSHED_TAG);
  assert.ok(
    [
      "github.event_name == 'push' && github.ref_type == 'tag' && github.ref_name || ''",
      "github.ref_type == 'tag' && github.event_name == 'push' && github.ref_name || ''",
    ].includes(pushedTag),
  );
  assert.equal(expression(release.env.REQUESTED_TAG), "inputs.release_tag || ''");
  assert.equal(
    expression(preflight.outputs.should_publish),
    "steps.release.outputs.should_publish",
  );
  assert.equal(expression(preflight.outputs.release_sha), "steps.release.outputs.release_sha");
  assert.doesNotMatch(source, /inputs\.(?:should_publish|publish)\b/);
  assert.match(release.run, /release_sha=\$\(git rev-parse 'HEAD\^\{commit\}'\)/);
  assert.match(release.run, /should_publish=false\s+if \[\[ -n "\$release_tag" \]\]; then/);
  assert.match(
    release.run,
    /expected_tag="v\$APP_VERSION"[\s\S]*"\$release_tag" != "\$expected_tag"/,
  );
  assert.match(
    release.run,
    /tag_sha=\$\(git rev-list -n 1 "refs\/tags\/\$release_tag"\)[\s\S]*"\$tag_sha" != "\$release_sha"/,
  );
  assert.match(
    release.run,
    /git merge-base --is-ancestor "\$release_sha" origin\/main[\s\S]*should_publish=true\s+fi/,
  );
  assert.equal(
    expression(named(preflight, "Validate release signing secrets").if),
    "steps.release.outputs.should_publish == 'true'",
  );
  for (const step of preflight.steps) {
    assert.doesNotMatch(
      step.run ?? "",
      /^\s*(?:sudo apt-get|pnpm (?:install|test|typecheck|build))\b/m,
    );
  }
});

test("the selected revision runs the full CI test partition, typecheck and build", async () => {
  const ci = parseDocument(await readFile(new URL("../workflows/ci.yml", import.meta.url), "utf8"));
  assert.deepEqual(ci.errors, []);
  const qualityJobs = ci.toJS().jobs;
  const testSteps = {
    "selected-desktop-tests": ["desktop", "Test ordinary desktop shard"],
    "selected-safety-tests": ["safety", "Test serial safety projects"],
    "selected-web-tests": ["web", "Test Web"],
  };
  for (const id of selectedJobs) {
    const job = jobs[id];
    assert.deepEqual([job.needs].flat(), ["preflight"]);
    assert.equal(job.if, undefined);
    assert.equal(expression(checkout(job).with.ref), selectedSha);
    assert.equal(checkout(job).with["persist-credentials"], false);
    const [qualityId, stepName] = testSteps[id] ?? ["checks"];
    const qualityJob = qualityJobs[qualityId];
    assert.equal(job["runs-on"], qualityJob["runs-on"]);
    assert.equal(job["timeout-minutes"], qualityJob["timeout-minutes"]);
    assert.deepEqual(job.strategy, qualityJob.strategy);
    assert.deepEqual(
      named(job, "Setup quality environment"),
      named(qualityJob, "Setup quality environment"),
    );
    if (qualityId === "desktop" || qualityId === "safety") {
      assert.deepEqual(
        named(job, "Build desktop test backend"),
        named(qualityJob, "Build desktop test backend"),
      );
    }
    if (stepName) {
      const command = named(qualityJob, stepName).run.trim().split("\n").at(-1);
      assert.deepEqual(named(job, stepName), { name: stepName, run: command });
    }
  }
  const checks = jobs["selected-checks"];
  assert.deepEqual(named(checks, "Typecheck backend, desktop and Web"), {
    name: "Typecheck backend, desktop and Web",
    run: "pnpm typecheck",
  });
  assert.deepEqual(named(checks, "Build desktop"), {
    name: "Build desktop",
    run: "pnpm build",
  });
  const tagHelpers = named(checks, "Test release scripts");
  assert.equal(expression(tagHelpers.if), `github.sha != ${selectedSha}`);
  assert.equal(tagHelpers.run, "node --test .github/scripts/*.test.mjs");
  const helpers = jobs["release-helpers"];
  assert.equal(expression(checkout(helpers).with.ref), "github.sha");
  assert.ok(
    helpers.steps.some((step) => step.run?.includes("node --test .github/scripts/*.test.mjs")),
  );
});

test("quota preparation and packaging stay independent of selected-revision checks", () => {
  const quota = jobs["quota-collectors"];
  assert.deepEqual([quota.needs].flat(), ["preflight"]);
  assert.equal(expression(quota.if), `${collectorRun} == ''`);
  assert.equal(expression(quota.with.source_ref), selectedSha);

  const collectorGate =
    "!cancelled() && needs.preflight.result == 'success' && " +
    "(needs.quota-collectors.result == 'success' || " +
    `(needs.quota-collectors.result == 'skipped' && ${collectorRun} != ''))`;
  for (const id of ["desktop", "fedora-x64"]) {
    const job = jobs[id];
    assert.deepEqual([...job.needs].sort(), ["preflight", "quota-collectors"]);
    assert.equal(expression(job.if), collectorGate);
    assert.equal(expression(checkout(job).with.ref), selectedSha);
    const reuse = named(job, "Download matching collector from a successful release");
    assert.equal(reuse.uses, "actions/download-artifact@v8");
    assert.equal(reuse.with["digest-mismatch"], "error");
    assert.equal(expression(reuse.with["github-token"]), "github.token");
    assert.equal(expression(reuse.with["run-id"]), collectorRun);
    const build = named(job, id === "desktop" ? "Build Electron bundles" : "Build Electron RPM");
    assert.match(build.run, /^\s*pnpm quota:prepare\s*$/m);
    assert.match(build.run, /^\s*pnpm quota:stage\s*$/m);
  }
});

test("manual collector rebuild skips reuse before the existing source-build gate", () => {
  const input = workflow.on.workflow_dispatch.inputs.force_rebuild_collectors;
  assert.equal(input.type, "boolean");
  assert.equal(input.default, false);
  assert.equal(input.required, false);

  const preflight = jobs.preflight;
  const lookup = named(preflight, "Find verified collectors with identical build inputs");
  assert.equal(expression(lookup.if), "!inputs.force_rebuild_collectors");
  assert.equal(
    expression(named(preflight, "Checkout collector selection helper").if),
    expression(lookup.if),
  );
  assert.equal(lookup.id, "collectors");
  assert.equal(
    expression(preflight.outputs.collector_run_id),
    "steps.collectors.outputs.collector_run_id",
  );
  assert.equal(expression(jobs["quota-collectors"].if), `${collectorRun} == ''`);
  for (const [job, prefix] of [
    [jobs.desktop, "matrix.quota_target != 'unsupported' && "],
    [jobs["fedora-x64"], ""],
  ]) {
    const fresh = named(job, "Download validated patched collector");
    const reused = named(job, "Download matching collector from a successful release");
    assert.equal(expression(fresh.if), `${prefix}${collectorRun} == ''`);
    assert.equal(expression(reused.if), `${prefix}${collectorRun} != ''`);
  }
});

test("artifact-only jobs do not receive Apple signing credentials", () => {
  const desktop = jobs.desktop;
  assert.equal(expression(desktop.env.SHOULD_PUBLISH), "needs.preflight.outputs.should_publish");
  const key = named(desktop, "Prepare Apple notarization private key");
  assert.equal(expression(key.if), signOnMac);
  const build = named(desktop, "Build Electron bundles");
  for (const variable of [
    "APPLE_API_ISSUER",
    "APPLE_API_KEY_ID",
    "APPLE_CERTIFICATE",
    "APPLE_CERTIFICATE_PASSWORD",
    "APPLE_SIGNING_IDENTITY",
    "APPLE_TEAM_ID",
  ]) {
    const secret = variable === "APPLE_API_KEY_ID" ? "APPLE_API_KEY" : variable;
    assert.equal(expression(build.env[variable]), `${signOnMac} && secrets.${secret} || ''`);
  }
  assert.match(
    build.run,
    /if \[\[ "\$SHOULD_PUBLISH" == true \]\]; then[\s\S]*--config\.mac\.notarize=true/,
  );
  const verify = named(desktop, "Verify signed and notarized macOS release");
  assert.equal(expression(verify.if), signOnMac);
  assert.match(verify.run, /codesign --verify --deep --strict/);
  assert.match(verify.run, /Authority=\$APPLE_SIGNING_IDENTITY/);
  assert.match(verify.run, /TeamIdentifier=\$\{APPLE_TEAM_ID\}/);
  assert.match(verify.run, /xcrun stapler validate/);
  assert.match(verify.run, /spctl --assess --type execute/);
  const retained = named(desktop, "Retain verified collectors for future releases");
  assert.equal(
    expression(retained.if),
    `matrix.quota_target != 'unsupported' && env.SHOULD_PUBLISH == 'true' && ${collectorRun} != ''`,
  );
  assert.equal(retained.with.name, "quota-collector-${{ matrix.quota_target }}");
  assert.equal(retained.with.path, "apps/desktop/resources/quota/");
});

test("Windows releases sign both NSIS architectures before staging update metadata", () => {
  const desktop = jobs.desktop;
  const signOnWindows = "runner.os == 'Windows' && env.SHOULD_PUBLISH == 'true'";
  assert.equal(
    expression(desktop.environment),
    `matrix.name == 'Windows' && ${shouldPublish} && 'certum-signing' || ''`,
  );
  for (const name of [
    "Connect to Certum SimplySign",
    "Configure Certum signatures for the NSIS build",
    "Verify signed Windows installation and update assets",
  ]) {
    assert.equal(expression(named(desktop, name).if), signOnWindows);
  }
  const orderedSteps = [
    "Configure Certum signatures for the NSIS build",
    "Build Electron bundles",
    "Verify signed Windows installation and update assets",
    "Stage release artifacts",
  ].map((name) => desktop.steps.findIndex((step) => step.name === name));
  assert.deepEqual(
    orderedSteps,
    [...orderedSteps].sort((a, b) => a - b),
  );
  const build = named(desktop, "Build Electron bundles");
  assert.match(build.run, /args\+=\(--config electron-builder\.certum\.json\)/);
  assert.equal(
    expression(desktop["runs-on"]),
    `matrix.artifact == 'windows-arm64-preview' && ${shouldPublish} && 'windows-2025' || matrix.os`,
  );
  const install = named(desktop, "Install dependencies");
  assert.match(install.run, /pnpm install --frozen-lockfile --cpu x64,arm64/);
  assert.match(install.run, /AGENTKIB_PACKAGE_ARCH=arm64/);
  const nativeSmoke = jobs["windows-arm64-signed-smoke"];
  assert.equal(nativeSmoke["runs-on"], "windows-11-arm");
  assert.deepEqual(nativeSmoke.needs, ["preflight", "desktop"]);
  assert.equal(
    expression(nativeSmoke.if),
    [
      "!cancelled()",
      ...nativeSmoke.needs.map((job) => `needs.${job}.result == 'success'`),
      shouldPublish,
    ].join(" && "),
  );
  assert.deepEqual(checkout(nativeSmoke).with["sparse-checkout"].trim().split("\n"), [
    ".github/scripts",
    "apps/desktop/scripts",
  ]);
  assert.equal(
    named(nativeSmoke, "Download signed ARM64 installer").with.name,
    "agentkib-desktop-windows-arm64-preview",
  );
  const assets = named(jobs["publish-release"], "Validate release assets and checksums").run;
  for (const arch of ["x64", "arm64"]) {
    assert.ok(assets.includes(`_windows-${arch}.exe.blockmap\n`));
    assert.ok(assets.includes(`_windows-${arch}.exe.blockmap.sha256\n`));
  }
});

function allowsReleaseJob(job, results) {
  const conditions = expression(job.if).split(" && ");
  const checks = {
    "!cancelled()": true,
    [shouldPublish]: true,
    ...Object.fromEntries(
      job.needs.map((id) => [`needs.${id}.result == 'success'`, results[id] === "success"]),
    ),
  };
  // Without an explicit status check, GitHub also requires success of indirect dependencies.
  const statusAllowsRun =
    conditions.includes("!cancelled()") ||
    Object.values(results).every((result) => result === "success");
  return (
    statusAllowsRun &&
    conditions.every((condition) => {
      assert.ok(Object.hasOwn(checks, condition), `Unexpected release condition: ${condition}`);
      return checks[condition];
    })
  );
}

for (const smokeResult of ["success", "failure", "cancelled"]) {
  test(`collector reuse runs native ARM64 smoke and gates publication on ${smokeResult}`, () => {
    const results = {
      preflight: "success",
      "quota-collectors": "skipped",
      desktop: "success",
      ...Object.fromEntries(selectedJobs.map((id) => [id, "success"])),
      "release-helpers": "success",
      "fedora-x64": "success",
    };
    assert.equal(allowsReleaseJob(jobs["windows-arm64-signed-smoke"], results), true);
    assert.equal(
      allowsReleaseJob(jobs["publish-release"], {
        ...results,
        "windows-arm64-signed-smoke": smokeResult,
      }),
      smokeResult === "success",
    );
  });
}

test("the ARM64 candidate smoke test checks out the startup probe dependencies", async () => {
  const candidate = parseDocument(
    await readFile(new URL("../workflows/certum-signing-smoke.yml", import.meta.url), "utf8"),
  );
  assert.deepEqual(candidate.errors, []);
  const nativeSmoke = candidate.toJS().jobs["native-arm64-smoke"];
  assert.deepEqual(checkout(nativeSmoke).with["sparse-checkout"].trim().split("\n"), [
    ".github/scripts",
    "apps/desktop/scripts",
  ]);
});

test("publishing requires successful tests, verified platform packages and an unchanged tag", () => {
  assert.deepEqual(workflow.permissions, { contents: "read" });
  for (const [id, job] of Object.entries(jobs)) {
    assert.equal(job["continue-on-error"], undefined);
    if (id !== "publish-release") assert.notEqual(job.permissions?.contents, "write");
  }
  const publish = jobs["publish-release"];
  assert.deepEqual(publish.permissions, { contents: "write" });
  assert.deepEqual(
    [...publish.needs].sort(),
    [
      "desktop",
      "fedora-x64",
      "preflight",
      "release-helpers",
      ...selectedJobs,
      "windows-arm64-signed-smoke",
    ].sort(),
  );
  assert.equal(
    expression(publish.if),
    [
      "!cancelled()",
      shouldPublish,
      ...publish.needs.map((job) => `needs.${job}.result == 'success'`),
    ].join(" && "),
  );
  assert.equal(expression(checkout(publish).with.ref), selectedSha);
  const allPassed = Object.fromEntries(publish.needs.map((id) => [id, "success"]));
  assert.equal(allowsReleaseJob(publish, allPassed), true);
  for (const id of selectedJobs) {
    for (const result of ["failure", "cancelled", "skipped"]) {
      assert.equal(
        allowsReleaseJob(publish, { ...allPassed, [id]: result }),
        false,
        `${id}: ${result}`,
      );
    }
  }
  assert.match(named(publish, "Validate release assets and checksums").run, /sha256sum -c/);
  const metadata = named(publish, "Validate Electron updater metadata").run;
  assert.match(
    metadata,
    /for metadata in latest-linux\.yml latest-linux-arm64\.yml arm64-mac\.yml x64-mac\.yml arm64\.yml x64\.yml;/,
  );
  assert.match(metadata, /version: \$\{APP_VERSION/);
  assert.match(metadata, /sha512:/);
  const draft = named(publish, "Prepare draft release").run;
  assert.match(draft, /commits\/\$RELEASE_TAG/);
  assert.match(draft, /"\$remote_tag_sha" != "\$RELEASE_SHA"/);
  assert.match(draft, /--verify-tag/);
  assert.match(named(publish, "Verify uploaded release assets").run, /diff -u/);
  assert.match(named(publish, "Publish verified release").run, /--draft=false/);
});

test("release publishing applies the exact CHANGELOG version section with a generated-notes fallback", () => {
  const prepare = named(jobs["publish-release"], "Prepare draft release").run;
  assert.match(prepare, /extract-release-notes\.mjs/);
  assert.match(prepare, /--notes-file "\$notes_file"/);
  assert.match(prepare, /retaining generated release notes/);

  const notes = extractReleaseNotes(
    "# Changelog\n\n## 1.2.3\n\n### English\n\n- Current\n\n## v1.2.2\n\n- Previous\n",
    "1.2.3",
  );
  assert.equal(notes, "## 1.2.3\n\n### English\n\n- Current\n");
  assert.equal(
    extractReleaseNotes(
      "## 1.2.3 - 2026-12-26\n\n### English\n\n- Dated\n\n## [v1.2.2] (2026-12-25)\n\n- Previous\n",
      "1.2.3",
    ),
    "## 1.2.3 - 2026-12-26\n\n### English\n\n- Dated\n",
  );
  assert.throws(
    () => extractReleaseNotes("## 1.2.30\n\n- Other\n", "1.2.3"),
    /Missing CHANGELOG section/,
  );
  for (const empty of ["## 1.2.3\n\n## 1.2.2\n", "## 1.2.3\n<!-- generated later -->\n"]) {
    assert.throws(() => extractReleaseNotes(empty, "1.2.3"), /Empty CHANGELOG section/);
  }
});

test("a stable release can mirror after successful publication even when collectors are reused", () => {
  const caller = jobs["mirror-release"];
  assert.deepEqual(caller.needs, ["preflight", "publish-release"]);
  assert.equal(
    expression(caller.if),
    [
      "!cancelled()",
      "github.repository == 'starroyhq/agentkib'",
      ...caller.needs.map((job) => `needs.${job}.result == 'success'`),
      "!contains(needs.preflight.outputs.app_version, '-')",
      "!contains(needs.preflight.outputs.app_version, '+')",
    ].join(" && "),
  );
});

test("stable GitHub publication triggers the same serialized COS mirror as manual backfill", async () => {
  const caller = jobs["mirror-release"];
  assert.equal(expression(caller.with.tag), "needs.preflight.outputs.release_tag");
  assert.deepEqual(caller.permissions, { contents: "read" });

  const mirror = parseDocument(
    await readFile(new URL(`../../${caller.uses}`, import.meta.url), "utf8"),
  );
  assert.deepEqual(mirror.errors, []);
  const workflow = mirror.toJS();
  assert.deepEqual(workflow.on.workflow_call.inputs.tag, { required: true, type: "string" });
  assert.equal(workflow.on.workflow_dispatch.inputs.tag.required, true);
  assert.deepEqual(workflow.concurrency, {
    group: "desktop-cos-publish",
    "cancel-in-progress": false,
    queue: "max",
  });
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(
    Object.keys(caller.secrets).sort(),
    Object.keys(workflow.on.workflow_call.secrets).sort(),
  );
  assert.equal(
    expression(workflow.jobs.upload.strategy.matrix.option),
    "fromJSON(needs.preflight.outputs.options)",
  );
  assert.equal(workflow.jobs.upload.strategy["fail-fast"], false);
  assert.deepEqual(workflow.jobs.promote.needs, ["preflight", "upload"]);
  assert.equal(expression(workflow.jobs.promote.if), "needs.upload.result == 'success'");
  assert.equal(
    workflow.jobs.upload.env.DESKTOP_MANIFEST,
    workflow.jobs.promote.env.DESKTOP_MANIFEST,
  );
});
