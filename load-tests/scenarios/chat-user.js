// The journey of one chat user. One iteration = one session: load the app and open the socket
// once, then visit a few channels, reading history over REST and chatting over WebSocket.
import http from 'k6/http';
import exec from 'k6/execution';
import {
  BASE_URL,
  CHANNEL_VISITS,
  PAGINATION_RATIO,
  SEED_PASSWORD,
  SERVER_NAME,
  THINK_MAX,
  THINK_MIN,
  seedEmail,
} from '../lib/config.js';
import {
  getAvatars,
  getChannelMessages,
  getFriendships,
  getMe,
  getServers,
} from '../lib/api.js';
import { connectSocket, delay } from '../lib/socket.js';

// Its own name, so the burst of logins in setup() counts against no SLO.
const SETUP_LOGIN = 'POST /api/auth/login (setup)';

const think = () => delay(1000 * (THINK_MIN + Math.random() * (THINK_MAX - THINK_MIN)));
const pick = (items) => items[Math.floor(Math.random() * items.length)];

function textChannelIds(servers) {
  const server = servers.find((s) => s.name === SERVER_NAME);
  if (!server) return [];
  return (server.channels || []).filter((c) => c.type === 'TEXT').map((c) => c.id);
}

/**
 * Call from a test's setup(). Logs in the first seed users and finds the seeded channels the same
 * way the frontend does: through GET /api/servers.
 *
 * `chatters` run chat sessions, `audience` only listens (scenarios/audience.js). They are
 * different people, so a session that connects or disconnects really changes that user's status
 * to ONLINE or OFFLINE, which costs a DB write and a notification to each friend.
 *
 * Logging in once here (and not in every iteration) is what real users do: the token lasts
 * 7 days. Login load has its own scenario (scenarios/login.js).
 */
export async function setupChatUsers({ chatters, audience }) {
  const requests = [];
  for (let n = 1; n <= chatters + audience; n++) {
    requests.push({
      method: 'POST',
      url: `${BASE_URL}/api/auth/login`,
      body: JSON.stringify({ email: seedEmail(n), password: SEED_PASSWORD }),
      params: {
        headers: { 'Content-Type': 'application/json' },
        tags: { name: SETUP_LOGIN },
      },
    });
  }

  const users = [];
  http.batch(requests).forEach((res, i) => {
    if (res.status !== 201) {
      exec.test.abort(`setup: login of ${seedEmail(i + 1)} failed (${res.status}). Run ./run.sh seed`);
    }
    const { accessToken, user } = res.json();
    users.push({ token: accessToken, id: user.id, updatedAt: user.updatedAt });
  });

  const channelIds = textChannelIds(await getServers(users[0].token));
  if (channelIds.length === 0) {
    exec.test.abort(`setup: "${SERVER_NAME}" or its channels not found. Run ./run.sh seed`);
  }
  return { chatters: users.slice(0, chatters), audience: users.slice(chatters), channelIds };
}

/** Requests the avatars of authors this session hasn't loaded yet. */
async function loadNewAvatars(page, seen) {
  if (!page) return;
  const fresh = [];
  for (const m of page.messages) {
    if (!seen.has(m.authorId)) {
      seen.add(m.authorId);
      fresh.push(m.authorId);
    }
  }
  await getAvatars(fresh);
}

export async function chatSession(data) {
  // In an arrival-rate test a VU is a worker, not a person: k6 only creates as many as it needs
  // (~20 for 100 online users). Picking by VU number made only those ~20 users ever post, so
  // each session picks one of the online users instead.
  const me = pick(data.chatters);
  // The browser doesn't reload an image already on the page, so each author's avatar is
  // requested once per session.
  const seen = new Set();

  // 1. App load: session check, then the socket, /home (friends), server list with its channels,
  //    own avatar.
  await getMe(me.token);
  const socket = await connectSocket(me.token);
  await getFriendships(me.token);
  const fromApi = textChannelIds(await getServers(me.token));
  const channelIds = fromApi.length > 0 ? fromApi : data.channelIds;
  await getAvatars([me.id], me.updatedAt);
  await think();

  // 2. Visit channels: join the live feed and read the latest page, sometimes scroll up, then
  //    write.
  for (let i = 0; i < CHANNEL_VISITS; i++) {
    const channelId = pick(channelIds);

    const [page] = await Promise.all([
      getChannelMessages(me.token, channelId),
      socket.joinChannel(channelId),
    ]);
    await loadNewAvatars(page, seen);
    await think();

    if (page && page.hasMore && Math.random() < PAGINATION_RATIO) {
      const older = await getChannelMessages(me.token, channelId, page.nextCursor);
      await loadNewAvatars(older, seen);
      await think();
    }

    const echo = socket.sendMessage(channelId, me.id, `${__VU}-${__ITER}-${i + 1}`);
    await think();
    // Leaving before the echo arrives would count a slow message as a lost one.
    await echo;
    socket.leaveChannel(channelId);
  }

  socket.close();
}
