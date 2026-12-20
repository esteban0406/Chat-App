// Minimal socket.io client. k6 only speaks raw WebSocket, so this implements the few socket.io
// frames the frontend uses (Engine.IO v4):
//
//   server → 0{…}          handshake          client → 40               join the namespace
//   server → 40{…}         connected
//   server → 2             ping               client → 3                pong
//   client → 42["event",data]                 an event
//   client → 427["event",data]                an event that wants an ack (id 7)
//   server → 437[result]                      that ack
import { WebSocket } from 'k6/websockets';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { WS_URL } from './config.js';

// From sending a message until the sender's own echo arrives: gateway + DB insert + broadcast.
const roundtrip = new Trend('ws_message_roundtrip', true);
// The gateway catches errors and only logs them, so the client is never told that a message was
// lost. A missing echo is the only evidence.
const delivered = new Rate('ws_message_delivered');
// Connections the server (or the network) closed on us.
const dropped = new Counter('ws_connections_dropped');

const TIMEOUT_MS = 10000;
const MARK = 'load test';

/** Non-blocking sleep. k6's sleep() would freeze the event loop, and with it the socket. */
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** When a message written by sendMessage() was sent (ms), or null for any other message. */
export function sentAt(message) {
  const [mark, time] = message.content.split('|');
  return mark === MARK ? Number(time) : null;
}

/**
 * Opens a connection as the owner of `token`. Never throws: if it fails, `connected` is false and
 * every later call reports a failure, the way the app stays on screen without its socket.
 * `onMessage` gets every chat message broadcast to the channels this socket has joined.
 */
export async function connectSocket(token, onMessage = () => {}) {
  const waiting = new Map(); // ack id or message text → callback(value), undefined if it timed out
  let nextAck = 0;
  let closing = false;
  let open = false;

  // Resolves when `key` is answered, when the time is up, or when the connection closes.
  const answerTo = (key) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => settle(key, undefined), TIMEOUT_MS);
      waiting.set(key, (value) => {
        clearTimeout(timer); // a pending timer would keep the iteration alive
        resolve(value);
      });
    });
  const settle = (key, value) => {
    const done = waiting.get(key);
    if (!done) return;
    waiting.delete(key);
    done(value);
  };

  const ws = new WebSocket(
    `${WS_URL}/socket.io/?EIO=4&transport=websocket&token=${token}`,
    null,
    // The URL holds the token. Without a name, every user would become its own metric series.
    { tags: { name: 'WS /socket.io', url: 'WS /socket.io' } },
  );

  const closed = new Promise((resolve) => {
    ws.onclose = () => {
      if (open && !closing) dropped.add(1);
      open = false;
      for (const key of [...waiting.keys()]) settle(key, undefined);
      resolve();
    };
  });
  ws.onerror = () => {}; // onclose follows, and the check below reports it

  ws.onmessage = ({ data }) => {
    if (data === '2') {
      ws.send('3');
    } else if (data[0] === '0') {
      ws.send('40');
    } else if (data.startsWith('40')) {
      settle('connected', true);
    } else if (data.startsWith('42')) {
      const [event, payload] = JSON.parse(data.slice(2));
      if (event !== 'message') return;
      settle(payload.content, true); // our own echo, if we are waiting for it
      onMessage(payload);
    } else if (data.startsWith('43')) {
      const [, id, body] = data.match(/^43(\d+)(.*)$/);
      settle(Number(id), JSON.parse(body)[0]);
    }
  };

  open = (await answerTo('connected')) === true;
  check(open, { 'socket.io connected': (ok) => ok });

  const emit = (event, payload, ackId = '') => {
    if (open) ws.send(`42${ackId}${JSON.stringify([event, payload])}`);
  };

  return {
    connected: open,
    /** Resolves when the connection ends, whoever ended it. */
    closed,

    async joinChannel(channelId) {
      let joined = false;
      if (open) {
        const id = nextAck++;
        const ack = answerTo(id);
        emit('joinChannel', channelId, id);
        joined = (await ack) === true;
      }
      check(joined, { 'joinChannel acknowledged': (ok) => ok });
      return joined;
    },

    leaveChannel(channelId) {
      emit('leaveChannel', channelId);
    },

    /** Sends a chat message. Resolves to true when its echo arrives, false if it never does. */
    async sendMessage(channelId, senderId, id) {
      const start = Date.now();
      const text = `${MARK}|${start}|${id}`;
      let ok = false;
      if (open) {
        const echo = answerTo(text).then((value) => {
          if (value) roundtrip.add(Date.now() - start);
          return value === true;
        });
        emit('message', { channelId, senderId, text });
        ok = await echo;
      }
      delivered.add(ok);
      return ok;
    },

    close() {
      closing = true;
      ws.close();
    },
  };
}
