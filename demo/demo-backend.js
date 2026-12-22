// In-browser stand-in for Supabase and the Cloudflare Worker, used only when
// config.js has no backend. It implements the subset of the supabase-js API the
// pages call, plus a simplified copy of the access rules.
// The real rules are enforced by Postgres; this exists so the UI can be tried out.
(function initDemoBackend() {
  if (window.CG_CONFIG?.supabaseUrl) return;

  const DB_KEY = "cgDemoDatabase";
  const SESSION_KEY = "cgDemoSession";
  const APP_CACHE_KEYS = ["chessGrandePayrollProfile", "chessGrandeManagerDashboardFilters"];
  const DATA_VERSION = 1;
  const WORKER_URL = "https://demo-worker.invalid";
  const memory = new Map();

  const columns = {
    profiles: "id full_name username phone_number bank_account_number bank_name account_type hourly_rate pay_policy weekly_stipend_amount avatar_r2_key role seniority_level created_at approved_at",
    draft_timesheet_entries: "id employee_id created_by updated_by submission_id status school_name date type start_time end_time start_time_minutes hours replacement_name custom_rate notes repeats_weekly repeat_until claim_notes claim_cost claim_amount_cents claim_proof_name claim_image_path claim_proof_data_url claim_image_url calendar_color created_at updated_at",
    payroll_submissions: "id employee_id employee_name bank_name account_type bank_account month month_label period_type period_start period_end pay_policy hourly_rate weekly_stipend_amount total_hours base_pay reimbursement_pay total_pay submitted_at paid_at paid_by",
    payroll_entries: "id submission_id school_name date type start_time end_time hours replacement_name custom_rate claim_notes claim_image_url calendar_color",
    quick_add_templates: "id employee_id school_name weekday start_time hours calendar_color created_at updated_at",
    employee_notices: "id created_by title body notice_type related_submission_id created_at",
    employee_notice_recipients: "notice_id employee_id read_at",
  };
  Object.keys(columns).forEach((table) => { columns[table] = columns[table].split(" "); });

  const clone = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
  const newId = () => crypto.randomUUID?.() || `demo-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const fail = (message, code = "42501") => Object.assign(new Error(message), { code });

  function readStore(key) {
    try {
      const value = localStorage.getItem(key);
      if (value !== null) return value;
    } catch { /* storage blocked: fall through to memory */ }
    return memory.get(key) ?? null;
  }

  function writeStore(key, value) {
    memory.set(key, value);
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch (error) {
      if (error?.name === "QuotaExceededError") {
        throw fail("The demo's browser storage is full. Use Reset in the demo bar.", "53100");
      }
    }
  }

  // Seed data is relative to the current month, so start fresh when it changes.
  function loadDb() {
    const now = new Date();
    const seedKey = `${DATA_VERSION}:${now.getFullYear()}-${now.getMonth() + 1}`;
    try {
      const saved = JSON.parse(readStore(DB_KEY) || "null");
      if (saved?.seedKey === seedKey) return saved;
    } catch { /* unreadable: reseed */ }
    const db = { seedKey, ...window.cgDemoData.createSeed(now) };
    writeStore(DB_KEY, JSON.stringify(db));
    return db;
  }

  const saveDb = (db) => writeStore(DB_KEY, JSON.stringify(db));

  function currentUser(db) {
    const id = readStore(SESSION_KEY);
    return id ? db.users.find((user) => user.id === id) || null : null;
  }

  function getActor(db) {
    const user = currentUser(db);
    const profile = user && db.profiles.find((item) => item.id === user.id);
    return {
      id: user?.id || null,
      role: profile?.role || "employee",
      isAdmin: ["manager", "webadmin"].includes(profile?.role),
      isApproved: Boolean(profile?.approved_at),
    };
  }

  // ---- Access rules -------------------------------------------------------

  const submissionOf = (db, row) => db.payroll_submissions.find((item) => item.id === row.submission_id);

  function canRead(db, actor, table, row) {
    if (!actor.id) return false;
    if (table === "profiles") return row.id === actor.id || (actor.isAdmin && actor.isApproved);
    if (!actor.isApproved) return false;
    if (table === "quick_add_templates") return row.employee_id === actor.id;
    if (actor.isAdmin) return true;
    if (table === "payroll_entries") return submissionOf(db, row)?.employee_id === actor.id;
    if (table === "employee_notices") {
      return db.employee_notice_recipients.some((item) => item.notice_id === row.id && item.employee_id === actor.id);
    }
    return row.employee_id === actor.id;
  }

  function canInsert(db, actor, table, row) {
    if (!actor.id) return false;
    if (table === "profiles") return row.id === actor.id && (row.role || "employee") === "employee";
    if (!actor.isApproved) return false;
    if (table === "payroll_submissions") return row.employee_id === actor.id && !row.paid_at;
    if (table === "payroll_entries") {
      const submission = submissionOf(db, row);
      return submission?.employee_id === actor.id && !submission.paid_at;
    }
    if (table === "draft_timesheet_entries") return row.employee_id === actor.id || actor.isAdmin;
    if (table === "quick_add_templates") return row.employee_id === actor.id;
    return actor.isAdmin;
  }

  function canChange(db, actor, table, row, action) {
    if (!canRead(db, actor, table, row)) return false;
    if (table === "profiles") return action === "update" && (row.id === actor.id || actor.role === "webadmin");
    if (table === "payroll_submissions") return !row.paid_at && (actor.isAdmin || action === "delete");
    if (table === "payroll_entries") return actor.isAdmin && !submissionOf(db, row)?.paid_at;
    if (table === "draft_timesheet_entries") {
      if (row.status === "active") return true;
      return action === "update" && row.employee_id === actor.id && !submissionOf(db, row)?.paid_at;
    }
    if (table === "employee_notice_recipients") return action === "update" && row.employee_id === actor.id;
    return table === "quick_add_templates";
  }

  const defaults = {
    profiles: () => ({ full_name: "", role: "employee", seniority_level: "chess_coach", pay_policy: "monthly_hourly", hourly_rate: 0, weekly_stipend_amount: 0, created_at: new Date().toISOString() }),
    draft_timesheet_entries: () => ({ status: "active", start_time_minutes: 0, hours: 0, repeats_weekly: false, claim_amount_cents: 0, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }),
    payroll_submissions: () => ({ period_type: "monthly", pay_policy: "monthly_hourly", weekly_stipend_amount: 0, base_pay: 0, reimbursement_pay: 0, submitted_at: new Date().toISOString() }),
    payroll_entries: () => ({ hours: 0 }),
    quick_add_templates: () => ({ created_at: new Date().toISOString(), updated_at: new Date().toISOString() }),
    employee_notices: () => ({ notice_type: "manual", created_at: new Date().toISOString() }),
    employee_notice_recipients: () => ({}),
  };

  function checkColumns(table, names) {
    const unknown = names.find((name) => !columns[table].includes(name));
    if (unknown) throw fail(`column ${table}.${unknown} does not exist`, "42703");
  }

  function insertRow(db, actor, table, values) {
    const given = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
    checkColumns(table, Object.keys(given));
    const row = Object.fromEntries(columns[table].map((name) => [name, null]));
    if ("id" in row) row.id = newId();
    Object.assign(row, defaults[table](), given);
    if (table === "profiles") row.approved_at = null; // a webadmin decides this
    if (!canInsert(db, actor, table, row)) {
      throw fail(`new row violates row-level security policy for table "${table}"`);
    }
    db[table].push(row);
    return row;
  }

  function updateRow(db, actor, table, row, values) {
    checkColumns(table, Object.keys(values));
    const changes = { ...values };
    if (table === "profiles") {
      const locked = ["role", "approved_at"];
      if (!actor.isAdmin) locked.push("seniority_level", "pay_policy", "weekly_stipend_amount");
      if (locked.some((name) => name in changes && name !== "approved_at" && changes[name] !== row[name])) {
        throw fail("permission denied for table profiles");
      }
      locked.forEach((name) => delete changes[name]);
    }
    Object.assign(row, changes);
    if ("updated_at" in row) row.updated_at = new Date().toISOString();
    return row;
  }

  function deleteRow(db, table, row) {
    db[table].splice(db[table].indexOf(row), 1);
    if (table !== "payroll_submissions") return;
    db.payroll_entries = db.payroll_entries.filter((item) => item.submission_id !== row.id);
    db.draft_timesheet_entries.forEach((item) => { if (item.submission_id === row.id) item.submission_id = null; });
    db.employee_notices.forEach((item) => { if (item.related_submission_id === row.id) item.related_submission_id = null; });
  }

  // ---- Query builder ------------------------------------------------------

  function project(db, table, row, selection) {
    if (!selection || selection.trim() === "*") return clone(row);
    const result = {};
    selection.match(/[^,(]+(?:\([^)]*\))?/g).map((part) => part.trim()).filter(Boolean).forEach((part) => {
      const embed = part.match(/^(\w+):(\w+)\(([^)]*)\)$/);
      if (embed) {
        const parent = db[embed[2]].find((item) => item.id === row.notice_id);
        result[embed[1]] = parent ? project(db, embed[2], parent, embed[3]) : null;
        return;
      }
      checkColumns(table, [part]);
      result[part] = clone(row[part]);
    });
    return result;
  }

  function from(table) {
    if (!columns[table]) throw new Error(`The demo has no table named ${table}.`);
    const query = { action: "select", filters: [], orders: [], returning: false };

    function run() {
      const db = loadDb();
      const actor = getActor(db);
      const matches = (row) => query.filters.every((test) => test(row));
      let rows;

      if (query.action === "insert" || query.action === "upsert") {
        rows = [].concat(query.values).map((values) => {
          const existing = query.action === "upsert" && db[table].find((row) => row.id === values.id);
          if (!existing) return insertRow(db, actor, table, values);
          if (!canChange(db, actor, table, existing, "update")) throw fail(`permission denied for table ${table}`);
          return updateRow(db, actor, table, existing, values);
        });
      } else if (query.action === "select") {
        rows = db[table].filter((row) => canRead(db, actor, table, row) && matches(row));
      } else {
        rows = db[table].filter((row) => canChange(db, actor, table, row, query.action) && matches(row));
        rows.forEach((row) => (query.action === "update"
          ? updateRow(db, actor, table, row, query.values)
          : deleteRow(db, table, row)));
      }

      [...query.orders].reverse().forEach(([column, ascending]) => {
        checkColumns(table, [column]);
        rows = [...rows].sort((a, b) => {
          if (a[column] === b[column]) return 0;
          if (a[column] == null) return 1;
          if (b[column] == null) return -1;
          return (a[column] < b[column] ? -1 : 1) * (ascending ? 1 : -1);
        });
      });
      if (query.limit != null) rows = rows.slice(0, query.limit);

      const wantsRows = query.action === "select" || query.returning;
      let data = wantsRows ? rows.map((row) => project(db, table, row, query.selection)) : null;
      if (query.single && data) {
        if (data.length > 1 || (data.length === 0 && query.single === "required")) {
          throw fail("JSON object requested, multiple (or no) rows returned", "PGRST116");
        }
        data = data[0] || null;
      }
      if (query.action !== "select") saveDb(db); // nothing is saved if a step above threw
      return data;
    }

    const write = (action) => (values) => { Object.assign(query, { action, values }); return builder; };
    const builder = {
      select(selection = "*") {
        query.selection = selection;
        query.returning = query.action !== "select";
        return builder;
      },
      insert: write("insert"),
      upsert: write("upsert"),
      update: write("update"),
      delete: write("delete"),
      eq(column, value) { query.filters.push((row) => String(row[column]) === String(value)); return builder; },
      is(column, value) { query.filters.push((row) => (row[column] ?? null) === value); return builder; },
      in(column, values) { query.filters.push((row) => values.includes(row[column])); return builder; },
      order(column, { ascending = true } = {}) { query.orders.push([column, ascending]); return builder; },
      limit(count) { query.limit = count; return builder; },
      single() { query.single = "required"; return builder; },
      maybeSingle() { query.single = "optional"; return builder; },
      then(resolve, reject) { return respond(run).then(resolve, reject); },
    };
    return builder;
  }

  async function respond(work) {
    await Promise.resolve();
    try {
      return { data: work(), error: null };
    } catch (error) {
      return { data: null, error: { message: error.message, code: error.code || "XX000" } };
    }
  }

  // ---- Database functions -------------------------------------------------

  const claimValue = (row) => (row.claim_amount_cents > 0 ? row.claim_amount_cents / 100 : Number(row.claim_cost || 0));

  const functions = {
    submit_trainee_weekly_payroll(db, actor, { requested_period_start: start }) {
      const period = window.traineePayPolicy.getWeekPeriod(start);
      if (!period || period.start !== start) throw fail("Trainee payroll weeks must start on Monday.", "22023");
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Singapore" }).format(new Date());
      if (today <= period.end) throw fail("This trainee payroll week has not ended yet.", "22023");

      const profile = db.profiles.find((item) => item.id === actor.id);
      if (!actor.isApproved || profile?.pay_policy !== "weekly_stipend") {
        throw fail("This profile is not configured for trainee weekly stipend payroll.");
      }
      if (db.payroll_submissions.some((item) => item.employee_id === actor.id && item.period_type === "weekly" && item.period_start === start)) {
        throw fail("This week has already been submitted.", "23505");
      }
      const drafts = db.draft_timesheet_entries.filter((row) => row.employee_id === actor.id
        && row.status === "active" && row.date >= period.start && row.date <= period.end);
      const isCost = (row) => ["claim", "event"].includes(row.type.toLowerCase());
      const hours = drafts.reduce((sum, row) => sum + (row.type.toLowerCase() === "claim" ? 0 : Number(row.hours)), 0);
      if (hours <= 0) throw fail("Add at least one positive-hour work entry before submitting this week.", "22023");
      const proof = (row) => row.claim_image_url || row.claim_image_path || row.claim_proof_data_url || null;
      if (drafts.some((row) => row.type.toLowerCase() === "claim" && !proof(row))) {
        throw fail("Every claim needs a proof image before submission.", "22023");
      }

      const reimbursement = drafts.reduce((sum, row) => sum + (isCost(row) ? claimValue(row) : 0), 0);
      const stipend = Number(profile.weekly_stipend_amount);
      const submission = insertRow(db, actor, "payroll_submissions", {
        employee_id: actor.id,
        employee_name: profile.full_name,
        bank_name: profile.bank_name,
        account_type: profile.account_type,
        bank_account: profile.bank_account_number,
        month: start.slice(0, 7),
        month_label: period.label,
        period_type: "weekly",
        period_start: period.start,
        period_end: period.end,
        pay_policy: "weekly_stipend",
        hourly_rate: 0,
        weekly_stipend_amount: stipend,
        total_hours: hours,
        base_pay: stipend,
        reimbursement_pay: reimbursement,
        total_pay: stipend + reimbursement,
      });
      drafts.forEach((row) => {
        const cost = isCost(row) ? claimValue(row) : 0;
        const label = row.type.toLowerCase() === "event" ? "EventCost" : "ClaimCost";
        const note = row.notes || row.claim_notes || "";
        insertRow(db, actor, "payroll_entries", {
          submission_id: submission.id,
          school_name: row.school_name,
          date: row.date,
          type: row.type,
          start_time: row.start_time,
          end_time: row.end_time,
          hours: row.hours,
          replacement_name: row.replacement_name,
          custom_rate: row.custom_rate,
          claim_notes: cost > 0 ? `[${label}:${cost.toFixed(2)}] ${note}` : note || null,
          claim_image_url: proof(row),
          calendar_color: row.calendar_color,
        });
        Object.assign(row, { status: "submitted", submission_id: submission.id });
      });
      return { ...submission, entry_count: drafts.length };
    },

    set_profile_payroll_settings(db, actor, args) {
      if (!actor.isAdmin) throw fail("Only managers and webadmins can change payroll profile settings.");
      const profile = db.profiles.find((item) => item.id === args.target_profile_id);
      if (!profile) throw fail("Profile was not found.", "P0002");
      const stipend = Number(args.new_weekly_stipend_amount);
      Object.assign(profile, {
        seniority_level: args.new_seniority_level,
        hourly_rate: Number(args.new_hourly_rate),
        pay_policy: args.new_seniority_level === "trainee" ? "weekly_stipend" : "monthly_hourly",
        weekly_stipend_amount: stipend,
      });
      // Price unpaid weeks that were submitted before a stipend was set.
      db.payroll_submissions
        .filter((item) => item.employee_id === profile.id && item.period_type === "weekly" && !item.paid_at && !Number(item.weekly_stipend_amount))
        .forEach((item) => Object.assign(item, {
          weekly_stipend_amount: stipend,
          base_pay: stipend,
          total_pay: stipend + Number(item.reimbursement_pay),
        }));
      return clone(profile);
    },

    set_profile_app_role(db, actor, { target_profile_id: id, new_role: role }) {
      if (actor.role !== "webadmin") throw fail("Only webadmins can change application roles.");
      const profile = db.profiles.find((item) => item.id === id);
      if (!profile) throw fail("Profile was not found.", "P0002");
      if (profile.role === "webadmin" && role !== "webadmin"
        && db.profiles.filter((item) => item.role === "webadmin").length === 1) {
        throw fail("At least one webadmin must remain.", "22023");
      }
      profile.role = role;
      return role;
    },

    set_profile_approval(db, actor, { target_profile_id: id, is_approved: approved }) {
      if (actor.role !== "webadmin") throw fail("Only webadmins can approve accounts.");
      const profile = db.profiles.find((item) => item.id === id);
      if (!profile) throw fail("Profile was not found.", "P0002");
      profile.approved_at = approved ? new Date().toISOString() : null;
      return profile.approved_at;
    },
  };

  function rpc(name, args) {
    const run = () => respond(() => {
      if (!functions[name]) throw fail(`Could not find the function public.${name}`, "PGRST202");
      const db = loadDb();
      const result = clone(functions[name](db, getActor(db), args || {}));
      saveDb(db);
      return result;
    });
    const builder = {
      single: () => builder,
      maybeSingle: () => builder,
      select: () => builder,
      then: (resolve, reject) => run().then(resolve, reject),
    };
    return builder;
  }

  // ---- Sign-in ------------------------------------------------------------

  const toSession = (user) => (user ? { access_token: "demo-session", user: clone(user) } : null);

  function signInAs(userId) {
    APP_CACHE_KEYS.forEach((key) => writeStore(key, null));
    writeStore(SESSION_KEY, userId);
  }

  const auth = {
    async getUser() { return { data: { user: clone(currentUser(loadDb())) }, error: null }; },
    async getSession() { return { data: { session: toSession(currentUser(loadDb())) }, error: null }; },
    async signInWithPassword({ email }) {
      const user = loadDb().users.find((item) => item.email.toLowerCase() === String(email).trim().toLowerCase());
      if (!user) return { data: {}, error: { message: "This is a demo. Pick one of the sample accounts to sign in." } };
      signInAs(user.id);
      return { data: { user: clone(user), session: toSession(user) }, error: null };
    },
    async signInWithOAuth() {
      return { data: {}, error: { message: "Google sign-in is switched off in the demo. Pick a sample account instead." } };
    },
    async signUp({ email, options }) {
      const db = loadDb();
      if (db.users.some((user) => user.email.toLowerCase() === email.toLowerCase())) {
        return { data: {}, error: { message: "That demo account already exists." } };
      }
      const user = { id: newId(), email, user_metadata: options?.data || {} };
      db.users.push(user);
      saveDb(db);
      signInAs(user.id);
      return { data: { user: clone(user), session: toSession(user) }, error: null };
    },
    async signOut() { signInAs(null); return { error: null }; },
  };

  // ---- Worker endpoints ---------------------------------------------------

  const readFile = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

  // A fixed example of what the import model returns; the chosen file is not read.
  function sampleImport(month) {
    const entry = (sourceRow, day, schoolName, startTime, endTime, hours, color) => ({
      sourceRow,
      sourceRef: `Payment Sheet!R${sourceRow}`,
      date: `${month}-${day}`,
      type: "School Coaching",
      schoolName,
      startTime,
      endTime,
      hours,
      replacementName: "",
      customRate: null,
      claimNotes: "",
      claimCost: null,
      calendarColor: color,
    });
    return {
      month,
      entries: [
        entry(8, "07", "Rookwood Primary", "14:00", "16:00", 2, "#FFB88A"),
        entry(8, "14", "Rookwood Primary", "14:00", "16:00", 2, "#FFB88A"),
        entry(9, "21", "Castleview International", "10:00", "11:30", 1.5, "#F4D35E"),
      ],
      warnings: [{
        sourceRow: 31,
        sourceRef: "Payment Sheet!R31",
        type: "Claim",
        reason: "Demo result: your file was not read. The live app sends the sheet to an AI model, and flags rows like this one, a claim with no date, instead of guessing.",
        claimNotes: "Taxi",
        claimCost: 12.8,
      }],
      payCalculation: {
        standardRate: 38,
        schoolHours: 5.5,
        schoolPay: 209,
        importableClaimTotal: 0,
        importableTotal: 209,
        warningClaimTotal: 12.8,
        workbookClaimTotal: 12.8,
        workbookGrandTotal: 221.8,
      },
    };
  }

  const SAMPLE_ANSWERS = [
    {
      match: "approve",
      source: "Account approval guide",
      answer: "New accounts can't see any timesheet or pay data until a webadmin approves them.\n\n1. Find the person marked **Pending** in Members.\n2. Check that their name and contact details look right.\n3. Select **Approve**.",
    },
    {
      match: "role",
      source: "Roles and permissions",
      answer: "Select **Edit** beside the person's name, choose a new role and save.\n\n- **Employee:** their own timesheet and pay\n- **Manager:** everyone's submissions and payments\n- **Webadmin:** accounts, roles and AI settings\n\nThe last webadmin can't be removed.",
    },
    {
      match: "claim",
      source: "Expense claims checklist",
      answer: "Check that the claim has:\n\n- a date and a short description\n- the amount spent\n- a photo of the receipt\n\nIf something is missing, ask the employee to fix it before you mark the submission as paid.",
    },
  ];

  async function handleWorker(path, method, body) {
    const db = loadDb();
    const actor = getActor(db);
    if (!actor.id) return [401, { error: "Please log in again." }];

    if (path === "/api/claim-proofs/upload-token") {
      return [200, { objectKey: body.objectKey, uploadUrl: `${WORKER_URL}/upload?key=${encodeURIComponent(body.objectKey)}` }];
    }
    if (path.startsWith("/upload?key=")) {
      const image = await readFile(body);
      const fresh = loadDb();
      fresh.objects[decodeURIComponent(path.slice("/upload?key=".length))] = image;
      saveDb(fresh);
      return [200, { ok: true }];
    }
    if (path === "/api/claim-proofs/sign-read") {
      const image = db.objects[body.objectKey];
      return image ? [200, { signedUrl: image, expiresIn: 3600 }] : [404, { error: "Image not found." }];
    }
    if (path === "/api/notices/sender-avatar") return [200, { signedUrl: "" }];
    if (path === "/api/timesheet-xlsx-parse") return [200, { content: JSON.stringify(sampleImport(body.selectedMonth)) }];

    if (actor.role !== "webadmin") return [403, { error: "Webadmin access is required." }];
    if (path === "/api/webadmin-chat") {
      await new Promise((resolve) => setTimeout(resolve, 900)); // show the waiting state
      const question = String(body.messages?.at(-1)?.content || "").toLowerCase();
      const sample = SAMPLE_ANSWERS.find((item) => question.includes(item.match));
      return [200, sample
        ? { answer: `${sample.answer}\n\nThis is a sample answer. No AI model was called.`, sources: [{ title: sample.source }] }
        : {
          answer: "This demo only has sample answers for the three suggested questions, and doesn't call an AI model.\n\nIn the live app, the assistant finds matching support documents in private storage, answers from them and lists the ones it used.",
          sources: [],
        }];
    }
    if (path === "/api/openrouter-settings") {
      if (method === "POST") {
        db.models = { chatModel: body.chatModel || "", importModel: body.importModel || "" };
        saveDb(db);
      }
      const base = { chatModel: "openai/gpt-4.1-mini", importModel: "openai/gpt-5-mini" };
      return [200, {
        ...db.models,
        defaults: base,
        effectiveChatModel: db.models.chatModel || base.chatModel,
        effectiveImportModel: db.models.importModel || base.importModel,
      }];
    }
    return [404, { error: "Not found." }];
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    if (!url.startsWith(WORKER_URL)) return realFetch(input, init);
    try {
      const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
      const [status, payload] = await handleWorker(url.slice(WORKER_URL.length), init.method || "GET", body);
      return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), { status: 500 });
    }
  };

  // ---- Demo bar -----------------------------------------------------------

  const views = {
    employee: ["Coach", "./employee-dashboard.html"],
    trainee: ["Trainee", "./employee-dashboard.html"],
    manager: ["Manager", "./manager-dashboard.html"],
    webadmin: ["Webadmin", "./webadmin-dashboard.html"],
  };

  function renderBar() {
    if (document.getElementById("cgDemoBar")) return;
    const activeId = currentUser(loadDb())?.id;
    const bar = document.createElement("aside");
    bar.id = "cgDemoBar";
    bar.setAttribute("aria-label", "Demo controls");
    const label = document.createElement("span");
    label.className = "cg-demo-label";
    label.textContent = "Demo with made-up data. View as:";
    bar.append(label);

    window.cgDemoData.accounts.forEach((account) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.cgIconified = "true"; // keep ui-effects.js from adding icons
      button.textContent = views[account.key][0];
      button.title = `Sign in as ${account.name}`;
      button.setAttribute("aria-pressed", String(account.id === activeId));
      button.addEventListener("click", () => {
        signInAs(account.id);
        window.location.href = views[account.key][1];
      });
      bar.append(button);
    });

    const reset = document.createElement("button");
    reset.type = "button";
    reset.dataset.cgIconified = "true";
    reset.className = "cg-demo-reset";
    reset.textContent = "Reset";
    reset.addEventListener("click", () => {
      writeStore(DB_KEY, null);
      signInAs(null);
      window.location.href = "./login.html";
    });
    bar.append(reset);
    document.body.append(bar);
    document.body.classList.add("cg-demo");
  }

  // Login page only: one click into the coach's dashboard.
  function renderSkipLogin() {
    const form = document.getElementById("loginForm");
    if (!form) return;
    const coach = window.cgDemoData.accounts.find((account) => account.key === "employee");
    const skip = document.createElement("div");
    skip.className = "cg-demo-skip";
    skip.innerHTML = `
      <button class="submit-button primary" type="button" id="skipLoginButton" data-cg-iconified="true">Skip login</button>
      <p>Opens as a coach. Switch roles in the bar below.</p>
      <div class="divider" aria-hidden="true"><span>Or sign in</span></div>`;
    skip.querySelector("button").addEventListener("click", () => {
      signInAs(coach.id);
      window.location.href = "./employee-dashboard.html";
    });
    form.before(skip);
  }

  function renderDemoControls() {
    renderBar();
    renderSkipLogin();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", renderDemoControls);
  else renderDemoControls();

  window.cgDemo = { createClient: () => ({ from, rpc, auth }), workerUrl: WORKER_URL };
})();
