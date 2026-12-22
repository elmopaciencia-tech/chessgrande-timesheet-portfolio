// Fictional seed data for the demo. Every person, school, account number and
// amount here is invented. Dates are generated relative to today.
(function initDemoData() {
  const pad = (n) => String(n).padStart(2, "0");
  const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  const addHours = (time, hours) => {
    const [h, m] = time.split(":").map(Number);
    const total = h * 60 + m + Math.round(hours * 60);
    return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
  };

  const RECEIPT_KEY = "r2/demo/sample-receipt.svg";
  const RECEIPT_IMAGE = `data:image/svg+xml,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="560" viewBox="0 0 420 560">'
    + '<rect width="420" height="560" fill="#f7f3ea"/><g font-family="monospace" fill="#17233a">'
    + '<text x="210" y="80" font-size="26" text-anchor="middle">SAMPLE RECEIPT</text>'
    + '<text x="210" y="112" font-size="15" text-anchor="middle">Made up for this demo</text>'
    + '<path d="M50 145h320M50 330h320" stroke="#17233a" stroke-dasharray="6 6"/>'
    + '<text x="50" y="195" font-size="18">Taxi to school</text><text x="370" y="195" font-size="18" text-anchor="end">18.40</text>'
    + '<text x="50" y="235" font-size="18">Chess clock battery</text><text x="370" y="235" font-size="18" text-anchor="end">6.10</text>'
    + '<text x="50" y="380" font-size="22">TOTAL</text><text x="370" y="380" font-size="22" text-anchor="end">S$24.50</text>'
    + "</g></svg>"
  )}`;

  const uuid = (group, n) => `00000000-0000-4000-8${String(group).padStart(3, "0")}-${String(n).padStart(12, "0")}`;

  const people = [
    { key: "employee", n: 1, name: "Avery Tan", email: "coach@example.com", seniority: "chess_coach", rate: 38 },
    { key: "trainee", n: 2, name: "Morgan Lee", email: "trainee@example.com", seniority: "trainee", rate: 0, stipend: 120 },
    { key: "manager", n: 3, name: "Jamie Lim", email: "manager@example.com", role: "manager", seniority: "senior_chess_coach", rate: 52 },
    { key: "webadmin", n: 4, name: "Riley Goh", email: "admin@example.com", role: "webadmin", seniority: "senior_chess_coach", rate: 52 },
    { key: "casey", n: 5, name: "Casey Wong", email: "casey@example.com", seniority: "senior_chess_coach", rate: 48 },
    { key: "sam", n: 6, name: "Sam Ng", email: "sam@example.com", seniority: "chess_coach", rate: 36 },
    { key: "drew", n: 7, name: "Drew Koh", email: "drew@example.com", seniority: "chess_coach", rate: 0, pending: true },
  ];

  // weekday (0 = Sunday), school, start, hours, colour, type, custom rate
  const schedules = {
    employee: [
      [2, "Maple Grove Primary", "14:30", 1.5, "#B4CFA4", "School Coaching"],
      [4, "Bishop Hill Primary", "14:00", 2, "#A0C5E3", "School Coaching"],
      [5, "Private Lesson", "16:00", 1.5, "#BBA6DD", "Private", 70],
      [6, "Castleview International", "10:00", 2, "#F4D35E", "School Coaching"],
    ],
    casey: [
      [1, "Castleview International", "15:00", 2, "#F4D35E", "School Coaching"],
      [3, "Rookwood Primary", "14:00", 2, "#FFB88A", "School Coaching"],
      [6, "Holiday Chess Camp", "09:00", 3, "#FBC2C2", "Camp"],
    ],
    sam: [
      [2, "Rookwood Primary", "14:30", 1.5, "#FFB88A", "School Coaching"],
      [5, "Bishop Hill Primary", "14:00", 2, "#A0C5E3", "School Coaching"],
    ],
  };

  function createSeed(now = new Date()) {
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const db = {
      users: [],
      profiles: [],
      draft_timesheet_entries: [],
      payroll_submissions: [],
      payroll_entries: [],
      quick_add_templates: [],
      employee_notices: [],
      employee_notice_recipients: [],
      objects: { [RECEIPT_KEY]: RECEIPT_IMAGE },
      models: { chatModel: "", importModel: "" },
    };
    const byKey = {};
    let sequence = 0;
    const nextId = (group) => uuid(group, ++sequence);

    people.forEach((person) => {
      const id = uuid(1, person.n);
      const created = new Date(now.getFullYear(), now.getMonth() - (person.pending ? 0 : 9 + person.n), person.pending ? now.getDate() : 3);
      byKey[person.key] = { ...person, id };
      db.users.push({ id, email: person.email, user_metadata: { full_name: person.name } });
      db.profiles.push({
        id,
        full_name: person.name,
        username: person.email.split("@")[0],
        phone_number: `+65 0000 000${person.n}`,
        bank_account_number: `000-00000${person.n}-0`,
        bank_name: "Example Bank",
        account_type: "Savings",
        hourly_rate: person.rate,
        pay_policy: person.seniority === "trainee" ? "weekly_stipend" : "monthly_hourly",
        weekly_stipend_amount: person.stipend || 0,
        avatar_r2_key: null,
        role: person.role || "employee",
        seniority_level: person.seniority,
        created_at: created.toISOString(),
        approved_at: person.pending ? null : created.toISOString(),
      });
    });

    function draft(person, date, session) {
      const [, school, start, hours, color, type, customRate = null, extra = {}] = session;
      const row = {
        id: nextId(2),
        employee_id: person.id,
        created_by: person.id,
        updated_by: person.id,
        submission_id: null,
        status: "active",
        school_name: school,
        date: iso(date),
        type,
        start_time: start || null,
        end_time: start ? addHours(start, hours) : null,
        start_time_minutes: start ? Number(start.slice(0, 2)) * 60 + Number(start.slice(3)) : 0,
        hours,
        replacement_name: null,
        custom_rate: customRate,
        notes: null,
        repeats_weekly: false,
        repeat_until: null,
        claim_notes: null,
        claim_cost: null,
        claim_amount_cents: 0,
        claim_proof_name: null,
        claim_image_path: null,
        claim_proof_data_url: null,
        claim_image_url: null,
        calendar_color: color,
        created_at: date.toISOString(),
        updated_at: date.toISOString(),
        ...extra,
      };
      db.draft_timesheet_entries.push(row);
      return row;
    }

    const claim = (person, date) => draft(person, date, [0, "Claims", null, 0, "#8BA47C", "Claim", null, {
      notes: "Taxi and clock battery for Bishop Hill Primary",
      claim_amount_cents: 2450,
      claim_proof_name: "sample-receipt.svg",
      claim_image_url: RECEIPT_KEY,
    }]);

    function submit(person, rows, period, submittedAt, paidAt) {
      const id = nextId(3);
      const weekly = person.seniority === "trainee";
      const reimbursement = rows.reduce((sum, row) => sum + row.claim_amount_cents / 100, 0);
      const basePay = weekly
        ? person.stipend
        : rows.reduce((sum, row) => sum + row.hours * (row.custom_rate || person.rate), 0);
      const profile = db.profiles.find((item) => item.id === person.id);
      db.payroll_submissions.push({
        id,
        employee_id: person.id,
        employee_name: person.name,
        bank_name: profile.bank_name,
        account_type: profile.account_type,
        bank_account: profile.bank_account_number,
        month: period.start.slice(0, 7),
        month_label: period.label,
        period_type: weekly ? "weekly" : "monthly",
        period_start: period.start,
        period_end: period.end,
        pay_policy: profile.pay_policy,
        hourly_rate: person.rate,
        weekly_stipend_amount: person.stipend || 0,
        total_hours: rows.reduce((sum, row) => sum + row.hours, 0),
        base_pay: basePay,
        reimbursement_pay: reimbursement,
        total_pay: basePay + reimbursement,
        submitted_at: submittedAt.toISOString(),
        paid_at: paidAt ? paidAt.toISOString() : null,
        paid_by: paidAt ? byKey.manager.id : null,
      });
      rows.forEach((row) => {
        row.status = "submitted";
        row.submission_id = id;
        db.payroll_entries.push({
          id: nextId(4),
          submission_id: id,
          school_name: row.school_name,
          date: row.date,
          type: row.type,
          start_time: row.start_time,
          end_time: row.end_time,
          hours: row.hours,
          replacement_name: row.replacement_name,
          custom_rate: row.custom_rate,
          claim_notes: row.claim_amount_cents
            ? `[ClaimCost:${(row.claim_amount_cents / 100).toFixed(2)}] ${row.notes}`
            : null,
          claim_image_url: row.claim_image_url,
          calendar_color: row.calendar_color,
        });
      });
      return id;
    }

    function fillMonth(person, sessions, monthOffset) {
      const first = new Date(today.getFullYear(), today.getMonth() + monthOffset, 1);
      const last = new Date(first.getFullYear(), first.getMonth() + 1, 0);
      const rows = [];
      for (let date = first; date <= last; date = addDays(date, 1)) {
        sessions.filter((session) => session[0] === date.getDay()).forEach((session) => rows.push(draft(person, date, session)));
      }
      const period = {
        start: iso(first),
        end: iso(last),
        label: first.toLocaleDateString("en-SG", { month: "long", year: "numeric" }),
      };
      return { rows, first, period };
    }

    let lastPaid = null;
    [["employee", 7], ["casey", 3], ["sam", 2]].forEach(([key, months]) => {
      const person = byKey[key];
      for (let offset = -months; offset <= 0; offset += 1) {
        const { rows, first, period } = fillMonth(person, schedules[key], offset);
        if (key === "employee" && offset % 3 === 0) rows.push(claim(person, addDays(first, 14)));
        if (key === "employee" && offset === 0) {
          draft(person, addDays(first, 8), [0, "Rookwood Primary", "14:00", 2, "#FFB88A", "Replacement", null, { replacement_name: "Sam Ng" }]);
        }
        if (offset === 0) continue; // the current month stays editable
        const nextMonth = new Date(first.getFullYear(), first.getMonth() + 1, 1);
        const submittedAt = new Date(Math.min(nextMonth.getTime() + 36e5 * 10, now.getTime()));
        const paid = offset < -1;
        const paidAt = paid ? addDays(nextMonth, 5) : null;
        const id = submit(person, rows, period, submittedAt, paidAt);
        if (key === "employee" && offset === -2) lastPaid = { id, period, paidAt };
      }
    });

    // Trainee: two submitted weeks, one finished week ready to submit, and the current week.
    const monday = addDays(today, -((today.getDay() + 6) % 7));
    const trainee = byKey.trainee;
    [-3, -2, -1, 0].forEach((week) => {
      const start = addDays(monday, week * 7);
      const end = addDays(start, 6);
      const rows = [
        draft(trainee, addDays(start, 1), [2, "Maple Grove Primary", "14:30", 1.5, "#B4CFA4", "School Coaching"]),
        draft(trainee, addDays(start, 3), [4, "Bishop Hill Primary", "14:00", 2, "#A0C5E3", "School Coaching"]),
      ];
      if (week >= -1) return;
      submit(trainee, rows, {
        start: iso(start),
        end: iso(end),
        label: window.traineePayPolicy?.getWeekPeriod?.(iso(start))?.label || formatWeek(start, end),
      }, addDays(end, 1), week === -3 ? addDays(end, 3) : null);
    });

    [[2, "Maple Grove Primary", "14:30", 1.5, "#B4CFA4"], [4, "Bishop Hill Primary", "14:00", 2, "#A0C5E3"]].forEach((item) => {
      db.quick_add_templates.push({
        id: nextId(5),
        employee_id: byKey.employee.id,
        weekday: item[0],
        school_name: item[1],
        start_time: item[2],
        hours: item[3],
        calendar_color: item[4],
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      });
    });

    function notice(title, body, type, recipients, created, submissionId = null, readAt = null) {
      const id = nextId(6);
      db.employee_notices.push({
        id,
        created_by: byKey.manager.id,
        title,
        body,
        notice_type: type,
        related_submission_id: submissionId,
        created_at: created.toISOString(),
      });
      recipients.forEach((key) => db.employee_notice_recipients.push({ notice_id: id, employee_id: byKey[key].id, read_at: readAt }));
    }
    notice("Payroll cut-off", "Please submit this month's timesheet by the last working day.", "manual", ["employee", "casey", "sam"], addDays(today, -2));
    if (lastPaid) {
      notice("Payment completed", `Your ${lastPaid.period.label} payroll has been marked as paid.`, "payment", ["employee"], lastPaid.paidAt, lastPaid.id, lastPaid.paidAt.toISOString());
    }

    return db;
  }

  function formatWeek(start, end) {
    const day = (date) => date.toLocaleDateString("en-SG", { day: "numeric", month: "short" });
    return `${day(start)}–${day(end)} ${end.getFullYear()}`;
  }

  window.cgDemoData = {
    createSeed,
    accounts: people.filter((person) => ["employee", "trainee", "manager", "webadmin"].includes(person.key))
      .map(({ key, n, name, email }) => ({ key, id: uuid(1, n), name, email })),
  };
})();
