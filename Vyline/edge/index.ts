// Vyline Edge 1.0 Worker Entrypoint.
// prelude MUST run first so globalThis.Buffer and globalThis.process are defined
// before any @vyline/protocol or thrift code evaluates.

import "./shims/prelude.js";
import { createEdgeApp } from "./app.js";
import type { VylineEnv } from "./runtime/bindings.js";
import { runScheduledBackgroundSync } from "./scheduled.js";

const app = createEdgeApp();

export default {
  async fetch(request: Request, env: VylineEnv, ctx?: ExecutionContext): Promise<Response> {
    return app.fetch(request, env, ctx);
  },

  async scheduled(
    _controller: { scheduledTime?: number; cron?: string },
    env: VylineEnv,
    ctx?: { waitUntil?: (p: Promise<unknown>) => void },
  ): Promise<void> {
    const work = runScheduledBackgroundSync(env).then(() => undefined);
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(work);
      return;
    }
    await work;
  },
};
