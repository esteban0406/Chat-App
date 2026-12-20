// Spike test: does the backend survive a sudden burst, and how fast does it recover? Normal
// traffic, then 10× the sessions and 300 extra people connecting within 10 seconds (an
// announcement, a game starting), then normal traffic again.
//
// The run passes if the SLOs hold before the spike and again once the server had 2 minutes to
// settle. What happens during the spike is printed, not judged.
//
//   ./run.sh spike
//   ./run.sh spike -e SPIKE_SESSIONS=300
import { phaseTagger } from '../lib/phases.js';
import { phaseThresholds } from '../lib/thresholds.js';
import { audienceMember } from '../scenarios/audience.js';
import { chatSession, setupChatUsers } from '../scenarios/chat-user.js';
import { loginUser } from '../scenarios/login.js';

const NORMAL_SESSIONS = 50; // per minute, the load test's level
const SPIKE_SESSIONS = Number(__ENV.SPIKE_SESSIONS ?? 500);
const NORMAL_AUDIENCE = 100;
const SPIKE_AUDIENCE = 400;

// Timeline in seconds. Each phase starts with the ramp that leads to its level.
const tagPhase = phaseTagger([
  { name: 'warmup', seconds: 30 },
  { name: 'before', seconds: 120 },
  { name: 'spike', seconds: 70 },
  { name: 'settling', seconds: 120 },
  { name: 'recovered', seconds: 180 },
]);
const TOTAL = 520;

const timeline = (normal, spike) => [
  { target: normal, duration: '30s' },
  { target: normal, duration: '120s' },
  { target: spike, duration: '10s' },
  { target: spike, duration: '60s' },
  { target: normal, duration: '10s' },
  { target: normal, duration: '290s' },
];

export const options = {
  scenarios: {
    chat: {
      executor: 'ramping-arrival-rate',
      startRate: 0,
      timeUnit: '1m',
      stages: timeline(NORMAL_SESSIONS, SPIKE_SESSIONS),
      // All created up front: creating VUs mid-test is too slow, and k6 drops sessions meanwhile.
      preAllocatedVUs: 800,
      maxVUs: 800,
      exec: 'chat',
    },
    audience: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: timeline(NORMAL_AUDIENCE, SPIKE_AUDIENCE),
      gracefulRampDown: '0s', // listeners never finish on their own
      gracefulStop: '0s',
      exec: 'audience',
    },
    login: {
      executor: 'constant-arrival-rate',
      rate: 3,
      timeUnit: '1m',
      duration: `${TOTAL}s`,
      preAllocatedVUs: 2,
      maxVUs: 20,
      exec: 'login',
    },
  },
  thresholds: phaseThresholds({
    mustPass: ['before', 'recovered'],
    report: ['spike', 'settling'],
  }),
};

export function setup() {
  // 100 chatters + 400 listeners = all 500 seed users.
  return setupChatUsers({ chatters: 100, audience: SPIKE_AUDIENCE });
}

export async function chat(data) {
  tagPhase();
  await chatSession(data);
}

export async function audience(data) {
  await audienceMember(data, tagPhase);
}

export async function login() {
  tagPhase();
  await loginUser();
}
