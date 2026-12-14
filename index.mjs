/**
 * Unified programmatic SDK facade for fstack.
 * Enables single-roundtrip composition via `import { session, bm, web, browser, px0, wecom, events, jobs, cpr, dashboard, paseo, ops, env } from 'fstack'`.
 * Every namespace carries a non-enumerable `.atoms` property exposing L1 primitives without altering Object.keys().
 */
import {
  BrowserError,
  assertBrowserUrl,
  browserClose,
  browserCmd,
  browserInspect,
  browserNetwork,
  browserOpen,
  browserRun,
  browserScreenshot,
  browserSessions,
  browserSnapshot,
  buildPlaywrightEnv,
  compactSnapshotText,
  parseConsoleIssues,
  parseFailedRequests,
  parseRequestsList,
  resolveBrowserConfig,
  runBrowserCli,
  runPlaywrightCli,
  unwrapRunCodeResult,
} from './capabilities/browser/browser.mjs';
import {
  Px0Error,
  buildPx0Url,
  parseTargetSpec,
  px0Open,
  px0State,
  px0Stop,
  px0Url,
  requestWorkbench,
  resolvePx0Config,
  resolveWorkspaceTarget,
  runPx0Cli,
} from './capabilities/px0/px0.mjs';
import {
  EDIT_OPS,
  appendSectionLine,
  bmDelete,
  bmEdit,
  bmLs,
  bmObserve,
  bmProjects,
  bmRead,
  bmRecent,
  bmSearch,
  bmStatus,
  bmWrite,
  buildBmEnv,
  emitBmMutation,
  invokeBm,
  parseBmJson,
  resolveBmConfig,
  resolveProject,
  runBmCli,
  sectionBody,
  stripProjectPrefix,
} from './capabilities/bm/bm.mjs';
import {
  REPO_ROOT,
  assertCapabilityEnabled,
  dayInTimeZone,
  expandHome,
  formatTimestamp,
  isCapabilityEnabled,
  loadConfig,
  loadEnv,
  parseDurationMs,
  resolveHome,
  resolveTimeZone,
  startOfDayInTimeZone,
} from './capabilities/core/env.mjs';
import { CprLedger } from './capabilities/cpr/ledger.mjs';
import {
  createCprServer,
  createStreamCollector,
  extractRequestPreview,
  parseUsageFields,
  resolveCprConfig,
  resolveIdentity,
  validateBackendKeys,
} from './capabilities/cpr/router.mjs';
import {
  createDashboardServer,
  openCprReadOnly,
  queryCprSummary,
  queryCprTurns,
  queryCprUsageByDay,
  resolveDashboardConfig,
} from './capabilities/dashboard/server.mjs';
import {
  collectMaturedBuckets,
  computeRuleKey,
  dispatchEvents,
  emitEvent,
  evaluateBucket,
  listEvents,
  openEventsDb,
  pruneEvents,
  resolveEventsDbPath,
  rowToEvent,
  withEventsDb,
} from './capabilities/events/events.mjs';
import {
  MANAGED_HEADER,
  composeJobPrompt,
  cronToOnCalendar,
  execJob,
  fireJobTrigger,
  loadJobs,
  removeJob,
  resolveDefaultUnitDir,
  resolveJobsConfig,
  rotateRuns,
  runSubprocess,
  setJobDisabled,
  syncJobUnits,
} from './capabilities/jobs/jobs.mjs';
import { findExecutable, runDoctor } from './capabilities/ops/doctor.mjs';
import { desiredEntries, detectHarnesses, inspectLink, syncLinks } from './capabilities/ops/link.mjs';
import {
  buildPaseoEnv,
  buildRunArgs,
  buildScopeArgs,
  extractLastAssistantReply,
  invokePaseo,
  notifyParentOnFinish,
  parsePaseoJson,
  paseoArchive,
  paseoFanOut,
  paseoInspect,
  paseoLogs,
  paseoLs,
  paseoModels,
  paseoProviders,
  paseoRun,
  paseoSend,
  paseoStatus,
  paseoStop,
  paseoWait,
  paseoWorkspaces,
  resolvePaseoConfig,
  runPaseoCli,
  runPaseoCliAsync,
  runPaseoCliSync,
  spawnParentNotifier,
} from './capabilities/paseo/paseo.mjs';
import { exportSession } from './capabilities/session/export.mjs';
import { runImport } from './capabilities/session/import.mjs';
import {
  buildFtsMatch,
  contextTokensOf,
  extractSnippet,
  filterMessageParts,
  grepParts,
  listProjects,
  listSessions,
  mapSessionRow,
  normalizeProjectFilter,
  openSessionsReadOnly,
  parseTimeBound,
  queryCalls,
  queryParts,
  queryTurns,
  readConversation,
  resolveDbPath,
  resolveSessionId,
  resolveSessionRecord,
  resolveTimeWindow,
  searchSessions,
  showSession,
  statsSessions,
  transcriptSession,
  withSessionDb,
} from './capabilities/session/session.mjs';
import {
  cleanMessageText,
  parseDetailSpec,
  parseTurnsSpec,
  renderTranscript,
  truncateMiddle,
} from './capabilities/session/transcript.mjs';
import {
  assertPublicHttpUrl,
  callExa,
  classifyExaStatus,
  exaFetch,
  exaSearch,
  fetchViaOpencli,
  isOpencliErrorPage,
  isShareUrl,
  normalizeExaResults,
  redactSecret,
  resolveExaKey,
  webFetch,
  webSearch,
} from './capabilities/web/web.mjs';
import {
  WECOM_MAX_BYTES,
  postWecomPayload,
  pushWecom,
  readWecomSecret,
  resolveWecomTarget,
  signWecomPayload,
  truncateUtf8Bytes,
} from './capabilities/wecom/send.mjs';

function attachAtoms(facade, atoms) {
  Object.defineProperty(facade, 'atoms', {
    value: Object.freeze(atoms),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return facade;
}

export { withSessionDb };

export const session = attachAtoms({
  list(opts = {}) {
    return withSessionDb(opts, (db, timeZone) => listSessions(db, { timeZone, ...opts }));
  },
  projects(opts = {}) {
    return withSessionDb(opts, (db, timeZone) => listProjects(db, { timeZone, ...opts }));
  },
  show(id, opts = {}) {
    return withSessionDb(opts, (db, timeZone) => {
      const data = showSession(db, id, { timeZone, ...opts });
      if (!data) return null;
      return {
        session: data.session,
        total_turns: data.total_turns,
        visible_turns: data.visible_turns,
        skipped_turns: data.skipped_turns,
        truncated: data.truncated,
        turns: data.shown.map((item) => ({ ...item.turn, messages: item.messages })),
        ...(data.transcript ? { transcript: data.transcript } : {}),
      };
    });
  },
  transcript(id, opts = {}) {
    return withSessionDb(opts, (db, timeZone) => transcriptSession(db, id, { timeZone, ...opts }));
  },
  search(queryOrOpts, opts = {}) {
    const merged = typeof queryOrOpts === 'string'
      ? { ...opts, query: queryOrOpts }
      : { ...opts, ...queryOrOpts };
    return withSessionDb(merged, (db, timeZone) => searchSessions(db, { timeZone, ...merged }));
  },
  calls(opts = {}) {
    return withSessionDb(opts, (db, timeZone) => queryCalls(db, { timeZone, ...opts }));
  },
  grep(patternOrOpts, opts = {}) {
    const merged = (patternOrOpts !== null && typeof patternOrOpts === 'object' && !(patternOrOpts instanceof RegExp))
      ? { ...opts, ...patternOrOpts }
      : { ...opts, pattern: patternOrOpts };
    return withSessionDb(merged, (db, timeZone) => grepParts(db, { timeZone, ...merged }));
  },
  stats(opts = {}) {
    return withSessionDb(opts, (db, timeZone) => statsSessions(db, { timeZone, ...opts }));
  },
  export(id, opts = {}) {
    return withSessionDb(opts, (db, timeZone) => exportSession(db, id, { timeZone, ...opts }));
  },
  sync(opts = {}) {
    return runImport(opts);
  },
}, {
  withDb: withSessionDb,
  openReadOnly: openSessionsReadOnly,
  resolveDbPath,
  resolveSessionId,
  resolveSessionRecord,
  readConversation,
  renderTranscript,
  cleanMessageText,
  truncateMiddle,
  parseTimeBound,
  resolveTimeWindow,
  normalizeProjectFilter,
  parseDetailSpec,
  parseTurnsSpec,
  queryParts,
  queryTurns,
  queryCalls,
  grepParts,
  listProjects,
  transcriptSession,
  buildFtsMatch,
  extractSnippet,
  filterMessageParts,
  contextTokensOf,
  mapSessionRow,
});

function mergeBmArgs(first, key, opts = {}) {
  return (first !== null && typeof first === 'object' && !Array.isArray(first))
    ? { ...opts, ...first }
    : { ...opts, [key]: first };
}

export const bm = attachAtoms({
  status(opts = {}) {
    return bmStatus(opts, opts);
  },
  projects(opts = {}) {
    return bmProjects(opts, opts);
  },
  search(queryOrOpts, opts = {}) {
    const merged = mergeBmArgs(queryOrOpts, 'query', opts);
    return bmSearch(merged, merged);
  },
  read(refOrOpts, opts = {}) {
    const merged = mergeBmArgs(refOrOpts, 'ref', opts);
    return bmRead(merged, merged);
  },
  write(titleOrOpts, contentOrOpts = {}, extraOpts = {}) {
    let merged;
    if (titleOrOpts !== null && typeof titleOrOpts === 'object' && !Array.isArray(titleOrOpts)) {
      merged = { ...contentOrOpts, ...titleOrOpts };
    } else {
      const opts = typeof contentOrOpts === 'string'
        ? { ...extraOpts, content: contentOrOpts }
        : { ...contentOrOpts };
      merged = { title: titleOrOpts, ...opts };
    }
    return bmWrite(merged, merged);
  },
  observe(refOrOpts, textOrOpts, opts = {}) {
    let merged;
    if (refOrOpts !== null && typeof refOrOpts === 'object' && !Array.isArray(refOrOpts)) {
      merged = { ...textOrOpts, ...refOrOpts };
    } else if (textOrOpts !== null && typeof textOrOpts === 'object' && !Array.isArray(textOrOpts)) {
      merged = { ref: refOrOpts, ...textOrOpts };
    } else {
      merged = { ref: refOrOpts, text: textOrOpts, ...opts };
    }
    return bmObserve(merged, merged);
  },
  edit(refOrOpts, opts = {}) {
    const merged = mergeBmArgs(refOrOpts, 'ref', opts);
    return bmEdit(merged, merged);
  },
  ls(targetOrOpts = '', opts = {}) {
    const merged = mergeBmArgs(targetOrOpts, 'path', opts);
    return bmLs(merged, merged);
  },
  recent(opts = {}) {
    return bmRecent(opts, opts);
  },
  delete(refOrOpts, opts = {}) {
    const merged = mergeBmArgs(refOrOpts, 'ref', opts);
    return bmDelete(merged, merged);
  },
}, {
  EDIT_OPS,
  appendSectionLine,
  sectionBody,
  stripProjectPrefix,
  resolveBmConfig,
  resolveProject,
  buildBmEnv,
  parseBmJson,
  runBmCli,
  emitBmMutation,
  invokeBm,
  status: bmStatus,
  projects: bmProjects,
  search: bmSearch,
  read: bmRead,
  write: bmWrite,
  observe: bmObserve,
  edit: bmEdit,
  recent: bmRecent,
  ls: bmLs,
  delete: bmDelete,
});

export const web = attachAtoms({
  search(queryOrOpts, opts = {}) {
    const raw = typeof queryOrOpts === 'string' ? { ...opts, query: queryOrOpts } : { ...queryOrOpts };
    if (raw.num !== undefined && raw.numResults === undefined) raw.numResults = raw.num;
    if (raw.text !== undefined && raw.textChars === undefined) raw.textChars = raw.text;
    return webSearch(raw, raw);
  },
  fetch(urlsOrOpts, opts = {}) {
    const raw = (typeof urlsOrOpts === 'string' || Array.isArray(urlsOrOpts))
      ? { ...opts, urls: Array.isArray(urlsOrOpts) ? urlsOrOpts : [urlsOrOpts] }
      : { ...urlsOrOpts };
    if (raw.text !== undefined && raw.textChars === undefined) raw.textChars = raw.text;
    return webFetch(raw, raw);
  },
}, {
  assertPublicHttpUrl,
  isShareUrl,
  isOpencliErrorPage,
  redactSecret,
  resolveExaKey,
  callExa,
  classifyExaStatus,
  normalizeExaResults,
  exaSearch,
  exaFetch,
  fetchViaOpencli,
});

export const wecom = attachAtoms({
  push(message, opts = {}) {
    return pushWecom(message, opts);
  },
  send(message, opts = {}) {
    return pushWecom(message, opts);
  },
}, {
  WECOM_MAX_BYTES,
  truncateUtf8Bytes,
  resolveWecomTarget,
  readWecomSecret,
  signWecomPayload,
  postWecomPayload,
});

export const events = attachAtoms({
  emit(typeOrInput, opts = {}) {
    const input = typeof typeOrInput === 'string' ? { ...opts, type: typeOrInput } : typeOrInput;
    return emitEvent(input, opts);
  },
  list(opts = {}) {
    return listEvents(opts);
  },
  dispatch(opts = {}) {
    return dispatchEvents(opts);
  },
  prune(opts = {}) {
    return pruneEvents(opts);
  },
}, {
  withDb: withEventsDb,
  openDb: openEventsDb,
  resolveDbPath: resolveEventsDbPath,
  rowToEvent,
  parseDurationMs,
  computeRuleKey,
  startOfDayInTimeZone,
  collectMaturedBuckets,
  evaluateBucket,
});

export const jobs = attachAtoms({
  list(opts = {}) {
    return loadJobs(opts);
  },
  run(name, opts = {}) {
    return execJob(name, opts);
  },
  fire(name, triggerIndex, opts = {}) {
    return fireJobTrigger(name, triggerIndex, opts);
  },
  sync(opts = {}) {
    return syncJobUnits(opts);
  },
  disable(name, opts = {}) {
    return setJobDisabled(name, true, opts);
  },
  enable(name, opts = {}) {
    return setJobDisabled(name, false, opts);
  },
  remove(name, opts = {}) {
    return removeJob(name, opts);
  },
}, {
  MANAGED_HEADER,
  resolveJobsConfig,
  resolveDefaultUnitDir,
  cronToOnCalendar,
  composeJobPrompt,
  runSubprocess,
  rotateRuns,
  fireJobTrigger,
  setJobDisabled,
  removeJob,
});

export const cpr = attachAtoms({
  config(opts = {}) {
    return resolveCprConfig(opts);
  },
  ledger(dbPath) {
    return new CprLedger(dbPath);
  },
  createServer(cprConfig, opts = {}) {
    return createCprServer(cprConfig, opts);
  },
}, {
  CprLedger,
  resolveCprConfig,
  createCprServer,
  validateBackendKeys,
  resolveIdentity,
  extractRequestPreview,
  parseUsageFields,
  createStreamCollector,
});

export const dashboard = attachAtoms({
  config(opts = {}) {
    return resolveDashboardConfig(opts);
  },
  createServer(dashConfig) {
    return createDashboardServer(dashConfig);
  },
}, {
  resolveDashboardConfig,
  createDashboardServer,
  openCprReadOnly,
  queryCprSummary,
  queryCprTurns,
  queryCprUsageByDay,
});

export const paseo = attachAtoms({
  status(opts = {}) {
    return paseoStatus(opts, opts);
  },
  providers(opts = {}) {
    return paseoProviders(opts, opts);
  },
  models(providerOrOpts, opts = {}) {
    const merged = typeof providerOrOpts === 'string'
      ? { ...opts, provider: providerOrOpts }
      : { ...opts, ...providerOrOpts };
    return paseoModels(merged, merged);
  },
  workspaces(opts = {}) {
    return paseoWorkspaces(opts, opts);
  },
  ls(opts = {}) {
    return paseoLs(opts, opts);
  },
  inspect(idOrOpts, opts = {}) {
    const merged = typeof idOrOpts === 'string'
      ? { ...opts, id: idOrOpts }
      : { ...opts, ...idOrOpts };
    return paseoInspect(merged, merged);
  },
  logs(idOrOpts, opts = {}) {
    const merged = typeof idOrOpts === 'string'
      ? { ...opts, id: idOrOpts }
      : { ...opts, ...idOrOpts };
    return paseoLogs(merged, merged);
  },
  wait(idOrOpts, opts = {}) {
    const merged = typeof idOrOpts === 'string'
      ? { ...opts, id: idOrOpts }
      : { ...opts, ...idOrOpts };
    return paseoWait(merged, merged);
  },
  send(id, promptOrOpts, opts = {}) {
    const merged = (promptOrOpts !== null && typeof promptOrOpts === 'object' && !Array.isArray(promptOrOpts))
      ? { ...opts, ...promptOrOpts, id }
      : { ...opts, id, prompt: promptOrOpts };
    return paseoSend(merged, merged);
  },
  run(promptOrOpts, opts = {}) {
    const merged = typeof promptOrOpts === 'string'
      ? { ...opts, prompt: promptOrOpts }
      : { ...opts, ...promptOrOpts };
    return paseoRun(merged, merged);
  },
  fanOut(tasks, opts = {}) {
    return paseoFanOut(tasks, opts, opts);
  },
  stop(idOrOpts, opts = {}) {
    const merged = typeof idOrOpts === 'string'
      ? { ...opts, id: idOrOpts }
      : { ...opts, ...idOrOpts };
    return paseoStop(merged, merged);
  },
  archive(idOrOpts, opts = {}) {
    const merged = typeof idOrOpts === 'string'
      ? { ...opts, id: idOrOpts }
      : { ...opts, ...idOrOpts };
    return paseoArchive(merged, merged);
  },
}, {
  resolvePaseoConfig,
  buildPaseoEnv,
  buildScopeArgs,
  buildRunArgs,
  parsePaseoJson,
  extractLastAssistantReply,
  runPaseoCli,
  runPaseoCliAsync,
  runPaseoCliSync,
  invokePaseo,
  notifyParentOnFinish,
  spawnParentNotifier,
  status: paseoStatus,
  providers: paseoProviders,
  models: paseoModels,
  workspaces: paseoWorkspaces,
  ls: paseoLs,
  inspect: paseoInspect,
  logs: paseoLogs,
  wait: paseoWait,
  send: paseoSend,
  run: paseoRun,
  fanOut: paseoFanOut,
  stop: paseoStop,
  archive: paseoArchive,
});

export const browser = attachAtoms({
  open(urlOrOpts, opts = {}) {
    const merged = typeof urlOrOpts === 'string'
      ? { ...opts, url: urlOrOpts }
      : { ...opts, ...urlOrOpts };
    return browserOpen(merged, merged);
  },
  inspect(urlOrOpts, opts = {}) {
    const merged = typeof urlOrOpts === 'string'
      ? { ...opts, url: urlOrOpts }
      : { ...opts, ...urlOrOpts };
    return browserInspect(merged, merged);
  },
  run(sessionOrOpts, codeOrOpts, opts = {}) {
    let merged;
    if (sessionOrOpts !== null && typeof sessionOrOpts === 'object' && !Array.isArray(sessionOrOpts)) {
      const extra = (codeOrOpts !== null && typeof codeOrOpts === 'object' && !Array.isArray(codeOrOpts)) ? codeOrOpts : opts;
      merged = { ...extra, ...sessionOrOpts };
    } else if (codeOrOpts !== null && typeof codeOrOpts === 'object' && !Array.isArray(codeOrOpts)) {
      merged = { ...opts, ...codeOrOpts, session: sessionOrOpts };
    } else if (codeOrOpts === undefined) {
      merged = { ...opts, code: sessionOrOpts };
    } else {
      merged = { ...opts, session: sessionOrOpts, code: codeOrOpts };
    }
    return browserRun(merged, merged);
  },
  snapshot(sessionOrOpts = {}, opts = {}) {
    const merged = typeof sessionOrOpts === 'string'
      ? { ...opts, session: sessionOrOpts }
      : { ...opts, ...sessionOrOpts };
    return browserSnapshot(merged, merged);
  },
  screenshot(sessionOrOpts = {}, opts = {}) {
    const merged = typeof sessionOrOpts === 'string'
      ? { ...opts, session: sessionOrOpts }
      : { ...opts, ...sessionOrOpts };
    return browserScreenshot(merged, merged);
  },
  close(sessionOrOpts = {}, opts = {}) {
    const merged = typeof sessionOrOpts === 'string'
      ? { ...opts, session: sessionOrOpts }
      : { ...opts, ...sessionOrOpts };
    return browserClose(merged, merged);
  },
  sessions(opts = {}) {
    return browserSessions(opts, opts);
  },
  network(sessionOrOpts = {}, opts = {}) {
    const merged = typeof sessionOrOpts === 'string'
      ? { ...opts, session: sessionOrOpts }
      : { ...opts, ...sessionOrOpts };
    return browserNetwork(merged, merged);
  },
  cmd(sessionOrOpts, argsOrOpts, opts = {}) {
    let merged;
    if (Array.isArray(sessionOrOpts)) {
      const extra = (argsOrOpts !== null && typeof argsOrOpts === 'object' && !Array.isArray(argsOrOpts)) ? argsOrOpts : opts;
      merged = { ...extra, args: sessionOrOpts };
    } else if (sessionOrOpts !== null && typeof sessionOrOpts === 'object') {
      const extra = (argsOrOpts !== null && typeof argsOrOpts === 'object' && !Array.isArray(argsOrOpts)) ? argsOrOpts : opts;
      merged = { ...extra, ...sessionOrOpts };
    } else if (Array.isArray(argsOrOpts)) {
      merged = { ...opts, session: sessionOrOpts, args: argsOrOpts };
    } else if (argsOrOpts !== null && typeof argsOrOpts === 'object') {
      merged = { ...opts, ...argsOrOpts, session: sessionOrOpts };
    } else if (typeof argsOrOpts === 'string') {
      merged = { ...opts, session: sessionOrOpts, args: [argsOrOpts] };
    } else {
      merged = { ...opts, args: sessionOrOpts ? [sessionOrOpts] : [] };
    }
    return browserCmd(merged, merged);
  },
}, {
  BrowserError,
  resolveBrowserConfig,
  buildPlaywrightEnv,
  assertBrowserUrl,
  unwrapRunCodeResult,
  compactSnapshotText,
  parseConsoleIssues,
  parseFailedRequests,
  parseRequestsList,
  runPlaywrightCli,
  open: browserOpen,
  inspect: browserInspect,
  run: browserRun,
  snapshot: browserSnapshot,
  screenshot: browserScreenshot,
  network: browserNetwork,
  close: browserClose,
  sessions: browserSessions,
  cmd: browserCmd,
  runBrowserCli,
});

export const px0 = attachAtoms({
  url(targetOrOpts, opts = {}) {
    return px0Url(targetOrOpts, opts);
  },
  open(targetOrOpts, opts = {}) {
    return px0Open(targetOrOpts, opts);
  },
  ls(opts = {}) {
    return px0State(opts);
  },
  state(opts = {}) {
    return px0State(opts);
  },
  stop(idOrOpts, opts = {}) {
    return px0Stop(idOrOpts, opts);
  },
}, {
  Px0Error,
  resolvePx0Config,
  parseTargetSpec,
  resolveWorkspaceTarget,
  buildPx0Url,
  requestWorkbench,
  url: px0Url,
  open: px0Open,
  ls: px0State,
  state: px0State,
  stop: px0Stop,
  runPx0Cli,
});

export const ops = attachAtoms({
  doctor(opts = {}) {
    return runDoctor(opts);
  },
  link(opts = {}) {
    return syncLinks(opts);
  },
}, {
  findExecutable,
  detectHarnesses,
  desiredEntries,
  inspectLink,
});

export const env = {
  REPO_ROOT,
  resolveHome,
  loadConfig,
  loadEnv,
  expandHome,
  resolveTimeZone,
  formatTimestamp,
  dayInTimeZone,
  startOfDayInTimeZone,
  parseDurationMs,
  isCapabilityEnabled,
  assertCapabilityEnabled,
};

export default {
  session,
  bm,
  web,
  wecom,
  events,
  jobs,
  cpr,
  dashboard,
  paseo,
  browser,
  px0,
  ops,
  env,
};
