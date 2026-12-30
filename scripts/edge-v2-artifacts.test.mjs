import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { check, parseRawUrl } from "./edge-v2-artifacts.mjs";

const slug = "vyline";
const generator = fileURLToPath(new URL("./edge-v2-artifacts.mjs", import.meta.url));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function run(root, args) {
  const result = spawnSync(process.execPath, [generator, ...args], {
    encoding: "utf8",
    env: { ...process.env, EDGE_V2_ROOT: root },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

test("Store metadata selects Edge v2 while v1 and v2 installer modules remain available", async () => {
  await check();
  const metadata = JSON.parse(
    readFileSync(new URL("../.well-known/takosumi.json", import.meta.url), "utf8"),
  );
  const v2Passcode = metadata.install.modules["deploy/takoform-edge-v2"].inputs.find(
    (input) => input.name === "access_passcode",
  );
  assert.equal(v2Passcode?.secret, true);
  assert.equal(v2Passcode?.required, true);
  const v2SecretVersion = metadata.install.modules["deploy/takoform-edge-v2"].inputs.find(
    (input) => input.name === "private_inputs_version",
  );
  assert.equal(v2SecretVersion?.source.kind, "user");
  assert.equal(v2SecretVersion?.required, false);
  assert.equal(v2SecretVersion?.format, "secret_revision");
  assert.equal(v2SecretVersion?.advanced, true);
  assert.equal(v2SecretVersion?.type, "string");
  assert.notEqual(v2SecretVersion?.secret, true);
});

test("Edge v2 routes requests through the Worker and uses the v2 SPA fallback", () => {
  const module = readFileSync(new URL("../deploy/takoform-edge-v2/main.tf", import.meta.url), "utf8");
  assert.match(module, /^\s*run_worker_first\s*=\s*true\s*$/m);
  assert.match(module, /^\s*not_found_handling\s*=\s*"single-page-application"\s*$/m);
});

test("artifact URLs reject mutable or foreign GitHub coordinates", () => {
  assert.throws(() => parseRawUrl("https://raw.githubusercontent.com/takos-inc/vyline/main/file"));
  assert.throws(() => parseRawUrl("https://raw.githubusercontent.com/other/vyline/0123456789abcdef0123456789abcdef01234567/file"));
});

test("generator pins verified artifact bytes, then pins the generated manifest", () => {
  const root = mkdtempSync(join(tmpdir(), "edge-v2-artifacts-"));
  try {
    const modulePath = "deploy/takoform-edge-v2";
    const workerPath = `${modulePath}/artifacts/worker/index.mjs`;
    const workerFile = join(root, workerPath);
    const manifestFile = join(root, modulePath, "artifacts/worker-manifest.json");
    const variablesFile = join(root, modulePath, "variables.tf");
    mkdirSync(join(root, modulePath, "artifacts/worker"), { recursive: true });
    mkdirSync(join(root, ".well-known"), { recursive: true });
    const worker = Buffer.from("verified worker bytes\n");
    writeFileSync(workerFile, worker);
    writeFileSync(manifestFile, `${JSON.stringify({
      entrypoint: "index.mjs",
      files: [{
        path: "index.mjs",
        url: `https://raw.githubusercontent.com/takos-inc/${slug}/main/${workerPath}`,
        sha256: sha256(worker),
      }],
    }, null, 2)}\n`);
    writeFileSync(variablesFile, `variable "worker_manifest_url" {\n  default = "https://raw.githubusercontent.com/takos-inc/${slug}/main/${modulePath}/artifacts/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${sha256(Buffer.from("old manifest"))}"\n}\n`);
    writeFileSync(join(root, ".well-known/tcs.json"), JSON.stringify({ modulePath: "deploy/takoform-edge-v1" }));
    writeFileSync(join(root, ".well-known/takosumi.json"), JSON.stringify({ install: { modules: {
      "deploy/takoform-edge-v1": {}, "deploy/takoform-edge-v2": {},
    } } }));
    execFileSync("git", ["init", "--quiet", "-b", "main"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Artifact Test"], { cwd: root });
    execFileSync("git", ["config", "user.email", "artifact-test@example.invalid"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "artifact bytes"], { cwd: root });
    const artifactCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

    run(root, ["--pin-artifact", artifactCommit]);
    const pinnedManifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    assert.match(pinnedManifest.files[0].url, new RegExp(`/${artifactCommit}/`));
    execFileSync("git", ["add", manifestFile], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "pin artifact"], { cwd: root });
    const manifestCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

    run(root, ["--pin-manifest", manifestCommit]);
    const vars = readFileSync(variablesFile, "utf8");
    assert.match(vars, new RegExp(`/${manifestCommit}/`));
    assert.ok(vars.includes(sha256(readFileSync(manifestFile))));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
