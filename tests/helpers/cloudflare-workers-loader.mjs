// Lets plain `node tests/<file>.test.js` import modules that depend on
// `cloudflare:workers` by resolving that specifier to a local stub.
// Call installCloudflareWorkersStub() before dynamically importing such modules.
import * as nodeModule from "node:module";

const STUB_URL = new URL("./cloudflare-workers-stub.mjs", import.meta.url).href;
let installed = false;

export function installCloudflareWorkersStub() {
  if (installed) return;
  installed = true;
  if (typeof nodeModule.registerHooks === "function") {
    nodeModule.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "cloudflare:workers") return { url: STUB_URL, shortCircuit: true };
        return nextResolve(specifier, context);
      },
    });
    return;
  }
  // Older Node: off-thread hooks via register() and a data: URL module.
  const hooks = `export async function resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: ${JSON.stringify(STUB_URL)}, shortCircuit: true };
    return next(specifier, context);
  }`;
  nodeModule.register(`data:text/javascript,${encodeURIComponent(hooks)}`);
}
