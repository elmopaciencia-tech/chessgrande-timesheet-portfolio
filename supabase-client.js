// Shared Supabase browser client for the static payroll app.
// Keep this file client-safe: use the anon key only (never service role).
(function initSupabaseClient() {
  const { supabaseUrl = "", supabaseAnonKey = "" } = window.CG_CONFIG || {};

  // Without a configured project, run on the in-browser demo backend.
  if (!supabaseUrl) {
    if (!window.cgDemo) {
      console.error("No Supabase project configured and the demo backend did not load.");
      return;
    }
    window.supabaseClient = window.cgDemo.createClient();
    return;
  }

  if (!window.supabase || typeof window.supabase.createClient !== "function") {
    console.error("Supabase CDN library not found. Make sure the CDN script loads before supabase-client.js.");
    return;
  }

  window.supabaseClient = window.supabase.createClient(supabaseUrl, supabaseAnonKey);
})();
