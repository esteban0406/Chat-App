// Stress test: where does the backend break, and how? The session rate climbs in steps well past
// the expected capacity, then drops back to normal to see whether the server recovers.
//
// Only the session rate changes between steps; the audience stays at 100. The summary prints each
// level on its own (`phase:100` … `phase:500`). Look for the knee: the level where p95 stops being
// flat. The run fails only if the first level misses the SLOs.
//
//   ./run.sh stress
//   ./run.sh stress -e LEVELS=150,200,250      # zoom in around the knee
import { phaseTagger } from '../lib/phases.js';
import { phaseThresholds } from '../lib/thresholds.js';
import { audienceMember } from '../scenarios/audience.js';
import { chatSession, setupChatUsers } from '../scenarios/chat-user.js';
import { loginUser } from '../scenarios/login.js';

const LEVELS = (__ENV.LEVELS || '100,200,300,400,500').split(',').map(Number); // sessions/min
const RECOVERY_LEVEL = 50; // the load test's level
const RAMP = 30; // seconds
const HOLD = 180;
const AUDIENCE = 100;

const steps = [
  ...LEVELS.map((level) => ({ name: String(level), level })),
  { name: 'recovery', level: RECOVERY_LEVEL },
];
// Sessions that start during a ramp belong to no level.
const tagPhase = phaseTagger(
  steps.flatMap(({ name }) => [
    { name: 'ramp', seconds: RAMP },
    { name, seconds: HOLD },
  ]),
);
const TOTAL = steps.length * (RAMP + HOLD);

export const options = {
  scenarios: {
    chat: {
      executor: 'ramping-arrival-rate',
      startRate: 0,
      timeUnit: '1m',
      stages: steps.flatMap(({ level }) => [
        { target: level, duration: `${RAMP}s` },
        { target: level, duration: `${HOLD}s` },
      ]),
      // Little's law: 500/min = 8.3/s × ~16 s ≈ 135 busy VUs while the server keeps up. Once it
      // doesn't, sessions take longer and pile up, so leave a lot of room. All VUs are created up
      // front: creating them mid-test is too slow, and k6 drops sessions while it waits.
      preAllocatedVUs: 1000,
      maxVUs: 1000,
      exec: 'chat',
    },
    audience: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { target: AUDIENCE, duration: `${RAMP}s` },
        { target: AUDIENCE, duration: `${TOTAL - RAMP}s` },
      ],
      gracefulStop: '0s', // listeners never finish on their own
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
    mustPass: [steps[0].name],
    report: steps.slice(1).map(({ name }) => name),
  }),
};

export function setup() {
  return setupChatUsers({ chatters: 100, audience: AUDIENCE });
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
