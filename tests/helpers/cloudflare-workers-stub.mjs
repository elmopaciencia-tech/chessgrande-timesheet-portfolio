// Minimal stand-in for the Workers runtime module `cloudflare:workers`, which
// Node cannot resolve. @cloudflare/workers-oauth-provider only imports
// WorkerEntrypoint from it (for `instanceof` checks on handler classes).
export class WorkerEntrypoint {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
