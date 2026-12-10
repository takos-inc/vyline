import { Buffer } from "./buffer.js";

// Install pure-JS globals needed by @vyline/protocol and thrift in Workers
// where nodejs_compat is intentionally disabled.
const g = globalThis as Record<string, unknown>;

if (typeof g.global === "undefined") {
  g.global = globalThis;
}

if (typeof g.Buffer === "undefined") {
  g.Buffer = Buffer;
}

if (typeof g.process === "undefined") {
  g.process = {
    env: {},
    versions: {},
    platform: "edge",
    argv: [],
    cwd: () => "/",
    nextTick: (fn: (...args: unknown[]) => void, ...args: unknown[]) => {
      queueMicrotask(() => fn(...args));
    },
  };
}
