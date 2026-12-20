// Users who have the app open and are reading a channel without writing. They make the WebSocket
// side realistic: every message is broadcast to everyone in its channel, so the work per message
// grows with the size of the audience (fan-out).
//
// One VU = one person = one open connection, so use it with a VU-based executor.
import exec from 'k6/execution';
import { Trend } from 'k6/metrics';
import { connectSocket, delay, sentAt } from '../lib/socket.js';

// From the moment someone else sends a message until this user receives it.
const fanoutDelay = new Trend('ws_fanout_delay', true);

let me; // kept between iterations: a VU that reconnects is the same person

/** `beforeSample` runs before each measurement (lib/phases.js uses it to tag the phase). */
export async function audienceMember(data, beforeSample = () => {}) {
  me = me || data.audience[exec.scenario.iterationInTest % data.audience.length];
  beforeSample();

  const socket = await connectSocket(me.token, (message) => {
    const start = sentAt(message);
    if (start === null) return;
    beforeSample();
    fanoutDelay.add(Date.now() - start);
  });

  if (socket.connected) {
    await socket.joinChannel(data.channelIds[Math.floor(Math.random() * data.channelIds.length)]);
    // Stay until the test ends (k6 interrupts this iteration) or the connection drops.
    await socket.closed;
  } else {
    socket.close();
  }

  // Reconnect like socket.io-client: after a random 1–5 s, so that a restarted server isn't hit by
  // everyone at the same instant. Returning starts the next iteration.
  await delay(1000 + Math.random() * 4000);
}
