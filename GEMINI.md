---
description: Architecture, classroom UX, theme parity, date-input safety, and verification guardrails for Class Timer.
---

# Class Timer — Project Rules

## 1. Stack, Data Safety & Git
- **Plain static PWA only**: Edit only `index.html`, `styles.css`, `app.js`, `sw.js`, `manifest.webmanifest`, and `icon.svg`. Do not introduce build tools, bundlers, or external frameworks (deployed directly to GitHub Pages).
- **Backward-compatible migrations**: Any new `config` or `prefs` field must be normalized safely in `migrateConfig()` / `defaultPrefs()` and added to `SYNCABLE_PREF_KEYS` + `buildDisplayPrefsEnvelope()` when visual/alert-related, preserving existing classes, semesters, history, and Gist sync state.
- **No secrets or unrequested commits**: Never commit personal GitHub tokens, Gist URLs, or scratch files. Never run `git commit` or `git push` unless the user explicitly asks.

## 2. Classroom UX & Visual Consistency
- **Calm during active work**: Keep all progress bar styles, countdown visuals, and active-activity states calm and subtle so students are never distracted. Restrict celebratory/mood motion to Standby, finish-line completion, or teacher-triggered Kudos, and always honor the `Classroom Mood: Off` setting and `prefers-reduced-motion`.
- **Palette, font & theme parity**: Derive every UI control, active pill, modal (Setup, Quick Timer, Conferences, History), Pop-Out Display, and dynamic SVG favicon from the active palette CSS variables (`--ui-accent`, `--accent-rgb`, `--grad`) and active timer font. Verify both Dark and Light themes; do not put OS emojis in `document.title` or toolbar chrome.
- **Stable, non-scrolling fullscreen layout**: Fullscreen (`100dvh`) must never vertically scroll. Avoid conditional controls that shift adjacent inputs when toggled, keep progress bar clock timestamps centered on segment gaps (colon aligned to gap center), and keep the presenter name + talk title in a dedicated centered header block separate from phase/status pills.
- **Editor & scheduling conventions**:
  - The last activity in a regular class plan always fills remaining time (`Rest` — no redundant Rest toggle or bottom `+ Activity` button when between-row insert is present).
  - Keep editing interactions consistent across Class Plan, Saved Templates, and Conferences (between-row insert, drag + `Alt+↑/↓` reorder, 2-tap destructive confirms, Undo toast).
  - Keep recurring **Semesters & Classes** in `Setup → Schedule`, and keep standalone **Conferences** in their dedicated topbar launcher (`#btn-conferences`), surfacing conference chips in the top bar only when active, live, scheduled today, or pinned.
  - Keep Standby prompts time-aware (never show passing-period wording weeks before term starts).

## 3. Technical Guardrails
- **Native `<input type="date">` safety**:
  - Never destroy or re-render a focused `<input type="date">` container inside its `change` handler — update badges/metadata in place instead.
  - Validate with `isValidIsoDate()` (`19xx`/`20xx`) so Chrome/Edge intermediate typed years (`0002-xx-xx`) are ignored until all 4 digits are entered, and restore the last saved valid date on `focusout` if blurred incomplete.
  - Use `max="9999-12-31"` without a `1900` `min` floor so `ArrowUp` on an empty year starts at the current year.
- **Pop-Out Display privacy & smoothness**: Patch Pop-Out DOM in place whenever view structure is unchanged (avoiding shader flicker), mirror palette/font/mood preferences via `BroadcastChannel`, and never expose private advisor intro notes or inline edit controls on the projector window.

## 4. Verification Workflow
- After JS/CSS edits, run `node --check app.js` and verify balanced CSS braces in `styles.css`.
- Verify live in the browser against a local `Cache-Control: no-store` static server with `0` console/page errors, visually inspect rendered screenshots, and clean up any temporary test classes, conferences, welcome notes, or history records so the user's saved state remains untouched.
