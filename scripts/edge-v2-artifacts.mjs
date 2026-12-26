import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = resolve(process.env.EDGE_V2_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const SLUG = "vyline";
const MODULE = "deploy/takoform-edge-v2";
const WORKER_MANIFEST = join(ROOT, MODULE, "artifacts/worker-manifest.json");
const VARIABLES = join(ROOT, MODULE, "variables.tf");
const V1 = "deploy/takoform-edge-v1";
const V2 = "deploy/takoform-edge-v2";
const COMMIT = /^[0-9a-f]{40}$/;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function gitBytes(ref, path) {
  if (!COMMIT.test(ref)) throw new Error(`expected a full 40-character commit SHA, got: ${ref}`);
  return execFileSync("git", ["show", `${ref}:${path}`], {
    cwd: ROOT,
    encoding: null,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function parseRawUrl(url) {
  const parsed = new URL(url);
  const match = parsed.pathname.match(/^\/takos-inc\/([^/]+)\/([0-9a-f]{40})\/(.+)$/);
  if (parsed.protocol !== "https:" || parsed.hostname !== "raw.githubusercontent.com" ||
      parsed.username || parsed.password || parsed.search || parsed.hash ||
      !match || match[1] !== SLUG) {
    throw new Error(`artifact URL must use this repository and an exact commit SHA: ${url}`);
  }
  return { ref: match[2], path: match[3] };
}

function readVariableDefault(text, name) {
  const start = text.indexOf(`variable "${name}" {`);
  if (start < 0) throw new Error(`missing Terraform variable ${name}`);
  const end = text.indexOf("\nvariable ", start + 1);
  const block = text.slice(start, end < 0 ? text.length : end);
  const match = block.match(/^\s+default\s+=\s+"([^"]*)"\s*$/m);
  if (!match) throw new Error(`missing default for Terraform variable ${name}`);
  return match[1];
}

function setVariableDefault(text, name, value) {
  const start = text.indexOf(`variable "${name}" {`);
  if (start < 0) throw new Error(`missing Terraform variable ${name}`);
  const next = text.indexOf("\nvariable ", start + 1);
  const end = next < 0 ? text.length : next;
  const block = text.slice(start, end);
  if (!/^\s+default\s+=\s+".*"\s*$/m.test(block)) {
    throw new Error(`missing default for Terraform variable ${name}`);
  }
  return text.slice(0, start) + block.replace(
    /^(\s+default\s+=\s+)"[^"]*"\s*$/m,
    `$1"${value}"`,
  ) + text.slice(end);
}

async function check() {
  const manifestBytes = await readFile(WORKER_MANIFEST);
  const manifest = JSON.parse(manifestBytes);
  const vars = await readFile(VARIABLES, "utf8");
  const manifestUrl = readVariableDefault(vars, "worker_manifest_url");
  const manifestDigest = readVariableDefault(vars, "worker_manifest_sha256");
  const manifestCoordinate = parseRawUrl(manifestUrl);
  if (manifestCoordinate.path !== `${MODULE}/artifacts/worker-manifest.json`) {
    throw new Error("worker_manifest_url does not address this module's Worker manifest");
  }
  if (manifestDigest !== sha256(manifestBytes)) {
    throw new Error("worker_manifest_sha256 does not match the exact manifest bytes");
  }
  if (!gitBytes(manifestCoordinate.ref, manifestCoordinate.path).equals(manifestBytes)) {
    throw new Error("pinned Worker manifest commit does not contain the exact local manifest bytes");
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error("Worker manifest must declare at least one artifact");
  }
  for (const file of manifest.files) {
    if (typeof file.path !== "string" || file.path.startsWith("/") || file.path.split("/").includes("..")) {
      throw new Error("Worker artifact path must stay inside the artifact directory");
    }
    const coordinate = parseRawUrl(file.url);
    const expectedPath = `${MODULE}/artifacts/worker/${file.path}`;
    if (coordinate.path !== expectedPath) throw new Error(`artifact URL path mismatch for ${file.path}`);
    const localBytes = await readFile(join(ROOT, expectedPath));
    if (file.sha256 !== sha256(localBytes)) throw new Error(`artifact SHA-256 mismatch for ${file.path}`);
    if (!gitBytes(coordinate.ref, expectedPath).equals(localBytes)) {
      throw new Error(`pinned artifact commit does not contain the exact bytes for ${file.path}`);
    }
  }

  const assetsManifestPath = "deploy/takoform-edge-v1/artifacts/assets-manifest.json";
  await checkBundle(vars, "assets_manifest_url", "assets_manifest_sha256", assetsManifestPath,
    (path) => `deploy/takoform-edge-v1/artifacts/assets/${path}`);
  const schemaManifestPath = "deploy/takoform-edge-v1/artifacts/schema-manifest.json";
  await checkBundle(vars, "schema_manifest_url", "schema_manifest_sha256", schemaManifestPath,
    (path) => `deploy/takoform-edge-v1/${path}`);

  const tcs = JSON.parse(await readFile(join(ROOT, ".well-known/tcs.json"), "utf8"));
  const modules = JSON.parse(await readFile(join(ROOT, ".well-known/takosumi.json"), "utf8")).install?.modules;
  if (tcs.modulePath !== V1 || !modules?.[V1] || !modules?.[V2]) {
    throw new Error("legacy TCS v1 path and both v1/v2 installer module paths must remain available");
  }
}

async function checkBundle(vars, urlVariable, digestVariable, manifestPath, artifactPath) {
  const manifestUrl = readVariableDefault(vars, urlVariable);
  const manifestDigest = readVariableDefault(vars, digestVariable);
  const manifestCoordinate = parseRawUrl(manifestUrl);
  if (manifestCoordinate.path !== manifestPath) throw new Error(`${urlVariable} path mismatch`);
  const manifestBytes = await readFile(join(ROOT, manifestPath));
  if (manifestDigest !== sha256(manifestBytes)) throw new Error(`${digestVariable} does not match exact manifest bytes`);
  if (!gitBytes(manifestCoordinate.ref, manifestPath).equals(manifestBytes)) {
    throw new Error(`${urlVariable} commit does not contain exact manifest bytes`);
  }
  const bundle = JSON.parse(manifestBytes);
  if (!Array.isArray(bundle.files)) throw new Error(`${manifestPath} must contain a files array`);
  for (const file of bundle.files) {
    if (typeof file.path !== "string" || file.path.startsWith("/") || file.path.split("/").includes("..")) {
      throw new Error(`${manifestPath} contains an unsafe artifact path`);
    }
    const path = artifactPath(file.path);
    const coordinate = parseRawUrl(file.url);
    if (coordinate.path !== path) throw new Error(`${manifestPath} URL path mismatch for ${file.path}`);
    const localBytes = await readFile(join(ROOT, path));
    if (file.sha256 !== sha256(localBytes)) throw new Error(`${manifestPath} SHA-256 mismatch for ${file.path}`);
    if (!gitBytes(coordinate.ref, path).equals(localBytes)) {
      throw new Error(`${manifestPath} pinned commit does not contain exact bytes for ${file.path}`);
    }
  }
}

async function pinArtifact(ref) {
  const bytes = await readFile(WORKER_MANIFEST);
  const manifest = JSON.parse(bytes);
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error("Worker manifest must declare at least one artifact");
  }
  for (const file of manifest.files) {
    if (typeof file.path !== "string" || file.path.startsWith("/") || file.path.split("/").includes("..")) {
      throw new Error("Worker artifact path must stay inside the artifact directory");
    }
    const path = `${MODULE}/artifacts/worker/${file.path}`;
    const localBytes = await readFile(join(ROOT, path));
    if (!gitBytes(ref, path).equals(localBytes)) {
      throw new Error(`commit ${ref} does not contain the exact local artifact bytes for ${file.path}`);
    }
    file.url = `https://raw.githubusercontent.com/takos-inc/${SLUG}/${ref}/${path}`;
    file.sha256 = sha256(localBytes);
  }
  await writeFile(WORKER_MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
}

async function pinManifest(ref) {
  const bytes = await readFile(WORKER_MANIFEST);
  const path = `${MODULE}/artifacts/worker-manifest.json`;
  if (!gitBytes(ref, path).equals(bytes)) {
    throw new Error(`commit ${ref} does not contain the exact local Worker manifest bytes`);
  }
  let vars = await readFile(VARIABLES, "utf8");
  vars = setVariableDefault(
    vars,
    "worker_manifest_url",
    `https://raw.githubusercontent.com/takos-inc/${SLUG}/${ref}/${path}`,
  );
  vars = setVariableDefault(vars, "worker_manifest_sha256", sha256(bytes));
  await writeFile(VARIABLES, vars);
}

async function main(args) {
  if (args.length === 1 && args[0] === "--check") return check();
  if (args.length === 2 && args[0] === "--pin-artifact") return pinArtifact(args[1]);
  if (args.length === 2 && args[0] === "--pin-manifest") return pinManifest(args[1]);
  throw new Error(
    "usage: node scripts/edge-v2-artifacts.mjs --check | --pin-artifact <full-commit-sha> | --pin-manifest <full-commit-sha>",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

export { check, parseRawUrl, pinArtifact, pinManifest, readVariableDefault, sha256 };
