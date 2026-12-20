import http from 'http';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createTestApp, closeTestApp } from './helpers/app.helper';
import { PrismaService } from '../../src/database/prisma.service';
import {
  connectTestDatabase,
  disconnectTestDatabase,
  resetTestDatabase,
} from './helpers/db.helper';
import { authHeader, registerUser } from './helpers/auth.helper';
import { createServerForUser } from './helpers/feature.helper';

describe('Messages Feature (e2e)', () => {
  let app: INestApplication;
  let httpServer: http.Server;

  beforeAll(async () => {
    await connectTestDatabase();
    app = await createTestApp();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    httpServer = app.getHttpServer();
  });

  beforeEach(async () => {
    await resetTestDatabase();
  });

  afterAll(async () => {
    await closeTestApp(app);
    await disconnectTestDatabase();
  });

  it('creates a message and lists it by channel', async () => {
    const user = await registerUser(httpServer);
    const server = await createServerForUser(httpServer, user.accessToken);
    const channels = server.channels as { id: string }[];
    const channelId = channels[0].id;

    const created = await request(httpServer)
      .post('/api/messages')
      .set(authHeader(user.accessToken))
      .send({ channelId, content: 'Hello from e2e' })
      .expect(201);

    const createdBody = created.body as { id: string };
    expect(createdBody.id).toBeDefined();

    const list = await request(httpServer)
      .get(`/api/messages/channel/${channelId}`)
      .set(authHeader(user.accessToken))
      .expect(200);

    const listBody = list.body as { messages: { id: string }[] };
    expect(Array.isArray(listBody.messages)).toBe(true);
    expect(listBody.messages.some((msg) => msg.id === createdBody.id)).toBe(
      true,
    );
  });

  it('pages through history without gaps or repeats when timestamps are equal', async () => {
    const user = await registerUser(httpServer);
    const server = await createServerForUser(httpServer, user.accessToken);
    const channelId = (server.channels as { id: string }[])[0].id;

    for (let i = 0; i < 5; i++) {
      await request(httpServer)
        .post('/api/messages')
        .set(authHeader(user.accessToken))
        .send({ channelId, content: `message ${i}` })
        .expect(201);
    }
    await app.get(PrismaService).message.updateMany({
      where: { channelId },
      data: { createdAt: new Date('2026-01-01T00:00:00Z') },
    });

    const seen: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | null = null;
    do {
      const res = await request(httpServer)
        .get(`/api/messages/channel/${channelId}`)
        .query({ limit: 2, ...(cursor && { cursor }) })
        .set(authHeader(user.accessToken))
        .expect(200);
      const page = res.body as {
        messages: { id: string }[];
        nextCursor: string | null;
      };
      seen.push(...page.messages.map((m) => m.id));
      pageSizes.push(page.messages.length);
      cursor = page.nextCursor;
    } while (cursor && pageSizes.length < 10);

    expect(pageSizes).toEqual([2, 2, 1]);
    expect(new Set(seen).size).toBe(5);
  });
});
