// Thin wrapper over a Workers Rate Limiting binding.
//
// wrangler.toml (wrangler 4.x schema):
//   [[ratelimits]]
//   name = "LOGIN_IP_LIMITER"
//   namespace_id = "<unique integer as a string>"
//   simple = { limit = 10, period = 60 }   # period must be 10 or 60 seconds
//
// The binding's runtime API is `await binding.limit({ key })` -> `{ success }`.
//
// By default the limiter fails closed: a missing binding, a thrown error, or an
// unexpected result all deny. Pass `failOpen: true` only for limits whose
// failure should not block the user (never for login).

const MAX_KEY_LENGTH = 512;

export function createLimiter({ binding, failOpen = false, log = console } = {}) {
  let warnedMissing = false;

  async function allow(key) {
    if (typeof key !== "string" || !key || key.length > MAX_KEY_LENGTH) {
      return false;
    }
    if (!binding || typeof binding.limit !== "function") {
      if (!warnedMissing) {
        warnedMissing = true;
        log?.error?.("rate limiter binding is not configured");
      }
      return failOpen;
    }
    try {
      const result = await binding.limit({ key });
      if (result && typeof result.success === "boolean") {
        return result.success;
      }
      log?.error?.("rate limiter returned an unexpected result");
      return failOpen;
    } catch (error) {
      log?.error?.("rate limiter failed", error?.name || "Error");
      return failOpen;
    }
  }

  return { allow };
}
