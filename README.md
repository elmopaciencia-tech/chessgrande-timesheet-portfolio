# Chess Grande Timesheet

A timesheet and payroll web app for Chess Grande, a chess coaching company in Singapore. Coaches used to fill in a spreadsheet every month. Now they log work on a shared calendar, check their pay and submit it, and managers review and pay from one place.

**[Try the live demo](https://elmopaciencia-tech.github.io/chessgrande-timesheet-portfolio/)**: no sign-up needed. Click **Skip login**, then use the bar at the bottom to switch between a coach, a trainee, a manager and a webadmin.

This is a public copy for my portfolio. The people, schools, bank details and amounts in the demo are made up, and it has no connection to the company's real system.

![Coach's monthly calendar and entry form](assets/readme/employee-timesheet.png)

## A two-minute tour

1. **Coach:** open Timesheet, add or edit a session, then open Submission View and press Submit Payroll.
2. **Manager:** expand Avery Tan, open the submission, and mark it as paid.
3. **Coach:** the payment notice and updated history are on the dashboard.
4. **Webadmin:** approve Drew Koh, whose new account is waiting.

Changes are saved in your browser only. Reset puts everything back.

## What it does

| Role | Main tasks |
| --- | --- |
| Employee | Log lessons, replacements, camps, events and expense claims; attach receipts; review and submit pay |
| Manager | Review submissions, correct entries, mark payments, set pay rates, send notices |
| Webadmin | Approve new accounts, manage roles, choose AI models, ask questions about support documents |

Coaches are paid by the hour each month. Trainees get a fixed stipend for each Monday–Sunday week with eligible work.

| Pay review | Manager dashboard |
| --- | --- |
| ![Pay review with hours, rate and total](assets/readme/pay-review.png) | ![Manager dashboard with one coach's submissions open](assets/readme/manager-dashboard.png) |

## How it is built

```mermaid
flowchart LR
  B[Browser<br>HTML, CSS, JavaScript] -->|user session| S[(Supabase<br>Auth and Postgres)]
  B -->|signed uploads, imports, chat| W[Cloudflare Worker]
  W --> R[(Private R2 storage)]
  W --> O[OpenRouter models]
  A[AI apps] -->|OAuth, MCP| M[MCP Worker]
  M -->|same user session| S
```

- **Database access rules.** Postgres Row Level Security decides who can read or change each record, so hiding a button is never the only protection. The database schema is not included in this copy.
- **Submitted pay is a snapshot.** Drafts stay editable; a submission copies them, so later rate changes don't rewrite earlier pay.
- **Private receipts.** Files are stored in private storage and opened through short-lived signed links. See [`cloudflare-worker/`](cloudflare-worker).
- **AI import with review.** A model turns an old Excel sheet into draft entries. The app validates them, recalculates totals and flags anything unclear before the user imports it.
- **MCP server.** Staff can connect an AI app to read and edit their own draft entries, and nothing else. It signs in as the user rather than with an admin key. See [`mcp-worker/`](mcp-worker).

### How the demo works

The demo runs the app's own pages. With no backend set in [`config.js`](config.js), [`demo/demo-backend.js`](demo/demo-backend.js) stands in for Supabase and the Cloudflare Worker, with a simplified copy of the access rules. AI features return a fixed, labelled example instead of calling a model, and Google sign-in is off.

## Run it locally

```sh
git clone https://github.com/elmopaciencia-tech/chessgrande-timesheet-portfolio.git
cd chessgrande-timesheet-portfolio
python3 -m http.server 8000 --bind 127.0.0.1
```

Open <http://127.0.0.1:8000/>. There is no build step.

To run the tests, use Node.js 22 or newer and pnpm:

```sh
pnpm install
pnpm test
```

The database schema is left out, so this copy runs as the demo only and is not ready to connect to a real backend.

## Known limits

- The larger pages keep their markup, styles and behaviour in one file. Splitting them into modules would make them easier to maintain.
- Many tests check source code or use mocks. They don't test the access rules against a running Postgres database.

## Rights

Shared for portfolio review. No licence is granted for reuse, and the Chess Grande name and logo belong to their owner.
