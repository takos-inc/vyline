// Pure-ESM Worker + StaticAssetBundle + SQLiteMigrationSet build script for Vyline Edge 1.0.
// Usage:
//   bun Vyline/edge/build.ts [--commit <40-hex>] [--repo <owner/repo>]
//   bun Vyline/edge/build.ts --manifests-only --commit <40-hex> [--repo <owner/repo>]
//
// Use --manifests-only in Commit B of the immutable 3-commit pinning pattern so
// worker/index.mjs and assets/* bytes are NEVER rebuilt or modified after Commit A.

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import type { BunPlugin } from "bun";

const ROOT = resolve(import.meta.dir, "../..");
const SHIMS_DIR = resolve(import.meta.dir, "shims");
const DEPLOY_DIR = join(ROOT, "deploy/takoform-edge-v1");
const ARTIFACTS_DIR = join(DEPLOY_DIR, "artifacts");
const WORKER_OUT_DIR = join(ARTIFACTS_DIR, "worker");
const ASSETS_OUT_DIR = join(ARTIFACTS_DIR, "assets");
const MIGRATIONS_DIR = join(DEPLOY_DIR, "migrations");
const DESKTOP_DIST_DIR = join(ROOT, "Vyline/apps/desktop/dist");

const MAX_STATIC_FILES = 512;
const MAX_STATIC_BYTES = 20_971_520; // 20 MiB hard limit on Takoserver
const MAX_SINGLE_FILE_BYTES = 16_777_216; // 16 MiB
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

const MEDIA_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".txt": "text/plain",
  ".xml": "application/xml",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".sql": "application/sql",
};

function mediaTypeFor(path: string): string {
  return MEDIA_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function sha256File(filePath: string): { sha256: string; size: number } {
  const bytes = readFileSync(filePath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { sha256, size: bytes.byteLength };
}

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results.sort();
}

function createEdgeShimPlugin(): BunPlugin {
  const exactMap: Record<string, string> = {
    "node:crypto": join(SHIMS_DIR, "crypto.ts"),
    crypto: join(SHIMS_DIR, "crypto.ts"),
    "node:buffer": join(SHIMS_DIR, "buffer.ts"),
    buffer: join(SHIMS_DIR, "buffer.ts"),
    "node:util": join(SHIMS_DIR, "util.ts"),
    util: join(SHIMS_DIR, "util.ts"),
    thrift: join(SHIMS_DIR, "thrift.ts"),
    "node:fs": join(SHIMS_DIR, "stubs.ts"),
    fs: join(SHIMS_DIR, "stubs.ts"),
    "node:fs/promises": join(SHIMS_DIR, "stubs.ts"),
    "fs/promises": join(SHIMS_DIR, "stubs.ts"),
    "node:path": join(SHIMS_DIR, "stubs.ts"),
    path: join(SHIMS_DIR, "stubs.ts"),
    "node:os": join(SHIMS_DIR, "stubs.ts"),
    os: join(SHIMS_DIR, "stubs.ts"),
    "node:child_process": join(SHIMS_DIR, "stubs.ts"),
    child_process: join(SHIMS_DIR, "stubs.ts"),
    "node:url": join(SHIMS_DIR, "stubs.ts"),
    url: join(SHIMS_DIR, "stubs.ts"),
    undici: join(SHIMS_DIR, "stubs.ts"),
  };

  return {
    name: "vyline-edge-pure-web-shims",
    setup(build) {
      build.onResolve(
        {
          filter:
            /^(node:|thrift$|undici$|util$|buffer$|crypto$|fs(\/promises)?$|path$|os$|child_process$|url$)/,
        },
        (args) => {
          const mapped = exactMap[args.path];
          if (mapped) {
            return { path: mapped };
          }
          throw new Error(
            `Disallowed Node builtin imported in Edge Worker bundle: "${args.path}" (from ${args.importer})`,
          );
        },
      );
    },
  };
}

const DEPLOY_V2_DIR = join(ROOT, "deploy/takoform-edge-v2");
const ARTIFACTS_V2_DIR = join(DEPLOY_V2_DIR, "artifacts");
const WORKER_V2_OUT_DIR = join(ARTIFACTS_V2_DIR, "worker");

function parseCliArgs(): {
  commit: string;
  commitProvided: boolean;
  repo: string;
  manifestsOnly: boolean;
  edgeV2WorkerOnly: boolean;
} {
  const args = process.argv.slice(2);
  let commit = "0000000000000000000000000000000000000000";
  let commitProvided = false;
  let repo = "takos-inc/vyline";
  let manifestsOnly = false;
  let edgeV2WorkerOnly = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--commit" && args[i + 1]) {
      commit = args[++i]!;
      commitProvided = true;
    } else if (args[i] === "--repo" && args[i + 1]) {
      repo = args[++i]!;
    } else if (args[i] === "--manifests-only") {
      manifestsOnly = true;
    } else if (args[i] === "--edge-v2-worker-only") {
      edgeV2WorkerOnly = true;
    }
  }
  if (commitProvided && !COMMIT_SHA_RE.test(commit)) {
    throw new Error(`--commit must be a 40-character lowercase hex SHA, got: "${commit}"`);
  }
  if (manifestsOnly && !commitProvided) {
    throw new Error("--manifests-only requires an explicit 40-hex --commit <sha>");
  }
  return { commit, commitProvided, repo, manifestsOnly, edgeV2WorkerOnly };
}

async function main() {
  const { commit, commitProvided, repo, manifestsOnly, edgeV2WorkerOnly } = parseCliArgs();

  if (edgeV2WorkerOnly) {
    const ref = commitProvided ? commit : "main";
    const v2RawBase = `https://raw.githubusercontent.com/${repo}/${ref}`;
    const v2WorkerFile = join(WORKER_V2_OUT_DIR, "index.mjs");
    if (!manifestsOnly) {
      mkdirSync(WORKER_V2_OUT_DIR, { recursive: true });
      const buildResult = await Bun.build({
        entrypoints: [join(import.meta.dir, "index.ts")],
        outdir: WORKER_V2_OUT_DIR,
        naming: "index.mjs",
        target: "browser",
        format: "esm",
        minify: true,
        sourcemap: "none",
        define: {
          "process.env.NODE_ENV": '"production"',
        },
        plugins: [createEdgeShimPlugin()],
      });
      if (!buildResult.success) {
        for (const log of buildResult.logs) {
          console.error(log);
        }
        throw new Error("Bun.build failed for Vyline Edge v2 Worker");
      }
    } else if (!existsSync(v2WorkerFile)) {
      throw new Error(`--manifests-only: missing existing Edge v2 worker bundle at ${v2WorkerFile}`);
    }

    const v2WorkerSource = readFileSync(v2WorkerFile, "utf8");
    const forbiddenImportRe = /(?:from|import)\s*["'](node:|bun:|cloudflare:)/g;
    const badImports = [...v2WorkerSource.matchAll(forbiddenImportRe)];
    if (badImports.length > 0) {
      throw new Error(
        `Forbidden runtime import leaked into Edge v2 Worker bundle: ${badImports.map((m) => m[0]).join(", ")}`,
      );
    }
    const v2WorkerStat = sha256File(v2WorkerFile);
    const v2WorkerManifest = {
      entrypoint: "index.mjs",
      files: [
        {
          path: "index.mjs",
          url: `${v2RawBase}/deploy/takoform-edge-v2/artifacts/worker/index.mjs`,
          sha256: v2WorkerStat.sha256,
          moduleType: "esm",
        },
      ],
    };
    const v2WorkerManifestPath = join(ARTIFACTS_V2_DIR, "worker-manifest.json");
    writeFileSync(v2WorkerManifestPath, `${JSON.stringify(v2WorkerManifest, null, 2)}\n`);
    const v2WmStat = sha256File(v2WorkerManifestPath);
    console.log(
      `Edge v2 Worker bundle ${manifestsOnly ? "verified" : "built"}: ${v2WorkerFile} (${v2WorkerStat.size} bytes, sha256=${v2WorkerStat.sha256})`,
    );
    console.log(`Edge v2 worker-manifest.json: ${v2WmStat.size} bytes, sha256=${v2WmStat.sha256}`);
    return;
  }

  const rawBase = `https://raw.githubusercontent.com/${repo}/${commit}`;
  const workerFile = join(WORKER_OUT_DIR, "index.mjs");

  if (!manifestsOnly) {
    // 1. Bundle Pure-Web ESM Worker
    mkdirSync(WORKER_OUT_DIR, { recursive: true });
    const buildResult = await Bun.build({
      entrypoints: [join(import.meta.dir, "index.ts")],
      outdir: WORKER_OUT_DIR,
      naming: "index.mjs",
      target: "browser",
      format: "esm",
      minify: true,
      sourcemap: "none",
      define: {
        "process.env.NODE_ENV": '"production"',
      },
      plugins: [createEdgeShimPlugin()],
    });

    if (!buildResult.success) {
      for (const log of buildResult.logs) {
        console.error(log);
      }
      throw new Error("Bun.build failed for Vyline Edge Worker");
    }

    // 2. Copy static web frontend assets (excluding .map / .gz / .br)
    if (!existsSync(DESKTOP_DIST_DIR)) {
      throw new Error(
        `Frontend dist directory missing: ${DESKTOP_DIST_DIR}. Run "env -u NODE_ENV bun run build" first.`,
      );
    }
    rmSync(ASSETS_OUT_DIR, { recursive: true, force: true });
    mkdirSync(ASSETS_OUT_DIR, { recursive: true });

    for (const src of walkFiles(DESKTOP_DIST_DIR)) {
      const relPosix = relative(DESKTOP_DIST_DIR, src).replace(/\\/g, "/");
      if (relPosix.endsWith(".map") || relPosix.endsWith(".gz") || relPosix.endsWith(".br")) {
        continue;
      }
      const dest = join(ASSETS_OUT_DIR, relPosix);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(src, dest);
    }
  } else {
    if (!existsSync(workerFile)) {
      throw new Error(`--manifests-only: missing existing worker bundle at ${workerFile}`);
    }
    if (!existsSync(ASSETS_OUT_DIR)) {
      throw new Error(`--manifests-only: missing existing assets directory at ${ASSETS_OUT_DIR}`);
    }
  }

  // Verify Worker bundle has zero forbidden runtime imports
  const workerSource = readFileSync(workerFile, "utf8");
  const forbiddenImportRe = /(?:from|import)\s*["'](node:|bun:|cloudflare:)/g;
  const badImports = [...workerSource.matchAll(forbiddenImportRe)];
  if (badImports.length > 0) {
    throw new Error(
      `Forbidden runtime import leaked into Worker bundle: ${badImports.map((m) => m[0]).join(", ")}`,
    );
  }
  const workerStat = sha256File(workerFile);
  console.log(
    `Worker bundle ${manifestsOnly ? "verified" : "built"}: ${workerFile} (${workerStat.size} bytes, sha256=${workerStat.sha256})`,
  );

  // Hash existing static assets in deterministic sorted order
  const assetFiles = walkFiles(ASSETS_OUT_DIR);
  const assetEntries: Array<{ path: string; url: string; sha256: string; mediaType: string }> = [];
  let totalAssetBytes = 0;

  for (const file of assetFiles) {
    const relPosix = relative(ASSETS_OUT_DIR, file).replace(/\\/g, "/");
    if (relPosix.endsWith(".map") || relPosix.endsWith(".gz") || relPosix.endsWith(".br")) {
      continue;
    }
    const { sha256, size } = sha256File(file);
    if (size > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`Static asset exceeds 16 MiB limit: ${relPosix} (${size} bytes)`);
    }
    totalAssetBytes += size;
    assetEntries.push({
      path: relPosix,
      url: `${rawBase}/deploy/takoform-edge-v1/artifacts/assets/${relPosix}`,
      sha256,
      mediaType: mediaTypeFor(relPosix),
    });
  }

  if (assetEntries.length > MAX_STATIC_FILES) {
    throw new Error(`StaticAssetBundle exceeds 512 files limit: ${assetEntries.length}`);
  }
  if (totalAssetBytes > MAX_STATIC_BYTES) {
    throw new Error(`StaticAssetBundle exceeds 20 MiB limit: ${totalAssetBytes} bytes`);
  }

  console.log(
    `Static assets ${manifestsOnly ? "hashed" : "copied"}: ${assetEntries.length} files, ${totalAssetBytes} bytes (${(totalAssetBytes / 1024 / 1024).toFixed(2)} MiB)`,
  );

  // 3. Generate WorkerBundle, StaticAssetBundle, and SQLiteMigrationSet manifests
  const workerManifest = {
    entrypoint: "index.mjs",
    files: [
      {
        path: "index.mjs",
        url: `${rawBase}/deploy/takoform-edge-v1/artifacts/worker/index.mjs`,
        sha256: workerStat.sha256,
        mediaType: "application/javascript+module",
      },
    ],
  };
  const workerManifestPath = join(ARTIFACTS_DIR, "worker-manifest.json");
  writeFileSync(workerManifestPath, `${JSON.stringify(workerManifest, null, 2)}\n`);

  const assetsManifest = {
    files: assetEntries,
  };
  const assetsManifestPath = join(ARTIFACTS_DIR, "assets-manifest.json");
  writeFileSync(assetsManifestPath, `${JSON.stringify(assetsManifest, null, 2)}\n`);

  const migrationFiles = walkFiles(MIGRATIONS_DIR).filter((p) => p.endsWith(".sql"));
  if (migrationFiles.length === 0) {
    throw new Error(`No .sql migrations found in ${MIGRATIONS_DIR}`);
  }
  const schemaEntries = migrationFiles.map((file) => {
    const relPosix = relative(DEPLOY_DIR, file).replace(/\\/g, "/");
    const { sha256 } = sha256File(file);
    return {
      path: relPosix,
      url: `${rawBase}/deploy/takoform-edge-v1/${relPosix}`,
      sha256,
      mediaType: "application/sql",
    };
  });
  const schemaManifest = {
    files: schemaEntries,
  };
  const schemaManifestPath = join(ARTIFACTS_DIR, "schema-manifest.json");
  writeFileSync(schemaManifestPath, `${JSON.stringify(schemaManifest, null, 2)}\n`);

  const wmStat = sha256File(workerManifestPath);
  const amStat = sha256File(assetsManifestPath);
  const smStat = sha256File(schemaManifestPath);

  console.log(`worker-manifest.json: ${wmStat.size} bytes, sha256=${wmStat.sha256}`);
  console.log(`assets-manifest.json: ${amStat.size} bytes, sha256=${amStat.sha256}`);
  console.log(`schema-manifest.json: ${smStat.size} bytes, sha256=${smStat.sha256}`);
}

await main();
