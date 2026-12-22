import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const manager = fs.readFileSync(path.join(process.cwd(), "manager-dashboard.html"), "utf8");
const pay = fs.readFileSync(path.join(process.cwd(), "chess-timesheet-pay.html"), "utf8");
const traineePolicy = fs.readFileSync(path.join(process.cwd(), "trainee-pay-policy.js"), "utf8");
const managerEntry = fs.readFileSync(path.join(process.cwd(), "manager-entry.html"), "utf8");

[
  'id="profileModalPayPolicy"',
  'id="profileModalPayPolicy" disabled',
  'value="monthly_hourly"',
  'value="weekly_stipend"',
  'id="profileModalWeeklyStipend"',
  "Weekly stipend",
  "new_pay_policy:",
  "new_weekly_stipend_amount:",
  "syncProfilePayPolicyFields",
  "getLockedPayPolicy",
  'submission.payPolicy === "weekly_stipend"',
  "Weekly stipend",
].forEach((snippet) => {
  assert.ok(manager.includes(snippet), `manager trainee controls should include ${snippet}`);
});
assert.ok(
  manager.includes("pay_policy, weekly_stipend_amount"),
  "the manager directory should load trainee payroll settings"
);
assert.doesNotMatch(
  manager,
  /profileModalPayPolicy\.addEventListener\("change"/,
  "managers should not be able to override the pay structure independently of role"
);
assert.match(
  manager,
  /const nextPayPolicy = getLockedPayPolicy\(nextSeniority\);/,
  "manager saves should derive pay structure from the selected role"
);

[
  '<script src="./trainee-pay-policy.js"></script>',
  "isWeeklyStipendProfile",
  "calculateTraineePaySummary",
  "loadTraineeSubmissions",
  "submitTraineeWeeklyPayroll",
  '.rpc("submit_trainee_weekly_payroll"',
  "requested_period_start:",
  "Submit Ready Weeks",
  'payRateLabel.textContent = "Pay Per Week"',
].forEach((snippet) => {
  assert.ok(pay.includes(snippet), `trainee pay page should include ${snippet}`);
});
[
  'id="traineeWeeklySummary"',
  'id="traineeWeekList"',
  'aria-label="Trainee weekly stipend summary"',
  ".trainee-weekly-summary",
  "Any positive work qualifies",
  "renderTraineeWeeklySummary",
  'payRateLabel.textContent = "Weekly stipend"',
].forEach((snippet) => {
  assert.ok(!pay.includes(snippet), `trainee pay page should remove ${snippet}`);
});
assert.doesNotMatch(
  pay,
  /weeklyStipend <= 0|must set your weekly stipend/,
  "trainee submission should not be blocked while manager payroll values are unset"
);
assert.match(
  pay,
  /if \(isWeeklyStipendProfile\(\)\)[\s\S]*await submitTraineeWeeklyPayroll\(\);[\s\S]*return;/,
  "the pay form should route configured trainees into the weekly submission flow"
);
assert.match(
  pay,
  /function render\(\)[\s\S]*isWeeklyStipendProfile\(\)[\s\S]*calculateTraineePaySummary/,
  "the pay summary should keep weekly stipend calculations without rendering the removed panel"
);
assert.match(
  pay,
  /function calculateTraineePaySummary\(summaryEntries\)[\s\S]*groupEntriesByWeek\(summaryEntries\)[\s\S]*calculateWeeklySummary\(weekEntries, weeklyStipend\)/,
  "the trainee pay total should still be calculated from qualifying weekly entries"
);

[
  'id="payRateLabel"',
  "payPolicy:",
  "weeklyStipendAmount:",
  'payRateLabel.textContent = submission.payPolicy === "weekly_stipend" ? "Weekly stipend" : "Rate";',
].forEach((snippet) => {
  assert.ok(managerEntry.includes(snippet), `manager submission review should include ${snippet}`);
});

console.log("trainee weekly-pay UI checks passed");
