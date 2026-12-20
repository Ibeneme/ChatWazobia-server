import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { api, signIn, startServer, type TestServer } from './harness';
import type { AuthSession, GroupDetail, GroupInvitation, GroupInvitePreview, ScheduledCall, ScheduledCallInvite } from '../src/types/shared';

let server: TestServer;
let call: ReturnType<typeof api>;

before(async () => {
  server = await startServer();
  call = api(server.base);
});

after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 500));
  await server.stop();
});

async function newGroup(owner: AuthSession, memberIds: string[] = []) {
  const made = await call<{ group: GroupDetail }>('POST', '/api/groups', { token: owner.accessToken, body: { name: 'Lagos crew', memberIds } });
  assert.ok(made.data, `could not make a group: ${made.message}`);
  return made.data.group;
}

async function linkCode(who: AuthSession, groupId: string, reset = false) {
  const made = await call<{ code: string }>('POST', `/api/groups/${groupId}/link`, { token: who.accessToken, body: { reset } });
  assert.ok(made.data, `no link: ${made.message}`);
  return made.data.code;
}

const memberIdsOf = async (who: AuthSession, groupId: string) =>
  (await call<{ group: GroupDetail }>('GET', `/api/groups/${groupId}`, { token: who.accessToken })).data?.group.members.map((member) => member.user._id) ?? [];

describe('group invite links', () => {
  test('anyone with the link sees the group without phone numbers, and can join', async () => {
    const ada = await signIn(server.base, 'Ada');
    const bayo = await signIn(server.base, 'Bayo');
    const group = await newGroup(ada);
    const code = await linkCode(ada, group._id);
    assert.equal(await linkCode(ada, group._id), code, 'the link stays the same until reset');

    const preview = await call<{ invite: GroupInvitePreview }>('GET', `/api/groups/invite/${code}`, { token: bayo.accessToken });
    assert.equal(preview.data?.invite.name, 'Lagos crew');
    assert.equal(preview.data?.invite.isMember, false);
    assert.ok(preview.data?.invite.sample.every((peer) => peer.phoneNumber === ''));

    // The website's page, signed out: name and size only.
    const open = await call<{ name: string; memberCount: number }>('GET', `/api/public/invites/group/${code}`);
    assert.equal(open.data?.name, 'Lagos crew');
    assert.equal(open.data?.memberCount, 1);
    assert.equal((await call('GET', '/api/public/invites/group/nosuchcode1')).status, 404);

    const joined = await call<{ status: string }>('POST', `/api/groups/invite/${code}/join`, { token: bayo.accessToken });
    assert.equal(joined.data?.status, 'joined');
    assert.ok((await memberIdsOf(ada, group._id)).includes(bayo.user._id));
  });

  test('when admins approve members, the link sends a request instead', async () => {
    const ada = await signIn(server.base, 'Ada');
    const chidi = await signIn(server.base, 'Chidi');
    const group = await newGroup(ada);
    await call('PATCH', `/api/groups/${group._id}`, { token: ada.accessToken, body: { approveMembers: true } });
    const code = await linkCode(ada, group._id);
    const joined = await call<{ status: string }>('POST', `/api/groups/invite/${code}/join`, { token: chidi.accessToken });
    assert.equal(joined.data?.status, 'requested');
    assert.ok(!(await memberIdsOf(ada, group._id)).includes(chidi.user._id));
    const accepted = await call<{ group: GroupDetail }>('POST', `/api/groups/${group._id}/requests/${chidi.user._id}`, { token: ada.accessToken, body: { accept: true } });
    assert.ok(accepted.data?.group.members.some((member) => member.user._id === chidi.user._id), 'asked through a link, so no second invitation');
  });

  test('a reset link stops the old one working', async () => {
    const ada = await signIn(server.base, 'Ada');
    const dayo = await signIn(server.base, 'Dayo');
    const group = await newGroup(ada);
    const old = await linkCode(ada, group._id);
    const fresh = await linkCode(ada, group._id, true);
    assert.notEqual(old, fresh);
    const stale = await call('GET', `/api/groups/invite/${old}`, { token: dayo.accessToken });
    assert.equal(stale.status, 404);
  });
});

describe('who can add me to groups', () => {
  test('"nobody" turns an add into an invitation I can accept', async () => {
    const ada = await signIn(server.base, 'Ada');
    const emeka = await signIn(server.base, 'Emeka');
    await call('PUT', '/api/auth/update', { token: emeka.accessToken, body: { groupAdds: 'nobody' } });

    const group = await newGroup(ada, [emeka.user._id]);
    assert.ok(!group.members.some((member) => member.user._id === emeka.user._id), 'not added straight away');

    const list = await call<{ invitations: GroupInvitation[] }>('GET', '/api/groups/invitations', { token: emeka.accessToken });
    assert.equal(list.data?.invitations[0]?.group.groupId, group._id);
    assert.equal(list.data?.invitations[0]?.invitedBy._id, ada.user._id);

    await call('POST', `/api/groups/${group._id}/invitation`, { token: emeka.accessToken, body: { accept: true } });
    assert.ok((await memberIdsOf(ada, group._id)).includes(emeka.user._id));
    const after = await call<{ invitations: GroupInvitation[] }>('GET', '/api/groups/invitations', { token: emeka.accessToken });
    assert.equal(after.data?.invitations.length, 0);
  });

  test('"contacts" lets in only people in my contacts', async () => {
    const ada = await signIn(server.base, 'Ada');
    const funke = await signIn(server.base, 'Funke');
    await call('PUT', '/api/auth/update', { token: funke.accessToken, body: { groupAdds: 'contacts' } });
    const group = await newGroup(ada);
    const added = await call<{ added: number; invited: number }>('POST', `/api/groups/${group._id}/members`, { token: ada.accessToken, body: { userIds: [funke.user._id] } });
    assert.equal(added.data?.added, 0);
    assert.equal(added.data?.invited, 1);
  });
});

describe('scheduled call invite links', () => {
  test('the first person to accept gets the call; nobody else can take it', async () => {
    const ada = await signIn(server.base, 'Ada');
    const gbenga = await signIn(server.base, 'Gbenga');
    const halima = await signIn(server.base, 'Halima');
    const at = new Date(Date.now() + 60 * 60_000).toISOString();
    const booked = await call<{ scheduledCall: ScheduledCall }>('POST', '/api/calls/scheduled', {
      token: ada.accessToken,
      body: { type: 'video', at, contactName: 'Gbenga', contactPhone: '' },
    });
    assert.ok(booked.data, booked.message);
    const id = booked.data.scheduledCall._id;

    const notMine = await call('POST', `/api/calls/scheduled/${id}/link`, { token: gbenga.accessToken });
    assert.equal(notMine.status, 403, 'only the organiser can share it');
    const link = await call<{ code: string }>('POST', `/api/calls/scheduled/${id}/link`, { token: ada.accessToken });
    const code = link.data!.code;

    const preview = await call<{ invite: ScheduledCallInvite }>('GET', `/api/calls/scheduled/invite/${code}`, { token: gbenga.accessToken });
    assert.equal(preview.data?.invite.organizer._id, ada.user._id);
    assert.equal(preview.data?.invite.organizer.phoneNumber, '');
    assert.equal(preview.data?.invite.taken, false);

    const accepted = await call<{ scheduledCall: ScheduledCall }>('POST', `/api/calls/scheduled/invite/${code}/accept`, { token: gbenga.accessToken });
    assert.equal(accepted.data?.scheduledCall.peer?._id, ada.user._id);
    const mine = await call<{ scheduledCalls: ScheduledCall[] }>('GET', '/api/calls/scheduled', { token: gbenga.accessToken });
    assert.ok(mine.data?.scheduledCalls.some((entry) => entry._id === id));

    const late = await call<{ invite: ScheduledCallInvite }>('GET', `/api/calls/scheduled/invite/${code}`, { token: halima.accessToken });
    assert.equal(late.data?.invite.taken, true);
    const refused = await call('POST', `/api/calls/scheduled/invite/${code}/accept`, { token: halima.accessToken });
    assert.equal(refused.status, 403);
  });
});
