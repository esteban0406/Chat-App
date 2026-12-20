// The starting SLOs (FINDINGS.md, "Starting SLOs"), checked per endpoint. An aggregate
// percentile lets a slow endpoint hide behind many fast ones: in the first smoke run the older
// page had p95 = 250 ms while the aggregate said 14 ms, because ~90% of requests are avatars.
import { ENDPOINTS } from './api.js';

const INTERACTIVE = ['p(95)<300', 'p(99)<800'];

/** Latency SLOs. `extraTag` narrows them to part of a test, e.g. `,phase:before`. */
function latencySlos(extraTag = '') {
  const slos = {};
  for (const name of Object.values(ENDPOINTS)) {
    // Login is bcrypt-bound on purpose, so it gets its own budget.
    slos[`http_req_duration{name:${name}${extraTag}}`] =
      name === ENDPOINTS.login ? ['p(95)<1000'] : INTERACTIVE;
  }
  return slos;
}

// An empty threshold never fails, but makes k6 print that sub-metric in the summary.
const reportOnly = (thresholds) =>
  Object.fromEntries(Object.keys(thresholds).map((metric) => [metric, []]));

// How long one chat session takes, without the other scenarios mixed in.
// Little's law needs it to size the arrival rate and preAllocatedVUs. Printed, never fails.
const sessionDuration = { 'iteration_duration{scenario:chat}': [] };

/** For tests where every minute must meet the SLOs: load and soak. */
export const thresholds = {
  http_req_failed: ['rate<0.01'],
  checks: ['rate>0.99'],
  ...latencySlos(),
  ws_message_roundtrip: INTERACTIVE,
  ws_message_delivered: ['rate>0.99'],
  ...sessionDuration,
};

/**
 * Smoke checks correctness only: zero failed requests and checks, and no lost message. Latency is
 * printed but never fails, so a known slow endpoint can't make a correct script look broken.
 */
export const smokeThresholds = {
  http_req_failed: ['rate==0'],
  checks: ['rate==1'],
  ws_message_delivered: ['rate==1'],
  ...reportOnly(latencySlos()),
  ...sessionDuration,
};

/**
 * For tests that overload the server on purpose (stress, spike), split with lib/phases.js.
 * Phases in `mustPass` have to meet the SLOs. Those in `report` are only printed: breaking there
 * is the point of the test.
 */
export function phaseThresholds({ mustPass, report }) {
  const slos = (phase) => ({
    [`http_req_failed{phase:${phase}}`]: ['rate<0.01'],
    [`checks{phase:${phase}}`]: ['rate>0.99'],
    ...latencySlos(`,phase:${phase}`),
    [`ws_message_roundtrip{phase:${phase}}`]: INTERACTIVE,
    [`ws_message_delivered{phase:${phase}}`]: ['rate>0.99'],
    [`ws_fanout_delay{phase:${phase}}`]: [],
    [`iteration_duration{scenario:chat,phase:${phase}}`]: [],
  });
  return Object.assign({}, ...mustPass.map(slos), ...report.map((phase) => reportOnly(slos(phase))));
}
