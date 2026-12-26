// SPDX-License-Identifier: Apache-2.0
// Cloudflare Worker entrypoint for https://tabletop.cv.
// Export ONLY `default` here: workerd rejects non-handler named exports on the entrypoint module.
import { handleRequest, type WorkerEnv, type WorkerExecutionContext } from "./handler.js";

export default {
  fetch(request: Request, env: WorkerEnv, ctx: WorkerExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
};
