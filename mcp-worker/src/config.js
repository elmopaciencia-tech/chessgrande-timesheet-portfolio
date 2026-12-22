// Shared limits and vocabularies for the Chess Grande timesheet MCP server.
// The colour palette must match draft-timesheet-store.js, calendar-colors.js
// and the calendar_color check constraint in the database schema.

export const ENTRY_TYPES = Object.freeze([
  "School Coaching",
  "Replacement",
  "Private",
  "Camp",
  "Event",
  "Claim",
]);

// Types that are always timed work. Event can be timed or an expense.
export const TIMED_TYPES = Object.freeze(["School Coaching", "Replacement", "Private", "Camp"]);

export const CALENDAR_COLORS = Object.freeze([
  "#FFF689",
  "#F4D35E",
  "#FFB88A",
  "#FF9C5B",
  "#F67B45",
  "#FBC2C2",
  "#E39B99",
  "#CB7876",
  "#B4CFA4",
  "#8BA47C",
  "#62866C",
  "#A0C5E3",
  "#81B2D9",
  "#32769B",
  "#BBA6DD",
  "#8C7DA8",
  "#64557B",
  "#1E2136",
]);

export const LIMITS = Object.freeze({
  maxBatch: 50,
  maxRangeDays: 92,
  maxDaysBack: 400,
  maxDaysAhead: 120,
  maxHours: 16,
  minHours: 0.25,
  maxCustomRate: 1000,
  maxClaimCost: 10000,
  maxNameLength: 120,
  maxNotesLength: 500,
});

export const TIME_ZONE = "Asia/Singapore";
