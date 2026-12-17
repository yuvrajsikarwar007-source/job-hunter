# Job Hunter

An automated, human-in-the-loop job discovery, resume tailoring, and application control center built with **Node.js**, **Express**, and **SQLite** (`node:sqlite`).

## Features

- **Job Discovery (`src/collector.js`)**: Fetches jobs from Remotive, Greenhouse, and Lever public boards using configurable keyword, title, and location filters (`config/sources.json`).
- **Pause/Resume State Machine (`src/db.js`)**: Tracks every job through `DISCOVERED`, `AWAITING_APPROVAL`, `APPROVED`, `PAUSED_ON_ISSUE`, `READY_TO_RESUME`, `SUBMITTED`, and `SKIPPED`—pausing on blockers instead of canceling.
- **Resume Tailoring & PDF Generation (`src/tailor.js`)**: Ranks verified skills, experience bullets, and projects from `config/master_resume.json` (with optional OpenAI summary refinement) and renders clean ATS-friendly PDFs via `pdfkit`.
- **Telegram Approval Bot (`src/telegram.js`)**: Sends tailored PDFs with inline **Approve / Skip** buttons and syncs button clicks back to the database.
- **Live Control Center (`public/index.html`)**: Real-time Server-Sent Events (SSE) notifications, desktop alerts, PDF preview, and Q&A memory management.

## Setup

```bash
npm install
cp .env.example .env   # optional: add TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, OPENAI_API_KEY
```

Edit `config/master_resume.json` with your personal resume details and `config/sources.json` with your target job boards and keywords.

## Run

```bash
npm start
```

Open **http://localhost:3000** in your browser.

## Test

```bash
npm test
```
