import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { startServer, type TestServer } from './harness';
import { AnnouncementModel, repairAnnouncementIndex } from '../src/models/Marketing';

let server: TestServer;

before(async () => {
  server = await startServer();
});

after(async () => {
  await server.stop();
});

describe('announcements', () => {
  test('hand-sent announcements never clash, even after an old null key was stored', async () => {
    // As the old index left things: a stored null key and the plain unique index.
    await AnnouncementModel.collection.dropIndexes().catch(() => undefined);
    await AnnouncementModel.collection.insertOne({ title: 'old', body: 'old', route: '', audience: 'all', userIds: [], planKey: null, reached: 0 });
    await AnnouncementModel.collection.createIndex({ planKey: 1 }, { unique: true, sparse: true, name: 'planKey_1' });
    await repairAnnouncementIndex();

    await AnnouncementModel.create({ title: 'One', body: 'First', audience: 'all' });
    await AnnouncementModel.create({ title: 'Two', body: 'Second', audience: 'all' });
    assert.equal(await AnnouncementModel.countDocuments({}), 3);
  });

  test('a daily-plan slot is still sent only once', async () => {
    await AnnouncementModel.create({ title: 'auto', body: 'auto', audience: 'all', planKey: '2026-12-20:morning' });
    await assert.rejects(AnnouncementModel.create({ title: 'auto', body: 'auto', audience: 'all', planKey: '2026-12-20:morning' }));
  });
});
