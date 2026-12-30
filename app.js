'use strict';

/* ================= Display-window mode detection ================= */

const IS_DISPLAY = new URLSearchParams(location.search).get('display') === '1';
const DISPLAY_CHANNEL_NAME = 'class-timer-display-v2';
let displayChannel = null;
try {
  if ('BroadcastChannel' in window) displayChannel = new BroadcastChannel(DISPLAY_CHANNEL_NAME);
} catch { /* BroadcastChannel unavailable */ }

/* ================= Storage & Defaults ================= */

const CONFIG_KEY = 'classTimer.config.v1';
const RUNTIME_KEY = 'classTimer.runtime.v1';
const PREFS_KEY = 'classTimer.prefs.v1';
const HISTORY_KEY = 'classTimer.history.v1';
const SYNC_KEY = 'classTimer.sync.v1';

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function isoDateKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseISODate(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  return new Date(y || 2026, (m || 1) - 1, d || 1, 12, 0, 0, 0);
}

function fmtShortISODate(iso) {
  if (iso === isoDateKey()) return 'Today';
  return parseISODate(iso).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

// Shared across linked presentation dates (Talk/Q&A format & signals only;
// Announcements minutes and Group lists stay independent per date).
const PRES_RULE_KEYS = [
  'talkMin', 'qaMin',
  'talkWarnMin', 'qaWarnSec',
  'rollUnusedToQa', 'handoffPause', 'showBuffer',
];

function copyPresRules(src, dst) {
  if (!src || !dst) return;
  PRES_RULE_KEYS.forEach((k) => {
    if (src[k] !== undefined) dst[k] = src[k];
  });
}

function presRulesMatch(a, b) {
  if (!a || !b) return false;
  return PRES_RULE_KEYS.every((k) => a[k] === b[k]);
}

function presentationDatesFor(cls) {
  if (!cls || !cls.datedPlans) return [];
  return Object.keys(cls.datedPlans)
    .filter((dk) => /^\d{4}-\d{2}-\d{2}$/.test(dk) && cls.datedPlans[dk]?.mode === 'presentations')
    .sort();
}

function presOverMin(pres, classDur) {
  if (!pres || !Array.isArray(pres.groups)) return 0;
  const total = (pres.announceMin || 0) + pres.groups.length * ((pres.talkMin || 0) + (pres.qaMin || 0));
  return Math.max(0, total - classDur);
}

function syncSharedPresentationRules(cls, sourcePres) {
  if (!cls || !sourcePres) return;
  if (!cls.plan || !cls.plan.presentations) return;
  copyPresRules(sourcePres, cls.plan.presentations);
  if (!cls.datedPlans) return;
  for (const dk of Object.keys(cls.datedPlans)) {
    const dp = cls.datedPlans[dk];
    if (dp && dp.mode === 'presentations' && dp.presentations && !dp.presentations.customTiming) {
      copyPresRules(sourcePres, dp.presentations);
    }
  }
}

function renumberGenericGroupsAcrossDates(cls) {
  const dates = presentationDatesFor(cls);
  if (!dates.length) return;
  let seq = 1;
  dates.forEach((dk) => {
    const groups = cls.datedPlans[dk]?.presentations?.groups;
    if (!Array.isArray(groups)) return;
    groups.forEach((g) => {
      if (/^Group\s+\d+$/i.test((g.name || '').trim())) {
        g.name = `Group ${seq}`;
      }
      seq += 1;
    });
  });
}

function nextGroupStartNumber(cls, dateKey) {
  if (!dateKey || dateKey === 'default') return 1;
  let offset = 0;
  for (const dk of presentationDatesFor(cls)) {
    if (dk < dateKey) {
      offset += cls.datedPlans[dk]?.presentations?.groups?.length || 0;
    }
  }
  return offset + 1;
}

function resizePresGroups(cls, dateKey, pres, nextCount) {
  const count = Math.max(1, Math.min(15, Math.round(Number(nextCount) || 1)));
  const startNum = nextGroupStartNumber(cls, dateKey);
  while (pres.groups.length < count) {
    pres.groups.push({ id: uid(), name: `Group ${startNum + pres.groups.length}`, title: '', notes: '' });
  }
  if (pres.groups.length > count) pres.groups.length = count;
  if (dateKey && dateKey !== 'default') renumberGenericGroupsAcrossDates(cls);
}

function ensureDatedPresentationPlan(cls, dateKey, groupCount = null) {
  if (!cls.datedPlans || typeof cls.datedPlans !== 'object') cls.datedPlans = {};
  const existing = cls.datedPlans[dateKey];
  if (existing && existing.mode === 'presentations') {
    if (!existing.presentations.customTiming) copyPresRules(cls.plan.presentations, existing.presentations);
    return existing;
  }
  const hasEarlierPres = presentationDatesFor(cls).some((dk) => dk < dateKey);
  const cloned = existing ? clonePlanObj(existing) : clonePlanObj(cls.plan);
  cloned.mode = 'presentations';
  copyPresRules(cls.plan.presentations, cloned.presentations);
  cloned.presentations.customTiming = false;
  if (!existing && hasEarlierPres) cloned.presentations.announceMin = 0;
  const targetCount = groupCount != null
    ? Math.max(1, Math.min(15, groupCount))
    : Math.max(1, cls.plan.presentations.groups.length || 4);
  const startNum = nextGroupStartNumber(cls, dateKey);
  cloned.presentations.groups = Array.from({ length: targetCount }, (_, i) => ({
    id: uid(),
    name: `Group ${startNum + i}`,
    title: '',
    notes: '',
  }));
  cls.datedPlans[dateKey] = cloned;
  renumberGenericGroupsAcrossDates(cls);
  return cloned;
}

function upcomingPresCandidateDates(cls, upcomingCount = 5) {
  const set = new Set(presentationDatesFor(cls));
  upcomingMeetingDates(cls, upcomingCount).forEach((dk) => set.add(dk));
  if (plannerDateKey && plannerDateKey !== 'default' && /^\d{4}-\d{2}-\d{2}$/.test(plannerDateKey)) {
    set.add(plannerDateKey);
  }
  return [...set].sort();
}

function clonePlanObj(plan) {
  const defP = defaultPresentationsPlan(4);
  const p = Object.assign(defP, plan && plan.presentations ? plan.presentations : {});
  return {
    mode: plan && plan.mode === 'presentations' ? 'presentations' : 'regular',
    activities: (plan && Array.isArray(plan.activities) ? plan.activities : defaultClassPlan().activities)
      .map((a) => ({ id: uid(), name: a.name, min: Math.max(1, Math.round(Number(a.min) || 1)), fill: !!a.fill })),
    presentations: {
      ...p,
      customTiming: !!p.customTiming,
      groups: (Array.isArray(p.groups) && p.groups.length ? p.groups : defP.groups)
        .map((g, idx) => ({ id: uid(), name: g.name || `Group ${idx + 1}`, title: g.title || '', notes: g.notes || '' })),
    },
  };
}

function enforceLastFill(acts, { prevRestMin = 0 } = {}) {
  if (!Array.isArray(acts) || !acts.length) return acts;
  const lastIdx = acts.length - 1;
  acts.forEach((a, i) => {
    const wasFill = Boolean(a.fill);
    a.fill = i === lastIdx;
    if (!a.fill) {
      if (wasFill && (!a.min || a.min <= 1)) {
        a.min = prevRestMin >= 15
          ? Math.max(5, Math.min(35, prevRestMin - 10))
          : Math.max(5, Math.round(prevRestMin / 2) || 10);
      } else if (!a.min || a.min < 1) {
        a.min = 10;
      }
    }
  });
  return acts;
}

function currentRestMinFor(cls, plan) {
  if (!cls || !plan || !Array.isArray(plan.activities) || !plan.activities.length) return 0;
  const durs = regularPlannedDurationsMs(cls, plan);
  return Math.round((durs[plan.activities.length - 1] || 0) / 60000);
}

function normalizePlanObj(plan) {
  if (!plan || typeof plan !== 'object') return defaultClassPlan();
  if (plan.mode !== 'presentations') plan.mode = 'regular';
  if (!Array.isArray(plan.activities) || !plan.activities.length) plan.activities = defaultClassPlan().activities;
  plan.activities.forEach((a) => {
    if (!a.id) a.id = uid();
    a.min = Math.max(1, Math.round(Number(a.min) || 1));
    a.fill = !!a.fill;
  });
  enforceLastFill(plan.activities);
  const defP = defaultPresentationsPlan(4);
  plan.presentations = Object.assign(defP, plan.presentations || {});
  plan.presentations.customTiming = !!plan.presentations.customTiming;
  if (!Array.isArray(plan.presentations.groups) || !plan.presentations.groups.length) {
    plan.presentations.groups = defP.groups;
  }
  plan.presentations.groups.forEach((g, idx) => {
    if (!g.id) g.id = uid();
    if (!g.name) g.name = `Group ${idx + 1}`;
    if (typeof g.title !== 'string') g.title = '';
    if (typeof g.notes !== 'string') g.notes = '';
  });
  return plan;
}

function classDurationMinForDate(cls, dk) {
  if (!cls) return 60;
  if (cls.durationMin && cls.durationMin > 0) return cls.durationMin;
  const p = (dk && cls.datedPlans && cls.datedPlans[dk]) ? cls.datedPlans[dk] : cls.plan;
  if (!p) return 60;
  if (p.mode === 'presentations') {
    const pr = p.presentations;
    return (pr.announceMin || 0) + pr.groups.length * ((pr.talkMin || 0) + (pr.qaMin || 0));
  }
  return p.activities.reduce((sum, a) => sum + (a.min || 0), 0);
}

// Resolves which calendar date's plan is active for `cls`:
// - In Dry-Run Preview: previewMode.dateKey
// - While running or completed: locks onto the date the run started on (today)
// - On Standby (pre-start): uses the exact upcoming class date shown in the countdown!
function activeDateKeyFor(cls, nowMs = Date.now()) {
  if (!cls) return isoDateKey();
  if (previewMode.active && cls.id === previewMode.classId) return previewMode.dateKey;
  const rt = (typeof runtime !== 'undefined' && runtime && runtime.byClass) ? runtime.byClass[cls.id] : null;
  if (rt && (rt.index >= 0 || rt.done)) {
    return rt.planDateKey || isoDateKey();
  }
  const nextMs = nextScheduledStart({ kind: 'class', data: cls }, nowMs);
  return isoDateKey(new Date(nextMs));
}

// Returns the plan that should run for `cls` on `dateKey` (defaults to the
// upcoming class date on Standby, or today's locked date while running/done):
// uses any date-pinned plan first, falling back seamlessly to `cls.plan`.
function activePlanFor(cls, dateKey) {
  if (!cls) return defaultClassPlan();
  if (dateKey === undefined && previewMode.active && cls.id === previewMode.classId && previewMode.plan) {
    return previewMode.plan;
  }
  const dk = dateKey ?? activeDateKeyFor(cls);
  if (cls.datedPlans && cls.datedPlans[dk]) return cls.datedPlans[dk];
  return cls.plan;
}

function getEditablePlan(cls, { mutate = false } = {}) {
  if (!cls) return defaultClassPlan();
  if (!plannerDateKey || plannerDateKey === 'default') return cls.plan;
  if (!cls.datedPlans || typeof cls.datedPlans !== 'object') cls.datedPlans = {};
  if (cls.datedPlans[plannerDateKey]) return cls.datedPlans[plannerDateKey];
  if (!mutate) return cls.plan;
  cls.datedPlans[plannerDateKey] = clonePlanObj(cls.plan);
  return cls.datedPlans[plannerDateKey];
}

function upcomingMeetingDates(cls, count = 4) {
  const out = [];
  const base = new Date();
  base.setHours(12, 0, 0, 0);
  for (let offset = 0; offset < 28 && out.length < count; offset++) {
    const d = new Date(base);
    d.setDate(base.getDate() + offset);
    if (classMeetsOn(cls, d)) out.push(isoDateKey(d));
  }
  return out;
}

function loadJSON(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveJSON(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* storage full/blocked */ }
}

function defaultPresentationsPlan(groupCount = 4) {
  const groups = [];
  for (let i = 1; i <= groupCount; i++) {
    groups.push({ id: uid(), name: `Group ${i}`, title: '', notes: '' });
  }
  return {
    announceMin: 3,
    announceName: 'Announcements',
    talkMin: 10,
    qaMin: 3,
    talkWarnMin: 2,
    qaWarnSec: 60,
    rollUnusedToQa: false,
    handoffPause: true,
    showBuffer: true,
    groups,
  };
}

function defaultConference(name = 'Senior Conference') {
  return {
    id: uid(),
    name,
    start: '',
    talkMin: 20,
    qaMin: 5,
    talkWarnMin: 5,
    qaWarnSec: 60,
    rollUnusedToQa: false,
    handoffPause: true,
    introTimedSec: 90,
    voiceCues: 'welcome, floor is yours, take it away',
    speakers: [
      { id: uid(), name: 'Presenter 1', title: '', notes: '' },
    ],
  };
}

function defaultClassPlan() {
  return {
    mode: 'regular',
    activities: [
      { id: uid(), name: 'Logistics', min: 5, fill: false },
      { id: uid(), name: 'Kahoot', min: 10, fill: false },
      { id: uid(), name: 'In-class Activity', min: 1, fill: true },
    ],
    presentations: defaultPresentationsPlan(4),
  };
}

function defaultConfig() {
  const setId = uid();
  return {
    activitySets: [{
      id: setId,
      name: 'Standard Class',
      activities: [
        { id: uid(), name: 'Logistics', min: 5, fill: false },
        { id: uid(), name: 'Kahoot', min: 10, fill: false },
        { id: uid(), name: 'In-class Activity', min: 1, fill: true },
      ],
    }],
    classes: [
      { id: uid(), name: 'Class A', start: '09:40', durationMin: 60, setId, plan: defaultClassPlan() },
      { id: uid(), name: 'Class B', start: '10:50', durationMin: 60, setId, plan: defaultClassPlan() },
      { id: uid(), name: 'Class C', start: '12:00', durationMin: 60, setId, plan: defaultClassPlan() },
    ],
    conferences: [defaultConference('Senior Conference')],
  };
}

// Upgrades v1 configs (e.g. pulled from an existing GitHub Gist or JSON import)
// without breaking any existing fields or losing activitySets.
function migrateConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : defaultConfig();
  if (!Array.isArray(cfg.activitySets)) cfg.activitySets = [];
  if (!Array.isArray(cfg.classes)) cfg.classes = [];
  if (!Array.isArray(cfg.conferences)) cfg.conferences = [defaultConference('Senior Conference')];

  cfg.activitySets.forEach((s) => {
    if (!s.id) s.id = uid();
    if (!Array.isArray(s.activities)) s.activities = [];
    s.activities.forEach((a) => {
      if (!a.id) a.id = uid();
      a.min = Math.max(1, Math.round(Number(a.min) || 1));
      a.fill = !!a.fill;
    });
  });

  cfg.classes.forEach((c) => {
    if (!c.id) c.id = uid();
    if (!c.plan || typeof c.plan !== 'object') {
      const linked = cfg.activitySets.find((s) => s.id === c.setId);
      const acts = linked
        ? linked.activities.map((a) => ({ id: uid(), name: a.name, min: Math.max(1, Math.round(Number(a.min) || 1)), fill: !!a.fill }))
        : defaultClassPlan().activities;

      // Smart Fill detection for v1 configs: previously users entered min: 1 on
      // the final activity (e.g. "ICA", "proj", "Sla") to let it absorb the rest
      // of the class duration. Promote that cleanly to an explicit fill flag.
      if (acts.length > 0 && !acts.some((a) => a.fill) && c.durationMin > 0) {
        const sum = acts.reduce((acc, a) => acc + a.min, 0);
        const last = acts[acts.length - 1];
        if (sum < c.durationMin && last.min === 1) {
          last.fill = true;
        }
      }

      c.plan = {
        mode: 'regular',
        activities: acts,
        presentations: defaultPresentationsPlan(4),
      };
    } else {
      c.plan = normalizePlanObj(c.plan);
    }

    // Normalize & prune date-specific plans older than 14 days
    if (!c.datedPlans || typeof c.datedPlans !== 'object') {
      c.datedPlans = {};
    } else {
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - 14);
      const cutoffKey = isoDateKey(cutoff);
      for (const dk of Object.keys(c.datedPlans)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dk) || dk < cutoffKey) {
          delete c.datedPlans[dk];
        } else {
          c.datedPlans[dk] = normalizePlanObj(c.datedPlans[dk]);
        }
      }
    }

    // Backfill shared presentation rules on classes that already have dated
    // presentation plans while their Default plan is still in Regular mode:
    // adopt the first presentation day's rules as the shared class format, and
    // preserve any day with intentionally different timing as `customTiming`.
    const pDates = presentationDatesFor(c);
    if (pDates.length) {
      const defPres = defaultPresentationsPlan(4);
      if (c.plan.mode !== 'presentations' && presRulesMatch(c.plan.presentations, defPres)) {
        copyPresRules(c.datedPlans[pDates[0]].presentations, c.plan.presentations);
      }
      pDates.forEach((dk) => {
        const dp = c.datedPlans[dk].presentations;
        if (!dp.customTiming && !presRulesMatch(dp, c.plan.presentations)) {
          dp.customTiming = true;
        }
      });
    }
  });

  cfg.activitySets.forEach((s) => {
    if (Array.isArray(s.activities) && s.activities.length) enforceLastFill(s.activities);
  });

  cfg.conferences.forEach((conf) => {
    const def = defaultConference(conf.name || 'Senior Conference');
    Object.assign(conf, {
      id: conf.id || def.id,
      name: conf.name || def.name,
      start: typeof conf.start === 'string' ? conf.start : '',
      talkMin: Math.max(1, Math.round(Number(conf.talkMin) || 20)),
      qaMin: Math.max(0, Math.round(Number(conf.qaMin ?? 5))),
      talkWarnMin: Math.max(0, Math.round(Number(conf.talkWarnMin ?? 5))),
      qaWarnSec: Math.max(0, Math.round(Number(conf.qaWarnSec ?? 60))),
      rollUnusedToQa: !!conf.rollUnusedToQa,
      handoffPause: conf.handoffPause !== false,
      introTimedSec: Math.max(15, Math.round(Number(conf.introTimedSec) || 90)),
      voiceCues: typeof conf.voiceCues === 'string' ? conf.voiceCues : def.voiceCues,
      speakers: Array.isArray(conf.speakers) && conf.speakers.length ? conf.speakers : def.speakers,
    });
    conf.speakers.forEach((sp, idx) => {
      if (!sp.id) sp.id = uid();
      if (!sp.name) sp.name = `Presenter ${idx + 1}`;
      if (typeof sp.title !== 'string') sp.title = '';
      if (typeof sp.notes !== 'string') sp.notes = '';
    });
  });

  return cfg;
}

function defaultPrefs() {
  return {
    sound: true,
    warnChime: true,
    soundType: 'chime',
    soundVolume: 0.75,
    soundRepeat: '1',
    visualFlash: true,
    timerFont: 'orbitron',
    rollDigits: true,
    barStyle: 'auto',
    barStyleSeed: 0,
    barSpeed: 'calm',
    barPalette: 'aurora',
    phaseAura: true,
    colorArc: true,
    theme: 'dark',
    keepAwake: true,
    dimFs: false,
    qtRecentLabels: [],
  };
}

const SYNCABLE_PREF_KEYS = [
  'sound', 'warnChime', 'soundType', 'soundVolume', 'soundRepeat', 'visualFlash',
  'timerFont', 'rollDigits', 'barStyle', 'barSpeed', 'barPalette',
  'phaseAura', 'colorArc', 'theme', 'keepAwake', 'dimFs',
];

function syncablePrefsPayload() {
  const out = {};
  SYNCABLE_PREF_KEYS.forEach((k) => {
    if (prefs[k] !== undefined) out[k] = prefs[k];
  });
  return out;
}

let config = migrateConfig(loadJSON(CONFIG_KEY));
let prefs = Object.assign(defaultPrefs(), loadJSON(PREFS_KEY));

let runtime = loadJSON(RUNTIME_KEY);
if (!runtime || runtime.date !== todayKey()) {
  runtime = { date: todayKey(), selected: null, byClass: {} };
}

let historyLog = loadJSON(HISTORY_KEY) || [];
let sync = Object.assign({ token: '', gistId: '', lastSyncAt: null }, loadJSON(SYNC_KEY));
let syncStatus = { state: 'idle', message: '' };

// Transient UI state (not persisted)
let plannerOpen = false;
let plannerDateKey = 'default'; // 'default' | 'YYYY-MM-DD'
let plannerSubpanel = null; // null | 'quickfill' | 'copy' | 'save-tpl' | 'dates' | 'groups' | 'paste' | 'options'
let pendingFocusActId = null;
let pendingFocusPlannerSel = null;
let pendingFocusSetupSel = null;
const plannerUndoStack = [];
let plannerQuickFillTab = 'recent'; // 'recent' | 'frequent' | 'templates'
let plannerCopyScope = 'day'; // 'day' | 'schedule' | 'rules' (for Presentation mode Copy to)
let expandedGroupNotes = new Set();
let inlineIntroEdit = false;
let settingsTab = 'schedule'; // 'schedule' | 'display' | 'templates' | 'sync'
let expandedTemplateIds = new Set();
let historyFilter = 'all';
let historyClassFilter = 'all';
let selectedApplyTargets = new Set();
let previewMode = {
  active: false,
  classId: null,
  dateKey: 'default',
  plan: null,
  rt: null,
  enteredNativeFs: false,
};
const previewBeeped = new Set();

function freshClassRuntime(isConf = false) {
  return {
    index: isConf ? 0 : -1,
    phase: isConf ? 'ready' : 'run',
    planDateKey: null,
    startedAt: null,
    sessionStartedAt: null,
    pausedAt: null,
    done: false,
    finishedAt: null,
    starts: {},
    talkStarts: {},
    talkEnds: {},
    qaStarts: {},
    qaEnds: {},
    ends: {},
    skipped: {},
    adjusts: {},
    introStartedAt: null,
    introDurMs: 0,
    graceEndAt: null,
    graceReason: '',
    suppressAutoStart: isConf,
  };
}

function isDryRunPreview(session = null) {
  if (IS_DISPLAY || !previewMode.active) return false;
  const s = session || currentSession();
  const sid = s && (s.id || s.data?.id);
  return Boolean(s && s.kind === 'class' && sid === previewMode.classId);
}

function previewNavDatesFor(cls) {
  const set = new Set(upcomingMeetingDates(cls, 4));
  if (cls.datedPlans) {
    Object.keys(cls.datedPlans)
      .filter((dk) => /^\d{4}-\d{2}-\d{2}$/.test(dk))
      .forEach((dk) => set.add(dk));
  }
  if (previewMode.dateKey && previewMode.dateKey !== 'default') set.add(previewMode.dateKey);
  return ['default', ...[...set].sort()];
}

function loadPreviewDate(cls, dk) {
  const srcPlan = (dk && dk !== 'default' && cls.datedPlans && cls.datedPlans[dk])
    ? cls.datedPlans[dk]
    : cls.plan;
  previewMode.dateKey = dk || 'default';
  previewMode.plan = clonePlanObj(srcPlan);
  previewMode.rt = freshClassRuntime(false);
  previewBeeped.clear();
  stopVoiceListening();
}

function enterDatePreview(dateKey = plannerDateKey) {
  const session = currentSession();
  if (!session || session.kind !== 'class') return;
  previewMode.active = true;
  previewMode.classId = session.id;
  previewMode.enteredNativeFs = !!document.fullscreenElement;
  loadPreviewDate(session.data, dateKey || 'default');
  document.body.classList.add('preview-fs');
  if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
    document.documentElement.requestFullscreen().catch(() => {});
  }
  renderStage();
}

function stepPreviewDate(delta) {
  const session = currentSession();
  if (!isDryRunPreview(session)) return;
  const dates = previewNavDatesFor(session.data);
  const idx = dates.indexOf(previewMode.dateKey);
  const nextIdx = Math.max(0, Math.min(dates.length - 1, idx + delta));
  if (nextIdx === idx || nextIdx < 0) return;
  loadPreviewDate(session.data, dates[nextIdx]);
  renderStage();
}

function exitDatePreview({ fromFsExit = false } = {}) {
  if (!previewMode.active) return;
  const returnDateKey = previewMode.dateKey || 'default';
  const wasNativeFs = previewMode.enteredNativeFs;
  stopVoiceListening();
  dismissActiveAlert('main');
  previewBeeped.clear();
  previewMode = {
    active: false,
    classId: null,
    dateKey: 'default',
    plan: null,
    rt: null,
    enteredNativeFs: false,
  };
  document.body.classList.remove('preview-fs');
  plannerDateKey = returnDateKey;
  plannerOpen = true;
  if (!fromFsExit && wasNativeFs && document.fullscreenElement && document.exitFullscreen) {
    document.exitFullscreen().catch(() => {});
  }
  renderChips();
  renderStage();
}

// Independent ad-hoc Quick Timer state (does not affect running class timers)
let qt = {
  open: false,
  editing: false,
  expanded: false,
  label: 'Break',
  totalMs: 5 * 60000,
  startedAt: null,
  remainingMs: 5 * 60000,
  running: false,
  warned: false,
  beeped: false,
};

// Voice cue state (transient)
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition || null;
let voiceRec = null;
let voiceActive = false;
let voiceLastHeard = '';
let voiceError = '';

const saveConfig = () => saveJSON(CONFIG_KEY, config);
const saveRuntime = () => { if (!previewMode.active) saveJSON(RUNTIME_KEY, runtime); };
const savePrefs = ({ sync: pushSync = false } = {}) => {
  saveJSON(PREFS_KEY, prefs);
  if (pushSync && !IS_DISPLAY) {
    config.updatedAt = Date.now();
    saveConfig();
    scheduleSyncPush();
  }
};
const saveHistory = () => saveJSON(HISTORY_KEY, historyLog);
const saveSync = () => saveJSON(SYNC_KEY, sync);

function markConfigChanged() {
  config.updatedAt = Date.now();
  saveConfig();
  scheduleSyncPush();
}

/* ================= Monochrome SVG Icons ================= */

const ICO = {
  sun: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/></svg>',
  moon: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
  bell: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0"/></svg>',
  bellOff: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M13.73 21a2 2 0 0 1-3.46 0M18.63 13A17.89 17.89 0 0 1 18 8M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14M18 8a6 6 0 0 0-9.33-5M2 2l20 20"/></svg>',
  gradCap: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/></svg>',
  edit: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  rotateCcw: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
  forward: '<svg class="ico ico-cta" viewBox="0 0 24 24" aria-hidden="true"><polyline points="9.5 18 15.5 12 9.5 6"/></svg>',
  playSm: '<svg class="ico ico-rail" viewBox="0 0 24 24" aria-hidden="true"><polygon points="7 4 19 12 7 20 7 4" fill="currentColor" stroke="none"/></svg>',
  check: '<svg class="ico ico-cta" viewBox="0 0 24 24" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
  pause: '<svg class="ico ico-rail" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/></svg>',
  back: '<svg class="ico ico-rail" viewBox="0 0 24 24" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>',
  fsEnter: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>',
  fsExit: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>',
  arrowUp: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polyline points="18 15 12 9 6 15"/></svg>',
  arrowDown: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>',
  x: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  grip: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="6" r="1.5" fill="currentColor" stroke="none"/><circle cx="15" cy="6" r="1.5" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="9" cy="18" r="1.5" fill="currentColor" stroke="none"/><circle cx="15" cy="18" r="1.5" fill="currentColor" stroke="none"/></svg>',
  plus: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  minus: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/></svg>',
  link: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
  bolt: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
  sliders: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/></svg>',
  copy: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  calendar: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>',
  shuffle: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>',
  note: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>',
  alert: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  clock: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
  mic: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 19v3M8 22h8"/></svg>',
  skipFwd: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><polygon points="5 4 15 12 5 20 5 4"/><line x1="19" y1="5" x2="19" y2="19"/></svg>',
};

/* ================= DOM & Escaping Helpers ================= */

const $ = (sel) => document.querySelector(sel);

const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ================= Unified Session Model ================= */

function sortedClasses() {
  return [...config.classes].sort((a, b) => a.start.localeCompare(b.start));
}

function findSession(id) {
  const cls = config.classes.find((c) => c.id === id);
  if (cls) return { kind: 'class', data: cls, id: cls.id };
  const conf = config.conferences.find((c) => c.id === id);
  if (conf) return { kind: 'conference', data: conf, id: conf.id };
  return null;
}

function classDays(cls) {
  return (cls.days && cls.days.length) ? cls.days : [0, 1, 2, 3, 4, 5, 6];
}

function classMeetsOn(cls, date) {
  return classDays(cls).includes(date.getDay());
}

function startDateFromHHMM(hhmm, baseDate = new Date()) {
  const [h, m] = (hhmm || '09:00').split(':').map(Number);
  const d = new Date(baseDate);
  d.setHours(h || 0, m || 0, 0, 0);
  return d;
}

function startDate(cls) {
  return startDateFromHHMM(cls.start);
}

function startOnDate(cls, day) {
  return +startDateFromHHMM(cls.start, day);
}

function sessionHasSchedule(session) {
  if (session.kind === 'class') return true;
  return Boolean(session.data.start && /^\d{1,2}:\d{2}$/.test(session.data.start));
}

function planToSlots(plan) {
  if (!plan) return [];
  if (plan.mode === 'presentations') {
    const p = plan.presentations;
    const slots = [];
    if (p.announceMin > 0) {
      slots.push({
        kind: 'activity',
        id: 'ann',
        name: p.announceName || 'Announcements',
        min: p.announceMin,
        fill: false,
      });
    }
    p.groups.forEach((g) => {
      slots.push({
        kind: 'presentation',
        id: g.id,
        name: g.name,
        title: g.title || '',
        notes: g.notes || '',
        talkMin: p.talkMin,
        qaMin: p.qaMin,
        talkWarnMin: p.talkWarnMin,
        qaWarnSec: p.qaWarnSec,
        rollUnusedToQa: !!p.rollUnusedToQa,
        handoffPause: p.handoffPause !== false,
        isConference: false,
      });
    });
    return slots;
  }

  return plan.activities.map((a) => ({
    kind: 'activity',
    id: a.id,
    name: (a.name || '').trim() || 'Activity',
    min: a.min,
    fill: !!a.fill,
  }));
}

function isPreviewingPlannerDate(session) {
  if (IS_DISPLAY || previewMode.active || !plannerOpen || !session || session.kind !== 'class') return false;
  const activeDk = activeDateKeyFor(session.data);
  if (plannerDateKey !== 'default') return plannerDateKey !== activeDk;
  return Boolean(session.data.datedPlans && session.data.datedPlans[activeDk]);
}

function sessionSlots(session) {
  if (!session) return [];
  if (session.kind === 'conference') {
    const conf = session.data;
    return conf.speakers.map((sp) => ({
      kind: 'presentation',
      id: sp.id,
      name: sp.name,
      title: sp.title || '',
      notes: sp.notes || '',
      talkMin: conf.talkMin,
      qaMin: conf.qaMin,
      talkWarnMin: conf.talkWarnMin,
      qaWarnSec: conf.qaWarnSec,
      rollUnusedToQa: !!conf.rollUnusedToQa,
      handoffPause: conf.handoffPause !== false,
      isConference: true,
    }));
  }

  return planToSlots(activePlanFor(session.data));
}

function sessionDurationMin(session) {
  if (!session) return 0;
  if (session.kind === 'conference') {
    const c = session.data;
    return c.speakers.length * (c.talkMin + c.qaMin);
  }
  const cls = session.data;
  if (cls.durationMin && cls.durationMin > 0) return cls.durationMin;
  const plan = activePlanFor(cls);
  if (plan.mode === 'presentations') {
    const p = plan.presentations;
    return (p.announceMin || 0) + p.groups.length * (p.talkMin + p.qaMin);
  }
  return plan.activities.reduce((sum, a) => sum + (a.min || 0), 0);
}

function scheduledStartMs(session, rt = null) {
  if (!sessionHasSchedule(session)) return actualSessionStartMs(session, rt || {});
  if (session.kind === 'class') {
    const cls = session.data;
    if (rt && rt.planDateKey && /^\d{4}-\d{2}-\d{2}$/.test(rt.planDateKey)) {
      return startOnDate(cls, parseISODate(rt.planDateKey));
    }
    const refMs = (rt && rt.sessionStartedAt != null) ? rt.sessionStartedAt : Date.now();
    return nextScheduledStart(session, refMs);
  }
  return +startDateFromHHMM(session.data.start);
}

function sessionEndMs(session, rt = null) {
  if (!sessionHasSchedule(session)) return Date.now() + sessionDurationMin(session) * 60000;
  return scheduledStartMs(session, rt) + sessionDurationMin(session) * 60000;
}

function fmtDriftMin(absMins) {
  if (absMins >= 60) {
    const h = Math.floor(absMins / 60);
    const m = absMins % 60;
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  return `${absMins} min`;
}

function actualSessionStartMs(session, rt) {
  if (rt.sessionStartedAt != null) return rt.sessionStartedAt;
  if (rt.starts && rt.starts[0] != null) return rt.starts[0];
  if (rt.talkStarts && rt.talkStarts[0] != null) return rt.talkStarts[0];
  return sessionHasSchedule(session) ? +startDateFromHHMM(session.data.start) : Date.now();
}

function actualSessionEndMs(session, rt) {
  return actualSessionStartMs(session, rt) + sessionDurationMin(session) * 60000;
}

function nextScheduledStart(session, afterMs) {
  if (session.kind === 'conference') {
    if (!sessionHasSchedule(session)) return afterMs;
    const todayStart = startOnDate(session.data, new Date(afterMs));
    if (todayStart + sessionDurationMin(session) * 60000 > afterMs) return todayStart;
    const tomorrow = new Date(afterMs);
    tomorrow.setDate(tomorrow.getDate() + 1);
    return startOnDate(session.data, tomorrow);
  }
  const cls = session.data;
  for (let offset = 0; offset < 8; offset++) {
    const day = new Date(afterMs);
    day.setDate(day.getDate() + offset);
    if (!classMeetsOn(cls, day)) continue;
    const startMs = startOnDate(cls, day);
    if (startMs + classDurationMinForDate(cls, isoDateKey(day)) * 60000 > afterMs) return startMs;
  }
  return startOnDate(cls, new Date(afterMs));
}

function relativeDayLabel(targetMs, nowMs) {
  const startOfDay = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return +d; };
  const diffDays = Math.round((startOfDay(targetMs) - startOfDay(nowMs)) / 86400000);
  if (diffDays <= 0) return '';
  if (diffDays === 1) return 'tomorrow ';
  return `${DAY_NAMES[new Date(targetMs).getDay()]} `;
}

// Fits planned durations (ms) into a total budget (ms), honoring an explicit
// fill ("Rest") index if present; otherwise surplus goes to the last item and
// deficit cascades backwards from the end.
function cascadeDurations(plannedMs, budgetMs, fillIdx = -1) {
  const durs = plannedMs.slice();
  if (!durs.length) return durs;

  if (fillIdx >= 0 && fillIdx < durs.length) {
    let fixedSum = 0;
    for (let i = 0; i < durs.length; i++) {
      if (i !== fillIdx) fixedSum += durs[i];
    }
    const rem = budgetMs - fixedSum;
    if (rem >= 0) {
      durs[fillIdx] = rem;
      return durs;
    }
    durs[fillIdx] = 0;
    let deficit = -rem;
    for (let k = durs.length - 1; k >= 0 && deficit > 0; k--) {
      if (k === fillIdx) continue;
      const cut = Math.min(durs[k], deficit);
      durs[k] -= cut;
      deficit -= cut;
    }
    return durs;
  }

  const diff = budgetMs - durs.reduce((sum, d) => sum + d, 0);
  if (diff >= 0) {
    durs[durs.length - 1] += diff;
  } else {
    let remaining = -diff;
    for (let k = durs.length - 1; k >= 0 && remaining > 0; k--) {
      const cut = Math.min(durs[k], remaining);
      durs[k] -= cut;
      remaining -= cut;
    }
  }
  return durs;
}

function regularPlannedDurationsMs(cls, planOverride = null) {
  const acts = (planOverride || activePlanFor(cls)).activities;
  const fillIdx = acts.findIndex((a) => a.fill);
  const raw = acts.map((a) => (a.fill ? 0 : (a.min || 0) * 60000));
  const budget = sessionDurationMin({ kind: 'class', data: cls }) * 60000;
  return cascadeDurations(raw, budget, fillIdx);
}

function slotPlannedMs(session, i) {
  const slots = sessionSlots(session);
  const s = slots[i];
  if (!s) return 0;
  if (s.kind === 'presentation') return (s.talkMin + s.qaMin) * 60000;
  if (session.kind === 'class' && activePlanFor(session.data).mode === 'regular') {
    return regularPlannedDurationsMs(session.data)[i] || 0;
  }
  return (s.min || 0) * 60000;
}

function rtFor(sessionId) {
  if (previewMode.active && sessionId === previewMode.classId) {
    if (!previewMode.rt) previewMode.rt = freshClassRuntime(false);
    return previewMode.rt;
  }
  if (!runtime.byClass[sessionId]) {
    runtime.byClass[sessionId] = freshClassRuntime(false);
  }
  const rt = runtime.byClass[sessionId];
  if (!rt.starts) rt.starts = {};
  if (!rt.talkStarts) rt.talkStarts = {};
  if (!rt.talkEnds) rt.talkEnds = {};
  if (!rt.qaStarts) rt.qaStarts = {};
  if (!rt.qaEnds) rt.qaEnds = {};
  if (!rt.ends) rt.ends = {};
  if (!rt.skipped) rt.skipped = {};
  if (!rt.adjusts) rt.adjusts = {};
  if (!rt.phase) rt.phase = 'run';
  return rt;
}

function adjKey(i, phase) {
  return `${i}:${phase}`;
}

function getAdjustMs(rt, i, phase) {
  if (rt.adjusts[adjKey(i, phase)] != null) return rt.adjusts[adjKey(i, phase)];
  // Backwards compatibility with legacy numeric key for regular activities
  if (phase === 'run' && rt.adjusts[i] != null) return rt.adjusts[i];
  return 0;
}

function setAdjustMs(rt, i, phase, val) {
  rt.adjusts[adjKey(i, phase)] = val;
  if (phase === 'run') delete rt.adjusts[i];
}

// Compute duration (ms) for the active phase of the current slot
function currentPhaseDurMs(session, rt, now = Date.now()) {
  const slots = sessionSlots(session);
  const slot = slots[rt.index];
  if (!slot) return 0;

  if (slot.kind === 'activity') {
    const adjust = getAdjustMs(rt, rt.index, 'run');
    if (session.kind === 'class' && activePlanFor(session.data).mode === 'regular') {
      const tailSlots = slots.slice(rt.index);
      const fillIdx = tailSlots.findIndex((x) => x.fill);
      const tailMs = tailSlots.map((x) => (x.fill ? 0 : (x.min || 0) * 60000));
      const budget = actualSessionEndMs(session, rt) - rt.startedAt;
      const base = cascadeDurations(tailMs, budget, fillIdx)[0] || 0;
      return Math.max(0, Math.min(base + adjust, budget));
    }
    return Math.max(0, (slot.min || 0) * 60000 + adjust);
  }

  // Presentation slot
  if (rt.phase === 'talk') {
    return Math.max(0, slot.talkMin * 60000 + getAdjustMs(rt, rt.index, 'talk'));
  }
  if (rt.phase === 'qa') {
    const capMs = (slot.talkMin + slot.qaMin) * 60000;
    const talkStart = rt.talkStarts[rt.index];
    const talkEnd = rt.talkEnds[rt.index] ?? rt.startedAt ?? now;
    const actualTalkMs = talkStart != null ? Math.max(0, talkEnd - talkStart) : slot.talkMin * 60000;
    const remainingCap = Math.max(0, capMs - actualTalkMs);
    const baseQaMs = slot.rollUnusedToQa
      ? remainingCap
      : Math.min(slot.qaMin * 60000, remainingCap);
    return Math.max(0, baseQaMs + getAdjustMs(rt, rt.index, 'qa'));
  }
  return 0;
}

// Live Q&A budget during an active Talk phase
function liveQaReserveMs(slot, elapsedTalkMs) {
  const capMs = (slot.talkMin + slot.qaMin) * 60000;
  const remCap = Math.max(0, capMs - elapsedTalkMs);
  return slot.rollUnusedToQa ? remCap : Math.min(slot.qaMin * 60000, remCap);
}

// Schedule projection for regular classes (exact live cascading segment bar)
function projectRegularSchedule(cls, rt, now) {
  const session = { kind: 'class', data: cls, id: cls.id };
  const slots = sessionSlots(session);
  const n = slots.length;
  const win = new Array(n);
  if (!n) return { win, drift: 0 };

  const plannedDurs = regularPlannedDurationsMs(cls);
  const classEnd = actualSessionEndMs(session, rt);
  const planned = new Array(n + 1);
  let p = (rt.index >= 0 && isDryRunPreview(session))
    ? actualSessionStartMs(session, rt)
    : scheduledStartMs(session, rt);
  for (let i = 0; i < n; i++) { planned[i] = p; p += plannedDurs[i]; }
  planned[n] = p;

  if (rt.index === -1) {
    for (let i = 0; i < n; i++) win[i] = { s: planned[i], e: planned[i] + plannedDurs[i] };
    return { win, drift: 0 };
  }

  const cur = Math.min(rt.index, n - 1);
  for (let i = 0; i <= cur; i++) {
    const s = rt.starts[i] ?? planned[i];
    let e;
    if (i < cur) e = rt.starts[i + 1] ?? s + plannedDurs[i];
    else if (rt.done) e = rt.finishedAt ?? s + plannedDurs[i];
    else e = rt.startedAt + Math.max(currentPhaseDurMs(session, rt, now), now - rt.startedAt);
    win[i] = { s, e };
  }
  if (rt.done) return { win, drift: 0 };

  let cursor = Math.max(win[cur].e, now);
  if (cur + 1 < n) {
    const futureSlots = slots.slice(cur + 1);
    const fillIdx = futureSlots.findIndex((x) => x.fill);
    const futureMs = futureSlots.map((x) => (x.fill ? 0 : (x.min || 0) * 60000));
    const durs = cascadeDurations(futureMs, classEnd - cursor, fillIdx);
    for (let k = 0; k < durs.length; k++) {
      const i = cur + 1 + k;
      const dur = Math.max(0, durs[k]);
      win[i] = { s: cursor, e: cursor + dur };
      cursor += dur;
    }
  }
  const drift = cur + 1 < n
    ? win[cur + 1].s - planned[cur + 1]
    : Math.max(win[cur].e, now) - planned[n];
  return { win, drift };
}

// Live projection for Presentation Day classes (and conferences): computes each
// slot's projected window plus live remaining class buffer (which grows when
// groups finish early or are skipped, and ticks down during handoffs/overruns).
function projectPresentationSchedule(session, rt, now) {
  const slots = sessionSlots(session);
  const n = slots.length;
  const win = new Array(n);
  const subs = new Array(n);
  if (!n) return { win, subs, bufferMs: 0, classEnd: now };

  const hasClassWindow = session.kind === 'class';
  const winStart = rt.index === -1
    ? (hasClassWindow ? nextScheduledStart(session, now) : now)
    : actualSessionStartMs(session, rt);
  const classEnd = winStart + sessionDurationMin(session) * 60000;

  let cursor = winStart;
  if (rt.index === -1) {
    for (let i = 0; i < n; i++) {
      const slot = slots[i];
      const d = slotPlannedMs(session, i);
      win[i] = { s: cursor, e: cursor + d };
      subs[i] = slot.kind === 'presentation'
        ? { talkMs: slot.talkMin * 60000, qaMs: slot.qaMin * 60000 }
        : null;
      cursor += d;
    }
    return { win, subs, bufferMs: hasClassWindow ? Math.max(0, classEnd - cursor) : 0, classEnd };
  }

  for (let i = 0; i < n; i++) {
    const slot = slots[i];
    if (rt.skipped[i]) {
      win[i] = { s: cursor, e: cursor };
      subs[i] = slot.kind === 'presentation' ? { talkMs: 0, qaMs: 0 } : null;
      continue;
    }

    if (rt.done || i < rt.index) {
      if (slot.kind === 'activity') {
        const s = rt.starts[i] ?? cursor;
        const e = rt.ends[i] ?? rt.starts[i + 1] ?? rt.talkStarts[i + 1] ?? (rt.done ? (rt.finishedAt ?? s + slotPlannedMs(session, i)) : now);
        win[i] = { s, e: Math.max(s, e) };
        subs[i] = null;
      } else {
        const s = rt.talkStarts[i] ?? cursor;
        const tEnd = rt.talkEnds[i] ?? (s + slot.talkMin * 60000);
        const talkMs = Math.max(0, tEnd - s);
        const qaS = rt.qaStarts[i];
        const qaE = rt.qaEnds[i] ?? (rt.done ? rt.finishedAt : null);
        const qaMs = (qaS != null && qaE != null) ? Math.max(0, qaE - qaS) : 0;
        const e = qaE ?? tEnd;
        win[i] = { s, e: Math.max(s, e) };
        subs[i] = { talkMs, qaMs };
      }
      cursor = Math.max(cursor, win[i].e);
    } else if (i === rt.index) {
      if (slot.kind === 'activity') {
        const s = rt.starts[i] ?? cursor;
        const dur = currentPhaseDurMs(session, rt, now);
        const e = s + Math.max(dur, now - s);
        win[i] = { s, e };
        subs[i] = null;
        cursor = Math.max(e, now);
      } else if (rt.phase === 'ready') {
        const s = Math.max(cursor, now);
        const e = s + slotPlannedMs(session, i);
        win[i] = { s, e };
        subs[i] = { talkMs: slot.talkMin * 60000, qaMs: slot.qaMin * 60000 };
        cursor = e;
      } else if (rt.phase === 'talk') {
        const s = rt.talkStarts[i] ?? rt.startedAt ?? now;
        const talkDur = currentPhaseDurMs(session, rt, now);
        const talkElapsed = Math.max(0, now - s);
        const projTalkDur = Math.max(talkDur, talkElapsed);
        const projQaDur = liveQaReserveMs(slot, projTalkDur);
        const e = s + projTalkDur + projQaDur;
        win[i] = { s, e };
        subs[i] = { talkMs: projTalkDur, qaMs: projQaDur };
        cursor = Math.max(e, now);
      } else {
        const s = rt.talkStarts[i] ?? cursor;
        const qaS = rt.qaStarts[i] ?? rt.startedAt ?? now;
        const actualTalkMs = rt.talkStarts[i] != null
          ? Math.max(0, (rt.talkEnds[i] ?? qaS) - rt.talkStarts[i])
          : slot.talkMin * 60000;
        const qaDur = currentPhaseDurMs(session, rt, now);
        const projQaDur = Math.max(qaDur, Math.max(0, now - qaS));
        const e = qaS + projQaDur;
        win[i] = { s, e: Math.max(s, e) };
        subs[i] = { talkMs: actualTalkMs, qaMs: projQaDur };
        cursor = Math.max(e, now);
      }
    } else {
      const d = slotPlannedMs(session, i);
      win[i] = { s: cursor, e: cursor + d };
      subs[i] = slot.kind === 'presentation'
        ? { talkMs: slot.talkMin * 60000, qaMs: slot.qaMin * 60000 }
        : null;
      cursor += d;
    }
  }

  const endRef = rt.done ? Math.max(cursor, rt.finishedAt ?? cursor) : cursor;
  const bufferMs = hasClassWindow ? Math.max(0, classEnd - endRef) : 0;
  return { win, subs, bufferMs, classEnd };
}

function pickDefaultSessionId() {
  const now = Date.now();
  const today = new Date(now);
  const sorted = sortedClasses();
  const inProgress = sorted.find((c) => {
    if (!classMeetsOn(c, today)) return false;
    const s = +startDate(c);
    return now >= s && now < s + sessionDurationMin({ kind: 'class', data: c }) * 60000;
  });
  if (inProgress) return inProgress.id;

  let best = null;
  let bestStart = Infinity;
  for (const c of sorted) {
    const next = nextScheduledStart({ kind: 'class', data: c }, now);
    if (next < bestStart) { bestStart = next; best = c; }
  }
  if (best) return best.id;
  if (config.conferences.length) return config.conferences[0].id;
  return null;
}

function currentSession() {
  if (!config.classes.length && !config.conferences.length) return null;
  let found = runtime.selected ? findSession(runtime.selected) : null;
  if (!found) {
    runtime.selected = pickDefaultSessionId();
    saveRuntime();
    found = runtime.selected ? findSession(runtime.selected) : null;
  }
  return found;
}

function sanitizeRuntime() {
  for (const id of Object.keys(runtime.byClass)) {
    const sess = findSession(id);
    if (!sess) { delete runtime.byClass[id]; continue; }
    const rt = runtime.byClass[id];
    const slots = sessionSlots(sess);
    if (rt.index >= slots.length) {
      if (slots.length > 0) {
        rt.index = slots.length - 1;
        rt.phase = slots[rt.index].kind === 'presentation' ? 'ready' : 'run';
      } else {
        rt.index = -1;
        rt.done = true;
      }
    } else if (rt.index >= 0) {
      const slot = slots[rt.index];
      if (slot.kind === 'activity' && rt.phase !== 'run') rt.phase = 'run';
      if (slot.kind === 'presentation' && !['ready', 'talk', 'qa'].includes(rt.phase)) rt.phase = 'ready';
    }
  }
  saveRuntime();
}

/* ================= History Recording & Smart Suggestions ================= */

function buildHistoryEntry(session, rt) {
  const slots = sessionSlots(session);
  const n = slots.length;
  const activities = slots.map((slot, i) => {
    if (slot.kind === 'activity') {
      const s = rt.starts[i];
      let e = null;
      if (i < n - 1) {
        const nextSlot = slots[i + 1];
        e = nextSlot.kind === 'presentation'
          ? (rt.talkStarts[i + 1] ?? rt.starts[i + 1])
          : rt.starts[i + 1];
      } else {
        e = rt.finishedAt;
      }
      return {
        kind: 'activity',
        name: slot.name,
        plannedMin: slot.min || 0,
        fill: !!slot.fill,
        actualMs: (s != null && e != null) ? Math.max(0, e - s) : null,
      };
    }

    const skipped = !!rt.skipped[i];
    const tS = rt.talkStarts[i];
    const tE = rt.talkEnds[i];
    const qS = rt.qaStarts[i];
    const qE = rt.qaEnds[i] ?? (i === n - 1 ? rt.finishedAt : null);
    const talkActualMs = (!skipped && tS != null && tE != null) ? Math.max(0, tE - tS) : null;
    const qaActualMs = (!skipped && qS != null && qE != null) ? Math.max(0, qE - qS) : null;
    const totalActual = (talkActualMs != null || qaActualMs != null)
      ? (talkActualMs || 0) + (qaActualMs || 0)
      : null;

    return {
      kind: 'presentation',
      name: slot.name,
      title: slot.title || '',
      plannedMin: slot.talkMin + slot.qaMin,
      talkPlannedMin: slot.talkMin,
      qaPlannedMin: slot.qaMin,
      talkActualMs,
      qaActualMs,
      actualMs: totalActual,
      skipped,
    };
  });

  const schedStart = scheduledStartMs(session, rt);
  const schedEnd = schedStart + sessionDurationMin(session) * 60000;
  return {
    id: uid(),
    sessionType: session.kind === 'conference'
      ? 'conference'
      : (activePlanFor(session.data).mode === 'presentations' ? 'presentations' : 'class'),
    classId: session.id,
    className: session.data.name,
    scheduledStart: schedStart,
    scheduledEnd: schedEnd,
    actualStart: actualSessionStartMs(session, rt),
    actualEnd: rt.finishedAt ?? Date.now(),
    activities,
  };
}

function recordHistoryIfComplete(session, rt) {
  if (previewMode.active) return;
  const actualStart = actualSessionStartMs(session, rt);
  if (actualStart == null) return;
  const entry = buildHistoryEntry(session, rt);
  const idx = historyLog.findIndex((h) => h.classId === session.id && h.actualStart === entry.actualStart);
  if (idx >= 0) { entry.id = historyLog[idx].id; historyLog[idx] = entry; }
  else historyLog.push(entry);
  saveHistory();
  scheduleSyncPush(500);
}

// Mines your GitHub-synced run history for:
// 1. Recent distinct regular class plans (prioritizing this class first)
// 2. Most frequent individual activities + their typical duration & Rest behavior
function computeHistorySuggestions(cls) {
  const regularRuns = [...historyLog]
    .filter((h) => (!h.sessionType || h.sessionType === 'class') && Array.isArray(h.activities) && h.activities.length)
    .sort((a, b) => (b.actualStart || 0) - (a.actualStart || 0));

  // Prioritize same class, then other classes
  const prioritized = cls ? [
    ...regularRuns.filter((h) => h.classId === cls.id || h.className === cls.name),
    ...regularRuns.filter((h) => h.classId !== cls.id && h.className !== cls.name),
  ] : regularRuns;

  const recentPlans = [];
  const seenSig = new Set();
  for (const h of prioritized) {
    const acts = h.activities.map((a, idx) => {
      const isLast = idx === h.activities.length - 1;
      const inferredFill = Boolean(a.fill) || (isLast && a.plannedMin === 1 && (a.actualMs || 0) > 180000);
      return { name: a.name, min: Math.max(1, Math.round(a.plannedMin || 5)), fill: inferredFill };
    });
    const sig = acts.map((a) => `${a.name.trim().toLowerCase()}:${a.fill ? '*' : a.min}`).join('|');
    if (seenSig.has(sig)) continue;
    seenSig.add(sig);
    recentPlans.push({
      label: acts.map((a) => `${a.name} ${a.fill ? 'Rest' : a.min + 'm'}`).join(' · '),
      fromClass: h.className,
      activities: acts,
    });
    if (recentPlans.length >= 4) break;
  }

  // Frequency + median duration for individual activity pills
  const stats = new Map();
  for (const h of regularRuns) {
    h.activities.forEach((a, idx) => {
      const key = (a.name || '').trim().toLowerCase();
      if (!key) return;
      const isLast = idx === h.activities.length - 1;
      const isFill = Boolean(a.fill) || (isLast && a.plannedMin === 1 && (a.actualMs || 0) > 180000);
      if (!stats.has(key)) {
        stats.set(key, { name: a.name.trim(), count: 0, mins: [], fillCount: 0 });
      }
      const st = stats.get(key);
      st.count += 1;
      if (isFill) st.fillCount += 1;
      else st.mins.push(Math.max(1, Math.round(a.plannedMin || 5)));
    });
  }

  const frequentActivities = [...stats.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 7)
    .map((st) => {
      const fill = st.fillCount > st.count * 0.5;
      let med = 10;
      if (st.mins.length) {
        const sorted = st.mins.slice().sort((a, b) => a - b);
        med = sorted[Math.floor(sorted.length / 2)];
      }
      return { name: st.name, min: med, fill, count: st.count };
    });

  // Fallback starter pills if brand-new browser has no history yet
  if (!frequentActivities.length) {
    frequentActivities.push(
      { name: 'Logistics', min: 5, fill: false },
      { name: 'Kahoot', min: 10, fill: false },
      { name: 'Warm-up', min: 8, fill: false },
      { name: 'Demo', min: 10, fill: false },
      { name: 'In-class Activity', min: 1, fill: true },
    );
  }

  return { recentPlans, frequentActivities };
}

/* ================= Formatting ================= */

const pad = (n) => String(n).padStart(2, '0');

function fmtDur(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function durationSmallSecHTML(ms) {
  const t = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const main = h ? `${h}:${pad(m)}` : `${m}`;
  return `${main}<span class="small-sec">${pad(s)}</span>`;
}

function buildDigitSlotsHTML(str) {
  return [...String(str)].map((ch) => (
    ch === ':'
      ? '<span class="d-colon">:</span>'
      : `<span class="d-slot" data-ch="${esc(ch)}"><span class="d-cur">${esc(ch)}</span></span>`
  )).join('');
}

function updateDigitGroup(container, str, animate) {
  const chars = [...String(str)];
  const existing = [...container.children];
  const sameShape = existing.length === chars.length
    && chars.every((ch, i) => (ch === ':' ? existing[i].classList.contains('d-colon') : existing[i].classList.contains('d-slot')));
  if (!sameShape) {
    container.innerHTML = buildDigitSlotsHTML(str);
    return;
  }
  chars.forEach((ch, i) => {
    if (ch === ':') return;
    const slot = existing[i];
    const prev = slot.dataset.ch;
    if (prev === ch) return;
    slot.dataset.ch = ch;
    if (animate && prev != null) {
      slot.innerHTML = `<span class="d-out" aria-hidden="true">${esc(prev)}</span><span class="d-in">${esc(ch)}</span>`;
      const inEl = slot.querySelector('.d-in');
      if (inEl) {
        inEl.addEventListener('animationend', () => {
          if (slot.dataset.ch === ch && slot.contains(inEl)) {
            slot.innerHTML = `<span class="d-cur">${esc(ch)}</span>`;
          }
        }, { once: true });
      }
    } else {
      slot.innerHTML = `<span class="d-cur">${esc(ch)}</span>`;
    }
  });
}

function renderBigDur(el, ms, prefix) {
  const t = Math.max(0, Math.round(ms / 1000));
  const hasHours = t >= 3600;
  el.classList.toggle('has-hours', hasHours);
  const isBig = el.classList.contains('big') || el.classList.contains('qt-big');
  if (isBig) {
    el.dataset.lastBigMs = String(Math.max(0, Math.round(ms)));
    el.dataset.lastBigPrefix = prefix || '';
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    const main = h ? `${h}:${pad(m)}` : `${m}`;
    const secStr = pad(s);
    const preStr = prefix || '';
    const sig = `${preStr}|${main}|${secStr}`;
    if (el.dataset.lastBigSig === sig && el.querySelector('.big-main')) return;
    const hadPrev = Boolean(el.dataset.lastBigSig && el.querySelector('.big-main'));
    el.dataset.lastBigSig = sig;

    const animate = hadPrev
      && prefs.rollDigits !== false
      && !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    let preEl = el.querySelector(':scope > .big-prefix');
    let mainEl = el.querySelector(':scope > .big-main');
    let secEl = el.querySelector(':scope > .small-sec');
    if (!mainEl || !secEl || Boolean(preEl) !== Boolean(preStr)) {
      const preHTML = preStr ? `<span class="big-prefix">${esc(preStr)}</span>` : '';
      el.innerHTML = `${preHTML}<span class="big-main">${buildDigitSlotsHTML(main)}</span><span class="small-sec">${buildDigitSlotsHTML(secStr)}</span>`;
      return;
    }
    if (preEl && preEl.textContent !== preStr) preEl.textContent = preStr;
    updateDigitGroup(mainEl, main, animate);
    updateDigitGroup(secEl, secStr, animate);
    return;
  }
  const preHTML = prefix ? esc(prefix) : '';
  el.innerHTML = `${preHTML}${durationSmallSecHTML(ms)}`;
}

function fmtClockSmallSecHTML(d) {
  const parts = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }).formatToParts(d);
  let html = '';
  parts.forEach((p, i) => {
    if (p.type === 'literal' && parts[i + 1] && parts[i + 1].type === 'second') return;
    html += p.type === 'second' ? `<span class="small-sec">${p.value}</span>` : esc(p.value);
  });
  return html;
}

function fmtSubtleDate(d) {
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

function fmt12(hhmm) {
  if (!hhmm) return '';
  return startDateFromHHMM(hhmm).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function fmt12Date(d) {
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function fmtHM(t) {
  const d = t instanceof Date ? t : new Date(t);
  const h = d.getHours() % 12 || 12;
  return `${h}:${pad(d.getMinutes())}`;
}

/* ================= Sound Cues ================= */

const SOUND_OPTIONS = [
  { id: 'chime',   name: 'Classic Chime', sub: 'Crisp two-note',          repeatMs: 1850 },
  { id: 'bell',    name: 'Zen Bell',      sub: 'Warm resonant chime',     repeatMs: 2400 },
  { id: 'marimba', name: 'Soft Marimba',  sub: 'Gentle wooden triad',     repeatMs: 1950 },
  { id: 'harp',    name: 'Crystal Harp',  sub: 'Airy shimmer arpeggio',   repeatMs: 2150 },
  { id: 'gong',    name: 'Warm Gong',     sub: 'Deep lecture-hall bowl',  repeatMs: 2600 },
  { id: 'pulse',   name: 'Digital Pulse', sub: 'Clear modern double-pip', repeatMs: 1700 },
];

const SOUND_REPEAT_OPTIONS = [
  { id: '1',     label: '1×',              count: 1 },
  { id: '2',     label: '2×',              count: 2 },
  { id: '3',     label: '3×',              count: 3 },
  { id: '5',     label: '5×',              count: 5 },
  { id: 'until', label: 'Until dismissed', count: Infinity },
];

function resolvedSoundOption(id = prefs.soundType) {
  return SOUND_OPTIONS.find((s) => s.id === id) || SOUND_OPTIONS[0];
}

function resolvedSoundVolume(vol = prefs.soundVolume) {
  const n = Number(vol);
  if (!Number.isFinite(n)) return 0.75;
  return Math.max(0.1, Math.min(1, n));
}

function resolvedSoundRepeat(rep = prefs.soundRepeat) {
  const key = String(rep ?? '1');
  return SOUND_REPEAT_OPTIONS.find((r) => r.id === key) || SOUND_REPEAT_OPTIONS[0];
}

let audioCtx = null;
let audioMaster = null;
const activeCueCleanups = new Set();
const beeped = new Set();
let activeAlert = null;
let activeAlertSeq = 0;

function ensureAudio() {
  audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}

function ensureAudioBus() {
  const ctx = ensureAudio();
  if (!audioMaster) {
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -8;
    comp.knee.value = 14;
    comp.ratio.value = 4;
    comp.attack.value = 0.003;
    comp.release.value = 0.16;
    comp.connect(ctx.destination);
    audioMaster = comp;
  }
  return { ctx, out: audioMaster };
}

function stopPlayingCues() {
  for (const fn of [...activeCueCleanups]) fn();
}

// Plays one pass of the selected notification sound ('warn' | 'end' | 'cap')
function playNotificationCue(kind = 'end', { soundId = null, volume = null, force = false } = {}) {
  if (IS_DISPLAY) return false;
  if (!force && !prefs.sound) return false;
  if (kind === 'warn' && !force && !prefs.warnChime) return false;
  try {
    const { ctx, out } = ensureAudioBus();
    const snd = resolvedSoundOption(soundId || prefs.soundType).id;
    const vol = resolvedSoundVolume(volume ?? prefs.soundVolume);
    // Perceptual loudness curve with soft-limiter headroom at 100%
    const masterGain = Math.pow(vol, 1.35) * 1.15;
    const t0 = ctx.currentTime + 0.005;

    const cueGain = ctx.createGain();
    cueGain.gain.setValueAtTime(masterGain, t0);
    cueGain.connect(out);

    const oscs = [];
    let maxEnd = 0.35;

    const addTone = (freq, startOff, dur, peak, { type = 'sine', attack = 0.015, lpFreq = 0 } = {}) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t0 + startOff);

      const tStart = t0 + startOff;
      const tPeak = tStart + Math.min(attack, dur * 0.4);
      const tEnd = tStart + dur;
      g.gain.setValueAtTime(0.0001, tStart);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), tPeak);
      g.gain.exponentialRampToValueAtTime(0.0001, tEnd);

      if (lpFreq > 0) {
        const flt = ctx.createBiquadFilter();
        flt.type = 'lowpass';
        flt.frequency.setValueAtTime(lpFreq, tStart);
        osc.connect(flt).connect(g).connect(cueGain);
      } else {
        osc.connect(g).connect(cueGain);
      }
      osc.start(tStart);
      osc.stop(tEnd + 0.04);
      oscs.push(osc);
      if (startOff + dur + 0.08 > maxEnd) maxEnd = startOff + dur + 0.08;
    };

    if (snd === 'bell') {
      if (kind === 'warn') {
        addTone(783.99, 0, 0.72, 0.34);
        addTone(783.99 * 2.756, 0, 0.36, 0.09);
      } else if (kind === 'cap') {
        [523.25, 659.25, 783.99].forEach((f, idx) => {
          const off = idx * 0.22;
          addTone(f, off, 0.78, 0.44);
          addTone(f * 2.756, off, 0.34, 0.13);
        });
      } else {
        addTone(523.25, 0, 1.45, 0.56, { attack: 0.008 });
        addTone(523.25 * 2.756, 0, 0.82, 0.17, { attack: 0.006 });
        addTone(523.25 * 5.404, 0, 0.36, 0.06, { attack: 0.004 });
      }
    } else if (snd === 'marimba') {
      const strike = (f, off, dur, peak) => {
        addTone(f, off, dur, peak, { type: 'triangle', attack: 0.008, lpFreq: 2600 });
        addTone(f * 4, off, 0.065, peak * 0.26, { type: 'sine', attack: 0.004 });
      };
      if (kind === 'warn') {
        strike(392.0, 0, 0.26, 0.38);
        strike(523.25, 0.14, 0.34, 0.42);
      } else if (kind === 'cap') {
        [523.25, 659.25, 783.99, 1046.5].forEach((f, idx) => strike(f, idx * 0.13, 0.34, 0.54));
      } else {
        [523.25, 659.25, 783.99].forEach((f, idx) => strike(f, idx * 0.15, 0.42, 0.58));
      }
    } else if (snd === 'harp') {
      const pluck = (f, off, dur, peak) => {
        addTone(f, off, dur, peak, { type: 'sine', attack: 0.01 });
        addTone(f * 2, off, dur * 0.55, peak * 0.22, { type: 'sine', attack: 0.008 });
      };
      if (kind === 'warn') {
        pluck(698.46, 0, 0.48, 0.32);
        pluck(1046.5, 0.14, 0.56, 0.34);
      } else if (kind === 'cap') {
        [698.46, 880.0, 1046.5, 1396.91, 1567.98].forEach((f, idx) => pluck(f, idx * 0.09, 0.52, 0.42));
      } else {
        [698.46, 880.0, 1046.5, 1567.98].forEach((f, idx) => pluck(f, idx * 0.11, 0.72, 0.46));
      }
    } else if (snd === 'gong') {
      if (kind === 'warn') {
        addTone(293.66, 0, 0.88, 0.42, { attack: 0.03 });
        addTone(440.0, 0, 0.6, 0.16, { attack: 0.04 });
      } else if (kind === 'cap') {
        [0, 0.32].forEach((off) => {
          addTone(220.0, off, 0.95, 0.52, { attack: 0.02, lpFreq: 1600 });
          addTone(329.63, off, 0.75, 0.28, { attack: 0.025 });
          addTone(659.25, off, 0.42, 0.12, { attack: 0.012 });
        });
      } else {
        addTone(196.0, 0, 1.75, 0.58, { type: 'sine', attack: 0.035 });
        addTone(197.6, 0, 1.65, 0.32, { type: 'sine', attack: 0.04 });
        addTone(293.66, 0.02, 1.35, 0.28, { type: 'triangle', attack: 0.04, lpFreq: 1200 });
        addTone(587.33, 0.01, 0.78, 0.11, { type: 'sine', attack: 0.018 });
      }
    } else if (snd === 'pulse') {
      if (kind === 'warn') {
        addTone(783.99, 0, 0.18, 0.34, { type: 'triangle', attack: 0.008, lpFreq: 2400 });
      } else if (kind === 'cap') {
        [0, 0.16, 0.32].forEach((off) => {
          addTone(987.77, off, 0.13, 0.46, { type: 'square', attack: 0.006, lpFreq: 2400 });
        });
      } else {
        [0, 0.2].forEach((off) => {
          addTone(880.0, off, 0.16, 0.46, { type: 'square', attack: 0.006, lpFreq: 2400 });
          addTone(880.0, off, 0.17, 0.24, { type: 'sine', attack: 0.006 });
        });
      }
    } else {
      // Classic Chime (default)
      if (kind === 'warn') {
        addTone(659.25, 0, 0.34, 0.38, { attack: 0.025 });
      } else if (kind === 'cap') {
        [0, 0.18, 0.36].forEach((off) => {
          addTone(987.77, off, 0.15, 0.48, { type: 'triangle', attack: 0.015 });
        });
      } else {
        [880.0, 1174.66].forEach((f, idx) => {
          addTone(f, idx * 0.22, 0.26, 0.52, { attack: 0.018 });
          addTone(f * 2, idx * 0.22, 0.14, 0.08, { attack: 0.01 });
        });
      }
    }

    let cleaned = false;
    const finishTimer = setTimeout(() => {
      cleaned = true;
      activeCueCleanups.delete(cleanup);
      try { cueGain.disconnect(); } catch { /* noop */ }
    }, Math.round((maxEnd + 0.18) * 1000));

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(finishTimer);
      activeCueCleanups.delete(cleanup);
      try {
        const nowT = ctx.currentTime;
        cueGain.gain.cancelScheduledValues(nowT);
        cueGain.gain.setValueAtTime(Math.max(0.0001, cueGain.gain.value), nowT);
        cueGain.gain.exponentialRampToValueAtTime(0.0001, nowT + 0.04);
        oscs.forEach((o) => { try { o.stop(nowT + 0.05); } catch { /* noop */ } });
        setTimeout(() => { try { cueGain.disconnect(); } catch { /* noop */ } }, 90);
      } catch { /* noop */ }
    };
    activeCueCleanups.add(cleanup);
    return true;
  } catch {
    return false;
  }
}

function renderAlertBanner() {
  const el = $('#alert-banner');
  if (!el) return;
  if (!activeAlert || IS_DISPLAY) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  const sub = activeAlert.total === Infinity
    ? 'Repeating until dismissed · Esc to silence'
    : `Chime ${activeAlert.played} of ${activeAlert.total} · Esc to silence`;
  el.innerHTML = `
    <span class="alert-banner-ico" aria-hidden="true">${ICO.bell}</span>
    <span class="alert-banner-copy">
      <span class="alert-banner-title">${esc(activeAlert.label)}</span>
      <span class="alert-banner-sub">${esc(sub)}</span>
    </span>
    <button type="button" class="btn xs alert-banner-dismiss" id="btn-dismiss-alert">Dismiss</button>
  `;
  el.classList.remove('hidden');
  $('#btn-dismiss-alert')?.addEventListener('click', () => dismissActiveAlert());
}

function updateTestSoundButton() {
  const btn = $('#btn-test-sound');
  if (!btn) return;
  const ringingTest = Boolean(activeAlert && activeAlert.source === 'test');
  btn.classList.toggle('is-ringing', ringingTest);
  btn.textContent = ringingTest ? 'Stop' : 'Test';
  btn.title = ringingTest ? 'Stop test alert (Esc)' : 'Play notification alert with current settings';
}

function dismissActiveAlert(sourceFilter = null, { stopAudio = true } = {}) {
  if (!activeAlert) return false;
  if (sourceFilter && activeAlert.source !== sourceFilter) return false;
  clearTimeout(activeAlert.timer);
  activeAlert = null;
  if (stopAudio) stopPlayingCues();
  renderAlertBanner();
  updateTestSoundButton();
  return true;
}

function startRepeatingAlert({ kind = 'end', source = 'main', label = "Time's up", flash = true } = {}) {
  if (!prefs.sound || IS_DISPLAY) return;
  dismissActiveAlert(null, { stopAudio: true });

  const rep = resolvedSoundRepeat();
  if (rep.count <= 1) {
    playNotificationCue(kind);
    return;
  }

  const seq = ++activeAlertSeq;
  activeAlert = {
    seq,
    kind,
    source,
    label,
    total: rep.count,
    played: 0,
    timer: null,
    flash,
  };

  const playNext = () => {
    if (!activeAlert || activeAlert.seq !== seq) return;
    if (!prefs.sound) {
      dismissActiveAlert();
      return;
    }
    activeAlert.played += 1;
    playNotificationCue(activeAlert.kind);
    if (activeAlert.played > 1 && activeAlert.flash && activeAlert.source === 'main') {
      triggerVisualFlash('over');
    }
    renderAlertBanner();
    updateTestSoundButton();

    const curSnd = resolvedSoundOption();
    if (activeAlert.played < activeAlert.total) {
      activeAlert.timer = setTimeout(playNext, curSnd.repeatMs);
    } else {
      // Let the final chime finish ringing, then clear banner automatically
      activeAlert.timer = setTimeout(() => {
        if (activeAlert && activeAlert.seq === seq) {
          dismissActiveAlert(null, { stopAudio: false });
        }
      }, Math.min(1400, curSnd.repeatMs));
    }
  };

  playNext();
}

// Gentle single pre-end warning cue for Talk / Q&A (always plays once)
function warnChime() {
  playNotificationCue('warn');
}

// Standard end-of-activity / end-of-talk / end-of-Q&A / Quick Timer chime (honors repeat setting)
function chime(opts = {}) {
  startRepeatingAlert({
    kind: 'end',
    source: opts.source || 'main',
    label: opts.label || "Time's up",
    flash: opts.flash !== false,
  });
}

// Distinct insistent cue when combined X+Y total cap is reached while still talking (honors repeat setting)
function capChime(opts = {}) {
  startRepeatingAlert({
    kind: 'cap',
    source: opts.source || 'main',
    label: opts.label || 'Total time cap reached',
    flash: opts.flash !== false,
  });
}

// Silent-room visual flash across the card border (and mirrored to Pop-Out Display)
let flashTimer = null;
function triggerVisualFlash(kind = 'warn', broadcast = true, targetEl = null) {
  if (!prefs.visualFlash) return;
  const cls = kind === 'warn' ? 'flash-warn' : 'flash-over';
  const card = targetEl || $('#stage .card');
  if (card) {
    card.classList.remove('flash-warn', 'flash-over');
    void card.offsetWidth; // restart keyframe animation cleanly
    card.classList.add(cls);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => card.classList.remove('flash-warn', 'flash-over'), 1800);
  }
  if (broadcast && !IS_DISPLAY && displayChannel) {
    displayChannel.postMessage({ type: 'flash', kind });
  }
}

/* ================= Wake Lock ================= */

let wakeLock = null;

async function ensureWakeLock() {
  if (!prefs.keepAwake) return;
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch { /* unavailable */ }
}

function releaseWakeLock() {
  try { if (wakeLock) wakeLock.release(); } catch { /* noop */ }
  wakeLock = null;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    ensureWakeLock();
    if (!IS_DISPLAY) maybePull();
  } else if (!IS_DISPLAY) {
    flushPendingSync(true);
  }
});

window.addEventListener('focus', () => {
  if (!IS_DISPLAY) maybePull();
});

window.addEventListener('pagehide', () => {
  if (!IS_DISPLAY) flushPendingSync(true);
});

/* ================= Voice Cue Auto-Start (Web Speech API) ================= */

function parseVoiceCues(str) {
  return String(str || 'welcome, floor is yours, take it away')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function stopVoiceListening({ keepError = false } = {}) {
  voiceActive = false;
  voiceLastHeard = '';
  if (!keepError) voiceError = '';
  if (voiceRec) {
    try { voiceRec.onend = null; voiceRec.onerror = null; voiceRec.onresult = null; voiceRec.stop(); } catch { /* noop */ }
    voiceRec = null;
  }
}

function startVoiceListening(cueString) {
  if (!SpeechRec) {
    voiceError = 'Voice cue requires Chrome or Edge.';
    renderStage();
    return;
  }
  stopVoiceListening();
  const cues = parseVoiceCues(cueString);
  if (!cues.length) return;

  const rec = new SpeechRec();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = navigator.language || 'en-US';

  voiceRec = rec;
  voiceActive = true;
  voiceError = '';
  voiceLastHeard = '';

  rec.onresult = (event) => {
    let transcript = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      transcript += ' ' + event.results[i][0].transcript;
    }
    const clean = transcript.trim();
    if (!clean) return;
    voiceLastHeard = clean;
    const heardEl = $('#voice-heard');
    if (heardEl) heardEl.textContent = `"${clean.slice(-48)}"`;

    const lower = clean.toLowerCase();
    const matched = cues.find((cue) => lower.includes(cue));
    if (matched) {
      stopVoiceListening();
      triggerGraceStart(3, `Heard "${matched}"`);
    }
  };

  rec.onerror = (event) => {
    if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
      voiceError = 'Microphone permission denied.';
      stopVoiceListening({ keepError: true });
      renderStage();
    } else if (event.error !== 'no-speech' && event.error !== 'aborted') {
      voiceError = `Mic error: ${event.error}`;
    }
  };

  rec.onend = () => {
    // Keep listening continuously while still on the Intro / Ready screen
    if (voiceActive) {
      try { rec.start(); } catch { voiceActive = false; }
    }
  };

  try {
    rec.start();
  } catch (err) {
    voiceError = err.message || 'Could not start microphone.';
    voiceActive = false;
  }
  renderStage();
}

/* ================= Pop-Out Display Broadcast ================= */

let lastBroadcastAt = 0;
let displayLastPrefs = { theme: null, timerFont: null, barStyle: null, barSpeed: null, barPalette: null, dimFs: null, keepAwake: null };
let displayLastStructKey = '';
let displayLastSegSig = '';

function openDisplayWindow() {
  const url = `${location.origin}${location.pathname}?display=1`;
  window.open(url, 'classTimerDisplay', 'width=1280,height=720');
}

function buildDisplayPrefsEnvelope() {
  return {
    theme: prefs.theme,
    timerFont: resolvedTimerFont().id,
    rollDigits: prefs.rollDigits !== false,
    barStyle: resolvedBarStyle(),
    barSpeed: prefs.barSpeed || 'calm',
    barPalette: resolvedBarPalette().id,
    phaseAura: prefs.phaseAura !== false,
    colorArc: prefs.colorArc !== false,
    dimFs: Boolean(prefs.dimFs),
    visualFlash: prefs.visualFlash !== false,
    keepAwake: Boolean(prefs.keepAwake),
  };
}

function broadcastDisplayState(force = false) {
  if (IS_DISPLAY || !displayChannel) return;
  const now = Date.now();
  if (!force && now - lastBroadcastAt < 220) return;
  lastBroadcastAt = now;

  // Keep projector wall clock ticking cleanly while teacher is in private Dry-Run Preview
  if (previewMode.active) {
    displayChannel.postMessage({
      type: 'clock',
      nowClockHTML: fmtClockSmallSecHTML(new Date(now)),
      nowDate: fmtSubtleDate(new Date(now)),
    });
    return;
  }

  const session = currentSession();
  const env = buildDisplayPrefsEnvelope();
  if (!session) {
    displayChannel.postMessage({ type: 'state', ...env, payload: null });
    return;
  }
  const rt = rtFor(session.id);
  const slots = sessionSlots(session);
  const slot = rt.index >= 0 ? slots[rt.index] : null;
  const bigEl = $('#act-remaining') || $('#pre-remaining');
  const rawBigMs = bigEl && bigEl.dataset.lastBigMs != null ? Number(bigEl.dataset.lastBigMs) : null;
  const cleanCardState = ($('#stage .card')?.className || 'card')
    .replace(/\b(?:has-planner|flash-warn|flash-over|is-dry-run)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const payload = {
    sessionName: session.data.name,
    sessionKind: session.kind,
    planMode: session.kind === 'class' ? activePlanFor(session.data).mode : 'conference',
    nowClockHTML: fmtClockSmallSecHTML(new Date(now)),
    nowDate: fmtSubtleDate(new Date(now)),
    windowText: $('#class-window')?.textContent || '',
    dateBadgeHTML: $('#stage .class-title .date-plan-badge')?.outerHTML || '',
    driftText: $('#drift')?.textContent || '',
    driftClass: $('#drift')?.className || 'class-drift',
    cardState: cleanCardState,
    rtIndex: rt.index,
    rtPhase: rt.phase,
    rtDone: rt.done,
    graceSec: rt.graceEndAt ? Math.max(1, Math.ceil((rt.graceEndAt - now) / 1000)) : null,
    slotName: slot ? slot.name : '',
    slotTitle: slot ? (slot.title || '') : '',
    slotMeta: slot && slot.kind === 'presentation' ? `${slot.talkMin} min talk max · ${slot.qaMin} min Q&A max` : '',
    miniLabelHTML: $('#stage .mini-label')?.innerHTML || '',
    nowPillHTML: $('#stage .now-pill')?.innerHTML || '',
    doneHeroHTML: $('#stage .done-hero')?.innerHTML || '',
    bigMs: Number.isFinite(rawBigMs) ? rawBigMs : null,
    bigPrefix: bigEl?.dataset.lastBigPrefix || '',
    bigHTML: bigEl?.innerHTML || '',
    bigClass: bigEl?.className || 'big',
    segBarHTML: isPreviewingPlannerDate(session) ? null : ($('#stage .segbar-wrap')?.outerHTML || ''),
  };
  displayChannel.postMessage({
    type: 'state',
    ...env,
    payload,
  });
}

function segBarStructSignature(wrapEl) {
  if (!wrapEl) return '';
  const segs = [...wrapEl.querySelectorAll('.seg[data-i], .seg-compound[data-ci], #seg-buffer')]
    .map((el) => `${el.id || ''}:${el.dataset.i || el.dataset.ci || ''}:${el.style.flex || ''}:${el.querySelector('.seg-name')?.textContent || ''}:${el.querySelector('.seg-compound-head')?.textContent || ''}`)
    .join('|');
  const times = [...wrapEl.querySelectorAll('.seg-time')].map((el) => el.textContent).join(',');
  return `${segs}##${times}`;
}

function patchDisplaySegBar(hostWrap, nextWrap) {
  // Patch segments, fills, canvases, and durations in place to keep WebGL/2D shader canvases & callouts flicker-free
  const hostSegs = hostWrap.querySelectorAll('.seg[data-i], .seg-compound[data-ci], .seg-sub, #seg-buffer');
  const nextSegs = nextWrap.querySelectorAll('.seg[data-i], .seg-compound[data-ci], .seg-sub, #seg-buffer');
  if (hostSegs.length !== nextSegs.length) return false;

  hostSegs.forEach((hEl, idx) => {
    const nEl = nextSegs[idx];
    const preserveCompact = hEl.classList.contains('is-compact');
    const preserveHoisted = hEl.classList.contains('is-hoisted');
    const preserveNarrow = hEl.classList.contains('is-narrow');
    const nextCls = nEl.className.replace(/\b(?:is-compact|is-hoisted|is-narrow)\b/g, '').trim();
    const targetCls = [nextCls, preserveCompact ? 'is-compact' : '', preserveHoisted ? 'is-hoisted' : '', preserveNarrow ? 'is-narrow' : ''].filter(Boolean).join(' ');
    if (hEl.className !== targetCls) hEl.className = targetCls;
    if (nEl.style.display !== hEl.style.display) hEl.style.display = nEl.style.display;
    if (nEl.style.flex && nEl.style.flex !== hEl.style.flex) hEl.style.flex = nEl.style.flex;
    const hFill = hEl.querySelector(':scope > .seg-fill');
    const nFill = nEl.querySelector(':scope > .seg-fill');
    if (hFill && nFill && hFill.style.width !== nFill.style.width) hFill.style.width = nFill.style.width;
    const hCanvas = hEl.querySelector(':scope > .seg-canvas');
    const nCanvas = nEl.querySelector(':scope > .seg-canvas');
    if (hCanvas && nCanvas) {
      if (hCanvas.dataset.fillPct !== nCanvas.dataset.fillPct) hCanvas.dataset.fillPct = nCanvas.dataset.fillPct || '0';
      if (hCanvas.dataset.state !== nCanvas.dataset.state) hCanvas.dataset.state = nCanvas.dataset.state || 'normal';
      if (hCanvas.dataset.paused !== nCanvas.dataset.paused) hCanvas.dataset.paused = nCanvas.dataset.paused || '0';
    }
    const hDur = hEl.querySelector(':scope > .seg-label > .seg-dur');
    const nDur = nEl.querySelector(':scope > .seg-label > .seg-dur');
    if (hDur && nDur && hDur.innerHTML !== nDur.innerHTML) hDur.innerHTML = nDur.innerHTML;
  });

  // Sync any hoisted callout pill active state
  const hostPills = hostWrap.querySelectorAll('.seg-callout-pill');
  hostPills.forEach((pill) => {
    const segIdx = pill.dataset.segIdx;
    const seg = segIdx != null ? hostWrap.querySelector(`.seg[data-i="${segIdx}"]`) : null;
    if (seg) pill.classList.toggle('is-current', seg.classList.contains('current'));
  });
  return true;
}

function renderDisplayMirror(msg) {
  if (msg.type === 'clock') {
    const nowInline = $('#stage .now-inline');
    const nowDate = $('#stage .now-date');
    if (nowInline && msg.nowClockHTML) nowInline.innerHTML = msg.nowClockHTML;
    if (nowDate && msg.nowDate) nowDate.textContent = msg.nowDate;
    return;
  }

  if (msg.theme && msg.theme !== displayLastPrefs.theme) {
    displayLastPrefs.theme = msg.theme;
    prefs.theme = msg.theme;
    applyTheme();
  }
  if (msg.timerFont && msg.timerFont !== displayLastPrefs.timerFont) {
    displayLastPrefs.timerFont = msg.timerFont;
    prefs.timerFont = msg.timerFont;
    applyTimerFontVars(resolvedTimerFont());
  }
  if (typeof msg.rollDigits === 'boolean') {
    prefs.rollDigits = msg.rollDigits;
  }
  if (msg.barStyle && msg.barStyle !== displayLastPrefs.barStyle) {
    displayLastPrefs.barStyle = msg.barStyle;
    document.body.dataset.barStyle = msg.barStyle;
    document.body.classList.toggle('bar-is-shader', SHADER_BAR_STYLES.has(msg.barStyle));
  }
  if (msg.barSpeed && msg.barSpeed !== displayLastPrefs.barSpeed) {
    displayLastPrefs.barSpeed = msg.barSpeed;
    prefs.barSpeed = msg.barSpeed;
    document.body.dataset.barSpeed = msg.barSpeed;
  }
  if (msg.barPalette && msg.barPalette !== displayLastPrefs.barPalette) {
    displayLastPrefs.barPalette = msg.barPalette;
    prefs.barPalette = msg.barPalette;
    applyBarPaletteVars(resolvedBarPalette());
  }
  if (typeof msg.phaseAura === 'boolean') {
    document.body.classList.toggle('no-aura', !msg.phaseAura);
  }
  if (typeof msg.colorArc === 'boolean') {
    document.body.classList.toggle('no-color-arc', !msg.colorArc);
  }
  if (typeof msg.dimFs === 'boolean' && msg.dimFs !== displayLastPrefs.dimFs) {
    displayLastPrefs.dimFs = msg.dimFs;
    prefs.dimFs = msg.dimFs;
    document.body.classList.toggle('dim-fs', prefs.dimFs);
  }
  if (typeof msg.visualFlash === 'boolean') {
    prefs.visualFlash = msg.visualFlash;
  }
  if (typeof msg.keepAwake === 'boolean' && msg.keepAwake !== displayLastPrefs.keepAwake) {
    displayLastPrefs.keepAwake = msg.keepAwake;
    prefs.keepAwake = msg.keepAwake;
    if (prefs.keepAwake) ensureWakeLock();
    else releaseWakeLock();
  }

  const stage = $('#stage');
  const p = msg.payload;
  if (!p) {
    updateFavicon('normal');
    if (displayLastStructKey !== 'empty') {
      displayLastStructKey = 'empty';
      displayLastSegSig = '';
      stage.innerHTML = `<section class="card onboarding"><h2>Class Timer Display</h2><p>Waiting for the main window…</p></section>`;
    }
    return;
  }

  const dispFavState = p.rtDone ? 'done'
    : /\bstate-paused\b/.test(p.cardState) ? 'paused'
    : /\bstate-overdue\b/.test(p.cardState) ? 'overdue'
    : /\bstate-warning\b/.test(p.cardState) ? 'warning'
    : /\bstate-qa\b/.test(p.cardState) ? 'qa'
    : 'normal';
  updateFavicon(dispFavState);

  const viewMode = p.rtDone ? 'done' : (p.rtPhase === 'ready' ? 'ready' : (p.rtIndex === -1 ? 'pre' : 'activity'));
  const structKey = `${viewMode}|${p.sessionKind}|${p.sessionName}|${p.slotTitle || ''}|${p.graceSec != null ? 'grace' : 'meta'}`;
  const existingCard = $('#stage .card');

  // Fast in-place patch when view structure is unchanged (no shader flicker, live rolling digits!)
  if (existingCard && structKey === displayLastStructKey) {
    const keepWarn = existingCard.classList.contains('flash-warn');
    const keepOver = existingCard.classList.contains('flash-over');
    const nextCardCls = [p.cardState, keepWarn ? 'flash-warn' : '', keepOver ? 'flash-over' : ''].filter(Boolean).join(' ');
    if (existingCard.className !== nextCardCls) existingCard.className = nextCardCls;

    const winEl = existingCard.querySelector('.class-window');
    if (winEl && winEl.textContent !== p.windowText) winEl.textContent = p.windowText;
    const titleRow = existingCard.querySelector('.class-title');
    if (titleRow) {
      const curBadge = titleRow.querySelector('.date-plan-badge');
      if ((curBadge?.outerHTML || '') !== (p.dateBadgeHTML || '')) {
        if (curBadge) curBadge.remove();
        if (p.dateBadgeHTML) titleRow.insertAdjacentHTML('beforeend', p.dateBadgeHTML);
      }
    }
    const driftEl = existingCard.querySelector('.class-drift');
    if (driftEl) {
      if (driftEl.className !== p.driftClass) driftEl.className = p.driftClass;
      if (driftEl.textContent !== p.driftText) driftEl.textContent = p.driftText;
    }
    const nowPillEl = existingCard.querySelector('.now-pill');
    const nextNowHTML = p.nowPillHTML || `<span class="now-date">${esc(p.nowDate)}</span><span class="now-sep" aria-hidden="true"></span><span class="now-inline">${p.nowClockHTML}</span>`;
    if (nowPillEl && nowPillEl.innerHTML !== nextNowHTML) nowPillEl.innerHTML = nextNowHTML;

    if (viewMode === 'done') {
      const heroEl = existingCard.querySelector('.done-hero');
      const nextHero = p.doneHeroHTML || `<div class="done-mark">${ICO.check}</div><div class="done-text">${esc(p.sessionName)} Complete</div>`;
      if (heroEl && heroEl.innerHTML !== nextHero) heroEl.innerHTML = nextHero;
    } else if (viewMode === 'ready') {
      const wName = existingCard.querySelector('.welcome-name');
      if (wName && wName.textContent !== p.slotName) wName.textContent = p.slotName;
      const wGrace = existingCard.querySelector('#disp-grace');
      if (wGrace && p.graceSec != null && wGrace.textContent !== String(p.graceSec)) wGrace.textContent = String(p.graceSec);
      const wSub = existingCard.querySelector('.welcome-sub');
      const nextSub = p.slotMeta || 'Starting shortly…';
      if (wSub && wSub.textContent !== nextSub) wSub.textContent = nextSub;
    } else {
      const miniEl = existingCard.querySelector('.mini-label');
      if (miniEl && miniEl.innerHTML !== p.miniLabelHTML) miniEl.innerHTML = p.miniLabelHTML;
      const bigEl = existingCard.querySelector('#disp-big');
      if (bigEl) {
        if (p.bigMs != null) {
          bigEl.classList.toggle('over', /\bover\b/.test(p.bigClass));
          bigEl.classList.toggle('warn', /\bwarn\b/.test(p.bigClass));
          bigEl.classList.toggle('qa-tone', /\bqa-tone\b/.test(p.bigClass));
          bigEl.classList.toggle('paused', /\bpaused\b/.test(p.bigClass));
          renderBigDur(bigEl, p.bigMs, p.bigPrefix);
        } else {
          if (bigEl.className !== p.bigClass) bigEl.className = p.bigClass;
          if (bigEl.innerHTML !== p.bigHTML) bigEl.innerHTML = p.bigHTML;
        }
      }
    }

    if (p.segBarHTML != null && viewMode !== 'ready') {
      const hostWrap = existingCard.querySelector('.segbar-wrap');
      const tpl = document.createElement('template');
      tpl.innerHTML = p.segBarHTML.trim();
      const nextWrap = tpl.content.firstElementChild;
      const nextSig = segBarStructSignature(nextWrap);
      if (hostWrap && nextWrap && nextSig === displayLastSegSig && patchDisplaySegBar(hostWrap, nextWrap)) {
        ensureBarShaderLoop();
        return;
      }
      if (hostWrap && nextWrap) {
        hostWrap.replaceWith(nextWrap);
        displayLastSegSig = nextSig;
        lastSegLayoutSig = '';
        requestAnimationFrame(() => {
          positionSegTimes();
          declutterSegTimes();
          layoutSegLabels(true);
        });
      }
    }
    ensureBarShaderLoop();
    return;
  }

  // Structural render (only on session/mode change)
  displayLastStructKey = structKey;
  const existingSegBar = $('#stage .segbar-wrap')?.outerHTML || '';
  const mirrorSegBar = p.segBarHTML != null ? p.segBarHTML : existingSegBar;

  let bodyHTML = '';
  if (p.rtDone) {
    bodyHTML = `
      <div class="done">
        <div class="done-hero">${p.doneHeroHTML || `<div class="done-mark">${ICO.check}</div><div class="done-text">${esc(p.sessionName)} Complete</div>`}</div>
        ${mirrorSegBar}
      </div>`;
  } else if (p.rtPhase === 'ready') {
    // Clean Audience Welcome Slide — NEVER shows advisor's private intro notes!
    bodyHTML = `
      <div class="welcome-slide">
        <div class="welcome-kicker">${p.sessionKind === 'conference' ? 'Senior Conference' : 'Up Next'}</div>
        <div class="welcome-name">${esc(p.slotName)}</div>
        ${p.slotTitle ? `<div class="welcome-title">${esc(p.slotTitle)}</div>` : ''}
        ${p.graceSec != null
          ? `<div id="disp-grace" class="big" style="margin-top:1vmin">${p.graceSec}</div>`
          : `<div class="welcome-sub">${esc(p.slotMeta || 'Starting shortly…')}</div>`}
      </div>`;
  } else if (p.rtIndex === -1) {
    bodyHTML = `
      <div class="pre">
        <div class="mini-label">${p.miniLabelHTML}</div>
        <div class="counter-trio">
          <div class="trio-left"></div>
          <div class="trio-mid"><div id="disp-big" class="${esc(p.bigClass)}"></div></div>
          <div class="trio-right"></div>
        </div>
        ${mirrorSegBar}
      </div>`;
  } else {
    bodyHTML = `
      <div class="activity">
        <div class="mini-label">${p.miniLabelHTML}</div>
        ${p.slotTitle ? `<div class="speaker-subline">${esc(p.slotTitle)}</div>` : ''}
        <div class="counter-trio">
          <div class="trio-left"></div>
          <div class="trio-mid"><div id="disp-big" class="${esc(p.bigClass)}"></div></div>
          <div class="trio-right"></div>
        </div>
        ${mirrorSegBar}
      </div>`;
  }

  stage.innerHTML = `
    <section class="${esc(p.cardState)}">
      <div class="class-head">
        <div class="class-title-col">
          <div class="class-title">
            <h2 class="class-name">${esc(p.sessionName)}</h2>
            <span class="class-window">${esc(p.windowText)}</span>
            ${p.dateBadgeHTML || ''}
          </div>
          <div class="${esc(p.driftClass)}">${esc(p.driftText)}</div>
        </div>
        <div class="now-pill">
          ${p.nowPillHTML || `<span class="now-date">${esc(p.nowDate)}</span><span class="now-sep" aria-hidden="true"></span><span class="now-inline">${p.nowClockHTML}</span>`}
        </div>
        <div></div>
      </div>
      ${bodyHTML}
    </section>`;

  const dispBig = $('#disp-big');
  if (dispBig) {
    if (p.bigMs != null) renderBigDur(dispBig, p.bigMs, p.bigPrefix);
    else dispBig.innerHTML = p.bigHTML;
  }
  displayLastSegSig = segBarStructSignature($('#stage .segbar-wrap'));
  lastSegLayoutSig = '';
  requestAnimationFrame(() => {
    positionSegTimes();
    declutterSegTimes();
    layoutSegLabels(true);
  });
  ensureBarShaderLoop();
}

/* ================= Rendering: Top Chips ================= */

function renderChips() {
  if (IS_DISPLAY) return;
  const nav = $('#class-chips');
  const active = currentSession();
  const today = new Date();

  const classChips = sortedClasses().map((c) => {
    const rt = rtFor(c.id);
    const isLive = rt.index >= 0 && !rt.done;
    const isPres = activePlanFor(c).mode === 'presentations';
    return `
      <button class="chip ${active && c.id === active.id ? 'active' : ''} ${classMeetsOn(c, today) ? '' : 'not-today'}" data-session="${c.id}">
        ${isLive ? '<span class="chip-live" title="Running now"></span>' : ''}
        <span>${esc(c.name)}</span>
        <span class="chip-time">${fmt12(c.start)}</span>
        ${isPres ? '<span class="chip-mode">Pres</span>' : ''}
      </button>`;
  }).join('');

  const confChips = config.conferences.map((conf) => {
    const rt = rtFor(conf.id);
    const isLive = rt.index >= 0 && !rt.done;
    return `
      <button class="chip chip-conf ${active && conf.id === active.id ? 'active' : ''}" data-session="${conf.id}">
        ${isLive ? '<span class="chip-live" title="Running now"></span>' : ''}
        ${ICO.gradCap}<span>${esc(conf.name)}</span>
        ${conf.start ? `<span class="chip-time">${fmt12(conf.start)}</span>` : `<span class="chip-time">${conf.talkMin}+${conf.qaMin}m</span>`}
      </button>`;
  }).join('');

  nav.innerHTML = classChips + confChips;
}

/* ================= Rendering: Segmented Progress Bar ================= */

function segBarHTML(session, rt) {
  const previewing = isPreviewingPlannerDate(session);
  const barPlan = session.kind === 'class'
    ? (previewing ? getEditablePlan(session.data, { mutate: false }) : activePlanFor(session.data))
    : null;
  const slots = previewing ? planToSlots(barPlan) : sessionSlots(session);
  if (!slots.length) return '';

  const isRegular = session.kind === 'class' && barPlan.mode === 'regular';
  const isClassPres = session.kind === 'class' && barPlan.mode === 'presentations';
  const canDragPresAnn = isClassPres && plannerOpen && !previewMode.active && !IS_DISPLAY && slots.length > 1 && slots[0].kind === 'activity';
  const showEditMetaBar = plannerOpen && session.kind === 'class' && !previewMode.active && !IS_DISPLAY;
  const hasCustomPreview = plannerDateKey !== 'default'
    && Boolean(session.data.datedPlans && session.data.datedPlans[plannerDateKey]);
  const previewLabel = plannerDateKey === 'default'
    ? 'Default plan'
    : `${fmtShortISODate(plannerDateKey)}${hasCustomPreview ? '' : ' · inherits Default'}`;
  const editingLabel = plannerDateKey === 'default' ? 'Default plan' : fmtShortISODate(plannerDateKey);
  const dragHintText = (isRegular && slots.length > 1)
    ? 'Drag dividers to resize'
    : (canDragPresAnn ? 'Drag divider to resize Announcements' : '');
  const previewBannerHTML = showEditMetaBar ? `
    <div class="segbar-preview-bar">
      <span class="segbar-preview-pill ${previewing ? '' : 'is-live'}">${previewing ? `Preview · ${esc(previewLabel)}` : `Editing · ${esc(editingLabel)}`}</span>
      ${dragHintText ? `<span class="unit">${dragHintText}</span>` : ''}
    </div>` : '';

  if (isRegular) {
    const durs = regularPlannedDurationsMs(session.data, barPlan);
    const total = Math.max(1, durs.reduce((s, d) => s + d, 0));
    const segs = slots.map((a, i) => {
      const pct = (durs[i] / total) * 100;
      return `
        <div class="seg" data-i="${i}" data-tone="${i % 4}" data-tip-name="${esc(a.name)}" title="${esc(a.name)}" style="flex-basis:${pct.toFixed(3)}%">
          <div class="seg-fill" data-i="${i}"></div>
          <canvas class="seg-canvas" aria-hidden="true"></canvas>
          <div class="seg-label">
            <div class="seg-name">${esc(a.name)}</div>
            <div class="seg-dur" data-i="${i}">${durationSmallSecHTML(durs[i])}</div>
          </div>
        </div>`;
    }).join('');

    let cum = 0;
    const bounds = [0];
    for (const d of durs) { cum += d; bounds.push(cum); }
    const times = bounds.map((b, i) => {
      const pct = (b / total) * 100;
      const edge = i === 0 ? 'start' : i === bounds.length - 1 ? 'end' : 'mid';
      return `<span class="seg-time ${edge}" data-i="${i}" style="left:${pct.toFixed(3)}%">—</span>`;
    }).join('');

    // Render touch/mouse cutout drag-to-resize handles whenever Quick Plan is open (Default OR any selected date!)
    const canDragHandles = plannerOpen && !previewMode.active && !IS_DISPLAY && slots.length > 1;
    const handles = canDragHandles
      ? bounds.slice(1, -1).map((b, idx) => {
          const pct = (b / total) * 100;
          return `<div class="seg-handle" data-handle="${idx}" style="left:${pct.toFixed(3)}%" title="Drag to resize duration"></div>`;
        }).join('')
      : '';

    return `
      <div class="segbar-wrap ${previewing ? 'is-preview' : ''}">
        ${previewBannerHTML}
        <div class="seg-times">${times}</div>
        <div class="segbar" id="segbar">${segs}${handles}</div>
        <div class="seg-callouts hidden" id="seg-callouts"></div>
        <div class="seg-tooltip hidden" id="seg-tooltip" role="tooltip"></div>
      </div>`;
  }

  // Presentations & Senior Conferences: supports plain Announcement segment,
  // compound [Talk | Q&A] paired group segments, and live class Buffer!
  const showBuffer = isClassPres && barPlan.presentations.showBuffer !== false;
  const durs = slots.map((s, i) => {
    if (!previewing && rt.skipped[i]) return 0;
    if (previewing) {
      return s.kind === 'activity' ? (s.min || 0) * 60000 : ((s.talkMin || 0) + (s.qaMin || 0)) * 60000;
    }
    return slotPlannedMs(session, i);
  });
  const sumSlots = durs.reduce((acc, d) => acc + d, 0);
  const classDurMs = isClassPres ? sessionDurationMin(session) * 60000 : sumSlots;
  const initBufferMs = showBuffer ? Math.max(0, classDurMs - sumSlots) : 0;
  const total = Math.max(1, sumSlots + initBufferMs);

  const segs = slots.map((slot, i) => {
    const pct = (durs[i] / total) * 100;
    const skipped = !previewing && !!rt.skipped[i];
    if (slot.kind === 'activity') {
      return `
        <div class="seg ${skipped ? 'skipped' : ''}" data-i="${i}" data-tone="${i % 4}" data-tip-name="${esc(slot.name)}" title="${esc(slot.name)}" style="flex-basis:${pct.toFixed(3)}%">
          <div class="seg-fill" data-i="${i}"></div>
          <canvas class="seg-canvas" aria-hidden="true"></canvas>
          <div class="seg-label">
            <div class="seg-name">${esc(slot.name)}</div>
            <div class="seg-dur" data-i="${i}">${durationSmallSecHTML(durs[i])}</div>
          </div>
        </div>`;
    }

    const cap = Math.max(1, slot.talkMin + slot.qaMin);
    const talkPct = (slot.talkMin / cap) * 100;
    const qaPct = (slot.qaMin / cap) * 100;
    return `
      <div class="seg-compound ${skipped ? 'skipped' : ''}" data-ci="${i}" data-tone="${i % 4}" data-tip-name="${esc(slot.name)}" style="flex-basis:${pct.toFixed(3)}%">
        <div class="seg-compound-head" title="${esc(slot.name)}">${esc(slot.name)}</div>
        <div class="seg-compound-subs">
          <div class="seg-sub seg-sub-talk" data-i="${i}" data-sub="talk" style="flex-basis:${talkPct.toFixed(2)}%">
            <div class="seg-fill"></div>
            <canvas class="seg-canvas" aria-hidden="true"></canvas>
            <div class="seg-label"><div class="seg-dur">${slot.talkMin}m</div></div>
          </div>
          ${slot.qaMin > 0 || slot.rollUnusedToQa ? `
          <div class="seg-sub seg-sub-qa" data-i="${i}" data-sub="qa" style="flex-basis:${Math.max(qaPct, 14).toFixed(2)}%">
            <div class="seg-fill qa-fill"></div>
            <canvas class="seg-canvas" aria-hidden="true"></canvas>
            <div class="seg-label"><div class="seg-dur">${slot.qaMin ? slot.qaMin + 'm' : 'Q&A'}</div></div>
          </div>` : ''}
        </div>
      </div>`;
  }).join('');

  const bufferHTML = showBuffer ? `
    <div class="seg seg-buffer ${initBufferMs <= 0 ? 'empty' : ''}" id="seg-buffer" style="flex-basis:${((initBufferMs / total) * 100).toFixed(3)}%">
      <div class="seg-label">
        <div class="seg-name">Buffer</div>
        <div class="seg-dur" id="seg-buffer-dur">${durationSmallSecHTML(initBufferMs)}</div>
      </div>
    </div>` : '';

  let timesHTML = '';
  if (isClassPres) {
    const count = slots.length + (showBuffer ? 1 : 0);
    const timeSpans = [];
    for (let i = 0; i <= count; i++) {
      const edge = i === 0 ? 'start' : i === count ? 'end' : 'mid';
      timeSpans.push(`<span class="seg-time ${edge}" data-pi="${i}" style="left:0%">—</span>`);
    }
    timesHTML = `<div class="seg-times">${timeSpans.join('')}</div>`;
  }

  const presAnnHandleHTML = canDragPresAnn
    ? `<div class="seg-handle" data-pres-ann-handle="1" style="left:${((durs[0] / total) * 100).toFixed(3)}%" title="Drag to resize Announcements (drag left to 0m to hide)"></div>`
    : '';

  return `
    <div class="segbar-wrap ${previewing ? 'is-preview' : ''}">
      ${previewBannerHTML}
      ${timesHTML}
      <div class="segbar" id="segbar">${segs}${bufferHTML}${presAnnHandleHTML}</div>
      <div class="seg-callouts hidden" id="seg-callouts"></div>
      <div class="seg-tooltip hidden" id="seg-tooltip" role="tooltip"></div>
    </div>`;
}

/* ================= Rendering: Inline Quick Planner ================= */

function renderQuickPlannerHTML(session) {
  if (!plannerOpen || !session || previewMode.active) return '';

  if (session.kind === 'conference') {
    const conf = session.data;
    const qaWarnLbl = conf.qaWarnSec === 0 ? 'Off' : (conf.qaWarnSec >= 60 ? `${Math.round(conf.qaWarnSec / 60)}m` : `${conf.qaWarnSec}s`);
    const confTotalMin = conf.speakers.length * ((conf.talkMin || 0) + (conf.qaMin || 0));
    let confBudgetText = `${conf.speakers.length} speaker${conf.speakers.length === 1 ? '' : 's'} · ${fmtDriftMin(confTotalMin)}`;
    if (conf.start && /^\d{1,2}:\d{2}$/.test(conf.start)) {
      const sMs = +startDateFromHHMM(conf.start);
      confBudgetText = `${fmtHM(sMs)}–${fmtHM(sMs + confTotalMin * 60000)} · ${confBudgetText}`;
    }
    return `
      <div class="planner" id="planner-drawer">
        <div class="planner-head">
          <div class="planner-head-left">
            ${ICO.gradCap}
            <strong>${esc(conf.name)}</strong>
            <span class="planner-budget">${esc(confBudgetText)}</span>
          </div>
          <div class="planner-head-right">
            <button id="btn-close-planner" class="btn xs accent-outline">Done</button>
          </div>
        </div>

        <div class="pres-grid-4">
          <div class="field-stack">
            <label>Talk max (min)</label>
            <input class="in" type="number" min="1" max="120" data-pfield="conf-talk" value="${conf.talkMin}">
          </div>
          <div class="field-stack">
            <label>Q&amp;A max (min)</label>
            <input class="in" type="number" min="0" max="60" data-pfield="conf-qa" value="${conf.qaMin}">
          </div>
          <div class="field-stack">
            <label>Auto-start (optional)</label>
            <input class="in" type="time" data-pfield="conf-start" value="${esc(conf.start || '')}">
          </div>
          <div class="field-stack">
            <label>Timed Intro (sec)</label>
            <input class="in" type="number" min="15" max="600" data-pfield="conf-intro-sec" value="${conf.introTimedSec}">
          </div>
        </div>

        <div class="planner-bar">
          <div class="planner-bar-actions">
            <button class="btn xs" data-paction="add-sp">${ICO.plus}<span>Add speaker</span></button>
            <button class="btn xs ghost planner-toggle-btn ${plannerSubpanel === 'options' ? 'is-open' : ''}" data-paction="toggle-panel" data-panel="options">
              ${ICO.sliders}<span>Signals &amp; Voice · ${conf.talkWarnMin}m / ${qaWarnLbl}</span>
            </button>
          </div>
        </div>

        ${plannerSubpanel === 'options' ? `
          <div class="planner-subpanel">
            <div class="pres-grid">
              <div class="field-stack">
                <label>Talk signal (min before end)</label>
                <input class="in" type="number" min="0" max="30" data-pfield="conf-talk-warn" value="${conf.talkWarnMin}">
              </div>
              <div class="field-stack">
                <label>Q&amp;A signal (before end)</label>
                <select class="in" data-pfield="conf-qa-warn">
                  <option value="0" ${conf.qaWarnSec === 0 ? 'selected' : ''}>Off</option>
                  <option value="30" ${conf.qaWarnSec === 30 ? 'selected' : ''}>30 sec</option>
                  <option value="60" ${conf.qaWarnSec === 60 ? 'selected' : ''}>1 min</option>
                  <option value="120" ${conf.qaWarnSec === 120 ? 'selected' : ''}>2 min</option>
                </select>
              </div>
              <div class="field-stack" style="grid-column:span 2">
                <label>Voice Auto-Start cue phrases (comma-separated)</label>
                <input class="in" type="text" data-pfield="conf-cues" value="${esc(conf.voiceCues)}" placeholder="welcome, floor is yours, take it away">
              </div>
            </div>
            <div class="planner-checks">
              <label class="check"><input type="checkbox" data-pfield="conf-handoff" ${conf.handoffPause !== false ? 'checked' : ''}> Pause on Intro screen between speakers</label>
              <label class="check"><input type="checkbox" data-pfield="conf-roll" ${conf.rollUnusedToQa ? 'checked' : ''}> Roll unused talk time into Q&amp;A</label>
            </div>
          </div>` : ''}

        <div class="plan-rows plan-drag-list" data-drag-kind="speakers">
          ${conf.speakers.map((sp, i) => `
            <div class="group-edit-card plan-drag-item" data-sp="${sp.id}">
              <div class="group-edit-head">
                <button type="button" class="plan-drag-handle" title="Drag to reorder speaker (or Alt+↑/↓)" aria-label="Drag to reorder speaker">${ICO.grip}</button>
                <span class="plan-tone-dot" data-tone="${i % 4}"></span>
                <input class="in" data-pfield="sp-name" value="${esc(sp.name)}" placeholder="Speaker name" title="Alt+↑/↓ reorders">
                <input class="in" data-pfield="sp-title" value="${esc(sp.title)}" placeholder="Talk / thesis title (optional)" title="Alt+↑/↓ reorders">
                <div class="row-btn-group">
                  <button class="icon-btn del" data-paction="del-sp" ${conf.speakers.length <= 1 ? 'disabled' : ''} title="Remove speaker">${ICO.x}</button>
                </div>
              </div>
              <textarea class="in group-notes-in" data-pfield="sp-notes" placeholder="Advisor intro notes (one bullet per line — hidden automatically once talk starts)">${esc(sp.notes)}</textarea>
            </div>`).join('')}
        </div>
      </div>`;
  }

  // Class Quick Planner (Regular OR Presentations, Default OR Date-Pinned)
  const cls = session.data;
  const plan = getEditablePlan(cls, { mutate: false });
  const mode = plan.mode;
  const otherClasses = sortedClasses().filter((c) => c.id !== cls.id);
  const classDur = sessionDurationMin(session);
  const upcoming = upcomingMeetingDates(cls, 3);
  const isDated = plannerDateKey !== 'default';
  const hasCustomOnDate = isDated && Boolean(cls.datedPlans && cls.datedPlans[plannerDateKey]);
  const showPickedPill = isDated && !upcoming.includes(plannerDateKey);

  // Compact inline date strip integrated straight into the unified top header
  const renderDatePill = (dk, active) => {
    const dp = cls.datedPlans && cls.datedPlans[dk];
    const isPres = Boolean(dp && dp.mode === 'presentations');
    const overMin = isPres ? presOverMin(dp.presentations, classDur) : 0;
    const dot = isPres
      ? `<span class="date-pill-dot ${overMin > 0 ? 'over' : 'pres'}" title="${overMin > 0 ? `${fmtShortISODate(dk)} is ${overMin}m over ${classDur}m` : 'Presentations scheduled'}"></span>`
      : (dp ? '<span class="date-pill-dot" title="Custom plan scheduled"></span>' : '');
    const meta = isPres ? `<span class="date-pill-meta ${overMin > 0 ? 'over' : ''}">${dp.presentations.groups.length}g</span>` : '';
    const pillTitle = overMin > 0 ? `${fmtShortISODate(dk)} is ${overMin}m over ${classDur}m` : '';
    return `<button class="date-pill ${active ? 'active' : ''} ${overMin > 0 ? 'is-over' : ''}" data-paction="set-plan-date" data-date="${dk}"${pillTitle ? ` title="${esc(pillTitle)}"` : ''}>
      ${dot}${esc(fmtShortISODate(dk))}${meta}
    </button>`;
  };
  const datePillsHTML = `
    <div class="plan-date-inline" role="group" aria-label="Plan date">
      <button class="date-pill ${!isDated ? 'active' : ''}" data-paction="set-plan-date" data-date="default">Default</button>
      ${upcoming.map((dk) => renderDatePill(dk, plannerDateKey === dk)).join('')}
      ${showPickedPill ? renderDatePill(plannerDateKey, true) : ''}
      <label class="date-pill date-picker-wrap" title="Pick another calendar date">
        ${ICO.calendar}
        <input type="date" class="date-picker-input" data-pfield="pick-plan-date" value="${isDated ? plannerDateKey : ''}" aria-label="Pick a specific date">
      </label>
    </div>`;

  const dateStatusHTML = isDated
    ? (hasCustomOnDate
      ? `<div class="plan-date-status is-custom">
           <span class="plan-date-status-copy"><span class="date-pill-dot ${mode === 'presentations' ? 'pres' : ''}"></span><span><strong>Custom plan</strong> for ${esc(fmtShortISODate(plannerDateKey))}</span></span>
           <button type="button" class="btn xs ghost" data-paction="clear-plan-date" title="Revert this date back to Default">Revert to Default</button>
         </div>`
      : `<div class="plan-date-status">
           <span class="plan-date-status-copy"><span>Using <strong>Default</strong> plan · any edit below customizes ${esc(fmtShortISODate(plannerDateKey))} only</span></span>
         </div>`)
    : `<div class="plan-date-status is-default">
         <span class="plan-date-status-copy"><span><strong>Default schedule</strong> · applies to all meeting days without a custom plan</span></span>
       </div>`;

  const presDates = presentationDatesFor(cls);
  const effectiveCopyScope = mode === 'presentations'
    ? (plannerCopyScope === 'schedule' && presDates.length < 2 ? 'day' : plannerCopyScope)
    : 'day';

  // Collapsible multi-section Copy drawer (Regular & Presentation Day)
  let copyPanelHTML = '';
  if (plannerSubpanel === 'copy' && otherClasses.length) {
    const presScopeHTML = mode === 'presentations' ? `
      <div class="copy-scope-row">
        <div class="copy-scope-tabs" role="tablist" aria-label="What to copy">
          <button class="qf-tab ${effectiveCopyScope === 'day' ? 'active' : ''}" data-paction="set-copy-scope" data-scope="day">${isDated ? esc(fmtShortISODate(plannerDateKey)) : 'Default'} plan</button>
          ${presDates.length >= 2 ? `<button class="qf-tab ${effectiveCopyScope === 'schedule' ? 'active' : ''}" data-paction="set-copy-scope" data-scope="schedule">All ${presDates.length} dates</button>` : ''}
          <button class="qf-tab ${effectiveCopyScope === 'rules' ? 'active' : ''}" data-paction="set-copy-scope" data-scope="rules">Format only</button>
        </div>
        <span class="unit">${effectiveCopyScope === 'rules'
          ? 'Copies Talk/Q&amp;A &amp; signals — keeps each class’s announcements &amp; groups'
          : effectiveCopyScope === 'schedule'
            ? `Copies shared format + all ${presDates.length} presentation dates`
            : `Copies ${isDated ? esc(fmtShortISODate(plannerDateKey)) : 'Default'} presentation plan (format, announcements &amp; groups)`}</span>
      </div>` : '';

    copyPanelHTML = `
      <div class="planner-subpanel">
        ${presScopeHTML}
        <div class="apply-strip">
          <div class="apply-targets">
            <span class="suggest-label" style="margin-right:0.2rem">Copy to:</span>
            ${otherClasses.map((oc) => `
              <label class="apply-pill">
                <input type="checkbox" data-apply-id="${oc.id}" ${selectedApplyTargets.has(oc.id) ? 'checked' : ''}>
                <span>${esc(oc.name)}</span>
              </label>`).join('')}
          </div>
          <button class="btn xs accent-outline" data-paction="apply-selected">Apply to selected</button>
        </div>
      </div>`;
  }

  const copyBtnHTML = otherClasses.length ? `
    <button class="btn xs ghost planner-toggle-btn ${plannerSubpanel === 'copy' ? 'is-open' : ''}" data-paction="toggle-panel" data-panel="copy">
      ${ICO.copy}<span>Copy to${selectedApplyTargets.size ? ` (${selectedApplyTargets.size})` : ''}</span>
    </button>` : '';

  let modeBody = '';
  if (mode === 'regular') {
    enforceLastFill(plan.activities);
    const resolvedDurs = regularPlannedDurationsMs(cls, plan);
    const lastIdx = plan.activities.length - 1;
    const fixedSum = plan.activities.reduce((s, a, i) => s + (i === lastIdx ? 0 : (a.min || 0)), 0);
    const restMin = lastIdx >= 0 ? Math.round((resolvedDurs[lastIdx] || 0) / 60000) : 0;
    const isOver = fixedSum > classDur || (plan.activities.length > 1 && restMin <= 0);
    const budgetText = fixedSum > classDur
      ? `<strong>${fixedSum}m</strong> / ${classDur}m · ${fixedSum - classDur}m over`
      : (plan.activities.length <= 1
        ? `<strong>${classDur}m</strong>`
        : `${fixedSum}m + ${restMin}m Rest = <strong>${classDur}m</strong>`);

    const { recentPlans, frequentActivities } = computeHistorySuggestions(cls);
    const inlineSuggests = frequentActivities.slice(0, 6);
    let clockCursor = startDateFromHHMM(cls.start).getTime();
    const rowClocks = resolvedDurs.map((durMs) => {
      const s = clockCursor;
      clockCursor += Math.max(0, durMs || 0);
      return { s, e: clockCursor };
    });

    let quickFillHTML = '';
    if (plannerSubpanel === 'quickfill') {
      const templates = config.activitySets || [];
      let tab = plannerQuickFillTab;
      if (tab === 'recent' && !recentPlans.length) tab = 'frequent';
      if (tab === 'templates' && !templates.length) tab = 'frequent';

      let tabBody = '';
      if (tab === 'recent' && recentPlans.length) {
        tabBody = `<div class="pill-strip">${recentPlans.map((rp, idx) => `
          <button class="suggest-pill" data-paction="load-recent" data-idx="${idx}" title="From ${esc(rp.fromClass)}">${esc(rp.label)}</button>`).join('')}</div>`;
      } else if (tab === 'templates' && templates.length) {
        tabBody = `<div class="pill-strip">${templates.map((t) => `
          <button class="suggest-pill" data-paction="load-template" data-tid="${t.id}">${esc(t.name)}</button>`).join('')}</div>`;
      } else {
        tabBody = `<div class="pill-strip">${frequentActivities.map((fa) => `
          <button class="suggest-pill dashed" data-paction="quick-add" data-name="${esc(fa.name)}" data-min="${fa.min}" data-fill="${fa.fill ? '1' : '0'}">
            + ${esc(fa.name)} (${fa.fill ? 'Rest' : fa.min + 'm'})
          </button>`).join('')}</div>`;
      }

      quickFillHTML = `
        <div class="planner-subpanel">
          <div class="quick-syntax-row">
            <input id="quick-syntax-input" class="in" type="text" placeholder='Quick type: "logi 5, kahoot 10, ICA" (last item fills remaining)'>
            <button class="btn xs accent-outline" data-paction="parse-syntax">Build ↵</button>
          </div>
          <div class="qf-tabs" role="tablist">
            ${recentPlans.length ? `<button class="qf-tab ${tab === 'recent' ? 'active' : ''}" data-paction="set-qf-tab" data-qftab="recent">Recent (${recentPlans.length})</button>` : ''}
            <button class="qf-tab ${tab === 'frequent' ? 'active' : ''}" data-paction="set-qf-tab" data-qftab="frequent">Frequent</button>
            ${templates.length ? `<button class="qf-tab ${tab === 'templates' ? 'active' : ''}" data-paction="set-qf-tab" data-qftab="templates">Templates (${templates.length})</button>` : ''}
          </div>
          ${tabBody}
        </div>`;
    }

    const saveTplHTML = plannerSubpanel === 'save-tpl' ? `
      <div class="planner-subpanel">
        <div class="save-tpl-row">
          <span class="suggest-label">Save as template</span>
          <input id="save-tpl-name" class="in" type="text" value="${esc(cls.name)} plan" placeholder="Template name">
          <button type="button" class="btn xs accent-outline" data-paction="confirm-save-template">Save</button>
          <button type="button" class="btn xs ghost" data-paction="toggle-panel" data-panel="save-tpl">Cancel</button>
        </div>
      </div>` : '';

    const inlineSuggestHTML = inlineSuggests.length ? `
      <div class="plan-row-suggest" aria-label="Frequent activities">
        <span class="plan-row-suggest-lbl">Quick pick</span>
        ${inlineSuggests.map((fa) => `
          <button type="button" class="plan-suggest-chip" data-paction="fill-row-suggest" data-name="${esc(fa.name)}" data-min="${fa.min}" data-fill="${fa.fill ? '1' : '0'}">
            <span>${esc(fa.name)}</span>
            <span class="unit">${fa.fill ? 'Rest' : `${fa.min}m`}</span>
          </button>`).join('')}
      </div>` : '';

    const renderInsertGap = (idx) => {
      const total = plan.activities.length;
      const title = idx === 0
        ? 'Insert activity at top'
        : (idx === total ? 'Add activity at end' : 'Insert activity here');
      const pill = idx === 0 ? 'Insert at top' : (idx === total ? 'Add at end' : 'Insert');
      return `
        <div class="plan-insert-gap" data-gap="${idx}">
          <button type="button" class="plan-insert-btn" data-paction="insert-act" data-insert-at="${idx}" title="${title}" aria-label="${title}">
            <span class="plan-insert-line"></span>
            <span class="plan-insert-pill">${ICO.plus}<span>${pill}</span></span>
            <span class="plan-insert-line"></span>
          </button>
        </div>`;
    };

    const fitBtnHTML = isOver
      ? `<button type="button" class="btn xs accent-outline" data-paction="fit-plan" title="Scale fixed durations proportionally to fit ${classDur}m">Fit to ${classDur}m</button>`
      : '';

    modeBody = `
      <div class="plan-rows plan-rows-editable">
        ${renderInsertGap(0)}
        ${plan.activities.map((a, i) => `
          <div class="plan-row${!(a.name || '').trim() ? ' is-empty' : ''}" data-act="${a.id}">
            <button type="button" class="plan-drag-handle" title="Drag to reorder (or Alt+↑/↓)" aria-label="Drag to reorder">${ICO.grip}</button>
            <span class="plan-tone-dot" data-tone="${i % 4}" aria-hidden="true"></span>
            <input class="in plan-name" data-pfield="act-name" value="${esc(a.name)}" placeholder="Activity name" title="Enter inserts below · Alt+↑/↓ reorders">
            <span class="plan-clock" title="Planned clock window">${fmtHM(rowClocks[i].s)}–${fmtHM(rowClocks[i].e)}</span>
            ${i === lastIdx
              ? `<span class="rest-badge${restMin <= 0 ? ' is-zero' : ''}" title="The last activity automatically fills the remaining class time">Rest · ${restMin}m</span>`
              : `<span class="plan-min-stepper">
                   <button type="button" class="plan-step-btn" data-paction="step-act-min" data-delta="-1" title="Decrease 1m (Shift: −5m)" aria-label="Decrease minutes">−</button>
                   <input class="in plan-min" data-pfield="act-min" type="number" min="1" value="${a.min}" title="Enter inserts below · Alt+↑/↓ reorders">
                   <span class="unit">m</span>
                   <button type="button" class="plan-step-btn" data-paction="step-act-min" data-delta="1" title="Increase 1m (Shift: +5m)" aria-label="Increase minutes">+</button>
                 </span>`
            }
            <div class="row-btn-group">
              <button class="icon-btn" data-paction="dup-act" title="Duplicate activity">${ICO.copy}</button>
              <button class="icon-btn del" data-paction="del-act" ${plan.activities.length <= 1 ? 'disabled' : ''} title="Remove">${ICO.x}</button>
            </div>
            ${inlineSuggestHTML}
          </div>
          ${renderInsertGap(i + 1)}`).join('')}
      </div>

      <div class="planner-bar">
        <div class="planner-bar-actions">
          <button class="btn xs ghost planner-toggle-btn ${plannerSubpanel === 'quickfill' ? 'is-open' : ''}" data-paction="toggle-panel" data-panel="quickfill">
            ${ICO.bolt}<span>Quick Fill</span>
          </button>
          ${copyBtnHTML}
          <button class="btn xs ghost planner-toggle-btn ${plannerSubpanel === 'save-tpl' ? 'is-open' : ''}" data-paction="toggle-panel" data-panel="save-tpl">Save template</button>
        </div>
        <div class="planner-budget-group">
          <span class="planner-budget ${isOver ? 'over' : ''}" title="Drag the white cutout dividers on the bar above to resize">${budgetText}</span>
          ${fitBtnHTML}
        </div>
      </div>

      ${quickFillHTML}
      ${copyPanelHTML}
      ${saveTplHTML}`;
  } else {
    const p = plan.presentations;
    const cap = p.talkMin + p.qaMin;
    const plannedTotal = (p.announceMin || 0) + p.groups.length * cap;
    const diff = classDur - plannedTotal;
    const qaWarnLbl = p.qaWarnSec === 0 ? 'Off' : (p.qaWarnSec >= 60 ? `${Math.round(p.qaWarnSec / 60)}m` : `${p.qaWarnSec}s`);
    const linkedPresDates = presDates.filter((dk) => !cls.datedPlans[dk]?.presentations?.customTiming);
    const totalPresGroups = presDates.reduce((s, dk) => s + (cls.datedPlans[dk]?.presentations?.groups?.length || 0), 0);
    const otherPresDates = isDated ? presDates.filter((dk) => dk !== plannerDateKey) : [];
    const overDates = presDates
      .map((dk) => {
        const dpP = cls.datedPlans[dk].presentations;
        return { dk, overMin: presOverMin(dpP, classDur), linked: !dpP.customTiming };
      })
      .filter((o) => o.overMin > 0);
    const otherLinkedOverDates = (!p.customTiming)
      ? overDates.filter((o) => o.linked && o.dk !== plannerDateKey)
      : [];
    const anyLinkedOverDates = overDates.filter((o) => o.linked);

    let formatAlertHTML = '';
    if (otherLinkedOverDates.length === 1) {
      const o = otherLinkedOverDates[0];
      formatAlertHTML = `
        <button class="pres-over-pill" data-paction="set-plan-date" data-date="${o.dk}" title="Click to preview ${esc(fmtShortISODate(o.dk))} (${o.overMin}m over ${classDur}m)">
          ${ICO.alert}<span>${esc(fmtShortISODate(o.dk))} (+${o.overMin}m)</span>
        </button>
        <button class="btn xs accent-outline" data-paction="autofit-pres-all" title="Adjust Talk so every linked presentation day fits within ${classDur}m">Auto-fit all</button>`;
    } else if (otherLinkedOverDates.length >= 2) {
      const worst = otherLinkedOverDates.reduce((m, o) => Math.max(m, o.overMin), 0);
      formatAlertHTML = `
        <button class="pres-over-pill" data-paction="toggle-panel" data-panel="dates" title="Open Dates schedule to inspect overflowing presentation days (up to +${worst}m over)">
          ${ICO.alert}<span>${otherLinkedOverDates.length} dates over</span>
        </button>
        <button class="btn xs accent-outline" data-paction="autofit-pres-all" title="Adjust Talk so every linked presentation day fits within ${classDur}m">Auto-fit all</button>`;
    }

    let syncBadgeHTML = '';
    if (isDated && p.customTiming) {
      syncBadgeHTML = `<button class="pres-sync-pill is-custom" data-paction="toggle-panel" data-panel="options" title="This date uses custom Talk/Q&amp;A timing — open Options to re-link">Custom timing</button>`;
    } else if (linkedPresDates.length >= 2) {
      syncBadgeHTML = `<button class="pres-sync-pill" data-paction="toggle-panel" data-panel="dates" title="Talk, Q&amp;A &amp; signals stay synced across ${linkedPresDates.length} linked presentation days (Announcements &amp; Groups stay per-day)">${ICO.link}<span>Shared · ${linkedPresDates.length} days</span></button>`;
    } else {
      syncBadgeHTML = `<button class="pres-sync-pill" data-paction="toggle-panel" data-panel="dates" title="Talk, Q&amp;A &amp; signals automatically carry over to any additional presentation dates">${ICO.link}<span>Shared format</span></button>`;
    }

    let activePanelHTML = '';
    if (plannerSubpanel === 'dates') {
      const candidateDates = upcomingPresCandidateDates(cls, 5);
      activePanelHTML = `
        <div class="planner-subpanel pres-sched-panel">
          <div class="pres-sched-head">
            <div class="pres-sched-head-left">
              <span class="suggest-label">Presentation schedule</span>
              ${presDates.length
                ? `<span class="unit">${presDates.length} ${presDates.length === 1 ? 'day' : 'days'} · ${totalPresGroups} ${totalPresGroups === 1 ? 'group' : 'groups'} total</span>`
                : `<span class="unit">Pick dates, Announcements &amp; group counts — Talk &amp; Q&amp;A stay shared</span>`}
            </div>
            <div style="display:flex;gap:0.4rem;align-items:center;flex-wrap:wrap">
              ${anyLinkedOverDates.length ? `<button class="btn xs accent-outline" data-paction="autofit-pres-all" title="Adjust Talk so every linked presentation day fits within ${classDur}m">Auto-fit all</button>` : ''}
              <label class="btn xs ghost sched-add-date" title="Add another presentation date from calendar">
                ${ICO.plus}<span>Add date</span>
                <input type="date" class="date-picker-input" data-pfield="sched-add-pres-date" value="" aria-label="Add presentation date">
              </label>
            </div>
          </div>
          <div class="pres-sched-list">
            ${candidateDates.map((dk) => {
              const dp = cls.datedPlans && cls.datedPlans[dk];
              const isPresDay = Boolean(dp && dp.mode === 'presentations');
              const isCur = dk === plannerDateKey;
              if (isPresDay) {
                const dpP = dp.presentations;
                const gCount = dpP.groups.length;
                const dTotal = (dpP.announceMin || 0) + gCount * (dpP.talkMin + dpP.qaMin);
                const dDiff = classDur - dTotal;
                return `
                  <div class="pres-sched-row is-pres ${isCur ? 'is-current' : ''}">
                    <label class="pres-sched-check" title="Include this date in presentations">
                      <input type="checkbox" checked data-paction="sched-toggle-pres" data-date="${dk}">
                    </label>
                    <button class="pres-sched-date" data-paction="set-plan-date" data-date="${dk}" title="Preview ${esc(fmtShortISODate(dk))} on the progress bar">
                      <span>${esc(fmtShortISODate(dk))}</span>
                      ${dpP.customTiming ? '<span class="pres-mini-tag custom">Custom</span>' : ''}
                      ${isCur ? '<span class="pres-mini-tag viewing">Viewing</span>' : ''}
                    </button>
                    <label class="pres-sched-ann" title="Announcements minutes for ${esc(fmtShortISODate(dk))} (per-day)">
                      <span>Ann</span>
                      <input class="in" type="number" min="0" max="30" data-pfield="sched-ann" data-date="${dk}" value="${dpP.announceMin}" aria-label="Announcements minutes on ${esc(fmtShortISODate(dk))}">
                      <span class="unit">m</span>
                    </label>
                    <div class="pres-stepper" role="group" aria-label="Groups on ${esc(fmtShortISODate(dk))}">
                      <button class="icon-btn" data-paction="sched-dec" data-date="${dk}" ${gCount <= 1 ? 'disabled' : ''} title="Remove 1 group">${ICO.minus}</button>
                      <span class="pres-step-val">${gCount} ${gCount === 1 ? 'grp' : 'grps'}</span>
                      <button class="icon-btn" data-paction="sched-inc" data-date="${dk}" ${gCount >= 15 ? 'disabled' : ''} title="Add 1 group">${ICO.plus}</button>
                    </div>
                    <span class="pres-sched-fit ${dDiff < 0 ? 'over' : ''}">${dTotal}/${classDur}m · ${dDiff >= 0 ? `${dDiff}m buf` : `${Math.abs(dDiff)}m over`}</span>
                  </div>`;
              }
              return `
                <div class="pres-sched-row is-idle ${isCur ? 'is-current' : ''}">
                  <button class="pres-sched-date" data-paction="set-plan-date" data-date="${dk}">
                    <span>${esc(fmtShortISODate(dk))}</span>
                    <span class="unit">${dp ? 'Regular (custom)' : 'Regular'}</span>
                  </button>
                  <button class="btn xs ghost" data-paction="sched-toggle-pres" data-date="${dk}">${ICO.plus}<span>Add presentations</span></button>
                </div>`;
            }).join('')}
          </div>
        </div>`;
    } else if (plannerSubpanel === 'options') {
      activePanelHTML = `
        <div class="planner-subpanel">
          <div class="pres-grid">
            <div class="field-stack">
              <label>Talk signal (min before end)</label>
              <input class="in" type="number" min="0" max="20" data-pfield="p-talk-warn" value="${p.talkWarnMin}">
            </div>
            <div class="field-stack">
              <label>Q&amp;A signal (before end)</label>
              <select class="in" data-pfield="p-qa-warn">
                <option value="0" ${p.qaWarnSec === 0 ? 'selected' : ''}>Off</option>
                <option value="30" ${p.qaWarnSec === 30 ? 'selected' : ''}>30 sec</option>
                <option value="60" ${p.qaWarnSec === 60 ? 'selected' : ''}>1 min</option>
                <option value="120" ${p.qaWarnSec === 120 ? 'selected' : ''}>2 min</option>
              </select>
            </div>
          </div>
          <div class="planner-checks">
            <label class="check"><input type="checkbox" data-pfield="p-handoff" ${p.handoffPause !== false ? 'checked' : ''}> Pause between groups (handoff)</label>
            <label class="check"><input type="checkbox" data-pfield="p-roll" ${p.rollUnusedToQa ? 'checked' : ''}> Roll unused talk time into Q&amp;A</label>
            <label class="check"><input type="checkbox" data-pfield="p-buffer" ${p.showBuffer !== false ? 'checked' : ''}> Show buffer on progress bar</label>
            ${isDated ? `<label class="check"><input type="checkbox" data-pfield="p-custom-timing" ${p.customTiming ? 'checked' : ''}> Custom Talk/Q&amp;A timing only for ${esc(fmtShortISODate(plannerDateKey))} (unlink from shared format)</label>` : ''}
          </div>
        </div>`;
    } else if (plannerSubpanel === 'paste') {
      activePanelHTML = `
        <div class="paste-box">
          <textarea id="paste-groups-input" class="in" placeholder="Paste one team or student per line (optional: Team Alpha — Smart Grid)"></textarea>
          <div class="paste-box-foot">
            ${presDates.length >= 2
              ? `<span class="unit">Scheduled: ${presDates.map((dk) => `${esc(fmtShortISODate(dk))} (${cls.datedPlans[dk].presentations.groups.length})`).join(' · ')}</span>`
              : '<span class="unit">Format: Name or Name — Project title</span>'}
            <div style="display:flex;gap:0.45rem;flex-wrap:wrap;justify-content:flex-end">
              <button class="btn xs ghost" data-paction="toggle-panel" data-panel="paste">Cancel</button>
              <button class="btn xs ${presDates.length >= 2 ? 'ghost' : 'accent-outline'}" data-paction="apply-paste">${presDates.length >= 2 ? `Apply to ${isDated ? esc(fmtShortISODate(plannerDateKey)) : 'Default'}` : 'Apply list'}</button>
              ${presDates.length >= 2 ? `<button class="btn xs accent-outline" data-paction="apply-paste-split">Split across ${presDates.length} dates</button>` : ''}
            </div>
          </div>
        </div>`;
    } else if (plannerSubpanel === 'groups') {
      activePanelHTML = `
        <div class="planner-subpanel">
          <div class="pres-sched-head">
            <div class="pres-sched-head-left">
              <span class="suggest-label">Groups · ${isDated ? esc(fmtShortISODate(plannerDateKey)) : 'Default'}</span>
              <span class="unit">${p.groups.length} ${p.groups.length === 1 ? 'group' : 'groups'}</span>
            </div>
            <div style="display:flex;gap:0.35rem;align-items:center">
              <button class="btn xs ghost planner-toggle-btn" data-paction="shuffle-groups" title="Randomize group order">${ICO.shuffle}<span>Shuffle</span></button>
              <button class="btn xs ghost" data-paction="add-grp" ${p.groups.length >= 15 ? 'disabled' : ''}>${ICO.plus}<span>Group</span></button>
            </div>
          </div>
          <div class="plan-rows plan-drag-list" data-drag-kind="groups">
            ${p.groups.map((g, idx) => {
              const hasNotes = Boolean((g.notes || '').trim());
              const notesOpen = hasNotes || expandedGroupNotes.has(g.id);
              return `
              <div class="group-edit-card plan-drag-item" data-grp="${g.id}">
                <div class="group-edit-head">
                  <button type="button" class="plan-drag-handle" title="Drag to reorder group (or Alt+↑/↓)" aria-label="Drag to reorder group">${ICO.grip}</button>
                  <span class="plan-tone-dot" data-tone="${(idx + (p.announceMin > 0 ? 1 : 0)) % 4}"></span>
                  <input class="in" data-pfield="grp-name" value="${esc(g.name)}" placeholder="Group ${idx + 1}" title="Alt+↑/↓ reorders">
                  <input class="in" data-pfield="grp-title" value="${esc(g.title)}" placeholder="Project title (optional)" title="Alt+↑/↓ reorders">
                  <button class="btn xs ghost planner-toggle-btn ${notesOpen ? 'is-open' : ''}" data-paction="toggle-grp-notes" title="Add or hide intro notes">
                    ${ICO.note}<span>${hasNotes ? 'Notes' : '+ Notes'}</span>
                  </button>
                  ${otherPresDates.length ? `
                    <select class="in grp-move-select" data-pfield="grp-move" aria-label="Move group to another presentation date" title="Move group (with title &amp; notes) to another presentation date">
                      <option value="" selected>Move →</option>
                      ${otherPresDates.map((dk) => `<option value="${dk}">${esc(fmtShortISODate(dk))} (${cls.datedPlans[dk].presentations.groups.length})</option>`).join('')}
                    </select>` : ''}
                  <div class="row-btn-group">
                    <button class="icon-btn del" data-paction="del-grp" ${p.groups.length <= 1 ? 'disabled' : ''} title="Remove group">${ICO.x}</button>
                  </div>
                </div>
                ${notesOpen ? `<textarea class="in group-notes-in" data-pfield="grp-notes" placeholder="Optional intro bullets for this group">${esc(g.notes)}</textarea>` : ''}
              </div>`;
            }).join('')}
          </div>
        </div>`;
    } else if (plannerSubpanel === 'copy') {
      activePanelHTML = copyPanelHTML;
    }

    modeBody = `
      <div class="pres-zones">
        <div class="pres-zone zone-day ${diff < 0 ? 'is-over' : ''}">
          <div class="pres-zone-head">
            <span class="pres-zone-kicker">${isDated ? esc(fmtShortISODate(plannerDateKey)) : 'Default'} · This day</span>
            <div class="pres-zone-meta">
              <span class="pres-fit-pill ${diff < 0 ? 'over' : ''}" title="${p.announceMin > 0 ? `${p.announceMin}m Ann + ` : ''}${p.groups.length} × (${p.talkMin}+${p.qaMin}m)">
                <strong>${plannedTotal}</strong>/${classDur}m · ${diff >= 0 ? `${diff}m buf` : `${Math.abs(diff)}m over`}
              </span>
              ${diff < 0 ? '<button class="btn xs accent-outline" data-paction="autofit-pres">Auto-fit Talk</button>' : ''}
            </div>
          </div>
          <div class="pres-zone-controls">
            <div class="pres-ctrl">
              <span class="pres-ctrl-lbl">Groups</span>
              <div class="num-stepper">
                <button class="icon-btn" data-paction="step-pres" data-target="groups" data-delta="-1" ${p.groups.length <= 1 ? 'disabled' : ''} title="Remove 1 group">${ICO.minus}</button>
                <input class="in" type="number" min="1" max="15" data-pfield="p-count" value="${p.groups.length}" aria-label="Number of groups">
                <button class="icon-btn" data-paction="step-pres" data-target="groups" data-delta="1" ${p.groups.length >= 15 ? 'disabled' : ''} title="Add 1 group">${ICO.plus}</button>
              </div>
            </div>
            <div class="pres-ctrl">
              <span class="pres-ctrl-lbl">Ann</span>
              <div class="num-stepper">
                <button class="icon-btn" data-paction="step-pres" data-target="ann" data-delta="-1" ${p.announceMin <= 0 ? 'disabled' : ''} title="Subtract 1 min (Shift: −5m)">${ICO.minus}</button>
                <input class="in" type="number" min="0" max="30" data-pfield="p-ann" value="${p.announceMin}" aria-label="Announcements minutes">
                <button class="icon-btn" data-paction="step-pres" data-target="ann" data-delta="1" ${p.announceMin >= 30 ? 'disabled' : ''} title="Add 1 min (Shift: +5m)">${ICO.plus}</button>
              </div>
              <span class="unit">m</span>
            </div>
          </div>
        </div>

        <div class="pres-zone zone-format ${otherLinkedOverDates.length ? 'is-over' : ''}">
          <div class="pres-zone-head">
            <span class="pres-zone-kicker">Format · Talk &amp; Q&amp;A</span>
            <div class="pres-zone-meta">
              ${formatAlertHTML}
              ${syncBadgeHTML}
            </div>
          </div>
          <div class="pres-zone-controls">
            <div class="pres-ctrl">
              <span class="pres-ctrl-lbl">Talk</span>
              <div class="num-stepper">
                <button class="icon-btn" data-paction="step-pres" data-target="talk" data-delta="-1" ${p.talkMin <= 1 ? 'disabled' : ''} title="Subtract 1 min (Shift: −5m)">${ICO.minus}</button>
                <input class="in" type="number" min="1" max="60" data-pfield="p-talk" value="${p.talkMin}" aria-label="Talk max minutes">
                <button class="icon-btn" data-paction="step-pres" data-target="talk" data-delta="1" ${p.talkMin >= 60 ? 'disabled' : ''} title="Add 1 min (Shift: +5m)">${ICO.plus}</button>
              </div>
              <span class="unit">m</span>
            </div>
            <div class="pres-ctrl">
              <span class="pres-ctrl-lbl">Q&amp;A</span>
              <div class="num-stepper">
                <button class="icon-btn" data-paction="step-pres" data-target="qa" data-delta="-1" ${p.qaMin <= 0 ? 'disabled' : ''} title="Subtract 1 min (Shift: −5m)">${ICO.minus}</button>
                <input class="in" type="number" min="0" max="30" data-pfield="p-qa" value="${p.qaMin}" aria-label="Q&amp;A max minutes">
                <button class="icon-btn" data-paction="step-pres" data-target="qa" data-delta="1" ${p.qaMin >= 30 ? 'disabled' : ''} title="Add 1 min (Shift: +5m)">${ICO.plus}</button>
              </div>
              <span class="unit">m</span>
            </div>
          </div>
        </div>
      </div>

      <div class="planner-bar">
        <div class="planner-bar-actions">
          <button class="btn xs planner-toggle-btn ${plannerSubpanel === 'dates' ? 'is-open' : ''} ${overDates.length ? 'has-over' : ''}" data-paction="toggle-panel" data-panel="dates">
            ${ICO.calendar}<span>Dates${presDates.length ? ` (${presDates.length})` : ''}</span>${overDates.length ? `<span class="dates-over-tag">${overDates.length} over</span>` : ''}
          </button>
          <button class="btn xs planner-toggle-btn ${plannerSubpanel === 'groups' ? 'is-open' : ''}" data-paction="toggle-panel" data-panel="groups">
            <span>Groups (${p.groups.length})</span>
          </button>
          <button class="btn xs ghost planner-toggle-btn ${plannerSubpanel === 'paste' ? 'is-open' : ''}" data-paction="toggle-panel" data-panel="paste">Paste names</button>
          <button class="btn xs ghost planner-toggle-btn ${plannerSubpanel === 'options' ? 'is-open' : ''}" data-paction="toggle-panel" data-panel="options">
            ${ICO.sliders}<span>Options · ${p.talkWarnMin}m / ${qaWarnLbl}</span>
          </button>
          ${copyBtnHTML}
        </div>
      </div>

      ${activePanelHTML}`;
  }

  return `
    <div class="planner" id="planner-drawer">
      <div class="planner-head">
        <div class="planner-head-left">
          <div class="planner-tabs" role="tablist">
            <button class="planner-tab ${mode === 'regular' ? 'active' : ''}" data-paction="set-mode" data-mode="regular">Regular</button>
            <button class="planner-tab ${mode === 'presentations' ? 'active' : ''}" data-paction="set-mode" data-mode="presentations">Presentations</button>
          </div>
          ${datePillsHTML}
        </div>
        <div class="planner-head-right">
          <button class="btn xs ghost planner-toggle-btn" data-paction="enter-preview" title="Full-screen preview &amp; safe dry run for ${isDated ? esc(fmtShortISODate(plannerDateKey)) : 'Default'} (F)">${ICO.fsEnter}<span>Preview</span></button>
          <button id="btn-close-planner" class="btn xs accent-outline">Done</button>
        </div>
      </div>
      ${dateStatusHTML}

      ${modeBody}
    </div>`;
}

/* ================= Rendering: Main Stage ================= */

function renderIntroOrHandoffHTML(session, rt, slot) {
  const isConf = session.kind === 'conference';
  const notesLines = (slot.notes || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const cuesText = isConf ? session.data.voiceCues : 'welcome, floor is yours, take it away';
  const introTimedSec = isConf ? session.data.introTimedSec : 60;
  const slots = sessionSlots(session);
  const hasMultiple = slots.length > 1;
  const now = Date.now();

  // Active grace countdown (Walk-away Delay or Voice Cue triggered!)
  if (rt.graceEndAt && rt.graceEndAt > now) {
    const secs = Math.max(1, Math.ceil((rt.graceEndAt - now) / 1000));
    return `
      <div class="grace-stage">
        <div class="grace-reason">${esc(rt.graceReason || 'Starting soon')} · Hiding intro notes</div>
        <div class="grace-title">Starting ${esc(slot.name)}’s ${slot.talkMin}:00 talk in</div>
        <div class="big" id="grace-countdown">${secs}</div>
        <div class="grace-actions">
          <button id="btn-cancel-grace" class="btn danger">${ICO.x}<span>Cancel</span></button>
          <button id="btn-start-talk-now" class="btn primary"><span>Start Now</span>${ICO.playSm}</button>
        </div>
      </div>`;
  }

  // Optional scheduled start note on Conference Intro screen
  let schedHTML = '';
  if (isConf && sessionHasSchedule(session) && rt.index === 0) {
    const target = nextScheduledStart(session, now);
    if (target > now) {
      schedHTML = `<span class="phase-pill">Auto-starts at ${fmt12(session.data.start)} · in <span id="intro-sched-rem">${fmtDur(target - now)}</span></span>`;
    }
  }

  return `
    <div class="intro-stage">
      <div class="intro-card">
        <div class="intro-top">
          <div style="min-width:0;flex:1">
            <div class="intro-kicker">${isConf ? 'Advisor Intro Stage' : 'Between-Group Handoff'} ${schedHTML}</div>
            <div class="intro-speaker">${esc(slot.name)}</div>
            ${slot.title ? `<div class="intro-title">${esc(slot.title)}</div>` : ''}
            <div class="intro-meta">
              ${slot.talkMin} min Talk max (signal @ ${slot.talkWarnMin}m) · ${slot.qaMin} min Q&amp;A max · ${slot.rollUnusedToQa ? 'Unused talk rolls into Q&A' : `Total cap ${slot.talkMin + slot.qaMin}m`}
            </div>
          </div>
          <div style="display:flex;gap:0.5rem;align-items:center">
            <button id="btn-edit-intro" class="btn xs ghost">${inlineIntroEdit ? 'Done editing' : `${ICO.edit}<span>Notes</span>`}</button>
          </div>
        </div>

        ${inlineIntroEdit ? `
          <div style="margin-top:0.85rem;display:flex;flex-direction:column;gap:0.5rem">
            <input id="inline-spk-name" class="in" value="${esc(slot.name)}" placeholder="Speaker / Group name">
            <input id="inline-spk-title" class="in" value="${esc(slot.title)}" placeholder="Presentation / thesis title">
            <textarea id="inline-spk-notes" class="in group-notes-in" placeholder="Advisor intro notes (one bullet per line — disappears when talk starts)">${esc(slot.notes)}</textarea>
          </div>` : (notesLines.length ? `
          <div class="intro-notes">
            <ul>${notesLines.map((line) => `<li>${esc(line.replace(/^[•\-*]\s*/, ''))}</li>`).join('')}</ul>
          </div>` : `
          <p class="muted" style="margin:0.75rem 0 0">Tap <strong>Notes</strong> if you want to read your speaker introduction right from this screen.</p>`)}

        ${rt.introStartedAt ? `
          <div class="intro-progress-wrap">
            <span class="unit">Intro auto-rolling into talk</span>
            <div class="intro-progress-track"><div class="intro-progress-fill" id="intro-prog-fill" style="width:0%"></div></div>
            <span class="unit tabular" id="intro-prog-rem">—</span>
            <button id="btn-stop-timed-intro" class="btn xs ghost">Stop</button>
          </div>` : ''}
      </div>

      <div class="autostart-dock">
        <div class="autostart-row">
          <span class="autostart-label">Hands-free auto-start (while introducing)</span>
          <div class="autostart-btns">
            <button class="btn small" data-delay="5">${ICO.clock}<span>5s delay</span></button>
            <button class="btn small" data-delay="10">${ICO.clock}<span>10s delay</span></button>
            <button class="btn small" data-delay="15">${ICO.clock}<span>15s delay</span></button>
            <button id="btn-timed-intro" class="btn small">${ICO.clock}<span>Timed intro (${fmtDur(introTimedSec * 1000)})</span></button>
            <button id="btn-voice-toggle" class="btn small ${voiceActive ? 'accent-outline' : ''}" ${SpeechRec ? '' : 'disabled title="Voice cue requires Chrome or Edge"'}>
              ${ICO.mic}<span>${voiceActive ? 'Listening… (Stop)' : 'Voice cue'}</span>
            </button>
          </div>
        </div>
        <div class="autostart-row">
          <label class="check" style="margin:0;font-size:0.84rem">
            <input type="checkbox" id="chk-inline-roll" ${slot.rollUnusedToQa ? 'checked' : ''}>
            <span>Roll unused talk time into Q&amp;A</span>
          </label>
          <span class="unit">${slot.rollUnusedToQa ? `Unused talk expands Q&A up to ${slot.talkMin + slot.qaMin}m total` : `Q&A capped at ${slot.qaMin}m max (overrun still shrinks Q&A)`}</span>
        </div>
        ${voiceActive ? `
          <div class="voice-status">
            <span class="voice-dot"></span>
            <span>Listening for: <strong>${esc(cuesText)}</strong></span>
            <span class="voice-heard" id="voice-heard">${voiceLastHeard ? `"${esc(voiceLastHeard.slice(-48))}"` : ''}</span>
          </div>` : (voiceError ? `<div class="sync-status error" style="margin:0">${esc(voiceError)}</div>` : '')}
      </div>

      ${segBarHTML(session, rt)}

      <div class="act-foot">
        <div class="adjust">
          ${rt.index > 0 ? `<button id="btn-back" class="btn ghost">${ICO.back}<span>Back</span></button>` : ''}
          ${hasMultiple ? `<button id="btn-skip-slot" class="btn ghost" title="Skip absent group or presenter"><span>Skip</span>${ICO.skipFwd}</button>` : ''}
        </div>
        <div class="foot-btns">
          <button id="btn-start-talk-now" class="btn primary">${ICO.playSm}<span>Start ${esc(slot.name)} (${slot.talkMin}m)</span></button>
        </div>
      </div>
    </div>`;
}

function renderStage() {
  if (IS_DISPLAY) return;
  const stage = $('#stage');
  const session = currentSession();

  if (!session) {
    stage.innerHTML = `
      <section class="card onboarding">
        <h2>Welcome to Class Timer</h2>
        <p>Add your classes or launch a Senior Conference to get started.</p>
        <button id="btn-open-setup" class="btn primary">Open Setup</button>
      </section>`;
    $('#btn-open-setup').addEventListener('click', openSettings);
    return;
  }

  const rt = rtFor(session.id);
  const slots = sessionSlots(session);
  const isConf = session.kind === 'conference';

  // Ensure voice listening stops if we are not on a Ready screen
  if (!(rt.index >= 0 && !rt.done && rt.phase === 'ready') && voiceActive) {
    stopVoiceListening();
  }

  // If conference has never been started yet and has speakers, land straight on
  // Speaker 1's Advisor Intro Stage so you can immediately read notes or auto-start!
  if (isConf && rt.index === -1 && !rt.done && slots.length) {
    rt.index = 0;
    rt.phase = 'ready';
    saveRuntime();
  }

  const activeSlot = (!rt.done && rt.index >= 0) ? slots[rt.index] : null;
  const isLastSlot = rt.index === slots.length - 1;
  const dryRun = isDryRunPreview(session);
  const showingPlanner = plannerOpen && !dryRun;
  const todayPlan = session.kind === 'class' ? activePlanFor(session.data) : null;
  const activeDateKey = session.kind === 'class' ? activeDateKeyFor(session.data) : null;
  renderedStandbyDateKey = (session.kind === 'class' && rt.index === -1 && !rt.done && !dryRun) ? activeDateKey : null;
  const hasActiveDateOverride = !dryRun && session.kind === 'class' && Boolean(session.data.datedPlans && session.data.datedPlans[activeDateKey]);
  const showPresStat = Boolean(activeSlot && activeSlot.kind === 'presentation' && rt.phase !== 'ready');
  const showClassLeft = Boolean(
    session.kind === 'class' && !rt.done && rt.index >= 0
    && (todayPlan.mode === 'presentations' || !isLastSlot)
  );

  let previewDockHTML = '';
  if (dryRun) {
    const pDates = previewNavDatesFor(session.data);
    const pIdx = pDates.indexOf(previewMode.dateKey);
    const pLabel = previewMode.dateKey === 'default' ? 'Default' : fmtShortISODate(previewMode.dateKey);
    previewDockHTML = `
      <div class="preview-dock" role="region" aria-label="Full-screen dry run controls">
        <button id="btn-prev-preview-date" class="icon-btn" ${pIdx <= 0 ? 'disabled' : ''} title="Previous date">${ICO.back}</button>
        <span class="preview-dock-label">Dry Run · ${esc(pLabel)}</span>
        <button id="btn-next-preview-date" class="icon-btn" ${pIdx < 0 || pIdx >= pDates.length - 1 ? 'disabled' : ''} title="Next date">${ICO.forward}</button>
        <button id="btn-exit-preview" class="btn xs accent-outline" title="Return to Edit Plan (Esc / E / F)">Edit</button>
      </div>`;
  }

  const head = `
    <div class="class-head">
      <div class="class-title-col">
        <div class="class-title">
          <h2 class="class-name" title="${esc(session.data.name)}">${esc(session.data.name)}</h2>
          <span class="class-window" id="class-window"></span>
          ${hasActiveDateOverride ? `<span class="date-plan-badge" title="Using scheduled plan for ${esc(fmtShortISODate(activeDateKey))}">${esc(fmtShortISODate(activeDateKey))} plan</span>` : ''}
        </div>
        <div class="class-drift" id="drift"></div>
      </div>
      <div class="now-pill">
        <span class="now-date" id="now-date"></span>
        <span class="now-sep" aria-hidden="true"></span>
        <span class="now-inline" id="now-clock">—</span>
        ${showPresStat ? `
          <span class="now-sep" aria-hidden="true"></span>
          <span class="now-metric" id="left-stat-pill">
            <span class="stat-pill-lbl" id="left-stat-label">${rt.phase === 'talk' ? 'Q&amp;A Reserve' : 'Talk'}</span>
            <span class="stat-pill-val" id="left-stat-val">—</span>
          </span>` : ''}
        ${showClassLeft ? `
          <span class="now-sep" aria-hidden="true"></span>
          <span class="now-metric" id="right-stat-pill">
            <span class="stat-pill-lbl" id="right-stat-label">Class Left</span>
            <span class="stat-pill-val" id="class-time-left">—</span>
          </span>` : ''}
      </div>
      <div class="head-actions">
        ${dryRun
          ? previewDockHTML
          : `<button id="btn-quick-plan" class="btn small ${showingPlanner ? 'accent-outline' : 'ghost'}" title="Edit Plan (E)">${ICO.edit}<span>Plan</span></button>`}
        <button id="btn-restart" class="icon-btn bordered" title="${dryRun ? 'Reset dry run' : 'Restart from the beginning'}" aria-label="Restart" ${rt.index === -1 && !rt.done && !isConf ? 'disabled' : ''}>${ICO.rotateCcw}</button>
      </div>
    </div>`;

  // Speaker roster quick-jump pills on Senior Conferences
  const rosterHTML = isConf && slots.length > 1 ? `
    <div class="roster-strip">
      ${slots.map((sp, i) => `
        <button class="roster-pill ${rt.index === i && !rt.done ? 'active' : ''} ${rt.skipped[i] ? 'skipped' : ''} ${(rt.qaEnds[i] || rt.done) ? 'done' : ''}" data-jump-speaker="${i}">
          ${i + 1}. ${esc(sp.name)}
        </button>`).join('')}
    </div>` : '';

  let body = '';
  if (rt.done) {
    const startMs = actualSessionStartMs(session, rt);
    const endMs = rt.finishedAt || Date.now();
    const elapsedTotalMs = Math.max(0, endMs - startMs);
    const schedEndMs = sessionHasSchedule(session) ? sessionEndMs(session, rt) : null;
    const driftMin = schedEndMs != null ? Math.round((endMs - schedEndMs) / 60000) : null;
    const driftPill = driftMin == null
      ? ''
      : Math.abs(driftMin) <= 1
        ? '<span class="done-pill good">On time</span>'
        : `<span class="done-pill ${driftMin > 0 ? 'warn' : 'good'}">${fmtDriftMin(Math.abs(driftMin))} ${driftMin > 0 ? 'over' : 'early'}</span>`;

    const breakdownHTML = slots.map((slot, i) => {
      if (rt.skipped[i]) {
        return `<div class="done-item"><span class="done-item-name">${esc(slot.name)}</span><span class="done-item-val">Skipped</span></div>`;
      }
      if (slot.kind === 'presentation') {
        const tMs = (rt.talkStarts[i] != null && rt.talkEnds[i] != null) ? Math.max(0, rt.talkEnds[i] - rt.talkStarts[i]) : null;
        const qMs = (rt.qaStarts[i] != null && rt.qaEnds[i] != null) ? Math.max(0, rt.qaEnds[i] - rt.qaStarts[i]) : null;
        const val = [tMs != null ? `Talk ${fmtDur(tMs)}` : '', qMs != null ? `Q&A ${fmtDur(qMs)}` : ''].filter(Boolean).join(' · ') || 'Done';
        return `<div class="done-item"><span class="done-item-name">${esc(slot.name)}</span><span class="done-item-val">${val}</span></div>`;
      }
      const s = rt.starts[i];
      const e = rt.ends[i] ?? (i === slots.length - 1 ? endMs : rt.starts[i + 1]);
      const aMs = (s != null && e != null) ? Math.max(0, e - s) : null;
      return `<div class="done-item"><span class="done-item-name">${esc(slot.name)}</span><span class="done-item-val">${aMs != null ? fmtDur(aMs) : `${slot.min}m`}</span></div>`;
    }).join('');

    body = `
      <div class="done">
        <div class="done-hero">
          <div class="done-mark">${ICO.check}</div>
          <div class="done-text">${dryRun ? `Dry Run Complete · ${esc(previewMode.dateKey === 'default' ? 'Default' : fmtShortISODate(previewMode.dateKey))}` : `${esc(session.data.name)} Complete`}</div>
          <div class="done-meta">
            <span class="done-pill">${fmt12Date(new Date(startMs))} – ${fmt12Date(new Date(endMs))}</span>
            <span class="done-pill">Total ${fmtDur(elapsedTotalMs)}</span>
            ${dryRun ? '<span class="done-pill">Not saved to history</span>' : driftPill}
          </div>
          ${slots.length ? `<div class="done-breakdown">${breakdownHTML}</div>` : ''}
          <div class="done-actions">
            ${rt.index >= 0 ? `<button id="btn-back" class="btn small ghost" title="Back to the last phase">${ICO.back}<span>Back</span></button>` : ''}
            ${dryRun
              ? '<button id="btn-done-reset-preview" class="btn small">Restart Dry Run</button><button id="btn-done-exit-preview" class="btn small accent-outline">Back to Edit</button>'
              : '<button id="btn-done-history" class="btn small">Run History</button>'}
          </div>
        </div>
        ${segBarHTML(session, rt)}
      </div>`;
  } else if (rt.index === -1) {
    const nowMs = Date.now();
    const dayLabel = relativeDayLabel(nextScheduledStart(session, nowMs), nowMs);
    const previewDateTitle = previewMode.dateKey === 'default' ? 'Default plan' : fmtShortISODate(previewMode.dateKey);
    const preLabel = dryRun
      ? `Preview · ${esc(previewDateTitle)} · Click Start for safe dry run`
      : `Starts ${dayLabel}in`;
    body = `
      <div class="pre">
        <div class="mini-label">${preLabel}</div>
        <div class="counter-trio">
          <div class="trio-left"></div>
          <div class="trio-mid">
            <div class="big" id="pre-remaining">—</div>
          </div>
          <div class="trio-right">
            <div class="rail-stack nav-stack">
              <div class="rail-action">
                <button id="btn-start-now" class="btn primary cta-circle" title="Start now (Space / P)" aria-label="Start now" ${slots.length ? '' : 'disabled'}>${ICO.forward}</button>
                <span class="rail-cap">Start</span>
              </div>
              <div class="rail-action">
                <button id="btn-back" class="btn back-circle" title="Back (←)" aria-label="Back to previous" disabled>${ICO.back}</button>
                <span class="rail-cap">Back</span>
              </div>
              <div class="rail-action">
                <button id="btn-pause" class="btn pause-circle" title="Pause / Resume (Space / P)" aria-label="Pause" disabled>${ICO.pause}</button>
                <span class="rail-cap">Pause</span>
              </div>
            </div>
          </div>
        </div>
        ${segBarHTML(session, rt)}
        ${slots.length ? '' : '<p class="muted">No activities yet — tap <strong>Plan</strong> above to add some.</p>'}
      </div>`;
  } else {
    const slot = slots[rt.index];
    if (slot.kind === 'presentation' && rt.phase === 'ready') {
      body = renderIntroOrHandoffHTML(session, rt, slot);
    } else {
      const isPres = slot.kind === 'presentation';
      const canBack = rt.index > 0 || (isPres && (rt.phase === 'qa' || (rt.phase === 'talk' && (slot.handoffPause || slot.isConference))));
      const isPaused = rt.pausedAt != null;

      let ctaTitle = 'Next Activity';
      let ctaIcon = ICO.forward;
      let ctaCap = 'Next';
      if (isPres && rt.phase === 'talk') {
        const hasQa = slot.qaMin > 0 || slot.rollUnusedToQa;
        ctaTitle = hasQa ? 'Start Q&A' : (isLastSlot ? 'Finish' : 'Next Group');
        ctaIcon = hasQa ? ICO.forward : (isLastSlot ? ICO.check : ICO.forward);
        ctaCap = hasQa ? 'Q&A' : (isLastSlot ? 'Finish' : 'Next');
      } else if (isLastSlot) {
        ctaTitle = isConf ? 'Finish Conference' : 'Finish Class';
        ctaIcon = ICO.check;
        ctaCap = 'Finish';
      } else {
        ctaTitle = slots[rt.index + 1].kind === 'presentation' ? `Next: ${slots[rt.index + 1].name}` : 'Next Activity';
        ctaCap = 'Next';
      }

      body = `
        <div class="activity">
          <div class="mini-label" id="active-mini-label"></div>
          ${isPres && slot.title ? `<div class="speaker-subline" title="${esc(slot.title)}">${esc(slot.title)}</div>` : ''}
          <div class="counter-trio">
            <div class="trio-left">
              <div class="rail-stack adjust-stack">
                <button class="btn time-btn time-sub" data-adj="-60000" title="Subtract 1 min (−)" aria-label="Subtract 1 minute"><span class="time-icon time-icon-sub"></span><span class="time-n">1</span></button>
                <button class="btn time-btn time-add" data-adj="60000" title="Add 1 min (=)" aria-label="Add 1 minute"><span class="time-icon time-icon-add"></span><span class="time-n">1</span></button>
                <button class="btn time-btn time-add" data-adj="300000" title="Add 5 min (Shift+=, Shift+− to subtract)" aria-label="Add 5 minutes"><span class="time-icon time-icon-add"></span><span class="time-n">5</span></button>
              </div>
            </div>
            <div class="trio-mid">
              <div class="big" id="act-remaining">—</div>
            </div>
            <div class="trio-right">
              <div class="rail-stack nav-stack">
                <div class="rail-action">
                  <button id="btn-next" class="btn primary cta-circle" title="${esc(ctaTitle)} (→)" aria-label="${esc(ctaTitle)}">${ctaIcon}</button>
                  <span class="rail-cap">${ctaCap}</span>
                </div>
                <div class="rail-action">
                  <button id="btn-back" class="btn back-circle" title="Back (←)" aria-label="Back to previous" ${canBack ? '' : 'disabled'}>${ICO.back}</button>
                  <span class="rail-cap">Back</span>
                </div>
                <div class="rail-action">
                  <button id="btn-pause" class="btn pause-circle ${isPaused ? 'is-paused' : ''}" title="${isPaused ? 'Resume timer (Space / P)' : 'Pause timer (Space / P)'}" aria-label="${isPaused ? 'Resume' : 'Pause'}">${isPaused ? ICO.playSm : ICO.pause}</button>
                  <span class="rail-cap">${isPaused ? 'Resume' : 'Pause'}</span>
                </div>
              </div>
            </div>
          </div>
          ${segBarHTML(session, rt)}
        </div>`;
    }
  }

  stage.innerHTML = `<section class="card${showingPlanner ? ' has-planner' : ''}${dryRun ? ' is-dry-run' : ''}" id="stage-card">${head}${rosterHTML}${body}${renderQuickPlannerHTML(session)}</section>`;

  // Wire stage events
  $('#btn-prev-preview-date')?.addEventListener('click', () => stepPreviewDate(-1));
  $('#btn-next-preview-date')?.addEventListener('click', () => stepPreviewDate(1));
  $('#btn-exit-preview')?.addEventListener('click', () => exitDatePreview());
  $('#btn-done-exit-preview')?.addEventListener('click', () => exitDatePreview());
  $('#btn-done-reset-preview')?.addEventListener('click', () => restartSession());
  $('#btn-quick-plan')?.addEventListener('click', togglePlannerDrawer);
  $('#btn-close-planner')?.addEventListener('click', () => {
    plannerOpen = false;
    plannerSubpanel = null;
    flushPendingSync(false);
    renderStage();
  });
  $('#btn-next')?.addEventListener('click', nextStep);
  $('#btn-pause')?.addEventListener('click', togglePause);
  $('#btn-back')?.addEventListener('click', prevStep);
  $('#btn-done-history')?.addEventListener('click', openHistory);
  $('#btn-start-now')?.addEventListener('click', startSessionNow);
  $('#btn-restart')?.addEventListener('click', (e) => {
    e.stopPropagation();
    restartSession();
  });
  $('#segbar')?.addEventListener('click', handleSegBarClick);
  $('#seg-callouts')?.addEventListener('click', (e) => {
    const pill = e.target.closest('.seg-callout-pill[data-i]');
    if (!pill) return;
    const s = currentSession();
    if (!s || isPreviewingPlannerDate(s)) return;
    jumpToSlot(Number(pill.dataset.i));
  });
  lastSegLayoutSig = '';
  bindSegBarDrag();
  bindSegTooltips();
  $('#btn-start-talk-now')?.addEventListener('click', beginPresentationTalk);
  $('#btn-cancel-grace')?.addEventListener('click', cancelGrace);
  $('#btn-skip-slot')?.addEventListener('click', skipCurrentSlot);
  $('#btn-edit-intro')?.addEventListener('click', () => {
    inlineIntroEdit = !inlineIntroEdit;
    renderStage();
  });
  $('#btn-timed-intro')?.addEventListener('click', startTimedIntro);
  $('#btn-stop-timed-intro')?.addEventListener('click', stopTimedIntro);
  $('#btn-voice-toggle')?.addEventListener('click', () => {
    if (voiceActive) {
      stopVoiceListening();
      renderStage();
    } else {
      const cues = session.kind === 'conference' ? session.data.voiceCues : 'welcome, floor is yours, take it away';
      startVoiceListening(cues);
    }
  });
  $('#chk-inline-roll')?.addEventListener('change', (e) => {
    if (session.kind === 'conference') {
      session.data.rollUnusedToQa = e.target.checked;
      refreshAfterConfigChange();
    } else if (previewMode.active) {
      activePlanFor(session.data).presentations.rollUnusedToQa = e.target.checked;
      renderStage();
    } else {
      const ap = activePlanFor(session.data).presentations;
      ap.rollUnusedToQa = e.target.checked;
      if (!ap.customTiming) syncSharedPresentationRules(session.data, ap);
      refreshAfterConfigChange();
    }
  });

  stage.querySelectorAll('[data-delay]').forEach((b) => {
    b.addEventListener('click', () => triggerGraceStart(Number(b.dataset.delay), `${b.dataset.delay}s walk-away delay`));
  });
  stage.querySelectorAll('[data-adj]').forEach((b) => {
    b.addEventListener('click', () => adjustCurrent(Number(b.dataset.adj)));
  });
  stage.querySelectorAll('[data-jump-speaker]').forEach((b) => {
    b.addEventListener('click', () => jumpToSpeaker(Number(b.dataset.jumpSpeaker)));
  });

  // Inline Intro Note editors
  const saveInlineIntro = () => {
    const slot = slots[rt.index];
    if (!slot || slot.kind !== 'presentation') return;
    const item = session.kind === 'conference'
      ? session.data.speakers.find((s) => s.id === slot.id)
      : activePlanFor(session.data).presentations.groups.find((g) => g.id === slot.id);
    if (!item) return;
    const nameIn = $('#inline-spk-name');
    const titleIn = $('#inline-spk-title');
    const notesIn = $('#inline-spk-notes');
    if (nameIn) item.name = nameIn.value.trim() || item.name;
    if (titleIn) item.title = titleIn.value.trim();
    if (notesIn) item.notes = notesIn.value;
    if (!previewMode.active) markConfigChanged();
  };
  $('#inline-spk-name')?.addEventListener('change', () => { saveInlineIntro(); renderStage(); });
  $('#inline-spk-title')?.addEventListener('change', saveInlineIntro);
  $('#inline-spk-notes')?.addEventListener('input', saveInlineIntro);

  // Wire Quick Planner events
  const plannerEl = $('#planner-drawer');
  if (plannerEl) {
    plannerEl.addEventListener('click', handlePlannerClick);
    plannerEl.addEventListener('change', handlePlannerChange);
    plannerEl.addEventListener('input', handlePlannerInput);
    plannerEl.addEventListener('keydown', handlePlannerKeydown);
    // Keep empty-row suggestion chips clickable before input blur hides the tray
    plannerEl.addEventListener('mousedown', (e) => {
      if (e.target.closest('.plan-suggest-chip')) e.preventDefault();
    });
    bindPlanRowDrag(plannerEl, (fromIdx, insertAt) => {
      const s = currentSession();
      if (!s || s.kind !== 'class') return;
      const pl = getEditablePlan(s.data, { mutate: true });
      if (fromIdx < 0 || fromIdx >= pl.activities.length) return;
      const prevRestMin = currentRestMinFor(s.data, pl);
      const [moved] = pl.activities.splice(fromIdx, 1);
      pl.activities.splice(insertAt, 0, moved);
      enforceLastFill(pl.activities, { prevRestMin });
      refreshAfterConfigChange();
    });
    bindCardDragList(plannerEl, {
      listSel: '[data-drag-kind="groups"]',
      itemSel: '.group-edit-card[data-grp]',
      onReorder: (fromIdx, insertAt) => {
        const s = currentSession();
        if (!s || s.kind !== 'class') return;
        const pl = getEditablePlan(s.data, { mutate: true });
        const arr = pl.presentations.groups;
        if (fromIdx < 0 || fromIdx >= arr.length) return;
        const [moved] = arr.splice(fromIdx, 1);
        arr.splice(insertAt, 0, moved);
        refreshAfterConfigChange();
      },
    });
    bindCardDragList(plannerEl, {
      listSel: '[data-drag-kind="speakers"]',
      itemSel: '.group-edit-card[data-sp]',
      onReorder: (fromIdx, insertAt) => {
        const s = currentSession();
        if (!s || s.kind !== 'conference') return;
        const arr = s.data.speakers;
        if (fromIdx < 0 || fromIdx >= arr.length) return;
        const [moved] = arr.splice(fromIdx, 1);
        arr.splice(insertAt, 0, moved);
        refreshAfterConfigChange();
      },
    });
    const synInput = $('#quick-syntax-input');
    if (synInput) {
      synInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          applyQuickSyntax(synInput.value);
        }
      });
    }
    if (pendingFocusActId) {
      const focusId = pendingFocusActId;
      pendingFocusActId = null;
      const nameIn = plannerEl.querySelector(`.plan-row[data-act="${focusId}"] .plan-name`);
      if (nameIn) {
        nameIn.focus();
        nameIn.select();
      }
    } else if (pendingFocusPlannerSel) {
      const sel = pendingFocusPlannerSel;
      pendingFocusPlannerSel = null;
      const el = plannerEl.querySelector(sel);
      if (el) {
        el.focus();
        if (typeof el.select === 'function') el.select();
      }
    }
  }

  updateDynamic();
  broadcastDisplayState(true);
}

/* ================= Drag-to-Resize Dividers on Progress Bar ================= */

let segBarDragging = false;

function bindSegBarDrag() {
  const bar = $('#segbar');
  if (!bar) return;

  // 1. Presentation Announcements drag-to-resize cutout handle
  const presAnnHandle = bar.querySelector('.seg-handle[data-pres-ann-handle]');
  if (presAnnHandle) {
    presAnnHandle.addEventListener('pointerdown', (e) => {
      const session = currentSession();
      if (!session || session.kind !== 'class') return;
      const plan = getEditablePlan(session.data, { mutate: true });
      if (plan.mode !== 'presentations') return;
      const p = plan.presentations;

      e.preventDefault();
      e.stopPropagation();
      segBarDragging = true;
      bar.classList.add('is-dragging');
      presAnnHandle.classList.add('dragging');
      presAnnHandle.setPointerCapture(e.pointerId);

      const barRect = bar.getBoundingClientRect();
      const barWidth = Math.max(1, barRect.width);
      const groupsMin = p.groups.length * ((p.talkMin || 0) + (p.qaMin || 0));
      const barTotalMin = Math.max(1, sessionDurationMin(session), (p.announceMin || 0) + groupsMin);
      const startX = e.clientX;
      const startAnnMin = p.announceMin || 0;

      const onMove = (ev) => {
        const deltaMin = Math.round(((ev.clientX - startX) / barWidth) * barTotalMin);
        p.announceMin = Math.max(0, Math.min(30, startAnnMin + deltaMin));
        updateDynamic();
      };

      const onUp = () => {
        presAnnHandle.removeEventListener('pointermove', onMove);
        presAnnHandle.removeEventListener('pointerup', onUp);
        presAnnHandle.removeEventListener('pointercancel', onUp);
        bar.classList.remove('is-dragging');
        presAnnHandle.classList.remove('dragging');
        setTimeout(() => { segBarDragging = false; }, 40);
        refreshAfterConfigChange();
      };

      presAnnHandle.addEventListener('pointermove', onMove);
      presAnnHandle.addEventListener('pointerup', onUp);
      presAnnHandle.addEventListener('pointercancel', onUp);
    });
  }

  // 2. Regular mode activity divider handles
  const handles = bar.querySelectorAll('.seg-handle[data-handle]');
  if (!handles.length) return;

  handles.forEach((handle) => {
    handle.addEventListener('pointerdown', (e) => {
      const session = currentSession();
      if (!session || session.kind !== 'class') return;
      const plan = getEditablePlan(session.data, { mutate: true });
      if (plan.mode !== 'regular') return;

      const idx = Number(handle.dataset.handle);
      const acts = plan.activities;
      const leftAct = acts[idx];
      const rightAct = acts[idx + 1];
      if (!leftAct || !rightAct) return;

      e.preventDefault();
      e.stopPropagation();
      segBarDragging = true;
      bar.classList.add('is-dragging');
      handle.classList.add('dragging');
      handle.setPointerCapture(e.pointerId);

      const barRect = bar.getBoundingClientRect();
      const barWidth = Math.max(1, barRect.width);
      const totalMin = Math.max(1, sessionDurationMin(session));
      const startX = e.clientX;
      const startLeftMin = leftAct.min;
      const startRightMin = rightAct.min;
      const otherFixedMin = acts.reduce((s, a, i) => (i === idx || i === idx + 1 || a.fill ? s : s + a.min), 0);

      const onMove = (ev) => {
        const deltaMin = Math.round(((ev.clientX - startX) / barWidth) * totalMin);
        if (leftAct.fill && !rightAct.fill) {
          const maxRight = Math.max(1, totalMin - otherFixedMin - 1);
          rightAct.min = Math.max(1, Math.min(maxRight, startRightMin - deltaMin));
        } else if (!leftAct.fill && rightAct.fill) {
          const maxLeft = Math.max(1, totalMin - otherFixedMin - 1);
          leftAct.min = Math.max(1, Math.min(maxLeft, startLeftMin + deltaMin));
        } else {
          const combined = startLeftMin + startRightMin;
          const nextLeft = Math.max(1, Math.min(combined - 1, startLeftMin + deltaMin));
          leftAct.min = nextLeft;
          rightAct.min = Math.max(1, combined - nextLeft);
        }
        updateDynamic();
      };

      const onUp = () => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        bar.classList.remove('is-dragging');
        handle.classList.remove('dragging');
        setTimeout(() => { segBarDragging = false; }, 40);
        refreshAfterConfigChange();
      };

      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
  });
}

/* ================= Quick Planner Interactions ================= */

function applyQuickSyntax(raw) {
  const session = currentSession();
  if (!session || session.kind !== 'class') return;
  const text = (raw || '').trim();
  if (!text) return;

  const parts = text.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
  const parsed = [];
  let hasFill = false;
  for (const part of parts) {
    const isFill = /(?:\*|\brest|\bfill)$/i.test(part);
    const numMatch = part.match(/(\d+)\s*(?:m|min|mins|minutes)?$/i);
    if (isFill) {
      const name = part.replace(/(?:\*|\brest|\bfill)$/i, '').trim() || 'Activity';
      parsed.push({ id: uid(), name, min: 1, fill: !hasFill });
      hasFill = true;
    } else if (numMatch) {
      const name = part.slice(0, numMatch.index).trim() || 'Activity';
      parsed.push({ id: uid(), name, min: Math.max(1, Number(numMatch[1])), fill: false });
    } else {
      parsed.push({ id: uid(), name: part, min: 1, fill: !hasFill });
      hasFill = true;
    }
  }
  if (!parsed.length) return;
  pushPlannerUndo(session, 'Quick Fill');
  const plan = getEditablePlan(session.data, { mutate: true });
  plan.mode = 'regular';
  plan.activities = enforceLastFill(parsed);
  plannerSubpanel = null;
  refreshAfterConfigChange();
  showUndoToast(`Updated plan (${parsed.length} activities)`);
}

function smartDefaultActMin(cls, plan) {
  const classDur = sessionDurationMin({ kind: 'class', data: cls });
  const lastIdx = plan.activities.length - 1;
  const fixedSum = plan.activities.reduce((s, a, i) => s + (i === lastIdx ? 0 : (a.min || 0)), 0);
  const rem = classDur - fixedSum;
  return Math.max(5, Math.min(10, Math.floor(rem / 2) || 5));
}

function fitRegularPlanToBudget(cls, plan) {
  const classDur = sessionDurationMin({ kind: 'class', data: cls });
  enforceLastFill(plan.activities);
  const fixed = plan.activities.slice(0, -1);
  if (!fixed.length) return false;
  const fixedSum = fixed.reduce((s, a) => s + (a.min || 0), 0);
  if (fixedSum < classDur) return false;

  const restReserve = Math.min(5, Math.max(0, classDur - fixed.length));
  const targetSum = Math.max(fixed.length, classDur - restReserve);

  const scaled = fixed.map((a) => Math.max(1, Math.round(((a.min || 1) / fixedSum) * targetSum)));
  let diff = targetSum - scaled.reduce((s, v) => s + v, 0);
  const order = fixed.map((_, i) => i).sort((a, b) => scaled[b] - scaled[a]);
  let guard = 0;
  while (diff !== 0 && guard < 120) {
    guard += 1;
    let changed = false;
    for (const idx of order) {
      if (diff === 0) break;
      if (diff > 0) { scaled[idx] += 1; diff -= 1; changed = true; }
      else if (scaled[idx] > 1) { scaled[idx] -= 1; diff += 1; changed = true; }
    }
    if (!changed) break;
  }
  fixed.forEach((a, i) => { a.min = scaled[i]; });
  return true;
}

function pushPlannerUndo(session, label) {
  if (!session) return;
  const snapshot = session.kind === 'class'
    ? JSON.parse(JSON.stringify({ plan: session.data.plan, datedPlans: session.data.datedPlans || {} }))
    : JSON.parse(JSON.stringify({
      speakers: session.data.speakers,
      talkMin: session.data.talkMin,
      qaMin: session.data.qaMin,
      start: session.data.start,
      introTimedSec: session.data.introTimedSec,
      talkWarnMin: session.data.talkWarnMin,
      qaWarnSec: session.data.qaWarnSec,
      voiceCues: session.data.voiceCues,
      handoffPause: session.data.handoffPause,
      rollUnusedToQa: session.data.rollUnusedToQa,
    }));
  plannerUndoStack.push({
    sessionId: session.id,
    kind: session.kind,
    dateKey: plannerDateKey,
    label,
    snapshot,
  });
  if (plannerUndoStack.length > 20) plannerUndoStack.shift();
}

function pushTemplateUndo(label) {
  plannerUndoStack.push({
    kind: 'template',
    label,
    snapshot: {
      activitySets: JSON.parse(JSON.stringify(config.activitySets)),
      expanded: [...expandedTemplateIds],
    },
  });
  if (plannerUndoStack.length > 20) plannerUndoStack.shift();
}

function performPlannerUndo() {
  const entry = plannerUndoStack.pop();
  if (!entry) return false;
  if (entry.kind === 'template') {
    config.activitySets = (entry.snapshot.activitySets || []).map((s) => ({
      ...s,
      activities: enforceLastFill(s.activities || []),
    }));
    expandedTemplateIds = new Set(entry.snapshot.expanded || []);
    refreshAfterConfigChange({ structural: true });
    showToast(`Undid: ${entry.label}`);
    return true;
  }
  const target = findSession(entry.sessionId);
  if (!target) return false;
  if (entry.kind === 'class' && target.kind === 'class') {
    target.data.plan = normalizePlanObj(entry.snapshot.plan);
    target.data.datedPlans = entry.snapshot.datedPlans || {};
    if (currentSession()?.id === target.id) {
      plannerDateKey = entry.dateKey || 'default';
    }
  } else if (entry.kind === 'conference' && target.kind === 'conference') {
    Object.assign(target.data, entry.snapshot);
  }
  refreshAfterConfigChange({ structural: true });
  showToast(`Undid: ${entry.label}`);
  return true;
}

function showUndoToast(msg) {
  showToast(msg, { actionLabel: 'Undo', onAction: performPlannerUndo, duration: 5500 });
}

function handlePlannerClick(e) {
  const session = currentSession();
  if (!session) return;

  const applyCheck = e.target.closest('[data-apply-id]');
  if (applyCheck) {
    const id = applyCheck.dataset.applyId;
    if (applyCheck.checked) selectedApplyTargets.add(id);
    else selectedApplyTargets.delete(id);
    const copySpan = $('[data-paction="toggle-panel"][data-panel="copy"] span');
    if (copySpan) copySpan.textContent = selectedApplyTargets.size ? `Copy to (${selectedApplyTargets.size})` : 'Copy to';
    return;
  }

  const btn = e.target.closest('[data-paction]');
  if (!btn) return;
  const action = btn.dataset.paction;

  if (action === 'enter-preview') {
    enterDatePreview(plannerDateKey);
    return;
  }
  if (action === 'toggle-panel') {
    const panel = btn.dataset.panel || null;
    plannerSubpanel = plannerSubpanel === panel ? null : panel;
    renderStage();
    if (plannerSubpanel === 'quickfill') setTimeout(() => $('#quick-syntax-input')?.focus(), 40);
    else if (plannerSubpanel === 'paste') setTimeout(() => $('#paste-groups-input')?.focus(), 50);
    else if (plannerSubpanel === 'save-tpl') setTimeout(() => { const el = $('#save-tpl-name'); if (el) { el.focus(); el.select(); } }, 40);
    return;
  }
  if (action === 'set-copy-scope') {
    plannerCopyScope = btn.dataset.scope || 'day';
    renderStage();
    return;
  }

  if (session.kind === 'conference') {
    const conf = session.data;
    const spEl = btn.closest('[data-sp]');
    const spId = spEl && spEl.dataset.sp;
    if (action === 'add-sp') {
      const sp = { id: uid(), name: `Presenter ${conf.speakers.length + 1}`, title: '', notes: '' };
      conf.speakers.push(sp);
      pendingFocusPlannerSel = `[data-sp="${sp.id}"] [data-pfield="sp-name"]`;
    } else if (action === 'del-sp' && spId && conf.speakers.length > 1) {
      const removed = conf.speakers.find((s) => s.id === spId);
      pushPlannerUndo(session, `remove ${removed ? removed.name : 'speaker'}`);
      conf.speakers = conf.speakers.filter((s) => s.id !== spId);
      refreshAfterConfigChange();
      showUndoToast(`Removed ${removed ? removed.name : 'speaker'}`);
      return;
    } else return;
    refreshAfterConfigChange();
    return;
  }

  const cls = session.data;

  // Date selector actions (non-mutating view switches or clearing an override)
  if (action === 'set-plan-date') {
    plannerDateKey = btn.dataset.date || 'default';
    if (plannerSubpanel === 'paste') plannerSubpanel = null;
    renderStage();
    return;
  }
  if (action === 'clear-plan-date') {
    if (plannerDateKey !== 'default' && cls.datedPlans && cls.datedPlans[plannerDateKey]) {
      const label = `revert ${fmtShortISODate(plannerDateKey)} to Default`;
      pushPlannerUndo(session, label);
      delete cls.datedPlans[plannerDateKey];
      renumberGenericGroupsAcrossDates(cls);
      refreshAfterConfigChange();
      showUndoToast(`Reverted ${fmtShortISODate(plannerDateKey)} to Default`);
    }
    return;
  }
  if (action === 'sched-toggle-pres') {
    const dk = btn.dataset.date;
    if (!dk || !/^\d{4}-\d{2}-\d{2}$/.test(dk)) return;
    const existing = cls.datedPlans && cls.datedPlans[dk];
    if (existing && existing.mode === 'presentations') {
      pushPlannerUndo(session, `remove presentations on ${fmtShortISODate(dk)}`);
      delete cls.datedPlans[dk];
      renumberGenericGroupsAcrossDates(cls);
      const remaining = presentationDatesFor(cls);
      if (plannerDateKey === dk && remaining.length) plannerDateKey = remaining[0];
      refreshAfterConfigChange();
      showUndoToast(`Removed presentations on ${fmtShortISODate(dk)}`);
    } else {
      ensureDatedPresentationPlan(cls, dk);
      plannerDateKey = dk;
      showToast(`Added presentations on ${fmtShortISODate(dk)}`);
      refreshAfterConfigChange();
    }
    return;
  }
  if (action === 'sched-inc' || action === 'sched-dec') {
    const dk = btn.dataset.date;
    const dp = dk && cls.datedPlans && cls.datedPlans[dk];
    if (!dp || dp.mode !== 'presentations') return;
    const delta = action === 'sched-inc' ? 1 : -1;
    if (delta < 0 && dp.presentations.groups.length > 1) {
      const removed = dp.presentations.groups[dp.presentations.groups.length - 1];
      pushPlannerUndo(session, `remove "${removed.name}"`);
      resizePresGroups(cls, dk, dp.presentations, dp.presentations.groups.length + delta);
      plannerDateKey = dk;
      refreshAfterConfigChange();
      showUndoToast(`Removed "${removed.name}"`);
      return;
    }
    resizePresGroups(cls, dk, dp.presentations, dp.presentations.groups.length + delta);
    plannerDateKey = dk;
    refreshAfterConfigChange();
    return;
  }
  if (action === 'set-qf-tab') {
    plannerQuickFillTab = btn.dataset.qftab || 'frequent';
    renderStage();
    return;
  }
  if (action === 'toggle-grp-notes') {
    const grpEl = btn.closest('[data-grp]');
    const grpId = grpEl && grpEl.dataset.grp;
    if (grpId) {
      if (expandedGroupNotes.has(grpId)) expandedGroupNotes.delete(grpId);
      else expandedGroupNotes.add(grpId);
      renderStage();
      if (expandedGroupNotes.has(grpId)) {
        setTimeout(() => document.querySelector(`[data-grp="${grpId}"] textarea`)?.focus(), 40);
      }
    }
    return;
  }

  const actEl = btn.closest('[data-act]');
  const needsAct = Boolean(actEl);
  let plan, act = null, actIdx = -1;
  if (needsAct) {
    const res = resolveEditableActivity(cls, actEl, { mutate: true });
    plan = res.plan;
    act = res.act;
    actIdx = res.idx;
  } else {
    plan = getEditablePlan(cls, { mutate: true });
  }
  const actId = act ? act.id : (actEl && actEl.dataset.act);
  let undoToastMsg = null;

  if (action === 'set-mode') {
    const nextMode = btn.dataset.mode === 'presentations' ? 'presentations' : 'regular';
    if (plan.mode !== nextMode) {
      pushPlannerUndo(session, `switch to ${nextMode}`);
      plan.mode = nextMode;
      if (nextMode === 'presentations' && plannerDateKey !== 'default') {
        copyPresRules(cls.plan.presentations, plan.presentations);
        plan.presentations.customTiming = false;
        renumberGenericGroupsAcrossDates(cls);
      } else if (nextMode === 'regular' && plannerDateKey !== 'default') {
        renumberGenericGroupsAcrossDates(cls);
      }
      // Reset today's runtime if editing the active plan for today
      if (plannerDateKey === 'default' || plannerDateKey === isoDateKey()) {
        const rt = rtFor(cls.id);
        if (rt.index >= 0) {
          runtime.byClass[cls.id] = { index: -1, phase: 'run', startedAt: null, sessionStartedAt: null, pausedAt: null, done: false, finishedAt: null, starts: {}, talkStarts: {}, talkEnds: {}, qaStarts: {}, qaEnds: {}, ends: {}, skipped: {}, adjusts: {} };
        }
      }
    }
  } else if (action === 'parse-syntax') {
    const synInput = $('#quick-syntax-input');
    if (synInput) applyQuickSyntax(synInput.value);
    return;
  } else if (action === 'load-recent') {
    const { recentPlans } = computeHistorySuggestions(cls);
    const rp = recentPlans[Number(btn.dataset.idx)];
    if (!rp) return;
    pushPlannerUndo(session, 'load recent plan');
    plan.activities = enforceLastFill(rp.activities.map((a) => ({ id: uid(), name: a.name, min: a.min, fill: a.fill })));
    undoToastMsg = 'Loaded recent plan';
  } else if (action === 'quick-add') {
    const prevRestMin = currentRestMinFor(cls, plan);
    const isFill = btn.dataset.fill === '1';
    const item = { id: uid(), name: btn.dataset.name || 'Activity', min: Math.max(1, Number(btn.dataset.min) || 5), fill: isFill };
    if (isFill) {
      plan.activities.push(item);
    } else {
      const insertAt = Math.max(0, plan.activities.length - 1);
      plan.activities.splice(insertAt, 0, item);
    }
    enforceLastFill(plan.activities, { prevRestMin });
  } else if (action === 'fill-row-suggest' && act) {
    const isFill = btn.dataset.fill === '1';
    act.name = btn.dataset.name || 'Activity';
    if (!act.fill) {
      act.min = isFill ? smartDefaultActMin(cls, plan) : Math.max(1, Number(btn.dataset.min) || 5);
    }
    enforceLastFill(plan.activities);
  } else if (action === 'load-template') {
    const tpl = config.activitySets.find((s) => s.id === btn.dataset.tid);
    if (!tpl) return;
    pushPlannerUndo(session, `load "${tpl.name}"`);
    plan.activities = enforceLastFill(tpl.activities.map((a) => ({ id: uid(), name: a.name, min: a.min, fill: !!a.fill })));
    undoToastMsg = `Loaded template "${tpl.name}"`;
  } else if (action === 'insert-act') {
    const prevRestMin = currentRestMinFor(cls, plan);
    const rawIdx = Number(btn.dataset.insertAt);
    const insertAt = Number.isFinite(rawIdx)
      ? Math.max(0, Math.min(plan.activities.length, rawIdx))
      : plan.activities.length;
    const item = { id: uid(), name: '', min: smartDefaultActMin(cls, plan), fill: false };
    plan.activities.splice(insertAt, 0, item);
    enforceLastFill(plan.activities, { prevRestMin });
    pendingFocusActId = item.id;
  } else if (action === 'step-act-min' && act && !act.fill) {
    const delta = (Number(btn.dataset.delta) || 0) * (e.shiftKey ? 5 : 1);
    act.min = Math.max(1, Math.min(240, (act.min || 1) + delta));
  } else if (action === 'dup-act' && act && actIdx >= 0) {
    const prevRestMin = currentRestMinFor(cls, plan);
    const copy = {
      id: uid(),
      name: (act.name || '').trim() || 'Activity',
      min: act.fill ? smartDefaultActMin(cls, plan) : Math.max(1, act.min || 5),
      fill: false,
    };
    plan.activities.splice(actIdx + 1, 0, copy);
    enforceLastFill(plan.activities, { prevRestMin });
    pendingFocusActId = copy.id;
  } else if (action === 'del-act' && actId && plan.activities.length > 1) {
    const removedName = (act && (act.name || '').trim()) || 'Activity';
    pushPlannerUndo(session, `remove "${removedName}"`);
    plan.activities = plan.activities.filter((a) => a.id !== actId);
    enforceLastFill(plan.activities);
    undoToastMsg = `Removed "${removedName}"`;
  } else if (action === 'fit-plan') {
    const dur = sessionDurationMin(session);
    pushPlannerUndo(session, `fit to ${dur}m`);
    if (!fitRegularPlanToBudget(cls, plan)) {
      plannerUndoStack.pop();
      return;
    }
    undoToastMsg = `Scaled activities to fit ${dur}m`;
  } else if (action === 'confirm-save-template') {
    const nameIn = $('#save-tpl-name');
    const name = (nameIn ? nameIn.value : '').trim();
    if (!name) {
      nameIn?.focus();
      return;
    }
    config.activitySets.push({
      id: uid(),
      name,
      activities: plan.activities.map((a) => ({ id: uid(), name: (a.name || '').trim() || 'Activity', min: a.min, fill: !!a.fill })),
    });
    plannerSubpanel = null;
    refreshAfterConfigChange({ structural: true });
    showToast(`Saved template "${name}"`);
    return;
  } else if (action === 'step-pres') {
    const p = plan.presentations;
    const target = btn.dataset.target;
    const rawDelta = Number(btn.dataset.delta) || 0;
    const delta = rawDelta * (target !== 'groups' && e.shiftKey ? 5 : 1);
    if (target === 'groups') {
      if (delta < 0 && p.groups.length > 1) {
        const removed = p.groups[p.groups.length - 1];
        pushPlannerUndo(session, `remove "${removed.name}"`);
        resizePresGroups(cls, plannerDateKey, p, p.groups.length + delta);
        undoToastMsg = `Removed "${removed.name}"`;
      } else {
        resizePresGroups(cls, plannerDateKey, p, p.groups.length + delta);
      }
    } else if (target === 'ann') {
      p.announceMin = Math.max(0, Math.min(30, (p.announceMin || 0) + delta));
    } else if (target === 'talk') {
      p.talkMin = Math.max(1, Math.min(60, (p.talkMin || 1) + delta));
      if (plannerDateKey === 'default' || !p.customTiming) syncSharedPresentationRules(cls, p);
    } else if (target === 'qa') {
      p.qaMin = Math.max(0, Math.min(30, (p.qaMin || 0) + delta));
      if (plannerDateKey === 'default' || !p.customTiming) syncSharedPresentationRules(cls, p);
    } else return;
  } else if (action === 'add-grp') {
    const prevLen = plan.presentations.groups.length;
    resizePresGroups(cls, plannerDateKey, plan.presentations, prevLen + 1);
    const added = plan.presentations.groups[plan.presentations.groups.length - 1];
    if (added && plan.presentations.groups.length > prevLen) {
      pendingFocusPlannerSel = `[data-grp="${added.id}"] [data-pfield="grp-name"]`;
    }
  } else if (action === 'autofit-pres') {
    const p = plan.presentations;
    pushPlannerUndo(session, 'Auto-fit Talk');
    const avail = Math.max(p.groups.length, sessionDurationMin(session) - (p.announceMin || 0));
    const perGroup = Math.max(1, Math.floor(avail / p.groups.length));
    p.talkMin = Math.max(1, perGroup - p.qaMin);
    if (p.talkMin + p.qaMin > perGroup) p.qaMin = Math.max(0, perGroup - p.talkMin);
    if (plannerDateKey === 'default' || !p.customTiming) syncSharedPresentationRules(cls, p);
    undoToastMsg = `Auto-fit Talk to ${p.talkMin}m`;
  } else if (action === 'autofit-pres-all') {
    const p = plan.presentations;
    pushPlannerUndo(session, 'Auto-fit linked days');
    const dur = sessionDurationMin(session);
    const linkedList = presentationDatesFor(cls)
      .map((dk) => cls.datedPlans[dk]?.presentations)
      .filter((dp) => dp && !dp.customTiming);
    const targets = linkedList.length ? linkedList : [p];
    const tightestPerGroup = Math.min(...targets.map((tp) => {
      const gCount = Math.max(1, tp.groups.length);
      const avail = Math.max(gCount, dur - (tp.announceMin || 0));
      return Math.max(1, Math.floor(avail / gCount));
    }));
    p.talkMin = Math.max(1, tightestPerGroup - p.qaMin);
    if (p.talkMin + p.qaMin > tightestPerGroup) p.qaMin = Math.max(0, tightestPerGroup - p.talkMin);
    syncSharedPresentationRules(cls, p);
    undoToastMsg = `Auto-fit Talk to ${p.talkMin}m across ${targets.length} linked ${targets.length === 1 ? 'day' : 'days'}`;
  } else if (action === 'shuffle-groups') {
    pushPlannerUndo(session, 'shuffle groups');
    const groups = plan.presentations.groups;
    for (let i = groups.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [groups[i], groups[j]] = [groups[j], groups[i]];
    }
    undoToastMsg = 'Shuffled presentation order';
  } else if (action === 'apply-paste' || action === 'apply-paste-split') {
    const ta = $('#paste-groups-input');
    const lines = (ta ? ta.value : '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!lines.length) return;
    pushPlannerUndo(session, 'paste group list');
    // Preserve existing titles & intro notes matched by group name across all presentation dates
    const oldByName = new Map();
    const recordGroups = (arr) => (arr || []).forEach((g) => {
      const k = (g.name || '').trim().toLowerCase();
      if (k && !oldByName.has(k)) oldByName.set(k, g);
    });
    recordGroups(plan.presentations.groups);
    presentationDatesFor(cls).forEach((dk) => recordGroups(cls.datedPlans[dk]?.presentations?.groups));
    const parseLine = (line) => {
      const sep = line.split(/\s+[—–-]\s+|\s*\|\s*|\t+/);
      const name = (sep[0] || line).trim();
      const title = sep.slice(1).join(' — ').trim();
      const prev = oldByName.get(name.toLowerCase());
      return { id: uid(), name, title: title || (prev ? prev.title : ''), notes: prev ? prev.notes : '' };
    };

    const presDates = presentationDatesFor(cls);
    if (action === 'apply-paste-split' && presDates.length >= 2) {
      const parsed = lines.slice(0, presDates.length * 15).map(parseLine);
      const existingCounts = presDates.map((dk) => cls.datedPlans[dk].presentations.groups.length);
      const existingSum = existingCounts.reduce((a, b) => a + b, 0);
      let targets;
      if (existingSum === parsed.length) {
        targets = existingCounts;
      } else {
        const dCount = presDates.length;
        const base = Math.floor(parsed.length / dCount);
        const rem = parsed.length % dCount;
        targets = presDates.map((_, idx) => Math.min(15, base + (idx < rem ? 1 : 0)));
      }
      let cursor = 0;
      const summary = [];
      presDates.forEach((dk, idx) => {
        const take = targets[idx];
        if (take > 0 && cursor < parsed.length) {
          const chunk = parsed.slice(cursor, cursor + take);
          cls.datedPlans[dk].presentations.groups = chunk;
          cursor += chunk.length;
          summary.push(`${fmtShortISODate(dk)}: ${chunk.length}`);
        }
      });
      plannerSubpanel = 'groups';
      undoToastMsg = `Split ${cursor} groups (${summary.join(' · ')})`;
    } else {
      plan.presentations.groups = lines.slice(0, 15).map(parseLine);
      plannerSubpanel = 'groups';
      undoToastMsg = `Loaded ${plan.presentations.groups.length} groups`;
    }
  } else if (action === 'del-grp') {
    const grpEl = btn.closest('[data-grp]');
    const grpId = grpEl && grpEl.dataset.grp;
    const groups = plan.presentations.groups;
    const i = groups.findIndex((g) => g.id === grpId);
    if (i < 0 || groups.length <= 1) return;
    const removed = groups[i];
    pushPlannerUndo(session, `remove "${removed.name}"`);
    groups.splice(i, 1);
    if (plannerDateKey !== 'default') renumberGenericGroupsAcrossDates(cls);
    undoToastMsg = `Removed "${removed.name}"`;
  } else if (action === 'apply-selected') {
    if (!selectedApplyTargets.size) {
      showToast('Select at least one class first', true);
      return;
    }
    const appliedCount = selectedApplyTargets.size;
    const presDates = presentationDatesFor(cls);
    const scope = plan.mode === 'presentations'
      ? (plannerCopyScope === 'schedule' && presDates.length < 2 ? 'day' : plannerCopyScope)
      : 'day';
    selectedApplyTargets.forEach((cid) => {
      const target = config.classes.find((c) => c.id === cid);
      if (!target) return;
      if (plan.mode === 'presentations' && scope === 'rules') {
        copyPresRules(plan.presentations, target.plan.presentations);
        syncSharedPresentationRules(target, plan.presentations);
      } else if (plan.mode === 'presentations' && scope === 'schedule' && presDates.length >= 2) {
        if (!target.datedPlans) target.datedPlans = {};
        copyPresRules(cls.plan.presentations, target.plan.presentations);
        presDates.forEach((dk) => {
          target.datedPlans[dk] = clonePlanObj(cls.datedPlans[dk]);
        });
        syncSharedPresentationRules(target, cls.plan.presentations);
      } else if (plannerDateKey !== 'default') {
        if (!target.datedPlans) target.datedPlans = {};
        target.datedPlans[plannerDateKey] = clonePlanObj(plan);
        if (plan.mode === 'presentations' && !plan.presentations.customTiming) {
          copyPresRules(plan.presentations, target.plan.presentations);
          syncSharedPresentationRules(target, plan.presentations);
        }
      } else {
        target.plan = clonePlanObj(plan);
        if (plan.mode === 'presentations') {
          syncSharedPresentationRules(target, plan.presentations);
        }
      }
    });
    selectedApplyTargets.clear();
    plannerSubpanel = null;
    refreshAfterConfigChange();
    const dateLbl = plannerDateKey !== 'default' ? `${fmtShortISODate(plannerDateKey)} ` : '';
    const msg = plan.mode === 'presentations' && scope === 'rules'
      ? `Copied presentation format to ${appliedCount} class${appliedCount === 1 ? '' : 'es'} (announcements & groups kept)`
      : plan.mode === 'presentations' && scope === 'schedule'
        ? `Copied ${presDates.length} presentation dates to ${appliedCount} class${appliedCount === 1 ? '' : 'es'}`
        : `Copied ${dateLbl}${plan.mode === 'presentations' ? 'presentation ' : ''}plan to ${appliedCount} class${appliedCount === 1 ? '' : 'es'}`;
    showToast(msg);
    return;
  } else {
    return;
  }

  refreshAfterConfigChange();
  if (undoToastMsg) showUndoToast(undoToastMsg);
}

function resolveEditableActivity(cls, actEl, { mutate = true } = {}) {
  const wasDatedFork = Boolean(
    mutate && plannerDateKey && plannerDateKey !== 'default' && (!cls.datedPlans || !cls.datedPlans[plannerDateKey])
  );
  const plan = getEditablePlan(cls, { mutate });
  if (!actEl) return { plan, act: null, idx: -1, forked: wasDatedFork };
  let idx = plan.activities.findIndex((a) => a.id === actEl.dataset.act);
  if (idx < 0) {
    const list = actEl.closest('.plan-rows');
    if (list) {
      const rows = [...list.querySelectorAll('.plan-row[data-act]')];
      idx = rows.indexOf(actEl);
      if (wasDatedFork) {
        rows.forEach((r, i) => { if (plan.activities[i]) r.dataset.act = plan.activities[i].id; });
      }
    }
  }
  return { plan, act: idx >= 0 ? plan.activities[idx] : null, idx, forked: wasDatedFork };
}

function syncActivityNameInStage(cls, act) {
  if (!cls || !act) return;
  const plan = getEditablePlan(cls, { mutate: false });
  const idx = plan.activities.findIndex((a) => a.id === act.id);
  const displayName = (act.name || '').trim() || 'Activity';
  if (idx >= 0) {
    const seg = document.querySelector(`#segbar .seg[data-i="${idx}"]`);
    if (seg) {
      seg.dataset.tipName = displayName;
      seg.title = displayName;
      const segName = seg.querySelector('.seg-name');
      if (segName) segName.textContent = displayName;
      layoutSegLabels(true);
    }
  }
}

function handlePlannerInput(e) {
  const input = e.target.closest('[data-pfield="act-name"]');
  if (!input) return;
  const session = currentSession();
  if (!session || session.kind !== 'class') return;
  const cls = session.data;
  const actEl = input.closest('[data-act]');
  const { act, forked } = resolveEditableActivity(cls, actEl, { mutate: true });
  if (!act) return;
  act.name = input.value;
  if (actEl) actEl.classList.toggle('is-empty', !input.value.trim());
  if (forked) {
    const statusBar = $('#planner-drawer .plan-date-status');
    if (statusBar) {
      statusBar.classList.add('is-custom');
      statusBar.innerHTML = `<span class="plan-date-status-copy"><span class="date-pill-dot"></span><span><strong>Custom plan</strong> for ${esc(fmtShortISODate(plannerDateKey))}</span></span><button type="button" class="btn xs ghost" data-paction="clear-plan-date" title="Revert this date back to Default">Revert to Default</button>`;
    }
  }
  markConfigChanged();
  syncActivityNameInStage(cls, act);
}

function handlePlannerKeydown(e) {
  if (e.key === 'Enter' && e.target.id === 'save-tpl-name') {
    e.preventDefault();
    $('#planner-drawer [data-paction="confirm-save-template"]')?.click();
    return;
  }

  const session = currentSession();
  if (!session) return;

  // Alt+Up/Down reorder for Presentation groups and Conference speakers
  if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    const grpIn = e.target.closest('input[data-pfield="grp-name"], input[data-pfield="grp-title"]');
    if (grpIn && session.kind === 'class') {
      const grpEl = grpIn.closest('[data-grp]');
      const grpId = grpEl && grpEl.dataset.grp;
      const pl = getEditablePlan(session.data, { mutate: true });
      const groups = pl.presentations.groups;
      const i = groups.findIndex((g) => g.id === grpId);
      const j = e.key === 'ArrowUp' ? i - 1 : i + 1;
      if (i >= 0 && j >= 0 && j < groups.length) {
        e.preventDefault();
        [groups[i], groups[j]] = [groups[j], groups[i]];
        pendingFocusPlannerSel = `[data-grp="${grpId}"] [data-pfield="${grpIn.dataset.pfield}"]`;
        refreshAfterConfigChange();
      }
      return;
    }
    const spIn = e.target.closest('input[data-pfield="sp-name"], input[data-pfield="sp-title"]');
    if (spIn && session.kind === 'conference') {
      const spEl = spIn.closest('[data-sp]');
      const spId = spEl && spEl.dataset.sp;
      const speakers = session.data.speakers;
      const i = speakers.findIndex((s) => s.id === spId);
      const j = e.key === 'ArrowUp' ? i - 1 : i + 1;
      if (i >= 0 && j >= 0 && j < speakers.length) {
        e.preventDefault();
        [speakers[i], speakers[j]] = [speakers[j], speakers[i]];
        pendingFocusPlannerSel = `[data-sp="${spId}"] [data-pfield="${spIn.dataset.pfield}"]`;
        refreshAfterConfigChange();
      }
      return;
    }
  }

  const input = e.target.closest('input[data-pfield="act-name"], input[data-pfield="act-min"]');
  if (!input || session.kind !== 'class') return;

  if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    const cls = session.data;
    const { plan, act, idx } = resolveEditableActivity(cls, input.closest('[data-act]'), { mutate: true });
    if (!act || idx < 0) return;
    const j = e.key === 'ArrowUp' ? idx - 1 : idx + 1;
    if (j < 0 || j >= plan.activities.length) return;
    const prevRestMin = currentRestMinFor(cls, plan);
    [plan.activities[idx], plan.activities[j]] = [plan.activities[j], plan.activities[idx]];
    enforceLastFill(plan.activities, { prevRestMin });
    pendingFocusActId = act.id;
    refreshAfterConfigChange();
    return;
  }

  if (e.key !== 'Enter') return;
  e.preventDefault();
  const cls = session.data;
  const { plan, act, idx } = resolveEditableActivity(cls, input.closest('[data-act]'), { mutate: true });
  if (!act || idx < 0) return;
  const prevRestMin = currentRestMinFor(cls, plan);

  if (input.dataset.pfield === 'act-name') {
    act.name = input.value.trim() || 'Activity';
  } else if (input.dataset.pfield === 'act-min') {
    act.min = Math.max(1, Math.round(Number(input.value) || 1));
  }

  const item = { id: uid(), name: '', min: smartDefaultActMin(cls, plan), fill: false };
  plan.activities.splice(idx + 1, 0, item);
  enforceLastFill(plan.activities, { prevRestMin });
  pendingFocusActId = item.id;
  refreshAfterConfigChange();
}

function bindCardDragList(root, { listSel, itemSel, onReorder }) {
  if (!root) return;
  root.querySelectorAll(listSel).forEach((list) => {
    list.addEventListener('pointerdown', (e) => {
      const handle = e.target.closest('.plan-drag-handle');
      if (!handle) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const item = handle.closest(itemSel);
      const items = [...list.querySelectorAll(itemSel)];
      if (!item || items.length < 2) return;

      e.preventDefault();
      const fromIdx = items.indexOf(item);
      const startY = e.clientY;
      const mids = items.map((el) => {
        const b = el.getBoundingClientRect();
        return b.top + b.height / 2;
      });
      let dragging = false;
      let dropIdx = fromIdx;

      const updateIndicator = (clientY) => {
        let nextDrop = items.length;
        for (let i = 0; i < mids.length; i++) {
          if (clientY < mids[i]) { nextDrop = i; break; }
        }
        dropIdx = nextDrop;
        const isNoOp = dropIdx === fromIdx || dropIdx === fromIdx + 1;
        items.forEach((el, idx) => {
          el.classList.toggle('is-drop-before', !isNoOp && dropIdx === idx);
          el.classList.toggle('is-drop-after', !isNoOp && dropIdx === items.length && idx === items.length - 1);
        });
      };

      try { handle.setPointerCapture(e.pointerId); } catch { /* noop */ }

      const onMove = (ev) => {
        const dy = ev.clientY - startY;
        if (!dragging && Math.abs(dy) < 4) return;
        if (!dragging) {
          dragging = true;
          item.classList.add('is-dragging');
        }
        item.style.transform = `translateY(${dy}px) scale(1.01)`;
        updateIndicator(ev.clientY);
      };

      const finish = (commit) => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onCancel);
        try { handle.releasePointerCapture(e.pointerId); } catch { /* noop */ }
        item.classList.remove('is-dragging');
        item.style.transform = '';
        items.forEach((el) => el.classList.remove('is-drop-before', 'is-drop-after'));
        if (commit && dragging && dropIdx !== fromIdx && dropIdx !== fromIdx + 1) {
          const insertAt = dropIdx > fromIdx ? dropIdx - 1 : dropIdx;
          onReorder(fromIdx, insertAt, list);
        }
      };

      const onUp = () => finish(true);
      const onCancel = () => finish(false);

      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onCancel);
    });
  });
}

function bindPlanRowDrag(rootEl, onReorder) {
  if (!rootEl) return;
  rootEl.querySelectorAll('.plan-rows-editable').forEach((list) => {
    list.addEventListener('pointerdown', (e) => {
      const handle = e.target.closest('.plan-drag-handle');
      if (!handle) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const row = handle.closest('.plan-row[data-act]');
      const rows = [...list.querySelectorAll('.plan-row[data-act]')];
      if (!row || rows.length < 2) return;

      e.preventDefault();
      const fromIdx = rows.indexOf(row);
      const startY = e.clientY;
      const mids = rows.map((r) => {
        const b = r.getBoundingClientRect();
        return b.top + b.height / 2;
      });
      const gaps = [...list.querySelectorAll('.plan-insert-gap[data-gap]')];

      let dragging = false;
      let dropIdx = fromIdx;

      const updateDropIndicator = (clientY) => {
        let nextDrop = rows.length;
        for (let i = 0; i < mids.length; i++) {
          if (clientY < mids[i]) {
            nextDrop = i;
            break;
          }
        }
        dropIdx = nextDrop;
        const isNoOp = dropIdx === fromIdx || dropIdx === fromIdx + 1;
        gaps.forEach((g) => {
          const gIdx = Number(g.dataset.gap);
          g.classList.toggle('is-drop-target', !isNoOp && gIdx === dropIdx);
        });
      };

      try { handle.setPointerCapture(e.pointerId); } catch { /* noop */ }

      const onMove = (ev) => {
        const dy = ev.clientY - startY;
        if (!dragging && Math.abs(dy) < 4) return;
        if (!dragging) {
          dragging = true;
          list.classList.add('is-reordering');
          row.classList.add('is-dragging');
        }
        row.style.transform = `translateY(${dy}px) scale(1.01)`;
        updateDropIndicator(ev.clientY);
      };

      const finish = (commit) => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onCancel);
        try { handle.releasePointerCapture(e.pointerId); } catch { /* noop */ }
        list.classList.remove('is-reordering');
        row.classList.remove('is-dragging');
        row.style.transform = '';
        gaps.forEach((g) => g.classList.remove('is-drop-target'));

        if (commit && dragging && dropIdx !== fromIdx && dropIdx !== fromIdx + 1) {
          const insertAt = dropIdx > fromIdx ? dropIdx - 1 : dropIdx;
          onReorder(fromIdx, insertAt, list);
        }
      };

      const onUp = () => finish(true);
      const onCancel = () => finish(false);

      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onCancel);
    });
  });
}

function handlePlannerChange(e) {
  const input = e.target.closest('[data-pfield]');
  if (!input) return;
  const session = currentSession();
  if (!session) return;
  const field = input.dataset.pfield;

  if (field === 'pick-plan-date') {
    plannerDateKey = input.value && /^\d{4}-\d{2}-\d{2}$/.test(input.value) ? input.value : 'default';
    renderStage();
    return;
  }
  if (field === 'sched-add-pres-date' && session.kind === 'class') {
    const dk = input.value;
    if (dk && /^\d{4}-\d{2}-\d{2}$/.test(dk)) {
      ensureDatedPresentationPlan(session.data, dk);
      plannerDateKey = dk;
      showToast(`Added presentations on ${fmtShortISODate(dk)}`);
      refreshAfterConfigChange();
    }
    return;
  }
  if (field === 'sched-ann' && session.kind === 'class') {
    const dk = input.dataset.date;
    const dp = dk && session.data.datedPlans && session.data.datedPlans[dk];
    if (dp && dp.mode === 'presentations') {
      dp.presentations.announceMin = Math.max(0, Math.min(30, Math.round(Number(input.value) || 0)));
      plannerDateKey = dk;
      refreshAfterConfigChange();
    }
    return;
  }

  if (session.kind === 'conference') {
    const conf = session.data;
    const spEl = input.closest('[data-sp]');
    const sp = spEl && conf.speakers.find((s) => s.id === spEl.dataset.sp);
    if (field === 'conf-talk') conf.talkMin = Math.max(1, Math.round(Number(input.value) || 1));
    else if (field === 'conf-qa') conf.qaMin = Math.max(0, Math.round(Number(input.value) || 0));
    else if (field === 'conf-talk-warn') conf.talkWarnMin = Math.max(0, Math.round(Number(input.value) || 0));
    else if (field === 'conf-qa-warn') conf.qaWarnSec = Math.max(0, Math.round(Number(input.value) || 0));
    else if (field === 'conf-start') conf.start = input.value || '';
    else if (field === 'conf-intro-sec') conf.introTimedSec = Math.max(15, Math.round(Number(input.value) || 90));
    else if (field === 'conf-cues') conf.voiceCues = input.value;
    else if (field === 'conf-handoff') conf.handoffPause = input.checked;
    else if (field === 'conf-roll') conf.rollUnusedToQa = input.checked;
    else if (field === 'sp-name' && sp) sp.name = input.value.trim() || 'Presenter';
    else if (field === 'sp-title' && sp) sp.title = input.value.trim();
    else if (field === 'sp-notes' && sp) sp.notes = input.value;
    else return;
    refreshAfterConfigChange();
    return;
  }

  const cls = session.data;
  const actEl = input.closest('[data-act]');
  const { plan, act } = actEl
    ? resolveEditableActivity(cls, actEl, { mutate: true })
    : { plan: getEditablePlan(cls, { mutate: true }), act: null };
  const p = plan.presentations;
  const grpEl = input.closest('[data-grp]');
  const grp = grpEl && p.groups.find((g) => g.id === grpEl.dataset.grp);

  let presRuleChanged = false;
  if (field === 'act-name' && act) {
    act.name = input.value.trim() || 'Activity';
    if (!input.value.trim()) input.value = act.name;
    markConfigChanged();
    syncActivityNameInStage(cls, act);
    return;
  }
  else if (field === 'act-min' && act) act.min = Math.max(1, Math.round(Number(input.value) || 1));
  else if (field === 'p-ann') { p.announceMin = Math.max(0, Math.min(30, Math.round(Number(input.value) || 0))); }
  else if (field === 'p-count') {
    const nextCount = Math.max(1, Math.min(15, Math.round(Number(input.value) || 1)));
    const diffRemoved = p.groups.length - nextCount;
    if (diffRemoved > 0) {
      pushPlannerUndo(session, `reduce to ${nextCount} group${nextCount === 1 ? '' : 's'}`);
      resizePresGroups(cls, plannerDateKey, p, nextCount);
      refreshAfterConfigChange();
      showUndoToast(`Removed ${diffRemoved} group${diffRemoved === 1 ? '' : 's'}`);
      return;
    }
    resizePresGroups(cls, plannerDateKey, p, nextCount);
  } else if (field === 'p-talk') { p.talkMin = Math.max(1, Math.min(60, Math.round(Number(input.value) || 1))); presRuleChanged = true; }
  else if (field === 'p-qa') { p.qaMin = Math.max(0, Math.min(30, Math.round(Number(input.value) || 0))); presRuleChanged = true; }
  else if (field === 'p-talk-warn') { p.talkWarnMin = Math.max(0, Math.round(Number(input.value) || 0)); presRuleChanged = true; }
  else if (field === 'p-qa-warn') { p.qaWarnSec = Math.max(0, Math.round(Number(input.value) || 0)); presRuleChanged = true; }
  else if (field === 'p-handoff') { p.handoffPause = input.checked; presRuleChanged = true; }
  else if (field === 'p-roll') { p.rollUnusedToQa = input.checked; presRuleChanged = true; }
  else if (field === 'p-buffer') { p.showBuffer = input.checked; presRuleChanged = true; }
  else if (field === 'p-custom-timing') {
    p.customTiming = input.checked;
    if (!p.customTiming) {
      copyPresRules(cls.plan.presentations, p);
      showToast(`Synced ${fmtShortISODate(plannerDateKey)} with shared rules`);
    }
  } else if (field === 'grp-move' && grp) {
    const targetDk = input.value;
    const targetPlan = targetDk && cls.datedPlans && cls.datedPlans[targetDk];
    if (!targetPlan || targetPlan.mode !== 'presentations' || targetDk === plannerDateKey) return;
    const idx = p.groups.findIndex((g) => g.id === grp.id);
    if (idx < 0) return;
    pushPlannerUndo(session, `move "${grp.name}" to ${fmtShortISODate(targetDk)}`);
    const [moved] = p.groups.splice(idx, 1);
    targetPlan.presentations.groups.push(moved);
    const oldDk = plannerDateKey;
    const wasGeneric = /^Group\s+\d+$/i.test((moved.name || '').trim());
    if (p.groups.length === 0 && oldDk !== 'default') {
      delete cls.datedPlans[oldDk];
      plannerDateKey = targetDk;
    }
    if (wasGeneric) renumberGenericGroupsAcrossDates(cls);
    refreshAfterConfigChange();
    showUndoToast(`Moved "${moved.name}" → ${fmtShortISODate(targetDk)}`);
    return;
  } else if (field === 'grp-name' && grp) grp.name = input.value.trim() || 'Group';
  else if (field === 'grp-title' && grp) grp.title = input.value.trim();
  else if (field === 'grp-notes' && grp) grp.notes = input.value;
  else return;

  if (presRuleChanged && (plannerDateKey === 'default' || !p.customTiming)) {
    syncSharedPresentationRules(cls, p);
  }

  refreshAfterConfigChange();
}

/* ================= Timer Actions ================= */

function clearPhaseBeeps(sessionId, i) {
  const bSet = previewMode.active ? previewBeeped : beeped;
  for (const key of [...bSet]) {
    if (key.includes(`:${sessionId}:${i}:`) || key.startsWith(`${sessionId}:${i}`)) {
      bSet.delete(key);
    }
  }
}

function startSessionNow() {
  const session = currentSession();
  if (!session) return;
  const rt = rtFor(session.id);
  const slots = sessionSlots(session);
  if (!slots.length) {
    rt.done = true;
    saveRuntime();
    renderChips();
    renderStage();
    return;
  }

  const now = Date.now();
  if (session.kind === 'class') rt.planDateKey = activeDateKeyFor(session.data, now);
  rt.index = 0;
  rt.done = false;
  rt.sessionStartedAt = now;
  dismissActiveAlert('main');
  clearPhaseBeeps(session.id, 0);

  const first = slots[0];
  if (first.kind === 'activity') {
    rt.phase = 'run';
    rt.startedAt = now;
    rt.starts[0] = now;
    delete rt.adjusts[adjKey(0, 'run')];
  } else if (first.isConference || first.handoffPause) {
    rt.phase = 'ready';
    rt.startedAt = null;
  } else {
    rt.phase = 'talk';
    rt.startedAt = now;
    rt.talkStarts[0] = now;
  }

  saveRuntime();
  renderChips();
  renderStage();
}

function beginPresentationTalk() {
  const session = currentSession();
  if (!session) return;
  const rt = rtFor(session.id);
  const slots = sessionSlots(session);
  const slot = slots[rt.index];
  if (!slot || slot.kind !== 'presentation') return;

  stopVoiceListening();
  dismissActiveAlert('main');
  inlineIntroEdit = false;
  const now = Date.now();
  if (rt.sessionStartedAt == null) rt.sessionStartedAt = now;
  rt.phase = 'talk';
  rt.startedAt = now;
  rt.talkStarts[rt.index] = now;
  rt.introStartedAt = null;
  rt.introDurMs = 0;
  rt.graceEndAt = null;
  rt.graceReason = '';
  delete rt.adjusts[adjKey(rt.index, 'talk')];
  delete rt.adjusts[adjKey(rt.index, 'qa')];
  clearPhaseBeeps(session.id, rt.index);

  saveRuntime();
  renderChips();
  renderStage();
}

function triggerGraceStart(seconds, reason) {
  const session = currentSession();
  if (!session) return;
  const rt = rtFor(session.id);
  stopVoiceListening();
  rt.introStartedAt = null;
  rt.graceEndAt = Date.now() + seconds * 1000;
  rt.graceReason = reason || `${seconds}s delay`;
  saveRuntime();
  renderStage();
}

function cancelGrace() {
  const session = currentSession();
  if (!session) return;
  const rt = rtFor(session.id);
  rt.graceEndAt = null;
  rt.graceReason = '';
  saveRuntime();
  renderStage();
}

function startTimedIntro() {
  const session = currentSession();
  if (!session) return;
  const rt = rtFor(session.id);
  const sec = session.kind === 'conference' ? session.data.introTimedSec : 60;
  rt.introStartedAt = Date.now();
  rt.introDurMs = sec * 1000;
  saveRuntime();
  renderStage();
}

function stopTimedIntro() {
  const session = currentSession();
  if (!session) return;
  const rt = rtFor(session.id);
  rt.introStartedAt = null;
  rt.introDurMs = 0;
  saveRuntime();
  renderStage();
}

function resolvePauseIfActive(session, rt, now = Date.now()) {
  if (rt.pausedAt == null) return 0;
  const delta = Math.max(0, now - rt.pausedAt);
  const slots = sessionSlots(session);
  const slot = slots[rt.index];
  if (rt.startedAt != null) rt.startedAt += delta;
  if (slot) {
    if (slot.kind === 'activity' && rt.starts[rt.index] != null) rt.starts[rt.index] += delta;
    else if (rt.phase === 'talk' && rt.talkStarts[rt.index] != null) rt.talkStarts[rt.index] += delta;
    else if (rt.phase === 'qa' && rt.qaStarts[rt.index] != null) rt.qaStarts[rt.index] += delta;
  }
  rt.pausedAt = null;
  return delta;
}

function togglePause() {
  const session = currentSession();
  if (!session) return;
  const rt = rtFor(session.id);
  if (rt.index < 0 || rt.done || rt.phase === 'ready') return;
  if (rt.pausedAt != null) {
    resolvePauseIfActive(session, rt, Date.now());
  } else {
    rt.pausedAt = Date.now();
    dismissActiveAlert('main');
  }
  saveRuntime();
  renderStage();
}

function handleSegBarClick(e) {
  if (segBarDragging || e.target.closest('.seg-handle')) return;
  const session = currentSession();
  if (!session || isPreviewingPlannerDate(session)) return;
  const slots = sessionSlots(session);
  if (!slots.length) return;
  if (e.target.closest('.seg-buffer')) return;

  const subEl = e.target.closest('.seg-sub[data-sub]');
  const compEl = e.target.closest('.seg-compound[data-ci]');
  const segEl = e.target.closest('.seg[data-i]');
  const targetIdx = compEl ? Number(compEl.dataset.ci) : (segEl ? Number(segEl.dataset.i) : -1);
  if (targetIdx < 0 || targetIdx >= slots.length) return;

  const rt = rtFor(session.id);
  // Clicking Talk/Q&A sub-segment inside the currently running presentation toggles Talk <-> Q&A
  if (subEl && !rt.done && targetIdx === rt.index) {
    const sub = subEl.dataset.sub;
    if (sub === 'qa' && rt.phase === 'talk') { nextStep(); return; }
    if (sub === 'talk' && rt.phase === 'qa') { prevStep(); return; }
    if (rt.phase === 'ready') { beginPresentationTalk(); return; }
    return;
  }
  if (!rt.done && targetIdx === rt.index) return;

  jumpToSlot(targetIdx);
}

function jumpToSlot(targetIdx) {
  const session = currentSession();
  if (!session) return;
  const slots = sessionSlots(session);
  if (targetIdx < 0 || targetIdx >= slots.length) return;
  const rt = rtFor(session.id);
  const now = Date.now();

  resolvePauseIfActive(session, rt, now);
  stopVoiceListening();
  dismissActiveAlert('main');

  // Close out the currently active slot's elapsed time cleanly if jumping mid-run
  if (!rt.done && rt.index >= 0 && rt.index < slots.length && rt.index !== targetIdx) {
    const cur = slots[rt.index];
    if (cur.kind === 'activity') rt.ends[rt.index] = now;
    else if (rt.phase === 'talk') rt.talkEnds[rt.index] = now;
    else if (rt.phase === 'qa') rt.qaEnds[rt.index] = now;
  }

  if (rt.sessionStartedAt == null) rt.sessionStartedAt = now;
  delete rt.skipped[targetIdx];
  rt.done = false;
  rt.finishedAt = null;
  rt.pausedAt = null;
  advanceToSlot(session, rt, targetIdx, now);

  saveRuntime();
  renderChips();
  renderStage();
  showToast(`Jumped to ${slots[targetIdx].name}`);
}

function advanceToSlot(session, rt, nextIndex, now) {
  const slots = sessionSlots(session);
  if (nextIndex >= slots.length) {
    rt.done = true;
    rt.finishedAt = now;
    rt.graceEndAt = null;
    rt.introStartedAt = null;
    stopVoiceListening();
    recordHistoryIfComplete(session, rt);
    return;
  }

  rt.index = nextIndex;
  rt.done = false;
  rt.graceEndAt = null;
  rt.introStartedAt = null;
  clearPhaseBeeps(session.id, nextIndex);

  const slot = slots[nextIndex];
  if (slot.kind === 'activity') {
    rt.phase = 'run';
    rt.startedAt = now;
    rt.starts[nextIndex] = now;
    delete rt.adjusts[adjKey(nextIndex, 'run')];
  } else if (slot.handoffPause || slot.isConference || (slot.notes && slot.notes.trim())) {
    rt.phase = 'ready';
    rt.startedAt = null;
  } else {
    rt.phase = 'talk';
    rt.startedAt = now;
    rt.talkStarts[nextIndex] = now;
  }
}

function nextStep() {
  const session = currentSession();
  if (!session) return;
  const rt = rtFor(session.id);
  const slots = sessionSlots(session);
  if (rt.done) return;
  if (rt.index === -1) {
    startSessionNow();
    return;
  }

  const slot = slots[rt.index];
  if (!slot) return;
  const now = Date.now();
  resolvePauseIfActive(session, rt, now);
  dismissActiveAlert('main');

  if (slot.kind === 'activity') {
    rt.ends[rt.index] = now;
    advanceToSlot(session, rt, rt.index + 1, now);
  } else if (rt.phase === 'ready') {
    beginPresentationTalk();
    return;
  } else if (rt.phase === 'talk') {
    rt.talkEnds[rt.index] = now;
    const hasQa = slot.qaMin > 0 || slot.rollUnusedToQa;
    if (hasQa) {
      rt.phase = 'qa';
      rt.startedAt = now;
      rt.qaStarts[rt.index] = now;
      delete rt.adjusts[adjKey(rt.index, 'qa')];
    } else {
      advanceToSlot(session, rt, rt.index + 1, now);
    }
  } else if (rt.phase === 'qa') {
    rt.qaEnds[rt.index] = now;
    advanceToSlot(session, rt, rt.index + 1, now);
  }

  saveRuntime();
  renderChips();
  renderStage();
}

function skipCurrentSlot() {
  const session = currentSession();
  if (!session) return;
  const rt = rtFor(session.id);
  if (rt.index < 0 || rt.done) return;
  resolvePauseIfActive(session, rt, Date.now());
  stopVoiceListening();
  dismissActiveAlert('main');
  rt.skipped[rt.index] = true;
  advanceToSlot(session, rt, rt.index + 1, Date.now());
  saveRuntime();
  renderChips();
  renderStage();
}

function jumpToSpeaker(idx) {
  const session = currentSession();
  if (!session) return;
  const slots = sessionSlots(session);
  if (idx < 0 || idx >= slots.length) return;
  const rt = rtFor(session.id);
  stopVoiceListening();
  dismissActiveAlert('main');
  rt.done = false;
  rt.index = idx;
  rt.phase = 'ready';
  rt.startedAt = null;
  rt.graceEndAt = null;
  rt.introStartedAt = null;
  delete rt.skipped[idx];
  saveRuntime();
  renderChips();
  renderStage();
}

function prevStep() {
  const session = currentSession();
  if (!session) return;
  const rt = rtFor(session.id);
  const slots = sessionSlots(session);
  resolvePauseIfActive(session, rt, Date.now());
  stopVoiceListening();
  dismissActiveAlert('main');
  rt.graceEndAt = null;
  rt.introStartedAt = null;

  if (rt.done && rt.index >= 0) {
    rt.done = false;
    rt.finishedAt = null;
    const last = slots[rt.index];
    if (last && last.kind === 'presentation') {
      if (rt.qaStarts[rt.index] != null) {
        rt.phase = 'qa';
        rt.startedAt = rt.qaStarts[rt.index];
      } else if (rt.talkStarts[rt.index] != null) {
        rt.phase = 'talk';
        rt.startedAt = rt.talkStarts[rt.index];
      } else {
        rt.phase = 'ready';
        rt.startedAt = null;
      }
    } else {
      rt.phase = 'run';
      rt.startedAt = rt.starts[rt.index] ?? Date.now();
    }
  } else if (rt.index >= 0) {
    const slot = slots[rt.index];
    if (slot && slot.kind === 'presentation' && rt.phase === 'qa') {
      rt.phase = 'talk';
      rt.startedAt = rt.talkStarts[rt.index] ?? Date.now();
      delete rt.talkEnds[rt.index];
    } else if (slot && slot.kind === 'presentation' && rt.phase === 'talk' && (slot.handoffPause || slot.isConference)) {
      rt.phase = 'ready';
      rt.startedAt = null;
    } else if (rt.index > 0) {
      rt.index -= 1;
      delete rt.skipped[rt.index];
      const prev = slots[rt.index];
      if (prev.kind === 'presentation') {
        if (rt.qaStarts[rt.index] != null) {
          rt.phase = 'qa';
          rt.startedAt = rt.qaStarts[rt.index];
          delete rt.qaEnds[rt.index];
        } else if (rt.talkStarts[rt.index] != null) {
          rt.phase = 'talk';
          rt.startedAt = rt.talkStarts[rt.index];
        } else {
          rt.phase = 'ready';
          rt.startedAt = null;
        }
      } else {
        rt.phase = 'run';
        rt.startedAt = rt.starts[rt.index] ?? Date.now();
      }
    } else {
      return;
    }
  } else {
    return;
  }

  saveRuntime();
  renderChips();
  renderStage();
}

function adjustCurrent(ms) {
  const session = currentSession();
  if (!session) return;
  const rt = rtFor(session.id);
  if (rt.index < 0 || rt.done || rt.phase === 'ready') return;
  const now = rt.pausedAt ?? Date.now();

  const slots = sessionSlots(session);
  const slot = slots[rt.index];
  if (!slot) return;

  if (slot.kind === 'activity' && session.kind === 'class' && activePlanFor(session.data).mode === 'regular') {
    const tailSlots = slots.slice(rt.index);
    const fillIdx = tailSlots.findIndex((x) => x.fill);
    const tailMs = tailSlots.map((x) => (x.fill ? 0 : (x.min || 0) * 60000));
    const budget = actualSessionEndMs(session, rt) - rt.startedAt;
    const base = cascadeDurations(tailMs, budget, fillIdx)[0] || 0;
    const current = getAdjustMs(rt, rt.index, 'run');
    setAdjustMs(rt, rt.index, 'run', Math.max(-base, Math.min(budget - base, current + ms)));
  } else {
    const curAdj = getAdjustMs(rt, rt.index, rt.phase);
    const curDur = currentPhaseDurMs(session, rt);
    const nextAdj = curDur + ms < 0 ? curAdj - curDur : curAdj + ms;
    setAdjustMs(rt, rt.index, rt.phase, nextAdj);
  }

  if (ms > 0) {
    clearPhaseBeeps(session.id, rt.index);
    dismissActiveAlert('main');
  }
  saveRuntime();
  updateDynamic();
}

let restartArmedId = null;
let restartArmTimer = null;

function disarmRestart() {
  clearTimeout(restartArmTimer);
  restartArmTimer = null;
  if (!restartArmedId) return;
  restartArmedId = null;
  const btn = $('#btn-restart');
  if (btn) {
    btn.classList.remove('is-armed');
    btn.innerHTML = ICO.rotateCcw;
    btn.title = 'Restart from the beginning';
  }
}

function restartSession() {
  const session = currentSession();
  if (!session) return;
  const rt = rtFor(session.id);
  if (session.kind === 'class' && rt.index === -1 && !rt.done) return;

  if (isDryRunPreview(session)) {
    disarmRestart();
    stopVoiceListening();
    dismissActiveAlert('main');
    previewMode.rt = freshClassRuntime(false);
    previewBeeped.clear();
    renderStage();
    showToast('Dry run reset');
    return;
  }

  // Inline two-tap confirmation instead of jarring native confirm() dialog
  if (restartArmedId !== session.id) {
    restartArmedId = session.id;
    const btn = $('#btn-restart');
    if (btn) {
      btn.classList.add('is-armed');
      btn.innerHTML = `${ICO.rotateCcw}<span>Restart?</span>`;
      btn.title = 'Click again to confirm restart';
    }
    clearTimeout(restartArmTimer);
    restartArmTimer = setTimeout(disarmRestart, 3500);
    return;
  }

  disarmRestart();
  stopVoiceListening();
  dismissActiveAlert('main');
  runtime.byClass[session.id] = {
    index: session.kind === 'conference' ? 0 : -1,
    phase: session.kind === 'conference' ? 'ready' : 'run',
    startedAt: null,
    sessionStartedAt: null,
    pausedAt: null,
    done: false,
    finishedAt: null,
    starts: {},
    talkStarts: {},
    talkEnds: {},
    qaStarts: {},
    qaEnds: {},
    skipped: {},
    adjusts: {},
    introStartedAt: null,
    introDurMs: 0,
    graceEndAt: null,
    graceReason: '',
    suppressAutoStart: session.kind === 'conference',
  };
  for (const key of [...beeped]) {
    if (key.includes(`:${session.id}:`) || key.startsWith(`${session.id}:`)) beeped.delete(key);
  }
  saveRuntime();
  renderChips();
  renderStage();
  showToast(`Restarted ${session.data.name}`);
}

/* ================= Tick Loop & Live Dynamic Updates ================= */

let renderedStandbyDateKey = null;

function tick() {
  if (IS_DISPLAY) return;
  updateQuickTimerDynamic();

  // Midnight rollover
  if (runtime.date !== todayKey()) {
    runtime = { date: todayKey(), selected: runtime.selected, byClass: {} };
    beeped.clear();
    applyDisplayPrefs();
    saveRuntime();
    renderChips();
    renderStage();
    return;
  }

  const session = currentSession();
  if (session) {
    const rt = rtFor(session.id);
    const now = Date.now();
    if (session.kind === 'class' && rt.index === -1 && !rt.done && !previewMode.active) {
      const nextDk = activeDateKeyFor(session.data, now);
      if (renderedStandbyDateKey && nextDk !== renderedStandbyDateKey) {
        renderStage();
        return;
      }
    }
    const slots = sessionSlots(session);

    // 1. Grace countdown completion (Walk-away Delay / Voice Cue)
    if (rt.phase === 'ready' && rt.graceEndAt && now >= rt.graceEndAt) {
      beginPresentationTalk();
      return;
    }

    // 2. Timed Intro auto-roll into Talk
    if (rt.phase === 'ready' && rt.introStartedAt && rt.introDurMs > 0 && now >= rt.introStartedAt + rt.introDurMs) {
      beginPresentationTalk();
      return;
    }

    // 3. Scheduled wall-clock auto-start (Classes on scheduled days, or Conferences with a set start time)
    if (!previewMode.active && sessionHasSchedule(session) && !rt.done && slots.length) {
      const startMs = +startDateFromHHMM(session.data.start);
      const endMs = startMs + sessionDurationMin(session) * 60000;
      const meetsToday = session.kind === 'conference' || classMeetsOn(session.data, new Date(now));

      if (meetsToday && now >= startMs && now < endMs) {
        if (session.kind === 'class' && rt.index === -1) {
          rt.planDateKey = isoDateKey(new Date(now));
          rt.index = 0;
          rt.sessionStartedAt = startMs;
          if (slots[0].kind === 'activity') {
            rt.phase = 'run';
            rt.startedAt = startMs;
            rt.starts[0] = startMs;
          } else {
            // Auto-start straight into Group 1 Talk at the scheduled class start time
            rt.phase = 'talk';
            rt.startedAt = startMs;
            rt.talkStarts[0] = startMs;
          }
          saveRuntime();
          renderChips();
          renderStage();
          return;
        }
        if (session.kind === 'conference' && rt.index === 0 && rt.phase === 'ready' && !rt.talkStarts[0] && !rt.graceEndAt && !rt.suppressAutoStart) {
          // Conference with an explicit start time auto-starts at that clock time
          stopVoiceListening();
          rt.sessionStartedAt = startMs;
          rt.phase = 'talk';
          rt.startedAt = startMs;
          rt.talkStarts[0] = startMs;
          saveRuntime();
          renderChips();
          renderStage();
          return;
        }
      }
    }
  }

  updateDynamic();
  broadcastDisplayState(false);
}

// Hides interior boundary clock labels whenever an adjacent segment is too
// narrow for two timestamps to sit side-by-side without overlapping (always
// preserving the outer start and end times).
function setSegTimeText(el, ms) {
  if (!el) return;
  if (!Number.isFinite(ms)) {
    if (el.dataset.hm !== '—') {
      el.dataset.hm = '—';
      el.textContent = '—';
    }
    return;
  }
  const d = new Date(ms);
  const h = String(d.getHours() % 12 || 12);
  const m = pad(d.getMinutes());
  const key = `${h}:${m}`;
  if (el.dataset.hm === key) return;
  el.dataset.hm = key;
  if (el.classList.contains('mid')) {
    el.innerHTML = `<span class="seg-time-h">${h}</span><span class="seg-time-colon">:</span><span class="seg-time-m">${m}</span>`;
  } else {
    el.textContent = key;
  }
}

function positionSegTimes() {
  const bar = $('#segbar');
  if (!bar) return;
  const barRect = bar.getBoundingClientRect();
  if (barRect.width <= 0) return;

  const regTimes = [...document.querySelectorAll('#stage .seg-time[data-i]')];
  if (regTimes.length) {
    const segs = [...bar.querySelectorAll(':scope > .seg[data-i]')];
    regTimes.forEach((el) => {
      const i = Number(el.dataset.i);
      if (i <= 0) {
        el.style.left = '0%';
      } else if (i >= segs.length) {
        el.style.left = '100%';
      } else {
        const lr = segs[i - 1]?.getBoundingClientRect();
        const rr = segs[i]?.getBoundingClientRect();
        if (lr && rr && (lr.width > 0 || rr.width > 0)) {
          const midPx = ((lr.right + rr.left) / 2) - barRect.left;
          el.style.left = `${midPx.toFixed(1)}px`;
        }
      }
    });
    return;
  }

  const presTimes = [...document.querySelectorAll('#stage .seg-time[data-pi]')];
  if (presTimes.length) {
    const blocks = [...bar.querySelectorAll(':scope > .seg[data-i], :scope > .seg-compound[data-ci], :scope > #seg-buffer')];
    presTimes.forEach((el) => {
      if (el.style.display === 'none') return;
      const idx = Number(el.dataset.pi);
      if (idx <= 0) {
        el.style.left = '0%';
      } else if (idx >= blocks.length) {
        el.style.left = '100%';
      } else {
        let lr = null;
        for (let k = idx - 1; k >= 0; k--) {
          const r = blocks[k]?.getBoundingClientRect();
          if (r && r.width > 0) { lr = r; break; }
        }
        let rr = null;
        for (let k = idx; k < blocks.length; k++) {
          const r = blocks[k]?.getBoundingClientRect();
          if (r && r.width > 0) { rr = r; break; }
        }
        if (lr && rr) {
          const midPx = ((lr.right + rr.left) / 2) - barRect.left;
          el.style.left = `${midPx.toFixed(1)}px`;
        }
      }
    });
  }
}

function segTimeVisualBounds(el) {
  const h = el.querySelector('.seg-time-h');
  const m = el.querySelector('.seg-time-m');
  if (h && m) {
    const hr = document.createRange();
    hr.selectNodeContents(h);
    const mr = document.createRange();
    mr.selectNodeContents(m);
    const hBox = hr.getBoundingClientRect();
    const mBox = mr.getBoundingClientRect();
    if (hBox.width > 0 && mBox.width > 0) return { left: hBox.left, right: mBox.right };
  }
  const r = el.getBoundingClientRect();
  return { left: r.left, right: r.right };
}

function declutterSegTimes() {
  const labels = [...document.querySelectorAll('#stage .seg-time')].filter((el) => el.style.display !== 'none');
  if (labels.length < 3) {
    labels.forEach((el) => { el.style.visibility = ''; });
    return;
  }
  labels.forEach((el) => { el.style.visibility = ''; });
  const endRect = segTimeVisualBounds(labels[labels.length - 1]);
  let lastRight = segTimeVisualBounds(labels[0]).right;
  for (let i = 1; i < labels.length - 1; i++) {
    const r = segTimeVisualBounds(labels[i]);
    if (r.left < lastRight + 6 || r.right + 6 > endRect.left) {
      labels[i].style.visibility = 'hidden';
    } else {
      lastRight = r.right;
    }
  }
}

let lastSegLayoutSig = '';

function formatSegDurCompact(ms) {
  const m = Math.round(Math.max(0, ms) / 60000);
  if (ms > 0 && ms < 60000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  return `${m}m`;
}

// Adaptive 3-tier progress bar labels:
// Tier 1: normal 1-line inside segment
// Tier 2: compact 2-line wrap inside medium-narrow segments
// Tier 3: external staggered callout pill + stem below very narrow segments (100% proportional bar)
function layoutSegLabels(force = false) {
  const bar = $('#segbar');
  const calloutsEl = $('#seg-callouts');
  if (!bar || !calloutsEl) return;
  const barRect = bar.getBoundingClientRect();
  if (barRect.width <= 0) return;

  const segs = [...bar.querySelectorAll('.seg[data-i], #seg-buffer')].filter(
    (s) => !s.classList.contains('empty') && s.style.display !== 'none'
  );
  if (!segs.length) {
    calloutsEl.classList.add('hidden');
    calloutsEl.innerHTML = '';
    calloutsEl.style.height = '';
    return;
  }

  const sig = `${Math.round(barRect.width / 2)}|${segs.map((s) => {
    const w = Math.round(s.getBoundingClientRect().width);
    const nm = s.querySelector('.seg-name')?.textContent || '';
    const st = `${s.classList.contains('current') ? 1 : 0}${s.classList.contains('done') ? 1 : 0}${s.classList.contains('warning') ? 1 : 0}${s.classList.contains('overdue') ? 1 : 0}`;
    return `${s.dataset.i || s.id}:${w}:${nm}:${st}`;
  }).join(',')}`;

  if (!force && sig === lastSegLayoutSig) {
    // Fast path: keep live duration text synced inside any existing callout pills
    calloutsEl.querySelectorAll('.seg-callout-pill').forEach((pill) => {
      const seg = pill.dataset.i != null
        ? bar.querySelector(`.seg[data-i="${pill.dataset.i}"]`)
        : (pill.dataset.segBuf ? $('#seg-buffer') : null);
      const durSpan = pill.querySelector('.seg-callout-dur');
      if (seg && durSpan && seg.dataset.tipDur) durSpan.textContent = seg.dataset.tipDur;
    });
    return;
  }
  lastSegLayoutSig = sig;

  const narrowItems = [];
  segs.forEach((seg) => {
    seg.classList.remove('is-compact', 'is-narrow', 'is-tiny');
    const nameEl = seg.querySelector('.seg-name');
    if (!nameEl) return;
    const rect = seg.getBoundingClientRect();
    const w = rect.width;
    if (w <= 0) return;

    // Tier 1: fits cleanly on 1 line
    if (w >= 48 && nameEl.scrollWidth <= nameEl.clientWidth + 1.5) return;

    // Tier 2: try compact 2-line wrap when segment is wide enough to stay readable
    if (w >= 58) {
      seg.classList.add('is-compact');
      const wrapsCleanly = nameEl.scrollWidth <= nameEl.clientWidth + 2 && nameEl.scrollHeight <= nameEl.clientHeight + 2;
      if (wrapsCleanly) return;
      seg.classList.remove('is-compact');
    }

    // Tier 3: very narrow — suppress clipped inner name and hoist to external callout pill
    seg.classList.add('is-narrow');
    if (w < 34) seg.classList.add('is-tiny');

    const stateClasses = ['current', 'done', 'warning', 'overdue']
      .filter((c) => seg.classList.contains(c))
      .join(' ');
    const isBuf = seg.id === 'seg-buffer';
    narrowItems.push({
      idx: isBuf ? '' : seg.dataset.i,
      isBuf,
      tone: seg.dataset.tone || '0',
      name: (seg.dataset.tipName || nameEl.textContent || '').trim() || 'Activity',
      dur: seg.dataset.tipDur || (seg.querySelector('.seg-dur')?.textContent || '').trim(),
      midX: (rect.left + rect.right) / 2 - barRect.left,
      stateClasses,
    });
  });

  if (!narrowItems.length) {
    calloutsEl.classList.add('hidden');
    calloutsEl.innerHTML = '';
    calloutsEl.style.height = '';
    return;
  }

  calloutsEl.classList.remove('hidden');
  calloutsEl.innerHTML = narrowItems.map((it, k) => `
    <span class="seg-callout-stem" data-k="${k}" data-tone="${esc(it.tone)}" aria-hidden="true"></span>
    <button type="button" class="seg-callout-pill ${it.stateClasses}" data-k="${k}" ${it.isBuf ? 'data-seg-buf="1"' : `data-i="${esc(it.idx)}"`} data-tone="${esc(it.tone)}">
      <span class="seg-callout-dot" aria-hidden="true"></span>
      <span class="seg-callout-name">${esc(it.name)}</span>
      ${it.dur ? `<span class="seg-callout-dur">${esc(it.dur)}</span>` : ''}
    </button>
  `).join('');

  const stemGap = 8;
  const rowGap = 5;
  const rowRights = [];
  let maxPillH = 26;

  narrowItems.forEach((it, k) => {
    const pill = calloutsEl.querySelector(`.seg-callout-pill[data-k="${k}"]`);
    const stem = calloutsEl.querySelector(`.seg-callout-stem[data-k="${k}"]`);
    if (!pill || !stem) return;
    const pw = Math.min(pill.offsetWidth, barRect.width);
    const ph = pill.offsetHeight || 25;
    if (ph > maxPillH) maxPillH = ph;

    let x = Math.max(0, Math.min(barRect.width - pw, it.midX - pw / 2));
    let row = 0;
    while (rowRights[row] != null && x < rowRights[row] + 8) {
      // Allow a small horizontal nudge (up to 18px) before staggering to the next row
      const nudged = rowRights[row] + 8;
      if (nudged - x <= 18 && nudged + pw <= barRect.width) {
        x = nudged;
        break;
      }
      row += 1;
    }

    const topY = stemGap + row * (maxPillH + rowGap);
    pill.style.left = `${x.toFixed(1)}px`;
    pill.style.top = `${topY.toFixed(1)}px`;

    const stemX = Math.max(4, Math.min(barRect.width - 4, it.midX));
    stem.style.left = `${stemX.toFixed(1)}px`;
    stem.style.height = `${(topY + 2).toFixed(1)}px`;

    rowRights[row] = x + pw;
  });

  const totalH = stemGap + rowRights.length * maxPillH + Math.max(0, rowRights.length - 1) * rowGap + 2;
  calloutsEl.style.height = `${Math.ceil(totalH)}px`;
}

function bindSegTooltips() {
  if (IS_DISPLAY) return;
  const wrap = $('#stage .segbar-wrap');
  const tip = $('#seg-tooltip');
  const bar = $('#segbar');
  if (!wrap || !tip || !bar) return;

  let activeTarget = null;

  const hideTip = () => {
    activeTarget = null;
    tip.classList.add('hidden');
  };

  const showTipFor = (el) => {
    if (segBarDragging || !el) { hideTip(); return; }
    let src = el;
    if (el.classList.contains('seg-callout-pill')) {
      src = el.dataset.segBuf ? ($('#seg-buffer') || el) : (bar.querySelector(`.seg[data-i="${el.dataset.i}"]`) || el);
    }
    const name = (src.dataset.tipName || src.querySelector('.seg-name, .seg-compound-head, .seg-callout-name')?.textContent || '').trim();
    if (!name) { hideTip(); return; }
    const dur = src.dataset.tipDur || '';
    const win = src.dataset.tipWindow || '';
    const meta = [dur, win].filter(Boolean).join(' · ');
    const tone = src.dataset.tone || '0';

    tip.dataset.tone = tone;
    tip.innerHTML = `
      <span class="seg-callout-dot" aria-hidden="true"></span>
      <span class="seg-tooltip-name">${esc(name)}</span>
      ${meta ? `<span class="seg-tooltip-meta">${esc(meta)}</span>` : ''}
    `;
    tip.classList.remove('hidden');

    const wrapRect = wrap.getBoundingClientRect();
    const anchorRect = src.getBoundingClientRect();
    const tipW = tip.offsetWidth;
    const rawLeft = (anchorRect.left + anchorRect.right) / 2 - wrapRect.left;
    const half = tipW / 2 + 4;
    const clampedLeft = Math.max(half, Math.min(wrapRect.width - half, rawLeft));

    tip.style.left = `${clampedLeft.toFixed(1)}px`;
    tip.style.top = '0px';
    activeTarget = el;
  };

  wrap.addEventListener('pointerover', (e) => {
    if (e.pointerType !== 'mouse') return;
    if (e.target.closest('.seg-handle')) { hideTip(); return; }
    const target = e.target.closest('.seg[data-i], .seg-compound[data-ci], #seg-buffer, .seg-callout-pill');
    if (!target) { hideTip(); return; }
    if (target !== activeTarget) showTipFor(target);
  });

  wrap.addEventListener('pointerout', (e) => {
    if (!activeTarget) return;
    const related = e.relatedTarget;
    if (!related || !wrap.contains(related) || related.closest('.seg-handle')) {
      hideTip();
    }
  });

  wrap.addEventListener('pointerdown', hideTip);
}

function updateDynamic() {
  if (IS_DISPLAY) return;
  const nowDate = new Date();
  const nowClock = $('#now-clock');
  if (nowClock) nowClock.innerHTML = fmtClockSmallSecHTML(nowDate);
  const nowDateEl = $('#now-date');
  if (nowDateEl) nowDateEl.textContent = fmtSubtleDate(nowDate);

  const session = currentSession();
  if (!session) {
    if (document.title !== 'Class Timer') document.title = 'Class Timer';
    updateFavicon('normal');
    return;
  }

  const rt = rtFor(session.id);
  const now = Date.now();
  const slots = sessionSlots(session);
  const card = $('#stage-card');
  let title = 'Class Timer';

  // Reset card visual signal rings
  if (card) card.classList.remove('state-warning', 'state-overdue', 'state-qa', 'state-paused', 'state-done');

  const isPaused = rt.pausedAt != null;
  const evalNow = isPaused ? rt.pausedAt : now;

  let durMs = 0;
  let elapsed = 0;
  let warning = false;
  let overdue = false;

  if (rt.done) {
    if (card) card.classList.add('state-done');
    title = isDryRunPreview(session) ? `Dry Run Done · ${session.data.name}` : `Done · ${session.data.name}`;
  } else if (rt.index === -1) {
    const preRem = $('#pre-remaining');
    if (isDryRunPreview(session)) {
      const classMs = sessionDurationMin(session) * 60000;
      if (preRem) renderBigDur(preRem, classMs);
      const pLbl = previewMode.dateKey === 'default' ? 'Default' : fmtShortISODate(previewMode.dateKey);
      title = `Preview (${pLbl}) · ${session.data.name}`;
    } else {
      const target = nextScheduledStart(session, now);
      if (preRem) renderBigDur(preRem, target - now);
      title = `in ${fmtDur(target - now)} · ${session.data.name}`;
    }
  } else if (slots[rt.index]) {
    const slot = slots[rt.index];

    if (slot.kind === 'presentation' && rt.phase === 'ready') {
      // Grace countdown live update
      const gEl = $('#grace-countdown');
      if (gEl && rt.graceEndAt) {
        gEl.textContent = Math.max(0, Math.ceil((rt.graceEndAt - now) / 1000));
      }
      // Timed intro progress bar
      if (rt.introStartedAt && rt.introDurMs > 0) {
        const el = now - rt.introStartedAt;
        const pct = Math.min(100, (el / rt.introDurMs) * 100);
        const fill = $('#intro-prog-fill');
        const rem = $('#intro-prog-rem');
        if (fill) fill.style.width = pct.toFixed(1) + '%';
        if (rem) rem.textContent = fmtDur(Math.max(0, rt.introDurMs - el));
      }
      // Scheduled conference start countdown on intro badge
      const schedRem = $('#intro-sched-rem');
      if (schedRem && sessionHasSchedule(session)) {
        const target = nextScheduledStart(session, now);
        schedRem.textContent = fmtDur(Math.max(0, target - now));
      }
      title = `Intro · ${slot.name}`;
    } else {
      durMs = currentPhaseDurMs(session, rt, evalNow);
      elapsed = Math.max(0, evalNow - rt.startedAt);
      const remaining = durMs - elapsed;
      overdue = remaining < 0;

      // Disable +add buttons if regular class activity is capped at class end
      if (slot.kind === 'activity' && session.kind === 'class' && activePlanFor(session.data).mode === 'regular') {
        const budget = actualSessionEndMs(session, rt) - rt.startedAt;
        const atCap = durMs >= budget - 500;
        document.querySelectorAll('#stage .time-add').forEach((b) => { b.disabled = atCap; });
      } else {
        document.querySelectorAll('#stage .time-add').forEach((b) => { b.disabled = false; });
      }

      // Compute pre-end warning threshold
      let warnMs = 0;
      if (slot.kind === 'presentation' && rt.phase === 'talk') {
        warnMs = (slot.talkWarnMin || 0) * 60000;
      } else if (slot.kind === 'presentation' && rt.phase === 'qa') {
        warnMs = (slot.qaWarnSec || 0) * 1000;
      } else {
        warnMs = Math.min(120000, Math.max(30000, durMs * 0.15));
      }

      warning = !overdue && warnMs > 0 && durMs > 0 && remaining <= warnMs;

      // Fire warning / end / cap chimes & visual flashes once per phase (suppressed while paused)
      const bSet = previewMode.active ? previewBeeped : beeped;
      if (!isPaused && warning) {
        const wKey = `warn:${session.id}:${rt.index}:${rt.phase}`;
        if (!bSet.has(wKey)) {
          bSet.add(wKey);
          if (slot.kind === 'presentation') warnChime();
          triggerVisualFlash('warn');
        }
      }
      if (!isPaused && overdue) {
        const eKey = `end:${session.id}:${rt.index}:${rt.phase}`;
        if (!bSet.has(eKey)) {
          bSet.add(eKey);
          const endLabel = slot.kind === 'presentation'
            ? `${slot.name} · ${rt.phase === 'qa' ? 'Q&A time up' : 'Talk time up'}`
            : `${slot.name} · Time's up`;
          chime({ label: endLabel, source: 'main' });
          triggerVisualFlash('over');
        }
      }

      // Check combined X+Y hard cap while still in Talk
      let capReached = false;
      if (slot.kind === 'presentation' && rt.phase === 'talk') {
        const capMs = (slot.talkMin + slot.qaMin) * 60000;
        capReached = elapsed >= capMs;
        if (!isPaused && capReached) {
          const cKey = `cap:${session.id}:${rt.index}:talk`;
          if (!bSet.has(cKey)) {
            bSet.add(cKey);
            capChime({ label: `${slot.name} · Total cap reached`, source: 'main' });
            triggerVisualFlash('over');
          }
        }
      }

      // Card visual signal rings
      if (card) {
        if (isPaused) card.classList.add('state-paused');
        else if (overdue) card.classList.add('state-overdue');
        else if (warning) card.classList.add('state-warning');
        else if (slot.kind === 'presentation' && rt.phase === 'qa') card.classList.add('state-qa');
      }

      // Mini-label phase pills (presentation, conference & paused clarity)
      const mini = $('#active-mini-label');
      if (mini) {
        const pausedPill = isPaused ? '<span class="phase-pill pill-paused">Paused</span>' : '';
        if (slot.kind === 'presentation') {
          const phaseText = rt.phase === 'qa' ? 'Q&A' : 'Presentation';
          const phaseClass = rt.phase === 'qa' ? 'pill-qa' : '';
          let statusPill = '';
          if (capReached) {
            statusPill = `<span class="phase-pill pill-over">Total cap (${slot.talkMin + slot.qaMin}m) reached</span>`;
          } else if (overdue) {
            statusPill = `<span class="phase-pill pill-over">${rt.phase === 'qa' ? 'Q&A time up' : 'Talk time up'}</span>`;
          } else if (warning) {
            const wLabel = rt.phase === 'qa'
              ? (slot.qaWarnSec >= 60 ? `${Math.round(slot.qaWarnSec / 60)} min left` : `${slot.qaWarnSec}s left`)
              : `${slot.talkWarnMin} min signal`;
            statusPill = `<span class="phase-pill pill-warn">${wLabel}</span>`;
          }
          mini.innerHTML = `<span class="phase-pill ${phaseClass}">${esc(slot.name)} · ${phaseText}</span>${pausedPill}${statusPill}`;
        } else {
          mini.innerHTML = pausedPill;
        }
      }

      // Main big countdown digits
      const big = $('#act-remaining');
      if (big) {
        big.classList.remove('over', 'warn', 'qa-tone', 'paused');
        if (isPaused) big.classList.add('paused');
        if (!overdue) {
          renderBigDur(big, remaining);
          if (warning) big.classList.add('warn');
          else if (slot.kind === 'presentation' && rt.phase === 'qa') big.classList.add('qa-tone');
          title = `${isPaused ? 'Paused · ' : ''}${fmtDur(remaining)} · ${slot.name}${slot.kind === 'presentation' && rt.phase === 'qa' ? ' Q&A' : ''}`;
        } else {
          renderBigDur(big, -remaining, '+');
          big.classList.add('over');
          title = `${isPaused ? 'Paused · ' : ''}+${fmtDur(-remaining)} · ${slot.name}`;
        }
      }

      // Telemetry stat pill (Presentation / Conference Q&A reserve or Talk actual)
      if (slot.kind === 'presentation') {
        const lbl = $('#left-stat-label');
        const val = $('#left-stat-val');
        const pill = $('#left-stat-pill');
        if (lbl && val) {
          val.classList.remove('over', 'warn', 'qa-tone');
          if (rt.phase === 'talk') {
            const qaLeft = liveQaReserveMs(slot, elapsed);
            const shrinking = elapsed > slot.talkMin * 60000;
            lbl.textContent = shrinking ? 'Q&A Left' : (slot.rollUnusedToQa ? 'Q&A Available' : 'Q&A Reserve');
            renderBigDur(val, qaLeft);
            if (qaLeft === 0) val.classList.add('over');
            else if (shrinking) val.classList.add('warn');
            else val.classList.add('qa-tone');
            if (pill) {
              pill.title = slot.rollUnusedToQa
                ? `Unused talk rolls into Q&A (${slot.talkMin + slot.qaMin}m total cap)`
                : `Max ${slot.qaMin}m Q&A (${slot.talkMin + slot.qaMin}m total cap)`;
            }
          } else if (rt.phase === 'qa') {
            const actualTalk = (rt.talkStarts[rt.index] != null && rt.talkEnds[rt.index] != null)
              ? Math.max(0, rt.talkEnds[rt.index] - rt.talkStarts[rt.index])
              : slot.talkMin * 60000;
            lbl.textContent = 'Talk';
            renderBigDur(val, actualTalk);
            if (actualTalk > slot.talkMin * 60000) val.classList.add('warn');
            if (pill) pill.title = `Actual talk duration (of ${slot.talkMin}m max)`;
          }
        }
      }
    }
  }

  // Session window next to title
  const windowEl = $('#class-window');
  if (windowEl) {
    if (sessionHasSchedule(session)) {
      const winStart = rt.index === -1 ? nextScheduledStart(session, now) : actualSessionStartMs(session, rt);
      const winEnd = winStart + sessionDurationMin(session) * 60000;
      windowEl.textContent = `${fmt12Date(new Date(winStart))} – ${fmt12Date(new Date(winEnd))}`;
    } else {
      const conf = session.data;
      windowEl.textContent = `${conf.talkMin}m talk + ${conf.qaMin}m Q&A`;
    }
  }

  // Right stat rail: Left in class
  const classTimeEl = $('#class-time-left');
  if (classTimeEl && session.kind === 'class') {
    const remain = actualSessionEndMs(session, rt) - now;
    renderBigDur(classTimeEl, Math.abs(remain), remain < 0 ? '+' : '');
    classTimeEl.classList.toggle('over', remain < 0);
  }

  // Update Segmented Bar (Previewing another date in Quick Plan vs live Regular / Presentation bars)
  const previewing = isPreviewingPlannerDate(session);
  if (previewing) {
    const pPlan = getEditablePlan(session.data, { mutate: false });
    const pSlots = planToSlots(pPlan);
    const pDate = (plannerDateKey !== 'default' ? parseISODate(plannerDateKey) : null) || new Date();
    const pStartMs = startOnDate(session.data, pDate);

    if (pPlan.mode === 'regular' && pSlots.length) {
      const durations = regularPlannedDurationsMs(session.data, pPlan);
      const total = Math.max(1, durations.reduce((sum, d) => sum + d, 0));
      const cumPct = [0];
      const cumMs = [0];
      durations.forEach((d) => {
        cumMs.push(cumMs[cumMs.length - 1] + d);
        cumPct.push(cumPct[cumPct.length - 1] + (d / total) * 100);
      });

      const segEls = [...document.querySelectorAll('#stage .seg')];
      segEls.forEach((seg) => {
        const i = Number(seg.dataset.i);
        const durationMs = durations[i] || 0;
        seg.style.flexBasis = (cumPct[i + 1] - cumPct[i]).toFixed(3) + '%';
        seg.dataset.tipDur = formatSegDurCompact(durationMs);
        const winStart = pStartMs + (cumMs[i] ?? 0);
        const winEnd = pStartMs + (cumMs[i + 1] ?? total);
        seg.dataset.tipWindow = `${fmtHM(winStart)}–${fmtHM(winEnd)}`;
        const dur = seg.querySelector('.seg-dur');
        if (dur) dur.innerHTML = durationSmallSecHTML(durationMs);
        const fill = seg.querySelector('.seg-fill');
        seg.classList.remove('done', 'current', 'warning', 'overdue');
        if (fill) fill.style.width = '0%';
        seg.dataset.fillPct = '0';
      });
      document.querySelectorAll('#stage .seg-time').forEach((el) => {
        const i = Number(el.dataset.i);
        const t = pStartMs + (cumMs[i] ?? total);
        setSegTimeText(el, t);
        el.style.left = (cumPct[i] ?? 100).toFixed(3) + '%';
      });
      positionSegTimes();
      declutterSegTimes();
      layoutSegLabels();

      const barEl = $('#segbar');
      const barRect = barEl ? barEl.getBoundingClientRect() : null;
      document.querySelectorAll('#stage .seg-handle[data-handle]').forEach((h) => {
        const idx = Number(h.dataset.handle);
        const leftSeg = segEls[idx];
        const rightSeg = segEls[idx + 1];
        if (barRect && barRect.width > 0 && leftSeg && rightSeg) {
          const lr = leftSeg.getBoundingClientRect();
          const rr = rightSeg.getBoundingClientRect();
          h.style.left = `${(((lr.right + rr.left) / 2) - barRect.left).toFixed(1)}px`;
        } else if (cumPct[idx + 1] != null) {
          h.style.left = cumPct[idx + 1].toFixed(3) + '%';
        }
      });
    } else if (pSlots.length) {
      const domHasAnn = Boolean($('#stage .seg[data-i="0"]'));
      const renderSlots = (segBarDragging && domHasAnn && pSlots[0]?.kind !== 'activity')
        ? [{ kind: 'activity', id: 'ann', name: pPlan.presentations.announceName || 'Announcements', min: 0, fill: false }, ...pSlots]
        : pSlots;
      const showBuffer = pPlan.presentations.showBuffer !== false;
      const slotDurs = renderSlots.map((s) => (s.kind === 'activity' ? (s.min || 0) * 60000 : ((s.talkMin || 0) + (s.qaMin || 0)) * 60000));
      const sumSlots = slotDurs.reduce((acc, d) => acc + d, 0);
      const classDurMs = sessionDurationMin(session) * 60000;
      const bufMs = showBuffer ? Math.max(0, classDurMs - sumSlots) : 0;
      const totalMs = Math.max(1, sumSlots + bufMs);
      const allDurs = showBuffer ? [...slotDurs, bufMs] : slotDurs;
      const cumPct = [0];
      const cumMs = [0];
      allDurs.forEach((d) => {
        cumMs.push(cumMs[cumMs.length - 1] + d);
        cumPct.push(cumPct[cumPct.length - 1] + (d / totalMs) * 100);
      });

      const bufEl = $('#seg-buffer');
      if (bufEl) {
        bufEl.style.flexBasis = ((bufMs / totalMs) * 100).toFixed(3) + '%';
        bufEl.classList.toggle('empty', bufMs <= 500);
        const bufDurEl = $('#seg-buffer-dur');
        if (bufDurEl) bufDurEl.innerHTML = durationSmallSecHTML(bufMs);
      }

      document.querySelectorAll('#stage .seg[data-i]').forEach((seg) => {
        const i = Number(seg.dataset.i);
        seg.style.flexBasis = ((slotDurs[i] / totalMs) * 100).toFixed(3) + '%';
        seg.classList.toggle('empty', slotDurs[i] <= 0);
        seg.dataset.tipDur = formatSegDurCompact(slotDurs[i]);
        seg.dataset.tipWindow = `${fmtHM(pStartMs + (cumMs[i] ?? 0))}–${fmtHM(pStartMs + (cumMs[i + 1] ?? totalMs))}`;
        const durEl = seg.querySelector('.seg-dur');
        if (durEl) durEl.innerHTML = durationSmallSecHTML(slotDurs[i]);
        const fill = seg.querySelector('.seg-fill');
        seg.classList.remove('done', 'current', 'warning', 'overdue');
        if (fill) fill.style.width = '0%';
        seg.dataset.fillPct = '0';
      });

      document.querySelectorAll('#stage .seg-compound[data-ci]').forEach((comp) => {
        const i = Number(comp.dataset.ci);
        comp.style.flexBasis = ((slotDurs[i] / totalMs) * 100).toFixed(3) + '%';
        comp.style.display = '';
        comp.classList.remove('current');
        comp.querySelectorAll('.seg-sub').forEach((subEl) => {
          subEl.classList.remove('done', 'current', 'warning', 'overdue');
          const f = subEl.querySelector('.seg-fill');
          if (f) f.style.width = '0%';
          subEl.dataset.fillPct = '0';
        });
      });

      document.querySelectorAll('#stage .seg-time[data-pi]').forEach((el) => {
        const idx = Number(el.dataset.pi);
        const hideZeroBuf = showBuffer && bufMs <= 500 && idx === renderSlots.length;
        el.style.display = hideZeroBuf ? 'none' : '';
        setSegTimeText(el, pStartMs + (cumMs[idx] ?? totalMs));
        el.style.left = (cumPct[idx] ?? 100).toFixed(3) + '%';
      });
      positionSegTimes();
      declutterSegTimes();
      layoutSegLabels();

      const presAnnH = $('#stage .seg-handle[data-pres-ann-handle]');
      if (presAnnH) {
        const barEl = $('#segbar');
        const barRect = barEl ? barEl.getBoundingClientRect() : null;
        const leftSeg = $('#stage .seg[data-i="0"]');
        const rightComp = $('#stage .seg-compound[data-ci="1"]');
        if (barRect && barRect.width > 0 && leftSeg && rightComp && slotDurs[0] > 0) {
          const lr = leftSeg.getBoundingClientRect();
          const rr = rightComp.getBoundingClientRect();
          presAnnH.style.left = `${(((lr.right + rr.left) / 2) - barRect.left).toFixed(1)}px`;
        } else {
          presAnnH.style.left = `${(cumPct[1] ?? 0).toFixed(3)}%`;
        }
      }
    }
  } else if (slots.length) {
    if (session.kind === 'class' && activePlanFor(session.data).mode === 'regular') {
      const proj = projectRegularSchedule(session.data, rt, evalNow);
      const n = slots.length;
      const durations = proj.win.map((w) => Math.max(0, w.e - w.s));
      const total = Math.max(1, durations.reduce((sum, d) => sum + d, 0));
      const cumPct = [0];
      durations.forEach((d) => cumPct.push(cumPct[cumPct.length - 1] + (d / total) * 100));

      const segEls = [...document.querySelectorAll('#stage .seg')];
      segEls.forEach((seg) => {
        const i = Number(seg.dataset.i);
        const durationMs = durations[i];
        seg.style.flexBasis = (cumPct[i + 1] - cumPct[i]).toFixed(3) + '%';
        seg.dataset.tipDur = formatSegDurCompact(durationMs);
        if (proj.win[i]) seg.dataset.tipWindow = `${fmtHM(proj.win[i].s)}–${fmtHM(proj.win[i].e)}`;
        const dur = seg.querySelector('.seg-dur');
        if (dur) dur.innerHTML = durationSmallSecHTML(durationMs);
        const fill = seg.querySelector('.seg-fill');
        seg.classList.remove('done', 'current', 'warning', 'overdue');
        if (rt.done || (rt.index >= 0 && i < rt.index)) {
          seg.classList.add('done');
          fill.style.width = '100%';
          seg.dataset.fillPct = '1';
        } else if (!rt.done && i === rt.index) {
          seg.classList.add('current');
          if (overdue) seg.classList.add('overdue');
          else if (warning) seg.classList.add('warning');
          const frac = overdue ? 1 : (durMs > 0 ? Math.min(1, Math.max(0, elapsed / durMs)) : 1);
          fill.style.width = (frac * 100).toFixed(2) + '%';
          seg.dataset.fillPct = frac.toFixed(4);
          seg.dataset.paused = isPaused ? '1' : '0';
        } else {
          fill.style.width = '0%';
          seg.dataset.fillPct = '0';
        }
      });

      document.querySelectorAll('#stage .seg-time').forEach((el) => {
        const i = Number(el.dataset.i);
        const t = i < n ? proj.win[i].s : proj.win[n - 1].e;
        setSegTimeText(el, t);
        el.style.left = cumPct[i].toFixed(3) + '%';
      });
      positionSegTimes();
      declutterSegTimes();
      layoutSegLabels();

      // Center cutout drag dividers precisely inside the 5px gap between rounded pills
      const barEl = $('#segbar');
      const barRect = barEl ? barEl.getBoundingClientRect() : null;
      document.querySelectorAll('#stage .seg-handle[data-handle]').forEach((h) => {
        const idx = Number(h.dataset.handle);
        const leftSeg = segEls[idx];
        const rightSeg = segEls[idx + 1];
        if (barRect && barRect.width > 0 && leftSeg && rightSeg) {
          const lr = leftSeg.getBoundingClientRect();
          const rr = rightSeg.getBoundingClientRect();
          const midPx = ((lr.right + rr.left) / 2) - barRect.left;
          h.style.left = `${midPx.toFixed(1)}px`;
        } else if (cumPct[idx + 1] != null) {
          h.style.left = cumPct[idx + 1].toFixed(3) + '%';
        }
      });

      const driftEl = $('#drift');
      if (driftEl) {
        const mins = Math.round(proj.drift / 60000);
        driftEl.classList.remove('behind', 'ahead');
        if (rt.index >= 0 && !rt.done && Math.abs(mins) >= 1) {
          driftEl.textContent = `${fmtDriftMin(Math.abs(mins))} ${mins > 0 ? 'behind' : 'early'}`;
          driftEl.classList.add(mins > 0 ? 'behind' : 'ahead');
        } else {
          driftEl.textContent = '';
        }
      }
    } else {
      // Presentation Day & Senior Conference live segment sizing, buffer & fills
      const activePresPlan = session.kind === 'class' ? activePlanFor(session.data) : null;
      const isClassPres = Boolean(activePresPlan && activePresPlan.mode === 'presentations');
      const showBuffer = isClassPres && activePresPlan.presentations.showBuffer !== false;
      const proj = projectPresentationSchedule(session, rt, evalNow);
      const slotDurs = proj.win.map((w, i) => (rt.skipped[i] ? 0 : Math.max(0, w.e - w.s)));
      const bufMs = showBuffer ? proj.bufferMs : 0;
      const totalMs = Math.max(1, slotDurs.reduce((acc, d) => acc + d, 0) + bufMs);

      if (isClassPres) {
        const allDurs = showBuffer ? [...slotDurs, bufMs] : slotDurs;
        const cumPct = [0];
        allDurs.forEach((d) => cumPct.push(cumPct[cumPct.length - 1] + (d / totalMs) * 100));

        // Update projected clock boundary labels above the presentation bar
        const boundTimes = [];
        for (let i = 0; i < slots.length; i++) boundTimes.push(proj.win[i].s);
        const lastSlotEnd = slots.length ? proj.win[slots.length - 1].e : proj.classEnd;
        if (showBuffer) {
          boundTimes.push(lastSlotEnd);
          boundTimes.push(Math.max(lastSlotEnd, proj.classEnd));
        } else {
          boundTimes.push(lastSlotEnd);
        }

        document.querySelectorAll('#stage .seg-time[data-pi]').forEach((el) => {
          const idx = Number(el.dataset.pi);
          const pct = cumPct[idx] ?? 100;
          // Hide redundant label when buffer has shrunk to 0 (avoids overlap with end time)
          const hideZeroBuf = showBuffer && bufMs <= 500 && idx === slots.length;
          const hideSkipped = idx > 0 && idx < slots.length && rt.skipped[idx - 1];
          el.style.display = (hideZeroBuf || hideSkipped) ? 'none' : '';
          setSegTimeText(el, boundTimes[idx]);
          el.style.left = pct.toFixed(3) + '%';
        });

        // Update live Buffer segment width & remaining duration
        const bufEl = $('#seg-buffer');
        if (bufEl) {
          const bufPct = (bufMs / totalMs) * 100;
          bufEl.style.flexBasis = bufPct.toFixed(3) + '%';
          bufEl.classList.toggle('empty', bufMs <= 500);
          bufEl.dataset.tipName = 'Buffer';
          bufEl.dataset.tipDur = formatSegDurCompact(bufMs);
          if (bufMs > 500) bufEl.dataset.tipWindow = `${fmtHM(lastSlotEnd)}–${fmtHM(Math.max(lastSlotEnd, proj.classEnd))}`;
          else delete bufEl.dataset.tipWindow;
          const bufDurEl = $('#seg-buffer-dur');
          if (bufDurEl) bufDurEl.innerHTML = durationSmallSecHTML(bufMs);
        }
      }

      document.querySelectorAll('#stage .seg[data-i]').forEach((seg) => {
        const i = Number(seg.dataset.i);
        if (isClassPres) {
          seg.style.flexBasis = ((slotDurs[i] / totalMs) * 100).toFixed(3) + '%';
          seg.dataset.tipDur = formatSegDurCompact(slotDurs[i]);
          if (proj.win[i]) seg.dataset.tipWindow = `${fmtHM(proj.win[i].s)}–${fmtHM(proj.win[i].e)}`;
          const durEl = seg.querySelector('.seg-dur');
          if (durEl) durEl.innerHTML = durationSmallSecHTML(slotDurs[i]);
        }
        const fill = seg.querySelector('.seg-fill');
        seg.classList.remove('done', 'current', 'warning', 'overdue');
        if (rt.done || (rt.index >= 0 && i < rt.index)) {
          seg.classList.add('done');
          fill.style.width = '100%';
          seg.dataset.fillPct = '1';
        } else if (!rt.done && i === rt.index) {
          seg.classList.add('current');
          if (overdue) seg.classList.add('overdue');
          else if (warning) seg.classList.add('warning');
          const frac = overdue ? 1 : (durMs > 0 ? Math.min(1, Math.max(0, elapsed / durMs)) : 1);
          fill.style.width = (frac * 100).toFixed(2) + '%';
          seg.dataset.fillPct = frac.toFixed(4);
          seg.dataset.paused = isPaused ? '1' : '0';
        } else {
          fill.style.width = '0%';
          seg.dataset.fillPct = '0';
        }
      });

      document.querySelectorAll('#stage .seg-compound[data-ci]').forEach((comp) => {
        const i = Number(comp.dataset.ci);
        comp.style.flexBasis = ((slotDurs[i] / totalMs) * 100).toFixed(3) + '%';
        comp.style.display = rt.skipped[i] ? 'none' : '';
        comp.classList.toggle('current', !rt.done && i === rt.index);
        comp.dataset.tipDur = formatSegDurCompact(slotDurs[i]);
        if (proj.win[i]) comp.dataset.tipWindow = `${fmtHM(proj.win[i].s)}–${fmtHM(proj.win[i].e)}`;
        const talkSub = comp.querySelector('[data-sub="talk"]');
        const qaSub = comp.querySelector('[data-sub="qa"]');

        // Live-adjust Talk and Q&A sub-segment widths & labels (early finish,
        // unused-time roll-over, overrun shrinkage, or completed actuals).
        const sub = proj.subs[i];
        if (sub && !rt.skipped[i]) {
          const subTotal = Math.max(1, sub.talkMs + sub.qaMs);
          if (talkSub) {
            talkSub.style.flexBasis = ((sub.talkMs / subTotal) * 100).toFixed(3) + '%';
            const td = talkSub.querySelector('.seg-dur');
            if (td) td.innerHTML = durationSmallSecHTML(sub.talkMs);
          }
          if (qaSub) {
            const hideQa = sub.qaMs <= 500 && !(!rt.done && i === rt.index && rt.phase === 'qa');
            qaSub.style.display = hideQa ? 'none' : '';
            qaSub.style.flexBasis = ((sub.qaMs / subTotal) * 100).toFixed(3) + '%';
            const qd = qaSub.querySelector('.seg-dur');
            if (qd) qd.innerHTML = durationSmallSecHTML(sub.qaMs);
          }
        }

        const updateSub = (el, isDone, isCur) => {
          if (!el) return;
          const fill = el.querySelector('.seg-fill');
          el.classList.remove('done', 'current', 'warning', 'overdue');
          if (rt.skipped[i]) {
            fill.style.width = '0%';
            return;
          }
          if (isDone) {
            el.classList.add('done');
            fill.style.width = '100%';
            el.dataset.fillPct = '1';
          } else if (isCur) {
            el.classList.add('current');
            if (overdue) el.classList.add('overdue');
            else if (warning) el.classList.add('warning');
            const frac = overdue ? 1 : (durMs > 0 ? Math.min(1, Math.max(0, elapsed / durMs)) : 1);
            fill.style.width = (frac * 100).toFixed(2) + '%';
            el.dataset.fillPct = frac.toFixed(4);
            el.dataset.paused = isPaused ? '1' : '0';
          } else {
            fill.style.width = '0%';
            el.dataset.fillPct = '0';
          }
        };

        const pastSlot = rt.done || (rt.index >= 0 && i < rt.index);
        const isCurSlot = !rt.done && i === rt.index;
        updateSub(talkSub, pastSlot || (isCurSlot && rt.phase === 'qa'), isCurSlot && rt.phase === 'talk');
        updateSub(qaSub, pastSlot, isCurSlot && rt.phase === 'qa');
      });

      const livePresAnnH = $('#stage .seg-handle[data-pres-ann-handle]');
      if (livePresAnnH && isClassPres) {
        const barEl = $('#segbar');
        const barRect = barEl ? barEl.getBoundingClientRect() : null;
        const leftSeg = $('#stage .seg[data-i="0"]');
        const rightComp = $('#stage .seg-compound[data-ci="1"]');
        if (barRect && barRect.width > 0 && leftSeg && rightComp && slotDurs[0] > 0) {
          const lr = leftSeg.getBoundingClientRect();
          const rr = rightComp.getBoundingClientRect();
          livePresAnnH.style.left = `${(((lr.right + rr.left) / 2) - barRect.left).toFixed(1)}px`;
        } else {
          livePresAnnH.style.left = `${((slotDurs[0] || 0) / totalMs * 100).toFixed(3)}%`;
        }
      }

      const driftEl = $('#drift');
      if (driftEl) {
        driftEl.classList.remove('behind', 'ahead');
        const activeSlot = rt.index >= 0 && !rt.done ? slots[rt.index] : null;
        if (activeSlot && activeSlot.kind === 'presentation') {
          driftEl.textContent = `${activeSlot.talkMin}m Talk + ${activeSlot.qaMin}m Q&A · ${activeSlot.rollUnusedToQa ? 'Roll unused' : 'Strict Q&A max'}`;
        } else {
          driftEl.textContent = '';
        }
      }
    }
  }

  const favState = rt.done ? 'done'
    : (rt.index >= 0 && isPaused) ? 'paused'
    : (rt.index >= 0 && overdue) ? 'overdue'
    : (rt.index >= 0 && warning) ? 'warning'
    : (rt.index >= 0 && slots[rt.index]?.kind === 'presentation' && rt.phase === 'qa') ? 'qa'
    : 'normal';
  updateFavicon(favState);

  if (document.title !== title) document.title = title;
  positionSegTimes();
  declutterSegTimes();
  layoutSegLabels();
  ensureBarShaderLoop();
}

/* ================= Settings Panel ================= */

let setupArmedKey = null;
let setupArmTimer = null;
let setupArmedBtn = null;
let setupArmedRestore = null;

function disarmSetupAction() {
  clearTimeout(setupArmTimer);
  setupArmTimer = null;
  if (setupArmedBtn && setupArmedRestore) {
    setupArmedBtn.classList.remove('is-armed');
    setupArmedBtn.innerHTML = setupArmedRestore.html;
    setupArmedBtn.title = setupArmedRestore.title;
  }
  setupArmedKey = null;
  setupArmedBtn = null;
  setupArmedRestore = null;
}

function confirmSetupTwoTap(key, btn, armedLabel) {
  if (setupArmedKey === key) {
    disarmSetupAction();
    return true;
  }
  disarmSetupAction();
  setupArmedKey = key;
  setupArmedBtn = btn;
  setupArmedRestore = { html: btn.innerHTML, title: btn.title };
  btn.classList.add('is-armed');
  btn.innerHTML = `<span>${esc(armedLabel)}</span>`;
  btn.title = 'Click again to confirm';
  setupArmTimer = setTimeout(disarmSetupAction, 3500);
  return false;
}

function syncDisplayTogglesFromPrefs() {
  const optAwake = $('#opt-keep-awake');
  const optDim = $('#opt-dim-fs');
  const optWarn = $('#opt-warn-chime');
  const optFlash = $('#opt-visual-flash');
  const optRoll = $('#opt-roll-digits');
  const optAura = $('#opt-phase-aura');
  const optColorArc = $('#opt-color-arc');
  if (optAwake) optAwake.checked = Boolean(prefs.keepAwake);
  if (optDim) optDim.checked = Boolean(prefs.dimFs);
  if (optWarn) optWarn.checked = Boolean(prefs.warnChime);
  if (optFlash) optFlash.checked = prefs.visualFlash !== false;
  if (optRoll) optRoll.checked = prefs.rollDigits !== false;
  if (optAura) optAura.checked = prefs.phaseAura !== false;
  if (optColorArc) optColorArc.checked = prefs.colorArc !== false;
}

function applyImportedPrefs(rawPrefs) {
  if (!rawPrefs || typeof rawPrefs !== 'object') return false;
  const defaults = defaultPrefs();
  let changed = false;
  SYNCABLE_PREF_KEYS.forEach((k) => {
    if (rawPrefs[k] !== undefined && typeof rawPrefs[k] === typeof defaults[k] && prefs[k] !== rawPrefs[k]) {
      prefs[k] = rawPrefs[k];
      changed = true;
    }
  });
  if (!changed) return false;
  savePrefs();
  applyTheme();
  applyDisplayPrefs();
  updateSoundButton();
  syncDisplayTogglesFromPrefs();
  document.body.classList.toggle('dim-fs', Boolean(prefs.dimFs));
  if (prefs.keepAwake) ensureWakeLock();
  else releaseWakeLock();
  renderTimerFontPicker();
  renderBarStylePicker();
  renderSoundSettings();
  broadcastDisplayState(true);
  return true;
}

function setSettingsTab(tab) {
  const valid = ['schedule', 'display', 'templates', 'sync'];
  settingsTab = valid.includes(tab) ? tab : 'schedule';
  disarmSetupAction();
  document.querySelectorAll('#setup-tabs .setup-tab').forEach((b) => {
    const active = b.dataset.stab === settingsTab;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('#panel-body .setup-pane').forEach((p) => {
    p.classList.toggle('hidden', p.dataset.spane !== settingsTab);
  });
  if (settingsTab === 'display') {
    syncDisplayTogglesFromPrefs();
    renderTimerFontPicker();
    renderBarStylePicker();
    renderSoundSettings();
    ensureBarShaderLoop();
  }
}

function openSettings({ focusSync = false, tab = null } = {}) {
  renderSettings();
  const targetTab = tab || (focusSync ? 'sync' : settingsTab);
  setSettingsTab(targetTab);
  $('#settings-overlay').classList.remove('hidden');
  if (settingsTab === 'display') ensureBarShaderLoop();
  if (focusSync) {
    setTimeout(() => { ($('#sync-gist-url') || $('#sync-token'))?.focus(); }, 120);
  }
}

function closeSettings() {
  disarmSetupAction();
  dismissActiveAlert('test');
  $('#settings-overlay').classList.add('hidden');
}

function renderSettings() {
  const todayIso = isoDateKey();
  const daysEqual = (a, b) => a.length === b.length && a.every((v, idx) => v === b[idx]);
  const classesList = $('#classes-list');
  classesList.innerHTML = config.classes.map((c) => {
    const days = classDays(c);
    const isMWF = daysEqual(days, [1, 3, 5]);
    const isTuTh = daysEqual(days, [2, 4]);
    const isWeekdays = daysEqual(days, [1, 2, 3, 4, 5]);
    const datedCount = c.datedPlans ? Object.keys(c.datedPlans).filter((dk) => dk >= todayIso).length : 0;
    return `
      <div class="class-card" data-class="${c.id}">
        <div class="class-card-top">
          <input class="in" data-field="cls-name" value="${esc(c.name)}" placeholder="Class name" aria-label="Class name">
          <input class="in" data-field="cls-start" type="time" value="${c.start}" aria-label="Start time">
          <span class="class-dur-wrap">
            <input class="in" data-field="cls-dur" type="number" min="1" placeholder="60" value="${c.durationMin ?? ''}" title="Class duration in minutes" aria-label="Duration minutes">
            <span class="unit">m</span>
          </span>
          <select class="in" data-field="cls-mode" aria-label="Default plan mode">
            <option value="regular" ${c.plan.mode === 'regular' ? 'selected' : ''}>Regular</option>
            <option value="presentations" ${c.plan.mode === 'presentations' ? 'selected' : ''}>Presentations</option>
          </select>
          <button type="button" class="icon-btn del" data-action="del-class" title="Remove class">${ICO.x}</button>
        </div>
        <div class="class-card-foot">
          <div class="class-days">
            ${DAY_NAMES.map((name, day) => `
              <button type="button" class="day-btn${days.includes(day) ? ' active' : ''}" data-action="toggle-day" data-day="${day}" title="${name}">${name[0]}</button>`).join('')}
          </div>
          <div class="day-preset-group">
            <button type="button" class="day-preset ${isMWF ? 'active' : ''}" data-action="set-days" data-days="1,3,5">MWF</button>
            <button type="button" class="day-preset ${isTuTh ? 'active' : ''}" data-action="set-days" data-days="2,4">TuTh</button>
            <button type="button" class="day-preset ${isWeekdays ? 'active' : ''}" data-action="set-days" data-days="1,2,3,4,5">M–F</button>
            ${datedCount ? `<span class="date-plan-badge" title="Upcoming date-specific plans scheduled">${datedCount} dated</span>` : ''}
          </div>
        </div>
      </div>`;
  }).join('') || '<p class="muted">No classes yet. Click <strong>+ New class</strong> above to add one.</p>';

  const confList = $('#conferences-list');
  confList.innerHTML = config.conferences.map((conf) => `
    <div class="conf-setup-row" data-conf="${conf.id}">
      ${ICO.gradCap}
      <input class="in" data-field="sconf-name" value="${esc(conf.name)}" placeholder="Conference name">
      <input class="in" style="max-width:7.2rem;flex:0 0 auto" data-field="sconf-start" type="time" value="${esc(conf.start || '')}" title="Optional auto-start time">
      <span class="unit">${conf.talkMin}m + ${conf.qaMin}m · ${conf.speakers.length} speaker${conf.speakers.length === 1 ? '' : 's'}</span>
      <button type="button" class="icon-btn del" data-action="del-conf" title="Remove conference">${ICO.x}</button>
    </div>`).join('') || '<p class="muted">No conferences yet. Click <strong>+ New conference</strong> above to add one.</p>';

  const setsList = $('#sets-list');
  const activeCls = currentSession()?.kind === 'class' ? currentSession().data : null;
  const tplSuggests = computeHistorySuggestions(activeCls).frequentActivities.slice(0, 5);
  const tplSuggestHTML = tplSuggests.length ? `
    <div class="plan-row-suggest" aria-label="Frequent activities">
      <span class="plan-row-suggest-lbl">Quick pick</span>
      ${tplSuggests.map((fa) => `
        <button type="button" class="plan-suggest-chip" data-action="fill-row-suggest" data-name="${esc(fa.name)}" data-min="${fa.min}" data-fill="${fa.fill ? '1' : '0'}">
          <span>${esc(fa.name)}</span>
          <span class="unit">${fa.fill ? 'Rest' : `${fa.min}m`}</span>
        </button>`).join('')}
    </div>` : '';

  const renderTplInsertGap = (total, idx) => {
    const title = idx === 0
      ? 'Insert activity at top'
      : (idx === total ? 'Add activity at end' : 'Insert activity here');
    const pill = idx === 0 ? 'Insert at top' : (idx === total ? 'Add at end' : 'Insert');
    return `
      <div class="plan-insert-gap" data-gap="${idx}">
        <button type="button" class="plan-insert-btn" data-action="insert-act" data-insert-at="${idx}" title="${title}" aria-label="${title}">
          <span class="plan-insert-line"></span>
          <span class="plan-insert-pill">${ICO.plus}<span>${pill}</span></span>
          <span class="plan-insert-line"></span>
        </button>
      </div>`;
  };

  setsList.innerHTML = config.activitySets.map((s) => {
    enforceLastFill(s.activities);
    const total = s.activities.reduce((sum, a, idx) => sum + (idx === s.activities.length - 1 ? 0 : (a.min || 0)), 0);
    const isOpen = expandedTemplateIds.has(s.id);
    const count = s.activities.length;
    return `
      <div class="set-card" data-set="${s.id}">
        <div class="set-head">
          <input class="in set-name" data-field="set-name" value="${esc(s.name)}" placeholder="Template name">
          <span class="set-total">${count} item${count === 1 ? '' : 's'} · ${count > 1 ? `${total}m + Rest` : 'Rest'}</span>
          <button type="button" class="btn xs ${isOpen ? 'accent-outline' : 'ghost'}" data-action="toggle-set-edit">${isOpen ? 'Done' : 'Edit'}</button>
          <button type="button" class="icon-btn del" data-action="del-set" title="Delete template">${ICO.x}</button>
        </div>
        ${isOpen ? `
          <div class="set-acts plan-rows plan-rows-editable" data-set-id="${s.id}">
            ${renderTplInsertGap(count, 0)}
            ${s.activities.map((a, i) => `
              <div class="plan-row${!(a.name || '').trim() ? ' is-empty' : ''}" data-act="${a.id}">
                <button type="button" class="plan-drag-handle" title="Drag to reorder (or Alt+↑/↓)" aria-label="Drag to reorder">${ICO.grip}</button>
                <span class="plan-tone-dot" data-tone="${i % 4}" aria-hidden="true"></span>
                <input class="in plan-name" data-field="act-name" value="${esc(a.name)}" placeholder="Activity name" title="Enter inserts below · Alt+↑/↓ reorders">
                ${i === count - 1
                  ? `<span class="rest-badge" title="The last activity automatically fills the remaining class time">Rest</span>`
                  : `<span class="plan-min-stepper">
                       <button type="button" class="plan-step-btn" data-action="step-act-min" data-delta="-1" title="Decrease 1m (Shift: −5m)" aria-label="Decrease minutes">−</button>
                       <input class="in plan-min" data-field="act-min" type="number" min="1" value="${a.min}" title="Enter inserts below · Alt+↑/↓ reorders">
                       <span class="unit">m</span>
                       <button type="button" class="plan-step-btn" data-action="step-act-min" data-delta="1" title="Increase 1m (Shift: +5m)" aria-label="Increase minutes">+</button>
                     </span>`
                }
                <div class="row-btn-group">
                  <button type="button" class="icon-btn" data-action="dup-act" title="Duplicate activity">${ICO.copy}</button>
                  <button type="button" class="icon-btn del" data-action="del-act" title="Remove activity" ${count <= 1 ? 'disabled' : ''}>${ICO.x}</button>
                </div>
                ${tplSuggestHTML}
              </div>
              ${renderTplInsertGap(count, i + 1)}`).join('')}
          </div>` : ''}
      </div>`;
  }).join('') || '<p class="muted">No saved templates yet. Create one here or click <strong>Save template</strong> inside <strong>Plan</strong>.</p>';

  bindPlanRowDrag(setsList, (fromIdx, insertAt, list) => {
    const tpl = config.activitySets.find((s) => s.id === list.dataset.setId);
    if (!tpl || fromIdx < 0 || fromIdx >= tpl.activities.length) return;
    const [moved] = tpl.activities.splice(fromIdx, 1);
    tpl.activities.splice(insertAt, 0, moved);
    enforceLastFill(tpl.activities, { prevRestMin: 10 });
    refreshAfterConfigChange({ structural: true });
  });

  if (pendingFocusSetupSel) {
    const sel = pendingFocusSetupSel;
    pendingFocusSetupSel = null;
    const focusEl = $('#panel-body')?.querySelector(sel);
    if (focusEl) {
      focusEl.focus();
      if (typeof focusEl.select === 'function') focusEl.select();
    }
  }

  const dataSum = $('#data-summary');
  if (dataSum) {
    const syncText = isSyncConnected() ? (sync.token ? ' · two-way Gist sync active' : ' · read-only Gist connected') : ' · stored locally in this browser';
    dataSum.textContent = `${config.classes.length} class${config.classes.length === 1 ? '' : 'es'} · ${config.conferences.length} conference${config.conferences.length === 1 ? '' : 's'} · ${config.activitySets.length} template${config.activitySets.length === 1 ? '' : 's'} · ${historyLog.length} logged run${historyLog.length === 1 ? '' : 's'}${syncText}.`;
  }

  renderSyncPanel();
}

function refreshAfterConfigChange({ structural = false } = {}) {
  sanitizeRuntime();
  markConfigChanged();
  if (structural && !$('#settings-overlay').classList.contains('hidden')) renderSettings();
  renderChips();
  renderStage();
}

function handleSettingsClick(e) {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const setEl = btn.closest('[data-set]');
  const actEl = btn.closest('[data-act]');
  const classEl = btn.closest('[data-class]');
  const confEl = btn.closest('[data-conf]');
  const set = setEl && config.activitySets.find((s) => s.id === setEl.dataset.set);
  const cls = classEl && config.classes.find((c) => c.id === classEl.dataset.class);

  let undoToastMsg = null;

  if (action === 'toggle-set-edit' && set) {
    if (expandedTemplateIds.has(set.id)) expandedTemplateIds.delete(set.id);
    else expandedTemplateIds.add(set.id);
    renderSettings();
    return;
  } else if (action === 'insert-act' && set) {
    const rawIdx = Number(btn.dataset.insertAt);
    const insertAt = Number.isFinite(rawIdx)
      ? Math.max(0, Math.min(set.activities.length, rawIdx))
      : set.activities.length;
    const item = { id: uid(), name: '', min: 10, fill: false };
    set.activities.splice(insertAt, 0, item);
    enforceLastFill(set.activities, { prevRestMin: 10 });
    pendingFocusSetupSel = `[data-set="${set.id}"] .plan-row[data-act="${item.id}"] .plan-name`;
  } else if (action === 'step-act-min' && set && actEl) {
    const act = set.activities.find((a) => a.id === actEl.dataset.act);
    if (!act || act.fill) return;
    const delta = (Number(btn.dataset.delta) || 0) * (e.shiftKey ? 5 : 1);
    act.min = Math.max(1, Math.min(240, (act.min || 1) + delta));
  } else if (action === 'fill-row-suggest' && set && actEl) {
    const act = set.activities.find((a) => a.id === actEl.dataset.act);
    if (!act) return;
    const isFill = btn.dataset.fill === '1';
    act.name = btn.dataset.name || 'Activity';
    if (!act.fill) {
      act.min = isFill ? 10 : Math.max(1, Number(btn.dataset.min) || 5);
    }
    enforceLastFill(set.activities);
  } else if (action === 'dup-act' && set && actEl) {
    const idx = set.activities.findIndex((a) => a.id === actEl.dataset.act);
    if (idx < 0) return;
    const act = set.activities[idx];
    const copy = {
      id: uid(),
      name: (act.name || '').trim() || 'Activity',
      min: act.fill ? 10 : Math.max(1, act.min || 5),
      fill: false,
    };
    set.activities.splice(idx + 1, 0, copy);
    enforceLastFill(set.activities, { prevRestMin: 10 });
    pendingFocusSetupSel = `[data-set="${set.id}"] .plan-row[data-act="${copy.id}"] .plan-name`;
  } else if (action === 'del-act' && set && actEl && set.activities.length > 1) {
    const removed = set.activities.find((a) => a.id === actEl.dataset.act);
    const removedName = (removed && (removed.name || '').trim()) || 'Activity';
    pushTemplateUndo(`remove "${removedName}"`);
    set.activities = set.activities.filter((a) => a.id !== actEl.dataset.act);
    enforceLastFill(set.activities);
    undoToastMsg = `Removed "${removedName}"`;
  } else if (action === 'del-set' && set) {
    e.stopPropagation();
    if (!confirmSetupTwoTap(`del-set:${set.id}`, btn, 'Delete?')) return;
    pushTemplateUndo(`delete template "${set.name}"`);
    expandedTemplateIds.delete(set.id);
    config.activitySets = config.activitySets.filter((s) => s.id !== set.id);
    undoToastMsg = `Deleted template "${set.name}"`;
  } else if (action === 'del-class' && classEl) {
    e.stopPropagation();
    const cname = cls ? cls.name : 'class';
    if (!confirmSetupTwoTap(`del-class:${classEl.dataset.class}`, btn, 'Delete?')) return;
    config.classes = config.classes.filter((c) => c.id !== classEl.dataset.class);
    showToast(`Removed ${cname}`);
  } else if (action === 'del-conf' && confEl) {
    e.stopPropagation();
    const conf = config.conferences.find((c) => c.id === confEl.dataset.conf);
    if (!confirmSetupTwoTap(`del-conf:${confEl.dataset.conf}`, btn, 'Delete?')) return;
    config.conferences = config.conferences.filter((c) => c.id !== confEl.dataset.conf);
    showToast(`Removed ${conf ? conf.name : 'conference'}`);
  } else if (action === 'toggle-day' && cls) {
    const day = Number(btn.dataset.day);
    const days = classDays(cls).slice();
    const idx = days.indexOf(day);
    if (idx >= 0) {
      if (days.length > 1) days.splice(idx, 1);
    } else {
      days.push(day);
    }
    cls.days = days.sort((a, b) => a - b);
  } else if (action === 'set-days' && cls) {
    const preset = (btn.dataset.days || '').split(',').map(Number).filter((d) => d >= 0 && d <= 6);
    if (preset.length) cls.days = preset.sort((a, b) => a - b);
  } else {
    return;
  }
  refreshAfterConfigChange({ structural: true });
  if (undoToastMsg) showUndoToast(undoToastMsg);
}

function handleSettingsInput(e) {
  const input = e.target.closest('input[data-field="act-name"]');
  if (!input) return;
  const setEl = input.closest('[data-set]');
  const actEl = input.closest('[data-act]');
  const set = setEl && config.activitySets.find((s) => s.id === setEl.dataset.set);
  const act = set && actEl && set.activities.find((a) => a.id === actEl.dataset.act);
  if (!act) return;
  act.name = input.value;
  if (actEl) actEl.classList.toggle('is-empty', !input.value.trim());
  markConfigChanged();
}

function handleSettingsKeydown(e) {
  const input = e.target.closest('input[data-field="act-name"], input[data-field="act-min"]');
  if (!input) return;
  const setEl = input.closest('[data-set]');
  const actEl = input.closest('[data-act]');
  const set = setEl && config.activitySets.find((s) => s.id === setEl.dataset.set);
  if (!set || !actEl) return;
  const idx = set.activities.findIndex((a) => a.id === actEl.dataset.act);
  if (idx < 0) return;

  if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    const j = e.key === 'ArrowUp' ? idx - 1 : idx + 1;
    if (j < 0 || j >= set.activities.length) return;
    const movedId = set.activities[idx].id;
    [set.activities[idx], set.activities[j]] = [set.activities[j], set.activities[idx]];
    enforceLastFill(set.activities, { prevRestMin: 10 });
    pendingFocusSetupSel = `[data-set="${set.id}"] .plan-row[data-act="${movedId}"] .plan-name`;
    refreshAfterConfigChange({ structural: true });
    return;
  }

  if (e.key !== 'Enter') return;
  e.preventDefault();
  const act = set.activities[idx];
  if (input.dataset.field === 'act-name') {
    act.name = input.value.trim() || 'Activity';
  } else if (input.dataset.field === 'act-min') {
    act.min = Math.max(1, Math.round(Number(input.value) || 1));
  }
  const item = { id: uid(), name: '', min: 10, fill: false };
  set.activities.splice(idx + 1, 0, item);
  enforceLastFill(set.activities, { prevRestMin: 10 });
  pendingFocusSetupSel = `[data-set="${set.id}"] .plan-row[data-act="${item.id}"] .plan-name`;
  refreshAfterConfigChange({ structural: true });
}

function handleSettingsChange(e) {
  const input = e.target.closest('[data-field]');
  if (!input) return;
  const field = input.dataset.field;
  const setEl = input.closest('[data-set]');
  const actEl = input.closest('[data-act]');
  const classEl = input.closest('[data-class]');
  const confEl = input.closest('[data-conf]');
  const set = setEl && config.activitySets.find((s) => s.id === setEl.dataset.set);
  const cls = classEl && config.classes.find((c) => c.id === classEl.dataset.class);
  const conf = confEl && config.conferences.find((c) => c.id === confEl.dataset.conf);
  const act = set && actEl && set.activities.find((a) => a.id === actEl.dataset.act);

  if (field === 'set-name' && set) set.name = input.value.trim() || 'Untitled template';
  else if (field === 'act-name' && act) act.name = input.value.trim() || 'Activity';
  else if (field === 'act-min' && act) act.min = Math.max(1, Math.round(Number(input.value) || 1));
  else if (field === 'cls-name' && cls) cls.name = input.value.trim() || 'Class';
  else if (field === 'cls-start' && cls) cls.start = input.value || cls.start;
  else if (field === 'cls-dur' && cls) {
    const v = Math.round(Number(input.value));
    cls.durationMin = v > 0 ? v : null;
  } else if (field === 'cls-mode' && cls) {
    cls.plan.mode = input.value === 'presentations' ? 'presentations' : 'regular';
  } else if (field === 'sconf-name' && conf) {
    conf.name = input.value.trim() || 'Senior Conference';
  } else if (field === 'sconf-start' && conf) {
    conf.start = input.value || '';
  } else return;

  const structural = field === 'set-name' || field === 'act-min';
  refreshAfterConfigChange({ structural });
}

/* ================= Sync (GitHub Gist) ================= */

const GIST_FILENAME = 'class-timer-data.json';
const GIST_MARKER = 'class-timer-sync-data-v1';

let toastTimer = null;
function showToast(msg, optsOrIsError = false) {
  const el = $('#sync-toast');
  if (!el || IS_DISPLAY) return;
  const opts = typeof optsOrIsError === 'boolean' ? { isError: optsOrIsError } : (optsOrIsError || {});
  const { isError = false, actionLabel = '', onAction = null, duration = null } = opts;
  el.classList.toggle('is-error', !!isError);
  if (actionLabel && typeof onAction === 'function') {
    el.classList.add('has-action');
    el.innerHTML = `<span class="toast-msg">${esc(msg)}</span><button type="button" class="toast-action">${esc(actionLabel)}</button>`;
    el.querySelector('.toast-action')?.addEventListener('click', () => {
      clearTimeout(toastTimer);
      el.classList.add('hidden');
      onAction();
    }, { once: true });
  } else {
    el.classList.remove('has-action');
    el.textContent = msg;
  }
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  const ms = duration ?? (isError ? 4200 : 2800);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

// Extracts a GitHub Gist hex ID from either a full URL
// (e.g. https://gist.github.com/username/0123456789abcdef0123456789abcdef)
// or a bare ID.
function parseGistId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const withoutHash = s.split('#')[0].split('?')[0].replace(/\/+$/, '');
  const lastSeg = withoutHash.split('/').pop() || '';
  return /^[a-f0-9]{16,}$/i.test(lastSeg) ? lastSeg : '';
}

function isSyncConnected() {
  return Boolean(sync.token || sync.gistId);
}

async function ghFetch(path, options = {}, { allowAnon = false } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers || {}),
  };
  if (sync.token) {
    headers.Authorization = `token ${sync.token}`;
  } else if (!allowAnon) {
    throw new Error('GitHub token required to save changes to Gist');
  }
  const res = await fetch(`https://api.github.com${path}`, { ...options, headers });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).message || ''; } catch { /* noop */ }
    throw new Error(detail || `GitHub API error (${res.status})`);
  }
  return res.json();
}

let gistLookupPromise = null;

function findOrCreateGist() {
  if (sync.gistId) return Promise.resolve(sync.gistId);
  if (!sync.token) return Promise.reject(new Error('Enter a Gist URL/ID or GitHub token'));
  if (gistLookupPromise) return gistLookupPromise;
  const lookup = (async () => {
    for (let page = 1; page <= 5; page++) {
      const gists = await ghFetch(`/gists?per_page=100&page=${page}`);
      const found = gists.find((g) => g.files && g.files[GIST_FILENAME]);
      if (found) { sync.gistId = found.id; saveSync(); return sync.gistId; }
      if (gists.length < 100) break;
    }
    const created = await ghFetch('/gists', {
      method: 'POST',
      body: JSON.stringify({
        description: GIST_MARKER,
        public: false,
        files: { [GIST_FILENAME]: { content: JSON.stringify({ version: 2, config, prefs: syncablePrefsPayload(), history: historyLog }, null, 2) } },
      }),
    });
    sync.gistId = created.id;
    saveSync();
    return sync.gistId;
  })();
  gistLookupPromise = lookup.finally(() => { gistLookupPromise = null; });
  return gistLookupPromise;
}

function mergeHistory(remoteHistory) {
  const before = historyLog.length;
  const map = new Map();
  for (const h of [...historyLog, ...(remoteHistory || [])]) {
    const key = h.classId + '|' + h.actualStart;
    const existing = map.get(key);
    if (!existing || (h.actualEnd || 0) >= (existing.actualEnd || 0)) map.set(key, h);
  }
  historyLog = [...map.values()].sort((a, b) => (b.actualStart || 0) - (a.actualStart || 0));
  saveHistory();
  return historyLog.length !== before;
}

function pickGistDataFile(gist) {
  if (!gist || !gist.files) return null;
  if (gist.files[GIST_FILENAME]) return gist.files[GIST_FILENAME];
  const jsonFile = Object.values(gist.files).find((f) => f && /\.json$/i.test(f.filename));
  return jsonFile || Object.values(gist.files)[0] || null;
}

async function pullFromGist({ force = false, promptOnConflict = false, silent = false } = {}) {
  if (!isSyncConnected()) return { updatedConfig: false, updatedHistory: false };
  const id = await findOrCreateGist();
  const gist = await ghFetch(`/gists/${id}`, {}, { allowAnon: true });
  const file = pickGistDataFile(gist);
  if (!file) return { updatedConfig: false, updatedHistory: false };

  const raw = file.truncated ? await (await fetch(file.raw_url)).text() : file.content;
  const remote = JSON.parse(raw || '{}');
  const remoteCfg = remote.config && typeof remote.config === 'object' ? remote.config : null;
  const localTs = config.updatedAt || 0;
  const remoteTs = (remoteCfg && remoteCfg.updatedAt) || (remoteCfg ? 1 : 0);

  let updatedConfig = false;
  if (remoteCfg) {
    let shouldAdopt = force || remoteTs > localTs || !localTs;
    if (!shouldAdopt && promptOnConflict && localTs > remoteTs) {
      shouldAdopt = confirm(
        'This Gist already has saved classes & plans.\n\nClick OK to load them from the Gist (recommended), or Cancel to keep this device’s local setup.'
      );
    }
    if (shouldAdopt) {
      config = migrateConfig(remoteCfg);
      // Preserve remote's updatedAt so we don't immediately re-push unchanged data
      config.updatedAt = remoteCfg.updatedAt || Date.now();
      saveConfig();
      sanitizeRuntime();
      updatedConfig = true;
    }
  }

  let updatedPrefs = false;
  if (updatedConfig && remote.prefs && typeof remote.prefs === 'object') {
    updatedPrefs = applyImportedPrefs(remote.prefs);
  }

  const updatedHistory = mergeHistory(remote.history);
  sync.lastSyncAt = Date.now();
  saveSync();

  if (updatedConfig || updatedHistory || updatedPrefs) {
    if (!$('#settings-overlay').classList.contains('hidden')) renderSettings();
    renderChips();
    renderStage();
    if (!$('#history-overlay').classList.contains('hidden')) renderHistory();
    if (updatedConfig && !silent) showToast('☁ Loaded latest classes & settings from Gist');
  }
  updateSyncIndicators();
  return { updatedConfig, updatedHistory };
}

let pushTimer = null;
let hasPendingPush = false;

async function pushToGist({ keepalive = false, notify = false } = {}) {
  if (!sync.token) return false;
  clearTimeout(pushTimer);
  pushTimer = null;
  hasPendingPush = false;

  const id = await findOrCreateGist();
  const content = JSON.stringify({ version: 2, config, prefs: syncablePrefsPayload(), history: historyLog }, null, 2);
  await ghFetch(`/gists/${id}`, {
    method: 'PATCH',
    keepalive,
    body: JSON.stringify({
      files: { [GIST_FILENAME]: { content } },
    }),
  });
  sync.lastSyncAt = Date.now();
  saveSync();
  setSyncStatus('ok');
  if (notify) showToast('☁ Saved classes & plans to Gist');
  return true;
}

function scheduleSyncPush(delay = 1200) {
  if (!sync.token) return;
  hasPendingPush = true;
  clearTimeout(pushTimer);
  setSyncStatus('saving');
  pushTimer = setTimeout(() => {
    pushToGist().catch((err) => setSyncStatus('error', err.message));
  }, delay);
}

function flushPendingSync(keepalive = false) {
  if (!sync.token || !hasPendingPush) return;
  clearTimeout(pushTimer);
  pushTimer = null;
  pushToGist({ keepalive }).catch((err) => setSyncStatus('error', err.message));
}

function maybePull({ forceCooldown = false } = {}) {
  if (!isSyncConnected() || hasPendingPush) return;
  if (!forceCooldown && sync.lastSyncAt && Date.now() - sync.lastSyncAt < 15000) return;
  pullFromGist()
    .then(() => { if (syncStatus.state !== 'error') setSyncStatus('ok'); })
    .catch((err) => setSyncStatus('error', err.message));
}

function setSyncStatus(state, message = '') {
  syncStatus = { state, message };
  renderSyncPanel();
  updateSyncIndicators();
}

function updateSyncIndicators() {
  const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const setupBtn = $('#btn-settings');
  const hasError = !isOffline && isSyncConnected() && syncStatus.state === 'error';
  if (setupBtn) {
    setupBtn.classList.toggle('sync-error', hasError);
    setupBtn.title = hasError ? `Sync error: ${syncStatus.message} — open Setup to fix` : '';
  }

  const topBtn = $('#btn-sync-top');
  const topLabel = $('#sync-top-label');
  if (!topBtn || !topLabel) return;

  topBtn.classList.remove('is-ok', 'is-readonly', 'is-busy', 'is-error', 'is-offline');
  if (isOffline) {
    topBtn.classList.add('is-offline');
    topLabel.textContent = 'Offline';
    topBtn.title = hasPendingPush
      ? 'Offline — changes saved locally and will sync to Gist when reconnected'
      : 'Offline — working locally; sync resumes automatically when back online';
  } else if (!isSyncConnected()) {
    topLabel.textContent = 'Sync';
    topBtn.title = 'Connect GitHub Gist to plan at home and pick up on your laptop/tablet';
  } else if (syncStatus.state === 'error') {
    topBtn.classList.add('is-error');
    topLabel.textContent = 'Sync error';
    topBtn.title = `Sync error: ${syncStatus.message} — click to open Sync settings`;
  } else if (syncStatus.state === 'syncing' || syncStatus.state === 'connecting' || syncStatus.state === 'saving' || hasPendingPush) {
    topBtn.classList.add('is-busy');
    topLabel.textContent = syncStatus.state === 'saving' || hasPendingPush ? 'Saving…' : 'Syncing…';
    topBtn.title = 'Syncing classes & plans with GitHub Gist…';
  } else if (!sync.token && sync.gistId) {
    topBtn.classList.add('is-readonly');
    topLabel.textContent = 'Gist';
    topBtn.title = `Read-only Gist connected (last pulled ${sync.lastSyncAt ? timeAgo(sync.lastSyncAt) : 'never'}) — click to refresh`;
  } else {
    topBtn.classList.add('is-ok');
    topLabel.textContent = 'Synced';
    topBtn.title = `Synced with GitHub Gist (${sync.lastSyncAt ? timeAgo(sync.lastSyncAt) : 'ready'}) — click to sync now`;
  }
}

function timeAgo(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

async function connectSync() {
  const tokenIn = $('#sync-token');
  const gistIn = $('#sync-gist-url');
  const token = (tokenIn && tokenIn.value.trim()) || sync.token || '';
  const rawGist = gistIn ? gistIn.value.trim() : '';
  const parsedId = rawGist ? parseGistId(rawGist) : (sync.gistId || '');

  if (rawGist && !parsedId) {
    setSyncStatus('error', 'Could not recognize that Gist URL or ID.');
    return;
  }
  if (!token && !parsedId) {
    setSyncStatus('error', 'Paste a GitHub token (for two-way sync) or a Gist URL (for read-only pickup).');
    return;
  }

  const prevSync = { ...sync };
  sync.token = token;
  sync.gistId = parsedId;
  saveSync();
  setSyncStatus('connecting');

  try {
    const hadGistBefore = Boolean(parsedId);
    await findOrCreateGist();
    const { updatedConfig } = await pullFromGist({ force: !token, promptOnConflict: true, silent: true });
    if (token && (!updatedConfig || !hadGistBefore)) {
      await pushToGist();
    }
    setSyncStatus('ok');
    showToast(token ? '☁ Connected — two-way Gist sync active' : '☁ Connected — loaded classes from Gist (read-only)');
  } catch (err) {
    sync = prevSync;
    saveSync();
    setSyncStatus('error', err.message);
  }
}

function disconnectSync(e) {
  if (e) e.stopPropagation();
  const btn = $('#btn-sync-disconnect');
  if (btn && !confirmSetupTwoTap('sync-disconnect', btn, 'Disconnect?')) return;
  clearTimeout(pushTimer);
  hasPendingPush = false;
  sync = { token: '', gistId: '', lastSyncAt: null };
  saveSync();
  setSyncStatus('idle');
  showToast('Disconnected from GitHub Gist');
}

async function manualSyncNow() {
  if (!isSyncConnected()) {
    openSettings({ focusSync: true });
    return;
  }
  setSyncStatus('syncing');
  try {
    const { updatedConfig } = await pullFromGist({ force: !sync.token, silent: true });
    if (sync.token && (!updatedConfig || hasPendingPush)) {
      await pushToGist();
      showToast('☁ Synced classes & plans with Gist');
    } else if (updatedConfig) {
      showToast('☁ Loaded latest classes & plans from Gist');
    } else {
      showToast('☁ Already up to date with Gist');
    }
    setSyncStatus('ok');
  } catch (err) {
    setSyncStatus('error', err.message);
    showToast(`Sync failed: ${err.message}`, true);
  }
}

async function forcePullNow(e) {
  if (!isSyncConnected()) return;
  if (hasPendingPush) {
    if (e) e.stopPropagation();
    const btn = $('#btn-sync-pull');
    if (btn && !confirmSetupTwoTap('sync-pull', btn, 'Discard & Pull?')) return;
  }
  clearTimeout(pushTimer);
  hasPendingPush = false;
  setSyncStatus('syncing');
  try {
    await pullFromGist({ force: true, silent: true });
    setSyncStatus('ok');
    showToast('Pulled classes & plans from Gist');
  } catch (err) {
    setSyncStatus('error', err.message);
  }
}

async function forcePushNow() {
  if (!sync.token) return;
  setSyncStatus('saving');
  try {
    config.updatedAt = Date.now();
    saveConfig();
    await pushToGist({ notify: true });
  } catch (err) {
    setSyncStatus('error', err.message);
  }
}

function renderSyncPanel() {
  const el = $('#sync-panel');
  if (!el) return;

  if (!isSyncConnected()) {
    el.innerHTML = `
      <div class="sync-card">
        <div class="sync-fields">
          <div class="field-stack">
            <label>GitHub Gist URL or ID <span class="unit">(optional with token; standalone for read-only pickup)</span></label>
            <input type="text" id="sync-gist-url" class="in" placeholder="https://gist.github.com/username/..." autocomplete="off">
          </div>
          <div class="field-stack">
            <label>GitHub Personal Access Token <span class="unit">(classic, <code>gist</code> scope — required to save changes)</span></label>
            <input type="password" id="sync-token" class="in" placeholder="ghp_..." autocomplete="off">
          </div>
        </div>
        <div class="sync-row">
          <button id="btn-sync-connect" class="btn small accent-outline">Connect Gist</button>
        </div>
        ${syncStatus.state === 'error' ? `<p class="sync-status error">Couldn't connect: ${esc(syncStatus.message)}</p>` : ''}
        ${syncStatus.state === 'connecting' ? '<p class="sync-status">Connecting…</p>' : ''}
      </div>
    `;
    $('#btn-sync-connect').addEventListener('click', connectSync);
    ['#sync-gist-url', '#sync-token'].forEach((sel) => {
      $(sel)?.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); connectSync(); }
      });
    });
  } else {
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    const isReadOnly = !sync.token;
    const gistUrl = `https://gist.github.com/${sync.gistId}`;
    const statusText = isOffline
      ? (hasPendingPush ? 'Offline — changes queued locally and will push automatically once back online.' : 'Offline — working from local cache; sync resumes automatically when online.')
      : syncStatus.state === 'syncing' || syncStatus.state === 'connecting'
        ? 'Syncing with GitHub…'
        : syncStatus.state === 'saving' || hasPendingPush
          ? 'Saving changes to Gist…'
          : syncStatus.state === 'error'
            ? `Sync error: ${esc(syncStatus.message)}`
            : `Last synced ${sync.lastSyncAt ? timeAgo(sync.lastSyncAt) : 'never'}`;
    el.innerHTML = `
      <div class="sync-card">
        <div class="sync-row">
          <span class="sync-badge ${isReadOnly ? 'readonly' : ''}">${isReadOnly ? 'Connected · Read-only' : 'Connected · Two-way'}</span>
          <button id="btn-sync-now" class="btn xs accent-outline">${isReadOnly ? 'Refresh' : 'Sync now'}</button>
          <button id="btn-sync-pull" class="btn xs">Pull</button>
          ${!isReadOnly ? '<button id="btn-sync-push" class="btn xs">Push</button>' : ''}
          <button id="btn-sync-disconnect" class="btn xs ghost" style="margin-left:auto">Disconnect</button>
        </div>
        <p class="sync-status ${syncStatus.state === 'error' ? 'error' : ''}">${statusText}</p>
        <div class="sync-gist-row">
          <p class="muted sync-gist-id">Gist: <a href="${esc(gistUrl)}" target="_blank" rel="noopener">gist.github.com/${esc(sync.gistId)}</a></p>
          <button type="button" id="btn-copy-gist-url" class="btn xs ghost">${ICO.copy}<span>Copy URL</span></button>
        </div>
        ${isReadOnly ? `
          <div class="sync-row">
            <input type="password" id="sync-token" class="in" placeholder="Add GitHub token (gist scope) to save edits back" autocomplete="off">
            <button id="btn-sync-connect" class="btn xs accent-outline">Enable saving</button>
          </div>` : ''}
      </div>
    `;
    $('#btn-sync-now').addEventListener('click', manualSyncNow);
    $('#btn-sync-pull').addEventListener('click', forcePullNow);
    $('#btn-sync-push')?.addEventListener('click', forcePushNow);
    $('#btn-sync-disconnect').addEventListener('click', disconnectSync);
    $('#btn-sync-connect')?.addEventListener('click', connectSync);
    $('#sync-token')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); connectSync(); }
    });
    $('#btn-copy-gist-url')?.addEventListener('click', () => {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(gistUrl).then(() => showToast('Copied Gist URL')).catch(() => showToast(gistUrl));
      } else {
        showToast(gistUrl);
      }
    });
  }
}

/* ================= History ================= */

function openHistory() {
  renderHistory();
  $('#history-overlay').classList.remove('hidden');
  ensureBarShaderLoop();
}

function closeHistory() {
  $('#history-overlay').classList.add('hidden');
}

function medianNum(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function computeHistoryInsights(entries) {
  const timed = entries.filter((h) => h.sessionType !== 'conference' && h.actualEnd && h.scheduledEnd);
  let earlyCount = 0;
  let onTimeCount = 0;
  let lateCount = 0;
  let overCount = 0;
  const drifts = [];
  for (const h of timed) {
    const dMin = (h.actualEnd - h.scheduledEnd) / 60000;
    drifts.push(dMin);
    if (dMin < -2) earlyCount++;
    else if (dMin <= 2) onTimeCount++;
    else if (dMin <= 8) lateCount++;
    else overCount++;
  }
  const onTimePct = timed.length ? Math.round((onTimeCount / timed.length) * 100) : null;
  const avgDriftMin = drifts.length ? Math.round(medianNum(drifts)) : null;

  const buckets = new Map();
  const pushBucket = (key, displayName, plannedMin, actualMin) => {
    if (!buckets.has(key)) buckets.set(key, { name: displayName, planned: [], actual: [] });
    const b = buckets.get(key);
    b.planned.push(plannedMin);
    b.actual.push(actualMin);
  };

  for (const h of entries) {
    for (const a of h.activities || []) {
      if (a.kind === 'presentation') {
        if (a.skipped) continue;
        if (a.talkPlannedMin > 0 && a.talkActualMs != null) {
          pushBucket('__pres_talk', 'Talk', a.talkPlannedMin, a.talkActualMs / 60000);
        }
        if (a.qaPlannedMin > 0 && a.qaActualMs != null) {
          pushBucket('__pres_qa', 'Q&A', a.qaPlannedMin, a.qaActualMs / 60000);
        }
      } else if (!a.fill && a.plannedMin > 0 && a.actualMs != null) {
        const clean = (a.name || '').trim();
        if (!clean) continue;
        pushBucket(clean.toLowerCase(), clean, a.plannedMin, a.actualMs / 60000);
      }
    }
  }

  const activities = [...buckets.values()]
    .filter((b) => b.actual.length >= 1)
    .sort((a, b) => b.actual.length - a.actual.length)
    .slice(0, 6)
    .map((b) => {
      const medPlanned = Math.round(medianNum(b.planned));
      const medActual = Math.round(medianNum(b.actual));
      return {
        name: b.name,
        count: b.actual.length,
        medPlanned,
        medActual,
        delta: medActual - medPlanned,
      };
    });

  return {
    total: entries.length,
    timedCount: timed.length,
    earlyCount,
    onTimeCount,
    lateCount,
    overCount,
    onTimePct,
    avgDriftMin,
    activities,
  };
}

function csvCell(val) {
  const s = val == null ? '' : String(val);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function getFilteredHistory() {
  return [...historyLog]
    .filter((h) => {
      if (historyFilter !== 'all') {
        const type = h.sessionType || 'class';
        if (type !== historyFilter) return false;
      }
      if (historyClassFilter !== 'all' && h.className !== historyClassFilter) return false;
      return true;
    })
    .sort((a, b) => (b.actualStart || 0) - (a.actualStart || 0));
}

function exportHistoryCSV(entries) {
  if (!entries.length) return;
  const header = [
    'Date', 'Class', 'Type', 'Actual Start', 'Actual End', 'Scheduled End', 'Drift (min)',
    'Activity', 'Kind', 'Planned (min)', 'Actual (min)', 'Delta (min)',
    'QA Planned (min)', 'QA Actual (min)', 'Skipped',
  ];
  const rows = [header.join(',')];
  for (const h of entries) {
    const dateStr = h.actualStart ? isoDateKey(new Date(h.actualStart)) : '';
    const startStr = h.actualStart ? fmt12Date(new Date(h.actualStart)) : '';
    const endStr = h.actualEnd ? fmt12Date(new Date(h.actualEnd)) : '';
    const schedEndStr = h.scheduledEnd ? fmt12Date(new Date(h.scheduledEnd)) : '';
    const driftMin = (h.sessionType !== 'conference' && h.actualEnd && h.scheduledEnd)
      ? Math.round((h.actualEnd - h.scheduledEnd) / 60000)
      : '';
    const acts = (h.activities && h.activities.length) ? h.activities : [{ name: '', kind: 'activity' }];
    for (const a of acts) {
      if (a.kind === 'presentation') {
        const talkAct = a.talkActualMs != null ? (a.talkActualMs / 60000).toFixed(1) : '';
        const qaAct = a.qaActualMs != null ? (a.qaActualMs / 60000).toFixed(1) : '';
        const delta = a.talkActualMs != null ? ((a.talkActualMs / 60000) - (a.talkPlannedMin || 0)).toFixed(1) : '';
        rows.push([
          dateStr, h.className, h.sessionType || 'presentations', startStr, endStr, schedEndStr, driftMin,
          a.name, 'presentation', a.talkPlannedMin ?? '', talkAct, delta,
          a.qaPlannedMin ?? '', qaAct, a.skipped ? 'yes' : 'no',
        ].map(csvCell).join(','));
      } else {
        const actMin = a.actualMs != null ? (a.actualMs / 60000).toFixed(1) : '';
        const planMin = a.fill ? 'Rest' : (a.plannedMin ?? '');
        const delta = (!a.fill && a.actualMs != null && a.plannedMin != null)
          ? ((a.actualMs / 60000) - a.plannedMin).toFixed(1)
          : '';
        rows.push([
          dateStr, h.className, h.sessionType || 'class', startStr, endStr, schedEndStr, driftMin,
          a.name, 'activity', planMin, actMin, delta, '', '', 'no',
        ].map(csvCell).join(','));
      }
    }
  }
  const blob = new Blob([rows.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'class-timer-history.csv';
  a.click();
  URL.revokeObjectURL(a.href);
  showToast(`Exported ${entries.length} run${entries.length === 1 ? '' : 's'} to CSV`);
}

function renderHistory() {
  const body = $('#history-body');
  const classNames = [...new Set(historyLog.map((h) => h.className).filter(Boolean))].sort();
  if (historyClassFilter !== 'all' && !classNames.includes(historyClassFilter)) {
    historyClassFilter = 'all';
  }
  const filtered = getFilteredHistory();

  const toolbarHTML = `
    <div class="hist-toolbar">
      <div class="hist-filters">
        <button class="btn xs ${historyFilter === 'all' ? 'accent-outline' : 'ghost'}" data-hfilter="all">All (${historyLog.length})</button>
        <button class="btn xs ${historyFilter === 'class' ? 'accent-outline' : 'ghost'}" data-hfilter="class">Classes</button>
        <button class="btn xs ${historyFilter === 'presentations' ? 'accent-outline' : 'ghost'}" data-hfilter="presentations">Presentations</button>
        <button class="btn xs ${historyFilter === 'conference' ? 'accent-outline' : 'ghost'}" data-hfilter="conference">Conferences</button>
      </div>
      <div style="display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap">
        ${classNames.length > 1 ? `
          <select id="hist-class-filter" class="in" style="min-height:1.95rem;padding:0.2rem 0.55rem;font-size:0.8rem" aria-label="Filter history by class">
            <option value="all" ${historyClassFilter === 'all' ? 'selected' : ''}>All classes</option>
            ${classNames.map((cn) => `<option value="${esc(cn)}" ${historyClassFilter === cn ? 'selected' : ''}>${esc(cn)}</option>`).join('')}
          </select>` : ''}
        <button class="btn xs" data-action="export-csv" ${filtered.length ? '' : 'disabled'} title="Download filtered run history as CSV">Export CSV</button>
      </div>
    </div>`;

  if (!filtered.length) {
    body.innerHTML = toolbarHTML + '<p class="muted">No matching completed runs yet.</p>';
    return;
  }

  const ins = computeHistoryInsights(filtered);
  const onTimeClass = ins.onTimePct == null ? '' : (ins.onTimePct >= 75 ? 'good' : (ins.onTimePct < 50 ? 'warn' : ''));
  const driftSummary = ins.avgDriftMin == null
    ? '—'
    : (ins.avgDriftMin === 0 ? 'On time' : (ins.avgDriftMin > 0 ? `+${ins.avgDriftMin}m late` : `${Math.abs(ins.avgDriftMin)}m early`));
  const driftSummaryClass = ins.avgDriftMin == null ? '' : (ins.avgDriftMin <= 1 ? 'good' : 'warn');

  const insightsHTML = `
    <div class="hist-insights">
      <div class="hist-insights-head">
        <span class="suggest-label">Pacing Summary</span>
        <span class="hist-style-chip">${esc(barStyleLabel(resolvedBarStyle()))}</span>
      </div>
      <div class="insight-kpis">
        <div class="insight-kpi">
          <div class="insight-kpi-lbl">Completed Runs</div>
          <div class="insight-kpi-val">${ins.total}</div>
        </div>
        <div class="insight-kpi">
          <div class="insight-kpi-lbl">On-time (±2m)</div>
          <div class="insight-kpi-val ${onTimeClass}">${ins.onTimePct != null ? ins.onTimePct + '%' : '—'}</div>
        </div>
        <div class="insight-kpi">
          <div class="insight-kpi-lbl">Typical Finish</div>
          <div class="insight-kpi-val ${driftSummaryClass}">${driftSummary}</div>
        </div>
      </div>
      ${ins.timedCount > 0 ? `
        <div class="insight-pace-wrap">
          <div class="insight-pace-labels">
            <span>Early (${ins.earlyCount}) · On-time (${ins.onTimeCount})</span>
            <span>Late (${ins.lateCount + ins.overCount})</span>
          </div>
          <div class="insight-pace-bar" title="Distribution of finished classes: Early, On-time (±2m), Slightly late, Over">
            ${ins.earlyCount ? `<div class="insight-pace-seg pace-early" style="flex:${ins.earlyCount}"><div class="insight-pace-fill"></div><canvas class="pace-canvas" aria-hidden="true"></canvas></div>` : ''}
            ${ins.onTimeCount ? `<div class="insight-pace-seg pace-ontime" style="flex:${ins.onTimeCount}"><div class="insight-pace-fill"></div><canvas class="pace-canvas" aria-hidden="true"></canvas></div>` : ''}
            ${ins.lateCount ? `<div class="insight-pace-seg pace-late" style="flex:${ins.lateCount}"><div class="insight-pace-fill"></div><canvas class="pace-canvas" aria-hidden="true"></canvas></div>` : ''}
            ${ins.overCount ? `<div class="insight-pace-seg pace-over" style="flex:${ins.overCount}"><div class="insight-pace-fill"></div><canvas class="pace-canvas" aria-hidden="true"></canvas></div>` : ''}
          </div>
        </div>` : ''}
      ${ins.activities.length ? `
        <div class="suggest-label">Planned vs. Median Actual</div>
        <div class="insight-grid">
          ${ins.activities.map((a) => `
            <div class="insight-row">
              <span class="insight-row-name" title="${esc(a.name)}">${esc(a.name)} <span class="unit">(${a.count}×)</span></span>
              <span class="insight-row-stat">${a.medPlanned}m → ${a.medActual}m <span class="${a.delta > 0 ? 'delta-over' : a.delta < 0 ? 'delta-under' : ''}">(${a.delta === 0 ? '±0m' : (a.delta > 0 ? '+' : '') + a.delta + 'm'})</span></span>
            </div>`).join('')}
        </div>` : ''}
    </div>`;

  body.innerHTML = toolbarHTML + insightsHTML + filtered.map((h) => {
    const driftMs = (h.actualEnd || 0) - (h.scheduledEnd || 0);
    const driftMinAbs = Math.abs(Math.round(driftMs / 60000));
    const driftClass = driftMinAbs < 1 ? '' : (driftMs > 0 ? 'behind' : 'ahead');
    const driftLabel = h.sessionType === 'conference'
      ? 'Conference'
      : (driftMinAbs < 1 ? 'On time' : `${driftMinAbs} min ${driftMs > 0 ? 'behind' : 'ahead'}`);
    const dateLabel = h.actualStart ? new Date(h.actualStart).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : '—';
    const rangeLabel = h.actualStart && h.actualEnd
      ? `${fmt12Date(new Date(h.actualStart))} – ${fmt12Date(new Date(h.actualEnd))}`
      : '—';
    const acts = (h.activities || []).map((a) => {
      if (a.kind === 'presentation') {
        if (a.skipped) {
          return `<div class="hist-act"><span class="hist-act-name">${esc(a.name)}</span><span>Skipped</span></div>`;
        }
        const talkStr = a.talkActualMs != null ? fmtDur(a.talkActualMs) : '—';
        const qaStr = a.qaActualMs != null ? fmtDur(a.qaActualMs) : '—';
        return `<div class="hist-act"><span class="hist-act-name">${esc(a.name)}</span><span>Talk ${talkStr} / ${a.talkPlannedMin}m · Q&amp;A ${qaStr} / ${a.qaPlannedMin}m</span></div>`;
      }
      const actualMin = a.actualMs != null ? Math.round(a.actualMs / 60000) : null;
      const deltaMin = actualMin != null ? actualMin - a.plannedMin : 0;
      const deltaLabel = actualMin != null && !a.fill ? ` (${deltaMin > 0 ? '+' : ''}${deltaMin} min)` : '';
      return `<div class="hist-act"><span class="hist-act-name">${esc(a.name)}</span><span>${a.fill ? 'Rest' : a.plannedMin + ' min planned'} &rarr; ${actualMin != null ? actualMin + ' min' : '—'}${deltaLabel}</span></div>`;
    }).join('');
    return `
      <div class="hist-card" data-hist="${h.id}">
        <div class="hist-head">
          <div>
            <div class="hist-class">${esc(h.className)}</div>
            <div class="hist-date">${dateLabel} · ${rangeLabel}</div>
          </div>
          <div class="hist-drift ${driftClass}">${driftLabel}</div>
          <button class="icon-btn del" data-action="del-history" title="Delete this record">${ICO.x}</button>
        </div>
        <div class="hist-acts">${acts}</div>
      </div>`;
  }).join('');
  ensureBarShaderLoop();
}

/* ================= Ad-Hoc Quick Timer ================= */

function qtRemainingMs(now = Date.now()) {
  if (qt.running && qt.startedAt != null) return qt.remainingMs - (now - qt.startedAt);
  return qt.remainingMs;
}

function qtIsPristine() {
  return !qt.running && Math.abs(qt.remainingMs - qt.totalMs) < 500;
}

function openQuickTimer() {
  qt.open = true;
  if (qtIsPristine()) qt.editing = false;
  $('#quick-timer-overlay')?.classList.remove('hidden');
  renderQuickTimer();
}

function minimizeQuickTimer() {
  const wasActive = qt.running || !qtIsPristine();
  qt.open = false;
  qt.expanded = false;
  $('#quick-timer-overlay')?.classList.remove('qt-is-expanded');
  $('#qt-panel')?.classList.remove('is-expanded');
  $('#quick-timer-overlay')?.classList.add('hidden');
  updateQuickTimerDynamic();
  if (wasActive && qt.running) showToast('Quick Timer running in top bar');
}

function stopAndCloseQuickTimer() {
  dismissActiveAlert('qt');
  qt.open = false;
  qt.expanded = false;
  qt.editing = false;
  qt.running = false;
  qt.startedAt = null;
  qt.remainingMs = qt.totalMs;
  qt.warned = false;
  qt.beeped = false;
  $('#quick-timer-overlay')?.classList.remove('qt-is-expanded');
  $('#qt-panel')?.classList.remove('is-expanded');
  $('#quick-timer-overlay')?.classList.add('hidden');
  updateQuickTimerDynamic();
}

function qtRememberLabel(name) {
  const clean = (name || '').trim();
  if (!clean || clean.toLowerCase() === 'quick timer') return;
  const defaults = ['break', 'pair-share', 'quiz', 'stretch'];
  if (defaults.includes(clean.toLowerCase())) return;
  const list = Array.isArray(prefs.qtRecentLabels) ? prefs.qtRecentLabels.slice() : [];
  const next = [clean, ...list.filter((x) => String(x).toLowerCase() !== clean.toLowerCase())].slice(0, 4);
  prefs.qtRecentLabels = next;
  savePrefs();
}

function qtLabelSuggestions() {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const name = String(raw || '').trim();
    if (!name) return;
    const k = name.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    out.push(name);
  };

  // 1. Core quick-timer labels
  ['Break', 'Pair-Share', 'Quiz', 'Stretch'].forEach(push);
  // 2. Recently typed custom Quick Timer labels
  if (Array.isArray(prefs.qtRecentLabels)) prefs.qtRecentLabels.forEach(push);
  // 3. Activities from user's configured classes & run history
  const activeCls = currentSession()?.kind === 'class' ? currentSession().data : null;
  computeHistorySuggestions(activeCls).frequentActivities.forEach((fa) => push(fa.name));
  for (const cls of config.classes) {
    (cls.plan?.activities || []).forEach((a) => push(a.name));
  }
  return out.slice(0, 7);
}

function qtSetDuration(min, { autoStart = false } = {}) {
  dismissActiveAlert('qt');
  const m = Math.max(1, Math.min(180, Math.round(Number(min) || 5)));
  qt.totalMs = m * 60000;
  qt.remainingMs = qt.totalMs;
  qt.warned = false;
  qt.beeped = false;
  if (autoStart) {
    qtRememberLabel(qt.label);
    qt.startedAt = Date.now();
    qt.running = true;
    qt.editing = false;
  } else {
    qt.startedAt = null;
    qt.running = false;
  }
  renderQuickTimer();
}

function qtSetLabel(name, { syncInput = true } = {}) {
  qt.label = (name || '').trim() || 'Quick Timer';
  const titleEl = $('#qt-title-display');
  if (titleEl) titleEl.textContent = qt.label;
  if (syncInput) {
    const labelIn = $('#qt-label-in');
    if (labelIn && document.activeElement !== labelIn) labelIn.value = qt.label;
  }
  const barName = $('#qt-bar-name');
  if (barName) barName.textContent = qt.label;
  document.querySelectorAll('#qt-body .qt-chip[data-qt-label]').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.qtLabel.toLowerCase() === qt.label.toLowerCase());
  });
}

function qtTogglePause() {
  if (qt.running) {
    qt.remainingMs = qtRemainingMs();
    qt.running = false;
    qt.startedAt = null;
    dismissActiveAlert('qt');
  } else {
    qtRememberLabel(qt.label);
    qt.startedAt = Date.now();
    qt.running = true;
    qt.editing = false;
  }
  renderQuickTimer();
}

function qtToggleExpand() {
  qt.expanded = !qt.expanded;
  $('#quick-timer-overlay')?.classList.toggle('qt-is-expanded', qt.expanded);
  $('#qt-panel')?.classList.toggle('is-expanded', qt.expanded);
  const expBtn = $('#btn-qt-expand');
  if (expBtn) {
    expBtn.innerHTML = qt.expanded ? ICO.fsExit : ICO.fsEnter;
    expBtn.title = qt.expanded ? 'Exit expanded view (Esc / F)' : 'Expand / Project full-screen (F)';
  }
  ensureBarShaderLoop();
}

function qtAddMs(ms) {
  const cur = qtRemainingMs();
  if (ms < 0) {
    if (cur <= 0) return;
    qt.remainingMs += Math.max(ms, -cur);
  } else {
    qt.remainingMs += ms;
    const nextRem = qtRemainingMs();
    if (nextRem > 0) {
      qt.totalMs = Math.max(qt.totalMs, nextRem);
      qt.beeped = false;
      const warnMs = qt.totalMs >= 120000 ? 30000 : Math.min(15000, qt.totalMs * 0.2);
      if (nextRem > warnMs) qt.warned = false;
      dismissActiveAlert('qt');
    }
  }
  updateQuickTimerDynamic();
}

function qtReset() {
  dismissActiveAlert('qt');
  qt.running = false;
  qt.startedAt = null;
  qt.remainingMs = qt.totalMs;
  qt.warned = false;
  qt.beeped = false;
  qt.editing = false;
  renderQuickTimer();
}

function renderQuickTimer() {
  const body = $('#qt-body');
  if (!body) return;
  const presets = [1, 2, 3, 5, 10, 15];
  const labelSuggestions = qtLabelSuggestions();
  const activeMin = Math.max(1, Math.round(qt.totalMs / 60000));
  const isPristine = qtIsPristine();
  const showSetup = isPristine || qt.editing;
  const toggleCap = qt.running ? 'Pause' : (isPristine ? 'Start' : 'Resume');

  // Sync header controls
  const overlay = $('#quick-timer-overlay');
  const panel = $('#qt-panel');
  overlay?.classList.toggle('qt-is-expanded', qt.expanded);
  panel?.classList.toggle('is-expanded', qt.expanded);

  const titleEl = $('#qt-title-display');
  if (titleEl) titleEl.textContent = qt.label || 'Quick Timer';

  const editBtn = $('#btn-qt-edit');
  if (editBtn) {
    editBtn.classList.toggle('hidden', isPristine);
    editBtn.classList.toggle('accent-outline', qt.editing);
    editBtn.classList.toggle('ghost', !qt.editing);
    editBtn.textContent = qt.editing ? 'Done' : 'Edit';
  }

  const minBtn = $('#btn-qt-minimize');
  if (minBtn) {
    minBtn.classList.toggle('hidden', isPristine);
  }

  const closeBtn = $('#btn-close-qt');
  if (closeBtn) {
    closeBtn.title = isPristine ? 'Close (Esc)' : 'Stop and close Quick Timer';
    closeBtn.setAttribute('aria-label', isPristine ? 'Close Quick Timer' : 'Stop and close Quick Timer');
  }

  const expBtn = $('#btn-qt-expand');
  if (expBtn) {
    expBtn.innerHTML = qt.expanded ? ICO.fsExit : ICO.fsEnter;
    expBtn.title = qt.expanded ? 'Exit expanded view (Esc / F)' : 'Expand / Project full-screen (F)';
  }

  const setupHTML = showSetup ? `
    <div class="qt-setup">
      <div class="qt-label-input-wrap">
        ${ICO.edit}
        <input id="qt-label-in" class="in qt-label-in" type="text" value="${esc(qt.label)}" placeholder="Activity name (e.g., Break, Lab, Quiz…)" aria-label="Quick Timer activity name">
      </div>
      <div class="qt-label-chips" aria-label="Activity suggestions">
        ${labelSuggestions.map((lbl) => `
          <button type="button" class="qt-chip${qt.label.toLowerCase() === lbl.toLowerCase() ? ' active' : ''}" data-qt-label="${esc(lbl)}">${esc(lbl)}</button>
        `).join('')}
        <button type="button" class="qt-chip is-custom" data-qt-custom="1" title="Type a custom activity name">${ICO.plus}<span>Custom</span></button>
      </div>
      <div class="qt-dur-row">
        <div class="qt-presets" aria-label="Duration presets">
          ${presets.map((m) => `
            <button type="button" class="qt-preset${activeMin === m ? ' active' : ''}" data-qt-preset="${m}">${m}m</button>
          `).join('')}
        </div>
        <span class="qt-dur-sep" aria-hidden="true"></span>
        <span class="plan-min-stepper qt-min-stepper">
          <button type="button" class="plan-step-btn" data-qt-step="-1" title="Decrease 1m (Shift: −5m)" aria-label="Decrease minutes">−</button>
          <input id="qt-min-in" class="in plan-min" type="number" min="1" max="180" value="${activeMin}" aria-label="Custom minutes">
          <span class="unit">m</span>
          <button type="button" class="plan-step-btn" data-qt-step="1" title="Increase 1m (Shift: +5m)" aria-label="Increase minutes">+</button>
        </span>
      </div>
    </div>` : '';

  const footHint = isPristine
    ? 'Runs independently of your class timer · × stops and closes'
    : 'Click − to minimize to the top bar · × stops and closes';

  body.innerHTML = `
    <div class="qt-wrap">
      ${setupHTML}
      <div class="qt-hero">
        <div class="qt-meta-row">
          <span id="qt-status-pill" class="phase-pill">Ready</span>
          <span id="qt-ends-pill" class="qt-ends-pill"></span>
        </div>
        <div id="qt-big" class="qt-big"></div>
      </div>
      <div class="qt-bar-wrap">
        <div id="qt-bar-track" class="qt-bar-track">
          <div id="qt-bar-fill" class="qt-bar-fill"></div>
          <canvas id="qt-bar-canvas" class="qt-bar-canvas" aria-hidden="true"></canvas>
          <div class="qt-bar-label">
            <span id="qt-bar-name" class="qt-bar-name">${esc(qt.label || 'Quick Timer')}</span>
            <span id="qt-bar-dur" class="qt-bar-dur">${activeMin}m</span>
          </div>
        </div>
      </div>
      <div class="qt-controls">
        <div class="rail-action">
          <button type="button" id="qt-btn-sub" class="btn time-btn time-sub" data-qt-adj="-60000" title="Subtract 1 min (Shift: −5m, key: −)" aria-label="Subtract 1 minute">
            <span class="time-icon time-icon-sub"></span><span class="time-n">1</span>
          </button>
          <span class="rail-cap">−1m</span>
        </div>
        <div class="rail-action">
          <button type="button" class="btn primary cta-circle" data-qt-action="toggle" title="${toggleCap} (Space / P)" aria-label="${toggleCap}">
            ${qt.running ? ICO.pause : ICO.playSm}
          </button>
          <span class="rail-cap">${toggleCap}</span>
        </div>
        <div class="rail-action">
          <button type="button" class="btn time-btn time-add" data-qt-adj="60000" title="Add 1 min (Shift: +5m, key: =)" aria-label="Add 1 minute">
            <span class="time-icon time-icon-add"></span><span class="time-n">1</span>
          </button>
          <span class="rail-cap">+1m</span>
        </div>
        <div class="rail-action">
          <button type="button" id="qt-btn-reset" class="btn back-circle" data-qt-action="reset" ${isPristine ? 'disabled' : ''} title="Reset timer (R)" aria-label="Reset timer">
            ${ICO.rotateCcw}
          </button>
          <span class="rail-cap">Reset</span>
        </div>
      </div>
      <p class="qt-foot-hint">${footHint}</p>
    </div>`;

  updateQuickTimerDynamic();
}

function updateQuickTimerDynamic() {
  const now = Date.now();
  const rem = qtRemainingMs(now);
  const overdue = rem < 0;
  const isPristine = qtIsPristine();
  const isPaused = !qt.running && !isPristine;
  const warnMs = qt.totalMs >= 120000 ? 30000 : Math.min(15000, qt.totalMs * 0.2);
  const warning = qt.running && !overdue && rem <= warnMs;

  if (qt.running && warning && !qt.warned) {
    qt.warned = true;
    if (prefs.warnChime) warnChime();
    triggerVisualFlash('warn', false, qt.open ? $('#qt-panel') : null);
  }

  if (qt.running && overdue && !qt.beeped) {
    qt.beeped = true;
    chime({ label: `${qt.label || 'Quick Timer'} · Time's up`, source: 'qt', flash: false });
    triggerVisualFlash('over', false, qt.open ? $('#qt-panel') : null);
  }

  const topBtn = $('#btn-quick-timer');
  const topBadge = $('#qt-top-badge');
  const showBadge = qt.running || isPaused;
  if (topBtn) {
    topBtn.classList.toggle('qt-has-badge', showBadge);
    topBtn.classList.toggle('qt-live', qt.running);
    topBtn.classList.toggle('qt-paused', isPaused);
    topBtn.classList.toggle('qt-warn', warning);
    topBtn.classList.toggle('qt-over', overdue);
    topBtn.title = showBadge
      ? `Quick Timer (${qt.label}): ${isPaused ? 'Paused · ' : ''}${overdue ? '+' : ''}${fmtDur(Math.abs(rem))} — click to view`
      : 'Quick Timer (Q) — standalone break or exercise countdown';
  }
  if (topBadge) {
    topBadge.classList.toggle('hidden', !showBadge);
    if (showBadge) {
      const txt = `${overdue ? '+' : ''}${fmtDur(Math.abs(rem))}`;
      if (topBadge.textContent !== txt) topBadge.textContent = txt;
    }
  }

  if (!qt.open) return;

  const panel = $('#qt-panel');
  if (panel) {
    panel.classList.toggle('state-paused', isPaused);
    panel.classList.toggle('state-warning', warning);
    panel.classList.toggle('state-overdue', overdue && !isPaused);
  }

  const statusPill = $('#qt-status-pill');
  if (statusPill) {
    statusPill.className = 'phase-pill';
    if (overdue && !isPaused) {
      statusPill.classList.add('pill-over');
      statusPill.textContent = "Time's up";
    } else if (isPaused) {
      statusPill.classList.add('pill-paused');
      statusPill.textContent = overdue ? "Paused · Over" : 'Paused';
    } else if (warning) {
      statusPill.classList.add('pill-warn');
      statusPill.textContent = 'Almost done';
    } else if (qt.running) {
      statusPill.textContent = 'Running';
    } else {
      statusPill.textContent = 'Ready';
    }
  }

  const endsPill = $('#qt-ends-pill');
  if (endsPill) {
    const endClock = fmt12Date(new Date(now + rem));
    const endHTML = overdue
      ? `Ended <strong>${esc(endClock)}</strong>`
      : (qt.running ? `Ends at <strong>${esc(endClock)}</strong>` : `Ends ~<strong>${esc(endClock)}</strong>`);
    if (endsPill.innerHTML !== endHTML) endsPill.innerHTML = endHTML;
  }

  const big = $('#qt-big');
  if (big) {
    renderBigDur(big, Math.abs(rem), overdue ? '+' : '');
    big.classList.toggle('over', overdue);
    big.classList.toggle('warn', warning);
    big.classList.toggle('paused', isPaused);
  }

  const subBtn = $('#qt-btn-sub');
  if (subBtn) subBtn.disabled = rem <= 0;

  const barDur = $('#qt-bar-dur');
  if (barDur) {
    const durStr = `${Math.max(1, Math.round(qt.totalMs / 60000))}m`;
    if (barDur.textContent !== durStr) barDur.textContent = durStr;
  }

  const track = $('#qt-bar-track');
  if (track) track.classList.toggle('is-active', qt.running || isPaused || overdue);

  const fill = $('#qt-bar-fill');
  if (fill) {
    const pct = overdue ? 100 : Math.min(100, Math.max(0, ((qt.totalMs - rem) / Math.max(1, qt.totalMs)) * 100));
    fill.style.width = pct.toFixed(1) + '%';
    fill.classList.toggle('over', overdue);
    fill.classList.toggle('warn', warning);
    const qtCanvas = $('#qt-bar-canvas');
    if (qtCanvas) {
      qtCanvas.dataset.fillPct = (pct / 100).toFixed(4);
      qtCanvas.dataset.state = overdue ? 'over' : (warning ? 'warn' : 'normal');
      qtCanvas.dataset.paused = qt.running ? '0' : '1';
      ensureBarShaderLoop();
    }
  }
}

function deleteHistoryEntry(id, btn = null, e = null) {
  if (e) e.stopPropagation();
  if (btn && !confirmSetupTwoTap(`del-history:${id}`, btn, 'Delete?')) return;
  historyLog = historyLog.filter((h) => h.id !== id);
  saveHistory();
  scheduleSyncPush(500);
  renderHistory();
  showToast('Deleted history record');
}

/* ================= Import / Export / Reset ================= */

function exportData() {
  const payload = { version: 2, config, prefs: syncablePrefsPayload(), history: historyLog };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'class-timer-data.json';
  a.click();
  URL.revokeObjectURL(a.href);
  showToast('Exported backup JSON');
}

function importData(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      // Supports both Gist full-backup shape ({ version, config, prefs, history })
      // and legacy config-only export ({ activitySets, classes }).
      const rawCfg = data.config && typeof data.config === 'object' ? data.config : data;
      if (!Array.isArray(rawCfg.classes) && !Array.isArray(rawCfg.activitySets)) {
        throw new Error('bad shape');
      }
      if (Array.isArray(rawCfg.classes)) {
        const okClasses = rawCfg.classes.every((c) => typeof c.start === 'string' && /^\d{1,2}:\d{2}$/.test(c.start));
        if (!okClasses) throw new Error('bad class start time');
      }
      config = migrateConfig(rawCfg);
      if (data.prefs && typeof data.prefs === 'object') applyImportedPrefs(data.prefs);
      if (Array.isArray(data.history)) mergeHistory(data.history);
      beeped.clear();
      dismissActiveAlert(null, { stopAudio: true });
      stopVoiceListening();
      markConfigChanged();
      runtime = { date: todayKey(), selected: null, byClass: {} };
      saveRuntime();
      renderSettings();
      renderChips();
      renderStage();
      broadcastDisplayState(true);
      showToast('Imported backup');
    } catch {
      showToast('That file is not a valid Class Timer export or Gist backup.', true);
    }
  };
  reader.readAsText(file);
}

function resetAllData(e) {
  if (e) e.stopPropagation();
  const btn = $('#btn-reset-data');
  if (btn && !confirmSetupTwoTap('reset-all', btn, 'Confirm Reset?')) return;
  config = defaultConfig();
  prefs = defaultPrefs();
  historyLog = [];
  runtime = { date: todayKey(), selected: null, byClass: {} };
  beeped.clear();
  dismissActiveAlert(null, { stopAudio: true });
  stopVoiceListening();
  plannerUndoStack.length = 0;
  plannerOpen = false;
  plannerSubpanel = null;
  plannerDateKey = 'default';
  expandedTemplateIds.clear();
  qt.running = false;
  qt.editing = false;
  qt.expanded = false;
  qt.startedAt = null;
  qt.totalMs = 5 * 60000;
  qt.remainingMs = qt.totalMs;
  qt.label = 'Break';
  qt.warned = false;
  qt.beeped = false;
  saveConfig();
  savePrefs();
  saveHistory();
  saveRuntime();
  applyTheme();
  applyDisplayPrefs();
  updateSoundButton();
  syncDisplayTogglesFromPrefs();
  document.body.classList.toggle('dim-fs', Boolean(prefs.dimFs));
  if (prefs.keepAwake) ensureWakeLock();
  else releaseWakeLock();
  renderTimerFontPicker();
  renderBarStylePicker();
  renderSoundSettings();
  renderSettings();
  renderChips();
  renderStage();
  broadcastDisplayState(true);
  showToast('Reset local classes, history, and settings to defaults');
}

/* ================= Bar Styles, Daily Random & Shader Engine ================= */

const BAR_STYLE_OPTIONS = [
  { id: 'auto',     name: 'Daily Random', sub: 'Fresh calm style each day' },
  { id: 'luminous', name: 'Luminous',     sub: 'Soft frosted glass' },
  { id: 'liquid',   name: 'Liquid',       sub: 'Gentle rolling wave' },
  { id: 'grain',    name: 'Grain',        sub: 'Frosted mist fade' },
  { id: 'bands',    name: 'Bands',        sub: 'Calm layered ribbons' },
  { id: 'threads',  name: 'Threads',      sub: 'Soft brushed silk' },
  { id: 'minimal',  name: 'Minimal',      sub: 'Quiet flat fill' },
];
const DAILY_BAR_POOL = ['luminous', 'liquid', 'grain', 'bands', 'threads'];
const SHADER_BAR_STYLES = new Set(['liquid', 'grain', 'bands', 'threads']);
const BAR_SPEED_OPTIONS = [
  { id: 'still',  label: 'Still',  mult: 0 },
  { id: 'slow',   label: 'Slow',   mult: 0.45 },
  { id: 'calm',   label: 'Calm',   mult: 1.0 },
  { id: 'lively', label: 'Lively', mult: 2.1 },
];
const BAR_PALETTE_OPTIONS = [
  {
    id: 'aurora',
    name: 'Aurora',
    sub: 'Indigo · Sky · Teal',
    tones: [
      ['#6366f1', '#818cf8', 'rgba(99, 102, 241, 0.28)'],
      ['#8b5cf6', '#38bdf8', 'rgba(56, 189, 248, 0.3)'],
      ['#06b6d4', '#34d399', 'rgba(52, 211, 153, 0.26)'],
      ['#3b82f6', '#a855f7', 'rgba(139, 92, 246, 0.28)'],
    ],
    uniform: ['#6366f1', '#22d3ee', 'rgba(99, 102, 241, 0.28)'],
    ui: { a: '#6366f1', b: '#3b82f6', c: '#06b6d4', rgb: '99, 102, 241', rgb2: '34, 211, 238', textDark: '#38bdf8', textLight: '#0284c7' },
  },
  {
    id: 'ocean',
    name: 'Ocean',
    sub: 'Cobalt · Aqua · Mist',
    tones: [
      ['#1d4ed8', '#60a5fa', 'rgba(59, 130, 246, 0.28)'],
      ['#0284c7', '#38bdf8', 'rgba(56, 189, 248, 0.28)'],
      ['#0891b2', '#2dd4bf', 'rgba(45, 212, 191, 0.26)'],
      ['#0369a1', '#818cf8', 'rgba(96, 165, 250, 0.26)'],
    ],
    uniform: ['#0284c7', '#38bdf8', 'rgba(56, 189, 248, 0.28)'],
    ui: { a: '#1d4ed8', b: '#0284c7', c: '#0891b2', rgb: '37, 99, 235', rgb2: '56, 189, 248', textDark: '#38bdf8', textLight: '#0369a1' },
  },
  {
    id: 'forest',
    name: 'Forest',
    sub: 'Pine · Sage · Mint',
    tones: [
      ['#047857', '#34d399', 'rgba(52, 211, 153, 0.26)'],
      ['#0f766e', '#2dd4bf', 'rgba(45, 212, 191, 0.26)'],
      ['#15803d', '#4ade80', 'rgba(74, 222, 128, 0.24)'],
      ['#0d9488', '#5eead4', 'rgba(94, 234, 212, 0.24)'],
    ],
    uniform: ['#059669', '#34d399', 'rgba(52, 211, 153, 0.26)'],
    ui: { a: '#047857', b: '#059669', c: '#0d9488', rgb: '16, 185, 129', rgb2: '52, 211, 153', textDark: '#34d399', textLight: '#047857' },
  },
  {
    id: 'sunset',
    name: 'Sunset',
    sub: 'Coral · Amber · Warm',
    tones: [
      ['#c2410c', '#fb923c', 'rgba(251, 146, 60, 0.28)'],
      ['#d97706', '#fbbf24', 'rgba(251, 191, 36, 0.26)'],
      ['#be123c', '#fb7185', 'rgba(251, 113, 133, 0.26)'],
      ['#b45309', '#f59e0b', 'rgba(245, 158, 11, 0.26)'],
    ],
    uniform: ['#ea580c', '#fb923c', 'rgba(251, 146, 60, 0.28)'],
    ui: { a: '#c2410c', b: '#ea580c', c: '#d97706', rgb: '234, 88, 12', rgb2: '251, 146, 60', textDark: '#fb923c', textLight: '#c2410c' },
  },
  {
    id: 'berry',
    name: 'Berry',
    sub: 'Plum · Rose · Orchid',
    tones: [
      ['#7e22ce', '#c084fc', 'rgba(192, 132, 252, 0.28)'],
      ['#9d174d', '#f472b6', 'rgba(244, 114, 182, 0.26)'],
      ['#6d28d9', '#a78bfa', 'rgba(167, 139, 250, 0.26)'],
      ['#be185d', '#fb7185', 'rgba(244, 114, 182, 0.26)'],
    ],
    uniform: ['#9333ea', '#f472b6', 'rgba(192, 132, 252, 0.28)'],
    ui: { a: '#7e22ce', b: '#a21caf', c: '#be185d', rgb: '168, 85, 247', rgb2: '244, 114, 182', textDark: '#f472b6', textLight: '#9d174d' },
  },
  {
    id: 'slate',
    name: 'Slate',
    sub: 'Quiet monochrome',
    tones: [
      ['#475569', '#94a3b8', 'rgba(148, 163, 184, 0.22)'],
      ['#334155', '#cbd5e1', 'rgba(203, 213, 225, 0.2)'],
      ['#52525b', '#a1a1aa', 'rgba(161, 161, 170, 0.2)'],
      ['#3f3f46', '#d4d4d8', 'rgba(212, 212, 216, 0.2)'],
    ],
    uniform: ['#475569', '#cbd5e1', 'rgba(148, 163, 184, 0.22)'],
    ui: { a: '#334155', b: '#475569', c: '#64748b', rgb: '148, 163, 184', rgb2: '203, 213, 225', textDark: '#cbd5e1', textLight: '#334155' },
  },
];

function resolvedBarSpeed() {
  return BAR_SPEED_OPTIONS.find((o) => o.id === prefs.barSpeed) || BAR_SPEED_OPTIONS[2];
}

function resolvedBarPalette() {
  return BAR_PALETTE_OPTIONS.find((p) => p.id === prefs.barPalette) || BAR_PALETTE_OPTIONS[0];
}

function applyBarPaletteVars(pal) {
  const s = document.documentElement.style;
  pal.tones.forEach((t, i) => {
    s.setProperty(`--pal-t${i}-a`, t[0]);
    s.setProperty(`--pal-t${i}-b`, t[1]);
    s.setProperty(`--pal-t${i}-g`, t[2]);
  });
  s.setProperty('--pal-u-a', pal.uniform[0]);
  s.setProperty('--pal-u-b', pal.uniform[1]);
  s.setProperty('--pal-u-g', pal.uniform[2]);
  if (pal.ui) {
    s.setProperty('--accent-a', pal.ui.a);
    s.setProperty('--accent-b', pal.ui.b);
    s.setProperty('--accent-c', pal.ui.c);
    s.setProperty('--accent-rgb', pal.ui.rgb);
    s.setProperty('--accent2-rgb', pal.ui.rgb2);
    s.setProperty('--accent-text-dark', pal.ui.textDark);
    s.setProperty('--accent-text-light', pal.ui.textLight);
  }
  document.body.dataset.barPalette = pal.id;
  updateFavicon();
}

let lastFaviconState = 'normal';
let lastFaviconKey = '';

function updateFavicon(state = lastFaviconState) {
  lastFaviconState = state || 'normal';
  const pal = resolvedBarPalette();
  const isLight = prefs.theme === 'light';
  const key = `${isLight ? 'L' : 'D'}|${pal.id}|${lastFaviconState}`;
  if (key === lastFaviconKey) return;
  lastFaviconKey = key;

  let [c1, c2] = pal.uniform;
  if (lastFaviconState === 'overdue') [c1, c2] = ['#e11d48', '#fb7185'];
  else if (lastFaviconState === 'warning') [c1, c2] = ['#ea580c', '#fbbf24'];
  else if (lastFaviconState === 'qa') [c1, c2] = ['#0284c7', '#22d3ee'];
  else if (lastFaviconState === 'done') [c1, c2] = ['#059669', '#34d399'];

  const bg = isLight ? '#f8fafc' : '#070a12';
  const fg = isLight ? '#0f172a' : '#eef2fa';
  let glyph = `<path d="M32 25v11l7 4" fill="none" stroke="${fg}" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>`;
  if (lastFaviconState === 'paused') {
    glyph = `<rect x="25.5" y="28" width="4.4" height="15" rx="1.6" fill="${fg}"/><rect x="34.1" y="28" width="4.4" height="15" rx="1.6" fill="${fg}"/>`;
  } else if (lastFaviconState === 'done') {
    glyph = `<path d="M23.5 36l5.8 5.8L41.5 29" fill="none" stroke="${fg}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`;
  } else if (lastFaviconState === 'overdue') {
    const alertFg = isLight ? '#e11d48' : '#fb7185';
    glyph = `<line x1="32" y1="26.5" x2="32" y2="37.5" stroke="${alertFg}" stroke-width="4.4" stroke-linecap="round"/><circle cx="32" cy="43.2" r="2.4" fill="${alertFg}"/>`;
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">`
    + `<defs><linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs>`
    + `<rect width="64" height="64" rx="15" fill="${bg}"/>`
    + `<rect x="3" y="3" width="58" height="58" rx="12" fill="none" stroke="url(#g)" stroke-width="2.4" opacity="${isLight ? '0.65' : '0.55'}"/>`
    + `<path d="M24 11h16M32 11v6" stroke="url(#g)" stroke-width="3.6" stroke-linecap="round"/>`
    + `<circle cx="32" cy="35.5" r="18" fill="none" stroke="url(#g)" stroke-width="4"/>`
    + glyph
    + `</svg>`;

  let link = document.querySelector('link[rel="icon"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    document.head.appendChild(link);
  }
  link.type = 'image/svg+xml';
  link.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function resolvedBarStyle(dateStr = isoDateKey()) {
  if (prefs.barStyle && prefs.barStyle !== 'auto' && BAR_STYLE_OPTIONS.some((o) => o.id === prefs.barStyle)) {
    return prefs.barStyle;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  const dayNum = m ? Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000) : 0;
  const seed = Number(prefs.barStyleSeed) || 0;
  // Coprime step (2 mod 5) ensures consecutive calendar days never repeat the same style.
  const idx = (((dayNum * 2 + seed) % DAILY_BAR_POOL.length) + DAILY_BAR_POOL.length) % DAILY_BAR_POOL.length;
  return DAILY_BAR_POOL[idx];
}

function barStyleLabel(id) {
  return (BAR_STYLE_OPTIONS.find((o) => o.id === id) || {}).name || id;
}

const TIMER_FONT_OPTIONS = [
  {
    id: 'orbitron',
    name: 'Orbitron',
    sub: 'Wide spacecraft',
    family: '"Orbitron", system-ui, sans-serif',
    uiFont: '"Space Grotesk", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    weight: 800,
    scale: 0.84,
    digitW: '0.86em',
    track: '0.01em',
    features: '"tnum" 1',
  },
  {
    id: 'tektur',
    name: 'Tektur',
    sub: 'Squared tech',
    family: '"Tektur", system-ui, sans-serif',
    uiFont: '"Space Grotesk", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    weight: 800,
    scale: 0.94,
    digitW: '0.72em',
    track: '0em',
    features: '"tnum" 1, "zero" 1',
  },
  {
    id: 'michroma',
    name: 'Michroma',
    sub: 'Eurostile wide',
    family: '"Michroma", system-ui, sans-serif',
    uiFont: '"Space Grotesk", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    weight: 400,
    scale: 0.76,
    digitW: '0.94em',
    track: '0.02em',
    features: '"tnum" 1',
  },
  {
    id: 'oxanium',
    name: 'Oxanium',
    sub: 'Squared HUD',
    family: '"Oxanium", system-ui, sans-serif',
    uiFont: '"Space Grotesk", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    weight: 800,
    scale: 0.96,
    digitW: '0.68em',
    track: '-0.01em',
    features: '"tnum" 1',
  },
  {
    id: 'chakra',
    name: 'Chakra Petch',
    sub: 'Industrial cyber',
    family: '"Chakra Petch", system-ui, sans-serif',
    uiFont: '"Space Grotesk", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    weight: 700,
    scale: 0.94,
    digitW: '0.68em',
    track: '-0.01em',
    features: '"tnum" 1',
  },
  {
    id: 'audiowide',
    name: 'Audiowide',
    sub: 'Slashed zero · Wide',
    family: '"Audiowide", system-ui, sans-serif',
    uiFont: '"Space Grotesk", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    weight: 400,
    scale: 0.84,
    digitW: '0.84em',
    track: '0.01em',
    features: '"tnum" 1',
  },
  {
    id: 'system',
    name: 'Classic Sans',
    sub: 'System default',
    family: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    uiFont: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    weight: 800,
    scale: 1,
    digitW: '0.65em',
    track: '-0.03em',
    features: '"tnum" 1',
    hiddenInGrid: true,
  },
];

function resolvedTimerFont() {
  return TIMER_FONT_OPTIONS.find((f) => f.id === prefs.timerFont) || TIMER_FONT_OPTIONS[0];
}

function applyTimerFontVars(font) {
  const s = document.documentElement.style;
  s.setProperty('--clock-font', font.family);
  s.setProperty('--ui-font', font.uiFont);
  s.setProperty('--clock-weight', String(font.weight));
  s.setProperty('--clock-sub-weight', String(font.weight <= 400 ? 400 : 600));
  s.setProperty('--clock-scale', String(font.scale));
  s.setProperty('--digit-w', font.digitW);
  s.setProperty('--clock-track', font.track);
  s.setProperty('--clock-features', font.features);
  document.body.dataset.timerFont = font.id;
  requestAnimationFrame(() => {
    positionSegTimes();
    declutterSegTimes();
    layoutSegLabels(true);
  });
}

function renderTimerFontPicker() {
  const el = $('#timer-font-picker');
  const cur = resolvedTimerFont().id;
  if (el) {
    el.innerHTML = TIMER_FONT_OPTIONS.filter((f) => !f.hiddenInGrid).map((f) => `
      <button type="button" class="font-opt ${cur === f.id ? 'active' : ''}" data-timer-font="${f.id}" role="radio" aria-checked="${cur === f.id}">
        <span class="font-preview" style="font-family:${esc(f.family)};font-weight:${f.weight};font-feature-settings:${esc(f.features)}">09:58<span class="font-preview-sec">41</span></span>
        <span class="font-opt-name">${esc(f.name)}</span>
        <span class="font-opt-sub">${esc(f.sub)}</span>
      </button>`).join('');
  }
  const sysBtn = $('#btn-font-system');
  if (sysBtn) {
    sysBtn.classList.toggle('active', cur === 'system');
    sysBtn.setAttribute('aria-pressed', cur === 'system' ? 'true' : 'false');
  }
}

function applyDisplayPrefs() {
  const eff = resolvedBarStyle();
  document.body.dataset.barStyle = eff;
  document.body.dataset.barSpeed = resolvedBarSpeed().id;
  applyBarPaletteVars(resolvedBarPalette());
  applyTimerFontVars(resolvedTimerFont());
  document.body.classList.toggle('bar-is-shader', SHADER_BAR_STYLES.has(eff));
  document.body.classList.toggle('no-aura', prefs.phaseAura === false);
  document.body.classList.toggle('no-color-arc', prefs.colorArc === false);
  ensureBarShaderLoop();
}

function drawBarShader(canvas, style, pct, c1, c2, time, paused) {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rw = Math.round(w * dpr);
  const rh = Math.round(h * dpr);
  if (canvas.width !== rw || canvas.height !== rh) {
    canvas.width = rw;
    canvas.height = rh;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  if (pct <= 0.001) {
    ctx.restore();
    return;
  }
  const xEnd = Math.max(6, Math.min(w, w * Math.min(1, pct)));
  const t = paused ? 0 : time;

  if (style === 'liquid') {
    // Broad, silky rolling liquid swells scaled cleanly to bar height (looks lush
    // on 28px settings swatches, 65px stage pills, and 120px fullscreen bars alike).
    const waveAmp = Math.max(3.5, Math.min(h * 0.14, w * 0.06, 11));
    const steps = 40;

    const buildWavePath = (baseX, phaseA, phaseB, speedA, speedB, scaleA, scaleB) => {
      const pts = [];
      for (let s = 0; s <= steps; s++) {
        const u = s / steps;
        const py = u * h;
        const offset = Math.sin(u * Math.PI * 1.85 + t * speedA + phaseA) * waveAmp * scaleA
                     + Math.cos(u * Math.PI * 3.1 - t * speedB + phaseB) * waveAmp * scaleB;
        pts.push([Math.max(0, Math.min(w, baseX + offset)), py]);
      }
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(pts[0][0], pts[0][1]);
      for (let i = 0; i < pts.length - 1; i++) {
        const mx = (pts[i][0] + pts[i + 1][0]) * 0.5;
        const my = (pts[i][1] + pts[i + 1][1]) * 0.5;
        ctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(last[0], last[1]);
      ctx.lineTo(0, h);
      ctx.closePath();
    };

    // Layer 1: soft translucent back-swell for fluid depth
    ctx.save();
    buildWavePath(xEnd + waveAmp * 0.28, 1.35, 0.6, 0.95, 0.65, 0.85, 0.22);
    const backGrad = ctx.createLinearGradient(0, 0, xEnd + waveAmp * 1.4, 0);
    backGrad.addColorStop(0, c1);
    backGrad.addColorStop(0.7, c2);
    backGrad.addColorStop(1, c2);
    ctx.globalAlpha = 0.34;
    ctx.fillStyle = backGrad;
    ctx.fill();
    ctx.restore();

    // Layer 2: main smooth velvety liquid body
    ctx.save();
    buildWavePath(xEnd, 0, 0, 1.35, 0.85, 0.82, 0.18);
    const bodyGrad = ctx.createLinearGradient(0, 0, xEnd + waveAmp, 0);
    bodyGrad.addColorStop(0, c1);
    bodyGrad.addColorStop(0.68, c2);
    bodyGrad.addColorStop(1, c2);
    ctx.shadowColor = c2;
    ctx.shadowBlur = Math.min(14, h * 0.22);
    ctx.fillStyle = bodyGrad;
    ctx.fill();

    // Layer 3: soft inner meniscus sheen + subtle rolling internal swell so even
    // 100%-filled summary bars retain an unmistakable liquid fluid feel.
    ctx.shadowBlur = 0;
    ctx.clip();
    if (pct >= 0.96) {
      const innerX = w * (0.48 + 0.14 * Math.sin(t * 0.75));
      ctx.save();
      buildWavePath(innerX, 2.2, 1.1, 1.15, 0.75, 0.9, 0.25);
      const innerGrad = ctx.createLinearGradient(Math.max(0, innerX - 36), 0, innerX + waveAmp, 0);
      innerGrad.addColorStop(0, 'rgba(255,255,255,0)');
      innerGrad.addColorStop(0.72, 'rgba(255,255,255,0.12)');
      innerGrad.addColorStop(1, 'rgba(255,255,255,0.28)');
      ctx.fillStyle = innerGrad;
      ctx.fill();
      ctx.restore();
    }
    const sheenW = Math.max(12, Math.min(34, xEnd * 0.45));
    const sheen = ctx.createLinearGradient(Math.max(0, xEnd - sheenW), 0, xEnd + waveAmp, 0);
    sheen.addColorStop(0, 'rgba(255,255,255,0)');
    sheen.addColorStop(0.62, 'rgba(255,255,255,0.16)');
    sheen.addColorStop(1, 'rgba(255,255,255,0.44)');
    ctx.fillStyle = sheen;
    ctx.fillRect(0, 0, w, h);

    const topSheen = ctx.createLinearGradient(0, 0, 0, h);
    topSheen.addColorStop(0, 'rgba(255,255,255,0.2)');
    topSheen.addColorStop(0.32, 'rgba(255,255,255,0)');
    topSheen.addColorStop(1, 'rgba(0,0,0,0.18)');
    ctx.fillStyle = topSheen;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  } else if (style === 'grain') {
    // Calm, stationary frosted-mist grain (zero flickering static) with a
    // soft feathered edge and gentle, barely-perceptible breathing sheen.
    const fadeW = Math.min(42, Math.max(18, w * 0.18));
    const fillRight = pct >= 0.96 ? w : Math.min(w, xEnd + fadeW * 0.45);
    const grad = ctx.createLinearGradient(0, 0, fillRight, 0);
    grad.addColorStop(0, c1);
    grad.addColorStop(pct >= 0.96 ? 1 : 0.72, c2);
    if (pct < 0.96) grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, fillRight, h);
    ctx.globalAlpha = 1;

    // Subtle glass top-to-bottom depth matching Liquid
    const depth = ctx.createLinearGradient(0, 0, 0, h);
    depth.addColorStop(0, 'rgba(255,255,255,0.14)');
    depth.addColorStop(0.35, 'rgba(255,255,255,0)');
    depth.addColorStop(1, 'rgba(0,0,0,0.16)');
    ctx.fillStyle = depth;
    ctx.fillRect(0, 0, pct >= 0.96 ? w : Math.min(w, xEnd), h);

    // Deterministic stationary frosted stipple (no frantic random frame jumps)
    const step = w > 180 ? 3.5 : 3;
    const cols = Math.floor(Math.min(w, pct >= 0.96 ? w : xEnd + fadeW) / step);
    const rows = Math.floor(h / step);
    const breathe = 0.88 + 0.12 * Math.sin(t * 0.55);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const px = c * step;
        const py = r * step;
        const hash = Math.sin(c * 12.9898 + r * 78.233) * 43758.5453;
        const rnd = hash - Math.floor(hash);
        if (pct >= 0.96) {
          if (rnd > 0.62) {
            ctx.fillStyle = rnd > 0.9 ? 'rgba(255,255,255,0.15)' : 'rgba(255,255,255,0.07)';
            ctx.fillRect(px, py, 1.5, 1.5);
          }
        } else {
          const dist = (px - (xEnd - fadeW * 0.55)) / fadeW;
          if (dist < 0) {
            if (rnd > 0.64) {
              ctx.fillStyle = rnd > 0.9 ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.07)';
              ctx.fillRect(px, py, 1.5, 1.5);
            }
          } else if (dist < 1.05) {
            const prob = Math.max(0, 1 - dist * 0.95);
            if (rnd < prob * 0.55) {
              ctx.fillStyle = rnd < prob * 0.2 ? 'rgba(255,255,255,0.55)' : c2;
              ctx.globalAlpha = prob * 0.52 * breathe;
              ctx.fillRect(px, py, 1.7, 1.7);
              ctx.globalAlpha = 1;
            }
          }
        }
      }
    }
  } else if (style === 'bands') {
    // Calm, softly layered horizontal ribbons drifting at a meditative pace
    // without harsh dark gaps or bright strobing white caps.
    const count = h < 34 ? 4 : 5;
    const bh = h / count;
    const amp = Math.min(5, Math.max(2, h * 0.08));

    // Soft continuous backdrop so ribbons never create jarring dark stripes
    const baseGrad = ctx.createLinearGradient(0, 0, Math.min(w, xEnd + amp), 0);
    baseGrad.addColorStop(0, c1);
    baseGrad.addColorStop(0.85, c2);
    baseGrad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.globalAlpha = 0.42;
    ctx.fillStyle = baseGrad;
    ctx.fillRect(0, 0, pct >= 0.96 ? w : Math.min(w, xEnd + amp * 0.6), h);
    ctx.globalAlpha = 1;

    for (let i = 0; i < count; i++) {
      const slowWave = Math.sin(t * 0.45 + i * 1.15) * amp;
      const stagger = ((i % 2 === 0 ? 1 : -1) * amp * 0.35);
      const bw = pct >= 0.96 ? w : Math.max(8, Math.min(w, xEnd + slowWave + stagger));
      const g = ctx.createLinearGradient(0, 0, bw, 0);
      g.addColorStop(0, c1);
      g.addColorStop(0.76, c2);
      g.addColorStop(1, pct >= 0.96 ? c2 : 'rgba(255,255,255,0.22)');
      ctx.globalAlpha = 0.72 + (i % 2 === 0 ? 0.14 : 0.04);
      ctx.fillStyle = g;
      ctx.fillRect(0, i * bh + 0.5, bw, Math.max(1, bh - 0.8));

      // Delicate translucent sheen inside each band (visible even at 100%)
      if (pct >= 0.96) {
        const shimmerX = w * (0.45 + 0.22 * Math.sin(t * 0.38 + i * 1.25));
        const sg = ctx.createLinearGradient(shimmerX - 48, 0, shimmerX + 48, 0);
        sg.addColorStop(0, 'rgba(255,255,255,0)');
        sg.addColorStop(0.5, 'rgba(255,255,255,0.1)');
        sg.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.globalAlpha = 1;
        ctx.fillStyle = sg;
        ctx.fillRect(0, i * bh + 0.5, w, Math.max(1, bh - 0.8));
      }
    }
    ctx.globalAlpha = 1;
    const topSheen = ctx.createLinearGradient(0, 0, 0, h);
    topSheen.addColorStop(0, 'rgba(255,255,255,0.14)');
    topSheen.addColorStop(0.32, 'rgba(255,255,255,0)');
    topSheen.addColorStop(1, 'rgba(0,0,0,0.16)');
    ctx.fillStyle = topSheen;
    ctx.fillRect(0, 0, pct >= 0.96 ? w : Math.min(w, xEnd + amp), h);
  } else if (style === 'threads') {
    // Calm brushed-silk optical fibers resting over a velvety translucent base,
    // swaying slowly with soft feathery tips (zero rapid neon jitter).
    const amp = Math.min(5, Math.max(2, h * 0.075));
    const baseW = pct >= 0.96 ? w : Math.min(w, xEnd + amp * 0.4);
    const baseGrad = ctx.createLinearGradient(0, 0, Math.max(8, baseW), 0);
    baseGrad.addColorStop(0, c1);
    baseGrad.addColorStop(0.82, c2);
    baseGrad.addColorStop(1, pct >= 0.96 ? c2 : 'rgba(0,0,0,0)');
    ctx.globalAlpha = 0.72;
    ctx.fillStyle = baseGrad;
    ctx.fillRect(0, 0, baseW, h);
    ctx.globalAlpha = 1;

    const count = Math.max(7, Math.min(16, Math.floor(h / 4.2)));
    const th = h / count;
    for (let i = 0; i < count; i++) {
      const sway = Math.sin(i * 2.1 + t * 0.5) * amp + Math.cos(i * 1.3 - t * 0.32) * (amp * 0.35);
      const tw = pct >= 0.96 ? w : Math.max(6, Math.min(w, xEnd + sway));
      const y = i * th + th * 0.5;
      const g = ctx.createLinearGradient(0, 0, tw, 0);
      g.addColorStop(0, 'rgba(255,255,255,0.03)');
      g.addColorStop(0.68, 'rgba(255,255,255,0.13)');
      g.addColorStop(1, pct >= 0.96 ? 'rgba(255,255,255,0.1)' : 'rgba(255,255,255,0.26)');
      ctx.strokeStyle = g;
      ctx.lineWidth = Math.max(1, Math.min(1.8, th * 0.38));
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(tw, y);
      ctx.stroke();
    }

    const topSheen = ctx.createLinearGradient(0, 0, 0, h);
    topSheen.addColorStop(0, 'rgba(255,255,255,0.15)');
    topSheen.addColorStop(0.32, 'rgba(255,255,255,0)');
    topSheen.addColorStop(1, 'rgba(0,0,0,0.16)');
    ctx.fillStyle = topSheen;
    ctx.fillRect(0, 0, baseW, h);
  }
  ctx.restore();
}

let barShaderRaf = null;
let barShaderTime = 0;
let barShaderLastTs = 0;
const prefersReducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function getSegColors(el) {
  const cs = getComputedStyle(el);
  const c1 = cs.getPropertyValue('--seg-c1').trim() || '#6366f1';
  const c2 = cs.getPropertyValue('--seg-c2').trim() || '#22d3ee';
  return [c1, c2];
}

function paintBarShaders(ts) {
  barShaderRaf = null;
  if (document.visibilityState === 'hidden') {
    barShaderLastTs = 0;
    return;
  }
  const dt = barShaderLastTs ? Math.min(0.05, (ts - barShaderLastTs) / 1000) : 0;
  barShaderLastTs = ts;
  const reduced = prefersReducedMotion();
  const speedOpt = resolvedBarSpeed();
  const isStill = reduced || speedOpt.mult === 0;
  if (!isStill) barShaderTime += dt * speedOpt.mult;

  const effStyle = document.body.dataset.barStyle || resolvedBarStyle();
  const isShader = SHADER_BAR_STYLES.has(effStyle);
  const activePal = resolvedBarPalette();
  let needNextFrame = false;

  // 1. Stage active segment(s) & completed session summary bar
  document.querySelectorAll('#stage .seg-canvas').forEach((canvas) => {
    const parent = canvas.parentElement;
    const isCur = parent && parent.classList.contains('current');
    const isDoneSummary = Boolean(parent && parent.classList.contains('done') && parent.closest('.done'));
    if (isShader && (isCur || isDoneSummary)) {
      const pct = isDoneSummary ? 1 : (Number(parent.dataset.fillPct) || 0);
      const paused = (isCur && parent.dataset.paused === '1') || isStill;
      const [c1, c2] = getSegColors(parent);
      drawBarShader(canvas, effStyle, pct, c1, c2, barShaderTime, paused);
      if (!paused && pct > 0.001) needNextFrame = true;
    } else if (canvas.width > 0 && canvas.height > 0) {
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  });

  // 2. Quick Timer modal bar
  const qtCanvas = $('#qt-bar-canvas');
  if (qtCanvas && qt.open) {
    if (isShader) {
      const pct = Number(qtCanvas.dataset.fillPct) || 0;
      const paused = qtCanvas.dataset.paused === '1' || isStill;
      const st = qtCanvas.dataset.state || 'normal';
      const [c1, c2] = st === 'over'
        ? ['#e11d48', '#fb7185']
        : st === 'warn'
          ? ['#ea580c', '#fbbf24']
          : [activePal.uniform[0], activePal.uniform[1]];
      drawBarShader(qtCanvas, effStyle, pct, c1, c2, barShaderTime, paused);
      if (!paused && pct > 0.001) needNextFrame = true;
    } else if (qtCanvas.width > 0 && qtCanvas.height > 0) {
      const ctx = qtCanvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, qtCanvas.width, qtCanvas.height);
    }
  }

  // 3. Run History Insights summary pacing bar while History overlay is open
  const historyOpen = $('#history-overlay') && !$('#history-overlay').classList.contains('hidden');
  if (historyOpen) {
    document.querySelectorAll('#history-body .pace-canvas').forEach((canvas) => {
      if (isShader) {
        const [c1, c2] = getSegColors(canvas.parentElement);
        drawBarShader(canvas, effStyle, 1, c1, c2, barShaderTime, isStill);
        if (!isStill) needNextFrame = true;
      } else if (canvas.width > 0 && canvas.height > 0) {
        canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
      }
    });
  }

  // 4. Setup -> Display live mini-swatches while Settings panel is open
  const settingsOpen = $('#settings-overlay') && !$('#settings-overlay').classList.contains('hidden');
  if (settingsOpen) {
    const swatchToneIdx = { liquid: 0, grain: 1, bands: 2, threads: 3 };
    document.querySelectorAll('#bar-style-picker canvas[data-swatch-style]').forEach((canvas) => {
      const st = canvas.dataset.swatchStyle;
      const tIdx = swatchToneIdx[st] ?? 0;
      const tone = activePal.tones[tIdx] || activePal.uniform;
      drawBarShader(canvas, st, 0.58, tone[0], tone[1], barShaderTime, isStill);
      if (!isStill) needNextFrame = true;
    });
  }

  if (needNextFrame) {
    barShaderRaf = requestAnimationFrame(paintBarShaders);
  } else {
    barShaderLastTs = 0;
  }
}

function ensureBarShaderLoop() {
  if (barShaderRaf != null) return;
  const effStyle = document.body.dataset.barStyle || resolvedBarStyle();
  const settingsOpen = $('#settings-overlay') && !$('#settings-overlay').classList.contains('hidden');
  const historyOpen = $('#history-overlay') && !$('#history-overlay').classList.contains('hidden');
  if (!SHADER_BAR_STYLES.has(effStyle) && !settingsOpen) {
    // Clear any leftover canvas pixels once when switching from a shader to CSS style
    document.querySelectorAll('.seg-canvas, #qt-bar-canvas, .pace-canvas').forEach((c) => {
      if (c.width > 0 && c.height > 0) c.getContext('2d')?.clearRect(0, 0, c.width, c.height);
    });
    return;
  }
  if (!SHADER_BAR_STYLES.has(effStyle) && historyOpen && !settingsOpen) return;
  barShaderRaf = requestAnimationFrame(paintBarShaders);
}

function renderBarStylePicker() {
  const picker = $('#bar-style-picker');
  const todayPill = $('#bar-style-today');
  if (!picker) return;

  const selected = prefs.barStyle || 'auto';
  const eff = resolvedBarStyle();
  if (todayPill) {
    todayPill.innerHTML = selected === 'auto'
      ? `Today: <strong>${esc(barStyleLabel(eff))}</strong> <button type="button" class="btn xs ghost" id="btn-reroll-style" title="Pick a different style for today">↻ Try another</button>`
      : '';
    $('#btn-reroll-style')?.addEventListener('click', () => {
      prefs.barStyleSeed = ((Number(prefs.barStyleSeed) || 0) + 1) % DAILY_BAR_POOL.length;
      savePrefs();
      applyDisplayPrefs();
      renderBarStylePicker();
      broadcastDisplayState(true);
      showToast(`Today's bar style: ${barStyleLabel(resolvedBarStyle())}`);
    });
  }

  picker.innerHTML = BAR_STYLE_OPTIONS.map((opt) => {
    const isActive = selected === opt.id;
    let swatchHTML = '';
    if (opt.id === 'auto') {
      swatchHTML = `<div class="style-swatch style-swatch-auto">✦ ${esc(barStyleLabel(eff))}</div>`;
    } else if (SHADER_BAR_STYLES.has(opt.id)) {
      swatchHTML = `<div class="style-swatch"><canvas data-swatch-style="${opt.id}" aria-hidden="true"></canvas></div>`;
    } else {
      swatchHTML = `<div class="style-swatch style-swatch-${opt.id}"></div>`;
    }
    return `
      <button type="button" class="style-opt ${isActive ? 'active' : ''}" data-bar-opt="${opt.id}" role="radio" aria-checked="${isActive}">
        ${swatchHTML}
        <span class="style-opt-name">${esc(opt.name)}</span>
        <span class="style-opt-sub">${esc(opt.sub)}</span>
      </button>`;
  }).join('');

  renderBarSpeedPicker();
  renderBarPalettePicker();
  ensureBarShaderLoop();
}

function renderBarSpeedPicker() {
  const el = $('#bar-speed-picker');
  if (!el) return;
  const cur = resolvedBarSpeed().id;
  el.innerHTML = BAR_SPEED_OPTIONS.map((opt) => `
    <button type="button" class="speed-opt ${cur === opt.id ? 'active' : ''}" data-bar-speed="${opt.id}" role="radio" aria-checked="${cur === opt.id}">
      ${esc(opt.label)}
    </button>`).join('');
}

function renderBarPalettePicker() {
  const el = $('#bar-palette-picker');
  if (!el) return;
  const cur = resolvedBarPalette().id;
  el.innerHTML = BAR_PALETTE_OPTIONS.map((pal) => `
    <button type="button" class="palette-opt ${cur === pal.id ? 'active' : ''}" data-bar-palette="${pal.id}" role="radio" aria-checked="${cur === pal.id}">
      <div class="palette-strip">
        ${pal.tones.map((t) => `<span class="palette-chip" style="background:linear-gradient(135deg,${t[0]},${t[1]})"></span>`).join('')}
      </div>
      <span class="palette-name">${esc(pal.name)}</span>
      <span class="palette-sub">${esc(pal.sub)}</span>
    </button>`).join('');
}

function renderSoundSettings() {
  const typeEl = $('#sound-type-picker');
  if (typeEl) {
    const cur = resolvedSoundOption().id;
    typeEl.innerHTML = SOUND_OPTIONS.map((snd) => `
      <button type="button" class="sound-opt ${cur === snd.id ? 'active' : ''}" data-sound-type="${snd.id}" role="radio" aria-checked="${cur === snd.id}">
        <span class="sound-opt-top">
          <span class="sound-opt-name">${esc(snd.name)}</span>
          <span class="sound-opt-ico" aria-hidden="true">${ICO.bell}</span>
        </span>
        <span class="sound-opt-sub">${esc(snd.sub)}</span>
      </button>`).join('');
  }

  const volRange = $('#sound-volume-range');
  const volVal = $('#sound-volume-val');
  const pct = Math.round(resolvedSoundVolume() * 100);
  if (volRange) {
    volRange.value = String(pct);
    volRange.style.setProperty('--vol-pct', `${((pct - 10) / 90) * 100}%`);
  }
  if (volVal) volVal.textContent = `${pct}%`;

  const repEl = $('#sound-repeat-picker');
  if (repEl) {
    const curRep = resolvedSoundRepeat().id;
    repEl.innerHTML = SOUND_REPEAT_OPTIONS.map((opt) => `
      <button type="button" class="speed-opt ${curRep === opt.id ? 'active' : ''}" data-sound-repeat="${opt.id}" role="radio" aria-checked="${curRep === opt.id}">
        ${esc(opt.label)}
      </button>`).join('');
  }

  const unmuteBtn = $('#btn-sound-unmute-inline');
  if (unmuteBtn) unmuteBtn.classList.toggle('hidden', Boolean(prefs.sound));
  updateTestSoundButton();
}

/* ================= Top Bar & Theme ================= */

function updateSoundButton() {
  const btn = $('#btn-sound');
  if (btn) {
    btn.innerHTML = prefs.sound ? ICO.bell : ICO.bellOff;
    btn.title = prefs.sound ? 'Mute warning & end chimes (M)' : 'Unmute warning & end chimes (M)';
  }
}

function toggleSoundMute({ toast = false } = {}) {
  prefs.sound = !prefs.sound;
  savePrefs({ sync: true });
  updateSoundButton();
  if (prefs.sound) {
    playNotificationCue('end');
  } else {
    dismissActiveAlert(null, { stopAudio: true });
    stopPlayingCues();
  }
  renderSoundSettings();
  if (toast) showToast(prefs.sound ? 'Sound chimes on' : 'Sound chimes muted');
}

function openShortcuts() {
  $('#shortcuts-overlay')?.classList.remove('hidden');
}

function closeShortcuts() {
  $('#shortcuts-overlay')?.classList.add('hidden');
}

function toggleStartOrPause() {
  const session = currentSession();
  if (!session) return;
  const rt = rtFor(session.id);
  if (rt.done) return;
  if (rt.index === -1) startSessionNow();
  else if (rt.phase === 'ready') beginPresentationTalk();
  else togglePause();
}

function togglePlannerDrawer() {
  const session = currentSession();
  if (!session) return;
  plannerOpen = !plannerOpen;
  if (plannerOpen && session.kind === 'class') {
    const activeDk = activeDateKeyFor(session.data);
    plannerDateKey = (session.data.datedPlans && session.data.datedPlans[activeDk]) ? activeDk : 'default';
  }
  if (!plannerOpen) {
    plannerSubpanel = null;
    flushPendingSync(false);
  }
  renderStage();
}

function switchToSessionById(sessionId) {
  if (!sessionId || runtime.selected === sessionId) return;
  stopVoiceListening();
  dismissActiveAlert('main');
  inlineIntroEdit = false;
  plannerSubpanel = null;
  expandedGroupNotes.clear();
  selectedApplyTargets.clear();
  runtime.selected = sessionId;
  const nextSess = findSession(sessionId);
  if (nextSess && nextSess.kind === 'class') {
    const activeDk = activeDateKeyFor(nextSess.data);
    plannerDateKey = (nextSess.data.datedPlans && nextSess.data.datedPlans[activeDk]) ? activeDk : 'default';
  } else {
    plannerDateKey = 'default';
  }
  saveRuntime();
  renderChips();
  renderStage();
}

function applyTheme() {
  document.documentElement.classList.toggle('light', prefs.theme === 'light');
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = prefs.theme === 'light' ? '#edf1f8' : '#070a12';
  const btn = $('#btn-theme');
  if (btn) btn.innerHTML = prefs.theme === 'light' ? ICO.moon : ICO.sun;
  updateFavicon();
}

function setTheme(theme) {
  prefs.theme = theme;
  savePrefs({ sync: true });
  applyTheme();
  broadcastDisplayState(true);
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
}

/* ================= Init ================= */

function init() {
  applyTheme();
  applyDisplayPrefs();
  document.body.classList.toggle('dim-fs', prefs.dimFs);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') ensureBarShaderLoop();
  });
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      positionSegTimes();
      declutterSegTimes();
      layoutSegLabels(true);
    });
  }
  let segResizeRaf = 0;
  window.addEventListener('resize', () => {
    cancelAnimationFrame(segResizeRaf);
    segResizeRaf = requestAnimationFrame(() => {
      positionSegTimes();
      declutterSegTimes();
      layoutSegLabels(true);
    });
  });

  // Register installable PWA service worker for offline reliability
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // Pop-out clean display window mode
  if (IS_DISPLAY) {
    document.body.classList.add('display-mode');
    document.title = 'Class Timer · Display';
    document.addEventListener('fullscreenchange', () => {
      document.body.classList.toggle('fs', Boolean(document.fullscreenElement));
      lastSegLayoutSig = '';
      requestAnimationFrame(() => {
        positionSegTimes();
        declutterSegTimes();
        layoutSegLabels(true);
      });
    });
    if (displayChannel) {
      displayChannel.onmessage = (e) => {
        if (e.data && (e.data.type === 'state' || e.data.type === 'clock')) renderDisplayMirror(e.data);
        else if (e.data && e.data.type === 'flash') triggerVisualFlash(e.data.kind, false);
      };
      displayChannel.postMessage({ type: 'hello' });
    }
    $('#stage').innerHTML = `<section class="card onboarding"><h2>Audience / Projector Display</h2><p>Connected — waiting for the main Class Timer window…</p></section>`;
    document.addEventListener('keydown', (e) => {
      if (e.key === 'f' || e.key === 'F') toggleFullscreen();
    });
    ensureWakeLock();
    return;
  }

  // Controller window responds to display window "hello"
  if (displayChannel) {
    displayChannel.onmessage = (e) => {
      if (e.data && e.data.type === 'hello') broadcastDisplayState(true);
    };
  }

  // Auto-detect offline/online state and flush queued Gist edits on reconnect
  window.addEventListener('offline', () => {
    updateSyncIndicators();
    renderSyncPanel();
  });
  window.addEventListener('online', () => {
    updateSyncIndicators();
    renderSyncPanel();
    if (isSyncConnected()) {
      if (hasPendingPush && sync.token) {
        pushToGist({ notify: true });
      } else {
        maybePull({ forceCooldown: true });
      }
    }
  });

  $('#btn-sync-top')?.addEventListener('click', () => {
    if (!isSyncConnected() || syncStatus.state === 'error') {
      openSettings({ focusSync: true });
    } else {
      manualSyncNow();
    }
  });
  $('#btn-quick-timer')?.addEventListener('click', () => {
    if (qt.open) minimizeQuickTimer();
    else openQuickTimer();
  });
  $('#btn-qt-minimize')?.addEventListener('click', minimizeQuickTimer);
  $('#btn-close-qt')?.addEventListener('click', stopAndCloseQuickTimer);
  $('#btn-qt-expand')?.addEventListener('click', qtToggleExpand);
  $('#btn-qt-edit')?.addEventListener('click', () => {
    qt.editing = !qt.editing;
    renderQuickTimer();
    if (qt.editing) {
      setTimeout(() => {
        const el = $('#qt-label-in');
        if (el) { el.focus(); el.select(); }
      }, 30);
    }
  });
  $('#quick-timer-overlay')?.addEventListener('click', (e) => {
    if (e.target === $('#quick-timer-overlay')) {
      if (qtIsPristine()) stopAndCloseQuickTimer();
      else minimizeQuickTimer();
    }
  });
  $('#qt-body')?.addEventListener('click', (e) => {
    const customBtn = e.target.closest('[data-qt-custom]');
    if (customBtn) {
      const labelIn = $('#qt-label-in');
      if (labelIn) {
        labelIn.value = '';
        labelIn.focus();
      }
      return;
    }
    const labelBtn = e.target.closest('[data-qt-label]');
    if (labelBtn) {
      qtSetLabel(labelBtn.dataset.qtLabel);
      return;
    }
    const presetBtn = e.target.closest('[data-qt-preset]');
    if (presetBtn) {
      qtSetDuration(Number(presetBtn.dataset.qtPreset));
      return;
    }
    const stepBtn = e.target.closest('[data-qt-step]');
    if (stepBtn) {
      const curMin = Math.max(1, Math.round(qt.totalMs / 60000));
      const delta = (Number(stepBtn.dataset.qtStep) || 0) * (e.shiftKey ? 5 : 1);
      qtSetDuration(curMin + delta);
      return;
    }
    const adjBtn = e.target.closest('[data-qt-adj]');
    if (adjBtn) {
      qtAddMs((Number(adjBtn.dataset.qtAdj) || 0) * (e.shiftKey ? 5 : 1));
      adjBtn.blur();
      return;
    }
    const actBtn = e.target.closest('[data-qt-action]');
    if (!actBtn) return;
    const act = actBtn.dataset.qtAction;
    if (act === 'toggle') {
      qtTogglePause();
    } else if (act === 'reset') {
      qtReset();
    }
  });
  $('#qt-body')?.addEventListener('input', (e) => {
    if (e.target.id === 'qt-label-in') {
      qtSetLabel(e.target.value, { syncInput: false });
    } else if (e.target.id === 'qt-min-in') {
      const v = Math.round(Number(e.target.value));
      if (v >= 1 && v <= 180) {
        dismissActiveAlert('qt');
        qt.totalMs = v * 60000;
        qt.remainingMs = qt.totalMs;
        qt.startedAt = null;
        qt.running = false;
        qt.warned = false;
        qt.beeped = false;
        document.querySelectorAll('#qt-body .qt-preset').forEach((b) => {
          b.classList.toggle('active', Number(b.dataset.qtPreset) === v);
        });
        updateQuickTimerDynamic();
      }
    }
  });
  $('#qt-body')?.addEventListener('change', (e) => {
    if (e.target.id === 'qt-min-in') {
      qtSetDuration(Number(e.target.value) || 5);
    }
  });
  $('#qt-body')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'qt-label-in') {
      e.preventDefault();
      qtRememberLabel(e.target.value);
      e.target.blur();
      if (!qt.running) qtTogglePause();
    } else if (e.key === 'Enter' && e.target.id === 'qt-min-in') {
      e.preventDefault();
      qtSetDuration(Number(e.target.value) || 5, { autoStart: true });
    }
  });
  $('#btn-popout')?.addEventListener('click', openDisplayWindow);
  $('#btn-settings').addEventListener('click', () => openSettings());
  $('#btn-close-settings').addEventListener('click', closeSettings);
  $('#setup-tabs')?.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-stab]');
    if (!tabBtn) return;
    setSettingsTab(tabBtn.dataset.stab);
  });
  $('#settings-overlay').addEventListener('click', (e) => {
    if (e.target === $('#settings-overlay')) closeSettings();
  });
  $('#panel-body').addEventListener('click', handleSettingsClick);
  $('#panel-body').addEventListener('change', handleSettingsChange);
  $('#panel-body').addEventListener('input', handleSettingsInput);
  $('#panel-body').addEventListener('keydown', handleSettingsKeydown);
  $('#panel-body').addEventListener('mousedown', (e) => {
    if (e.target.closest('.plan-suggest-chip')) e.preventDefault();
  });

  $('#btn-history').addEventListener('click', openHistory);
  $('#btn-close-history').addEventListener('click', closeHistory);
  $('#history-overlay').addEventListener('click', (e) => {
    if (e.target === $('#history-overlay')) closeHistory();
  });
  $('#history-body').addEventListener('click', (e) => {
    const fBtn = e.target.closest('[data-hfilter]');
    if (fBtn) {
      historyFilter = fBtn.dataset.hfilter;
      renderHistory();
      return;
    }
    if (e.target.closest('[data-action="export-csv"]')) {
      exportHistoryCSV(getFilteredHistory());
      return;
    }
    const btn = e.target.closest('[data-action="del-history"]');
    if (!btn) return;
    deleteHistoryEntry(btn.closest('[data-hist]').dataset.hist, btn, e);
  });
  $('#history-body').addEventListener('change', (e) => {
    if (e.target.id === 'hist-class-filter') {
      historyClassFilter = e.target.value || 'all';
      renderHistory();
    }
  });

  $('#btn-add-set').addEventListener('click', () => {
    const newSet = { id: uid(), name: 'New template', activities: [{ id: uid(), name: '', min: 10, fill: true }] };
    config.activitySets.push(newSet);
    expandedTemplateIds.add(newSet.id);
    pendingFocusSetupSel = `[data-set="${newSet.id}"] [data-field="set-name"]`;
    refreshAfterConfigChange({ structural: true });
  });
  $('#btn-add-class').addEventListener('click', () => {
    const newCls = { id: uid(), name: 'New class', start: '09:00', durationMin: 60, setId: '', plan: defaultClassPlan() };
    config.classes.push(newCls);
    pendingFocusSetupSel = `[data-class="${newCls.id}"] [data-field="cls-name"]`;
    refreshAfterConfigChange({ structural: true });
  });
  $('#btn-add-conference').addEventListener('click', () => {
    const conf = defaultConference(`Senior Conference ${config.conferences.length + 1}`);
    config.conferences.push(conf);
    pendingFocusSetupSel = `[data-conf="${conf.id}"] [data-field="sconf-name"]`;
    refreshAfterConfigChange({ structural: true });
  });

  $('#btn-export').addEventListener('click', exportData);
  $('#import-file').addEventListener('change', (e) => {
    if (e.target.files[0]) importData(e.target.files[0]);
    e.target.value = '';
  });
  $('#btn-reset-data').addEventListener('click', resetAllData);
  $('#btn-sound').addEventListener('click', () => toggleSoundMute());
  $('#btn-shortcuts')?.addEventListener('click', openShortcuts);
  $('#btn-close-shortcuts')?.addEventListener('click', closeShortcuts);
  $('#shortcuts-overlay')?.addEventListener('click', (e) => {
    if (e.target === $('#shortcuts-overlay')) closeShortcuts();
  });
  $('#btn-fullscreen').addEventListener('click', () => {
    if (previewMode.active) exitDatePreview();
    else if (plannerOpen && currentSession()?.kind === 'class') enterDatePreview(plannerDateKey);
    else toggleFullscreen();
  });
  $('#btn-theme').addEventListener('click', () => {
    setTheme(prefs.theme === 'light' ? 'dark' : 'light');
  });
  document.addEventListener('fullscreenchange', () => {
    const isFs = !!document.fullscreenElement;
    document.body.classList.toggle('fs', isFs);
    const fsBtn = $('#btn-fullscreen');
    if (fsBtn) fsBtn.innerHTML = isFs ? ICO.fsExit : ICO.fsEnter;
    if (isFs && previewMode.active) {
      previewMode.enteredNativeFs = true;
    } else if (!isFs && previewMode.active && previewMode.enteredNativeFs) {
      exitDatePreview({ fromFsExit: true });
    }
  });

  const optAwake = $('#opt-keep-awake');
  const optDim = $('#opt-dim-fs');
  const optWarn = $('#opt-warn-chime');
  const optFlash = $('#opt-visual-flash');
  const optRoll = $('#opt-roll-digits');
  const optAura = $('#opt-phase-aura');
  const optColorArc = $('#opt-color-arc');
  syncDisplayTogglesFromPrefs();

  const selectTimerFont = (fontId) => {
    if (!fontId) return;
    prefs.timerFont = fontId;
    savePrefs({ sync: true });
    applyDisplayPrefs();
    renderTimerFontPicker();
    broadcastDisplayState(true);
    showToast(`Timer font: ${resolvedTimerFont().name}`);
  };

  $('#timer-font-picker')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-timer-font]');
    if (btn) selectTimerFont(btn.dataset.timerFont);
  });
  $('#btn-font-system')?.addEventListener('click', () => selectTimerFont('system'));

  optRoll?.addEventListener('change', () => {
    prefs.rollDigits = optRoll.checked;
    savePrefs({ sync: true });
    broadcastDisplayState(true);
  });

  $('#bar-style-picker')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bar-opt]');
    if (!btn) return;
    prefs.barStyle = btn.dataset.barOpt;
    savePrefs({ sync: true });
    applyDisplayPrefs();
    renderBarStylePicker();
    broadcastDisplayState(true);
    const label = prefs.barStyle === 'auto'
      ? `Daily Random (today: ${barStyleLabel(resolvedBarStyle())})`
      : barStyleLabel(prefs.barStyle);
    showToast(`Progress bar style: ${label}`);
  });

  $('#bar-speed-picker')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bar-speed]');
    if (!btn) return;
    prefs.barSpeed = btn.dataset.barSpeed;
    savePrefs({ sync: true });
    applyDisplayPrefs();
    renderBarSpeedPicker();
    broadcastDisplayState(true);
    showToast(`Animation speed: ${resolvedBarSpeed().label}`);
  });

  $('#bar-palette-picker')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bar-palette]');
    if (!btn) return;
    prefs.barPalette = btn.dataset.barPalette;
    savePrefs({ sync: true });
    applyDisplayPrefs();
    renderBarPalettePicker();
    broadcastDisplayState(true);
    showToast(`Color palette: ${resolvedBarPalette().name}`);
  });

  $('#sound-type-picker')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sound-type]');
    if (!btn) return;
    prefs.soundType = btn.dataset.soundType;
    savePrefs({ sync: true });
    dismissActiveAlert('test');
    renderSoundSettings();
    const snd = resolvedSoundOption();
    if (prefs.sound) {
      stopPlayingCues();
      playNotificationCue('end');
      showToast(`Notification sound: ${snd.name}`);
    } else {
      showToast(`Saved ${snd.name} (sound is muted)`);
    }
  });

  const volRange = $('#sound-volume-range');
  volRange?.addEventListener('input', () => {
    const pct = Math.max(10, Math.min(100, Number(volRange.value) || 75));
    prefs.soundVolume = pct / 100;
    savePrefs();
    volRange.style.setProperty('--vol-pct', `${((pct - 10) / 90) * 100}%`);
    const volVal = $('#sound-volume-val');
    if (volVal) volVal.textContent = `${pct}%`;
  });
  volRange?.addEventListener('change', () => {
    const pct = Math.max(10, Math.min(100, Number(volRange.value) || 75));
    prefs.soundVolume = pct / 100;
    savePrefs({ sync: true });
    if (prefs.sound && !activeAlert) {
      stopPlayingCues();
      playNotificationCue('end');
    }
  });

  $('#sound-repeat-picker')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sound-repeat]');
    if (!btn) return;
    prefs.soundRepeat = btn.dataset.soundRepeat;
    savePrefs({ sync: true });
    dismissActiveAlert('test');
    renderSoundSettings();
    showToast(`Time-up repeat: ${resolvedSoundRepeat().label}`);
  });

  $('#btn-test-sound')?.addEventListener('click', () => {
    if (activeAlert && activeAlert.source === 'test') {
      dismissActiveAlert('test');
      return;
    }
    if (!prefs.sound) {
      showToast('Sound is muted — click Unmute to test');
      return;
    }
    const snd = resolvedSoundOption();
    startRepeatingAlert({ kind: 'end', source: 'test', label: `Test · ${snd.name}`, flash: false });
  });

  $('#btn-sound-unmute-inline')?.addEventListener('click', () => {
    if (!prefs.sound) toggleSoundMute({ toast: true });
  });

  optAura?.addEventListener('change', () => {
    prefs.phaseAura = optAura.checked;
    savePrefs({ sync: true });
    applyDisplayPrefs();
    broadcastDisplayState(true);
  });
  optColorArc?.addEventListener('change', () => {
    prefs.colorArc = optColorArc.checked;
    savePrefs({ sync: true });
    applyDisplayPrefs();
    broadcastDisplayState(true);
  });

  optAwake.addEventListener('change', () => {
    prefs.keepAwake = optAwake.checked;
    savePrefs({ sync: true });
    if (prefs.keepAwake) ensureWakeLock();
    else releaseWakeLock();
    broadcastDisplayState(true);
  });
  optDim.addEventListener('change', () => {
    prefs.dimFs = optDim.checked;
    savePrefs({ sync: true });
    document.body.classList.toggle('dim-fs', prefs.dimFs);
    broadcastDisplayState(true);
  });
  optWarn.addEventListener('change', () => {
    prefs.warnChime = optWarn.checked;
    savePrefs({ sync: true });
    if (prefs.warnChime) warnChime();
  });
  optFlash?.addEventListener('change', () => {
    prefs.visualFlash = optFlash.checked;
    savePrefs({ sync: true });
    if (prefs.visualFlash) triggerVisualFlash('warn');
    broadcastDisplayState(true);
  });

  $('#class-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-session]');
    if (!chip) return;
    switchToSessionById(chip.dataset.session);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activeAlert) {
      e.preventDefault();
      dismissActiveAlert();
      return;
    }
    const shortcutsOverlay = $('#shortcuts-overlay');
    if (shortcutsOverlay && !shortcutsOverlay.classList.contains('hidden')) {
      if (e.key === 'Escape' || e.key === '?') {
        e.preventDefault();
        closeShortcuts();
      }
      return;
    }
    if (!$('#settings-overlay').classList.contains('hidden')) {
      if (e.key === 'Escape') {
        closeSettings();
      } else if (!e.target.closest('input, select, textarea') && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z' && settingsTab === 'templates' && plannerUndoStack.length && plannerUndoStack[plannerUndoStack.length - 1].kind === 'template') {
        e.preventDefault();
        performPlannerUndo();
      }
      return;
    }
    if (!$('#history-overlay').classList.contains('hidden')) {
      if (e.key === 'Escape') closeHistory();
      return;
    }
    if (!$('#quick-timer-overlay').classList.contains('hidden')) {
      const inInput = !!e.target.closest('input, select, textarea');
      if (e.key === 'Escape') {
        if (qt.expanded) qtToggleExpand();
        else if (qtIsPristine()) stopAndCloseQuickTimer();
        else minimizeQuickTimer();
      } else if (!inInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === 'q' || e.key === 'Q') {
          e.preventDefault();
          if (qtIsPristine()) stopAndCloseQuickTimer();
          else minimizeQuickTimer();
        } else if ((e.key === ' ' && !e.target.closest('button')) || e.key === 'p' || e.key === 'P' || e.key === 'Pause') {
          e.preventDefault();
          qtTogglePause();
        } else if (e.code === 'Equal' || e.code === 'NumpadAdd') {
          e.preventDefault();
          qtAddMs((e.shiftKey ? 5 : 1) * 60000);
        } else if (e.code === 'Minus' || e.code === 'NumpadSubtract') {
          e.preventDefault();
          qtAddMs((e.shiftKey ? -5 : -1) * 60000);
        } else if (e.key === 'r' || e.key === 'R') {
          e.preventDefault();
          qtReset();
        } else if (e.key === 'm' || e.key === 'M') {
          e.preventDefault();
          toggleSoundMute({ toast: true });
        } else if (e.key === 'd' || e.key === 'D') {
          e.preventDefault();
          setTheme(prefs.theme === 'light' ? 'dark' : 'light');
        } else if (e.key === 'f' || e.key === 'F') {
          e.preventDefault();
          qtToggleExpand();
        } else if (e.key === '?') {
          e.preventDefault();
          openShortcuts();
        }
      }
      return;
    }
    if (e.target.closest('input, select, textarea')) return;
    const toastEl = $('#sync-toast');
    const undoToastOpen = Boolean(toastEl && !toastEl.classList.contains('hidden') && toastEl.classList.contains('has-action'));
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z' && (plannerOpen || undoToastOpen) && plannerUndoStack.length) {
      e.preventDefault();
      performPlannerUndo();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const k = e.key;
    const onButton = !!e.target.closest('button');
    if (k === 'Escape') {
      if (previewMode.active) {
        exitDatePreview();
        return;
      }
      const sess = currentSession();
      const rt = sess && rtFor(sess.id);
      if (restartArmedId) disarmRestart();
      else if (rt && rt.graceEndAt) cancelGrace();
      else if (plannerOpen) { plannerOpen = false; plannerSubpanel = null; flushPendingSync(false); renderStage(); }
      return;
    }
    if (k === '?') {
      e.preventDefault();
      openShortcuts();
      return;
    }
    if ((k === ' ' && !onButton) || k === 'p' || k === 'P' || k === 'Pause') {
      e.preventDefault();
      toggleStartOrPause();
    } else if (k === 'ArrowRight' || k === 'PageDown') {
      e.preventDefault();
      nextStep();
    } else if (k === 'ArrowLeft' || k === 'PageUp') {
      e.preventDefault();
      prevStep();
    } else if (e.code === 'Equal' || e.code === 'NumpadAdd') {
      e.preventDefault();
      adjustCurrent((e.shiftKey ? 5 : 1) * 60000);
    } else if (e.code === 'Minus' || e.code === 'NumpadSubtract') {
      e.preventDefault();
      adjustCurrent((e.shiftKey ? -5 : -1) * 60000);
    } else if (k === 'e' || k === 'E') {
      e.preventDefault();
      if (previewMode.active) {
        exitDatePreview();
        return;
      }
      togglePlannerDrawer();
    } else if (k === 'q' || k === 'Q') {
      e.preventDefault();
      if (qt.open) {
        if (qtIsPristine()) stopAndCloseQuickTimer();
        else minimizeQuickTimer();
      } else openQuickTimer();
    } else if (k === 'f' || k === 'F') {
      e.preventDefault();
      if (previewMode.active) {
        exitDatePreview();
      } else if (plannerOpen && currentSession()?.kind === 'class') {
        enterDatePreview(plannerDateKey);
      } else {
        toggleFullscreen();
      }
    } else if (k === 'm' || k === 'M') {
      e.preventDefault();
      toggleSoundMute({ toast: true });
    } else if (k === 'd' || k === 'D') {
      e.preventDefault();
      const nextTheme = prefs.theme === 'light' ? 'dark' : 'light';
      setTheme(nextTheme);
      showToast(nextTheme === 'light' ? 'Light theme' : 'Dark theme');
    } else if (!e.shiftKey && !previewMode.active) {
      const digit = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
      if (digit) {
        const sessions = [...sortedClasses(), ...config.conferences];
        const target = sessions[Number(digit[1]) - 1];
        if (target) {
          e.preventDefault();
          switchToSessionById(target.id);
        }
      }
    }
  });

  document.addEventListener('click', (e) => {
    if (restartArmedId && !e.target.closest('#btn-restart')) disarmRestart();
    if (setupArmedKey && e.target !== setupArmedBtn && (!setupArmedBtn || !setupArmedBtn.contains(e.target))) disarmSetupAction();
    ensureWakeLock();
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
  });

  sanitizeRuntime();
  updateSoundButton();
  updateSyncIndicators();
  renderChips();
  renderStage();
  ensureWakeLock();
  maybePull({ forceCooldown: true });
  setInterval(tick, 250);
  // Gentle background check every 60s when idle so a tablet/laptop left open
  // picks up plans saved from home automatically.
  setInterval(() => {
    if (document.visibilityState === 'visible' && !plannerOpen && !inlineIntroEdit && !hasPendingPush) {
      maybePull();
    }
  }, 60000);
}

init();
