# Class Timer

A classroom, student presentation, and senior conference timer built for tablets (such as Samsung Galaxy Tab) and classroom projectors.

**Live app:** https://hash-wa.github.io/class-timer/

## What it does

- **Room-filling countdown, adaptive phase aura & pill-segmented timeline.** The main countdown sits optically centered (`text-box-trim`) inside a frosted obsidian glass stage whose subtle ambient glow shifts smoothly with pacing (indigo/cyan cruising, cyan Q&A, warm amber warning, crimson overdue, calm slate paused). A single centered header capsule (`Fri, Dec 4 | 10:54³¹ PM | Class Left 39⁰¹`) pairs with a pill-segmented progress bar and fixed right-rail controls (`>` / `<` / `⏸`).
- **6 selectable progress bar styles + Daily Random.** Choose your favorite fill style in **Setup → Display**—**Luminous** (specular glow), **Liquid** (undulating wave edge), **Grain** (stippled shimmer), **Bands** (stepped ribbons), **Threads** (luminous fibers), or **Minimal**—or leave **Daily Random** enabled to automatically rotate to a fresh style every calendar day (never repeating two days in a row, with a one-tap **↻ Try another** reroll). Syncs live to the Pop-Out Display window and freezes cleanly when paused or with `prefers-reduced-motion`.
- **Installable PWA & offline reliability.** Install directly to your Samsung Galaxy Tab or laptop home screen (`manifest.webmanifest` + `sw.js` service worker). Runs fully offline if campus Wi-Fi drops, displays a calm `Offline` indicator in the top bar, and automatically flushes queued Gist edits when connectivity returns.
- **Silent-room visual flash signals.** Optional border sweep animation (amber at pre-end warning, crimson at `0:00` and total cap) works even when sound is muted and mirrors directly to the Pop-Out Display Window. Toggle in Setup → Display.
- **On-stage Quick Plan with Week-Ahead scheduling & drag-to-resize.** Click **Plan** (or press **P**) right inside any class to plan live while watching the segmented bar update above:
  - **Week-ahead date-pinned plans (`Plan for:`):** Pick `Default`, one of your next upcoming class meeting dates, or any calendar date to schedule special lectures, reviews, or presentation days in advance. Overrides sync to your GitHub Gist and activate automatically on that date.
  - **Drag-to-resize progress bar dividers:** While Quick Plan is open on today's regular class plan, drag any divider directly on the progress bar (touch or mouse) to rebalance adjacent activity durations in real time.
  - **First-class `Rest` (Fill remaining) duration:** Mark any activity (e.g., `ICA`) as **★ Rest** so it automatically expands or shrinks to fill the remaining class window.
  - **One-line Quick Type:** Type `logi 5, kahoot 10, ICA *` and press Enter to build a full class plan in seconds.
  - **Smart suggestions & multi-section apply:** One-tap chips from your run history plus checkboxes to apply a default or date-pinned plan across multiple sections at once.
- **Presentation Day mode (`Announcements + N × (X Talk + Y Q&A)`).** Switch any class (or a specific future date) to **Presentation Day** inside Quick Plan:
  - **Paste a list & Shuffle order:** Paste one team or student per line (optionally `Team Alpha — Smart Grid`) from your LMS/roster to populate all groups in one step, and tap **Shuffle order** to randomize who presents first.
  - **Linked Talk & Q&A budget with live Buffer:** Both Talk and Q&A can run past `0:00` if needed; running over `X` shrinks Q&A in real time toward the `X + Y` cap, and finishing early updates the progress bar and live **Buffer** segment immediately.
  - **Toggleable unused-time roll-over & handoff pause:** Roll unused talk minutes into Q&A (or keep Q&A strictly capped at `Y`), pause cleanly between groups with **Skip**, and reorder groups with `↑`/`↓`.
- **Senior Conferences mode (`20m` Talk + `5m` Q&A + Advisor Intro).** Dedicated **Senior Conference** chips sit beside your classes for thesis/capstone sessions:
  - **Built-in Advisor Intro Stage:** Read speaker name, talk title, and private intro bullets directly on your tablet—notes automatically hide when Talk starts.
  - **Hands-free auto-start:** Choose **Walk-away Delay** (`5s / 10s / 15s`), **Timed Intro**, opt-in **Voice Cue** (Chrome/Edge Web Speech API with 3s cancelable grace countdown), or a **scheduled start time**.
  - **Clean Pop-Out Display Window:** Synced audience/projector window via `BroadcastChannel` showing Welcome Slide → Giant Timer + visual flashes without exposing private notes or controls.
- **Independent Ad-Hoc Quick Timer (`Q`).** Launch a standalone countdown (`1m / 2m / 3m / 5m / 10m / 15m` or custom minutes & label) for pop quizzes, pair-share discussions, or breaks without pausing or touching your running class schedule. Closing keeps it ticking in the background with a live indicator dot in the top bar.
- **Run History Insights & CSV Export.** Review completed runs with class & type filters, on-time percentage (`±2m`), average finish drift, planned-vs-median-actual pacing per activity, and one-click **Export CSV**.
- **Cross-device GitHub Gist sync.** Use the top-bar **Sync** pill (or Setup → Sync) for automatic two-way sync across home, laptop, and tablet (`class-timer-data.json`), or paste just a Gist URL on a shared classroom PC for safe read-only pickup.

## Keyboard & Remote Shortcuts

- **Space / → / N / PageDown** — Next activity / Start Talk / Advance to Q&A / Next group
- **← / PageUp** — Back / Undo (restores previous phase clock)
- **K / Pause** — Pause / Resume the active timer
- **Q** — Open / close Ad-Hoc Quick Timer
- **P** — Toggle inline Quick Plan
- **Click / tap any segment on the progress bar** — Jump directly to that activity, group, or Talk/Q&A phase
- **1–9** / **Shift+1–9** — Add / subtract minutes on the active timer
- **F** — Fullscreen
- **D** — Toggle Dark / Light theme
- **Esc** — Close panels or cancel an active auto-start countdown

## Development

Plain HTML/CSS/JS — no build step. Open `index.html` in a browser or serve the folder with any static server. Pushing to `main` deploys to GitHub Pages via `.github/workflows/deploy.yml` (which also stamps the cache-busting build version in `index.html` and `sw.js`).
