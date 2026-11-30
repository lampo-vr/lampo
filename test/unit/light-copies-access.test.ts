// Who may ask for a light copy on a hosted server (POST /api/review/:slug/versions/:v/copies, server/permissions.ts):
// asking is part of watching (`view`), so everyone who may open the video may — a reviewer, an API token — and nobody
// from another workspace even learns the video is there. A suspended workspace is read-only, and watching is reading:
// its people still get a copy their connection can play. Signed out, nothing answers. And the same bytes in two
// workspaces are one renderKey and two sets of copies: a copy made for one is never told to, served to or counted for
// the other, which makes its own under its own storage.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { isolatedEnv, makeVideo, until } from '../lib/helpers.ts';
import { client, type Reply, type Request } from '../lib/http.ts';

const PUBLIC = 'http://review.test';
const { dir } = isolatedEnv({ vars: { VR_MODE: 'server', VR_PUBLIC_URL: PUBLIC, VR_TRUST_PROXY: 'loopback' } });
const { loadConfig } = await import('../../lib/config.ts');
const { createContext } = await import('../../server/context.ts');
const { createApp } = await import('../../server/app.ts');
const auth = await import('../../lib/auth.ts');
const ws = await import('../../lib/workspaces.ts');
const store = await import('../../lib/store.ts');
const { slugify } = await import('../../lib/paths.ts');
const { queued } = await import('../../lib/jobs.ts');
const { inWorkspace } = await import('../../lib/scope.ts');
const { renderKey } = await import('../../lib/renderKey.ts');
const { storage } = await import('../../lib/storage/index.ts');

const PW = 'a long password';
const ctx = createContext({ cfg: loadConfig(), token: 'unused' });
let server: http.Server;
let request: Request;
let n = 0;
const from = () => ({ Origin: PUBLIC, 'X-Forwarded-For': `198.51.100.${(n++ % 250) + 1}` });
const call = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  request(method, url, { ...(body === undefined ? {} : { body }), headers: { ...from(), ...headers } });
const cookieOf = (r: Reply) => ({ Cookie: String([r.headers['set-cookie']].flat()[0]).split(';')[0] as string });
async function signIn(email: string, workspace: string): Promise<Record<string, string>> {
  const r = await call('POST', '/api/auth/login', { email, password: PW });
  assert.equal(r.status, 200, r.text);
  const s = await call('POST', '/api/workspaces/switch', { id: workspace }, cookieOf(r));
  assert.equal(s.status, 200, s.text);
  return cookieOf(s);
}

let WA = '';
let WB = '';
let slug = '';
let asOwner: Record<string, string>;
let asReviewer: Record<string, string>;
let asOutsider: Record<string, string>;
let asToken: Record<string, string>;
const enc = encodeURIComponent;
const copiesUrl = () => `/api/review/${enc(slug)}/versions/1/copies`;
interface Copy {
  id: string;
  url: string | null;
  making?: boolean;
}

before(async () => {
  server = http.createServer(createApp(ctx));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  request = client((server.address() as AddressInfo).port, { Connection: 'close', Host: 'review.test' });
  ctx.setup.token = null;
  const olivia = await auth.createUser({ email: 'olivia@example.com', name: 'Olivia', password: PW, role: 'owner' });
  const bob = await auth.createUser({ email: 'bob@other.example', name: 'Bob', password: PW, role: 'owner' });
  const rita = await auth.createUser({ email: 'rita@example.com', name: 'Rita', password: PW, role: 'reviewer' });
  for (const u of [olivia, bob, rita]) auth.confirmAddress(u.id, u.email);
  WA = ws.createWorkspace({ name: 'Acme', ownerId: olivia.id }).id;
  WB = ws.createWorkspace({ name: 'Other', ownerId: bob.id }).id;
  ws.addMember(WA, rita.id, 'reviewer');
  const file = makeVideo(path.join(dir, 'in/film.mp4'), { w: 1600, h: 900, fps: 25, dur: 1, pattern: 'testsrc2' });
  const { review } = await inWorkspace(WA, () => store.ingestUpload(file, { name: 'film.mp4', folder: 'Acme', by: 'Olivia', keep: true }));
  slug = slugify(review.video);
  asOwner = await signIn('olivia@example.com', WA);
  asReviewer = await signIn('rita@example.com', WA);
  asOutsider = await signIn('bob@other.example', WB);
  asToken = { Authorization: `Bearer ${auth.createToken(rita.id, 'agent', { workspace: WA }).token}` };
});
after(async () => {
  for (let i = 0; i < 1200 && queued() > 0; i++) await new Promise((r) => setTimeout(r, 50));
  ctx.mail.stop();
  server.close();
});

test('a reviewer and an API token may ask (it is watching); the answer is the version’s copies', async () => {
  const told = (await call('GET', `/api/review/${enc(slug)}`, undefined, asReviewer)).json().media[1];
  assert.deepEqual(
    (told.copies as Copy[]).map((c) => [c.id, c.url]),
    [
      ['hd', null],
      ['light', null],
    ],
    'a reviewer is told what can be made',
  );
  const asked = await call('POST', copiesUrl(), { id: 'light' }, asReviewer);
  assert.equal(asked.status, 200, asked.text);
  assert.ok((asked.json().copies as Copy[]).find((c) => c.id === 'light')?.making, 'being made for the reviewer');
  const byToken = await call('POST', copiesUrl(), { id: 'hd' }, asToken);
  assert.equal(byToken.status, 200, byToken.text);
  assert.ok(
    (byToken.json().copies as Copy[]).find((c) => c.id === 'hd'),
    'a token gets the same answer',
  );
  // once made, it plays for whoever may watch — from the workspace's own storage
  const light: Copy = await until(
    async () =>
      ((await call('GET', `/api/review/${enc(slug)}`, undefined, asReviewer)).json().media[1].copies as Copy[]).find((c) => c.id === 'light' && c.url),
    'the light copy',
    90_000,
  );
  const played = await call('GET', light.url as string, undefined, asReviewer);
  assert.ok(played.status === 200 || played.status === 302, `${played.status} ${played.text.slice(0, 120)}`);
});

test('another workspace’s member learns nothing: the video isn’t there for them, to ask about or to play', async () => {
  const asked = await call('POST', copiesUrl(), { id: 'light' }, asOutsider);
  assert.equal(asked.status, 404, asked.text);
  const control = await call('POST', `/api/review/${enc('no-such-video')}/versions/1/copies`, { id: 'light' }, asOutsider);
  assert.equal(asked.text, control.text, 'answered like a video that never was');
  for (const q of ['p=1', 'c=hd']) assert.equal((await call('GET', `/media/${enc(slug)}/v1?${q}`, undefined, asOutsider)).status, 404, q);
  assert.equal((await call('POST', copiesUrl(), { id: 'light' })).status, 401, 'signed out');
});

test('the same bytes in another workspace: its copies are its own — A’s finished ones are neither told nor served to B', async () => {
  // A's two copies are there (asked for above)
  const mediaA = async () => (await call('GET', `/api/review/${enc(slug)}`, undefined, asOwner)).json().media[1];
  await until(async () => ((await mediaA()).copies as Copy[]).every((c) => c.url), 'A’s copies', 90_000);
  // the very file again, put up in B: one renderKey, another workspace
  const file = path.join(dir, 'in/film.mp4');
  const b = await inWorkspace(WB, () => store.ingestUpload(file, { name: 'film.mp4', folder: 'Other', by: 'Bob', keep: true }));
  const slugB = slugify(b.review.video);
  const verA = inWorkspace(WA, () => store.loadReview(slug))?.versions[0];
  assert.ok(verA, 'A’s version');
  const key = renderKey(b.version);
  assert.equal(key, renderKey(verA), 'the same bytes: one renderKey');
  const pageB = async () => (await call('GET', `/api/review/${enc(slugB)}`, undefined, asOutsider)).json().media[1];
  assert.deepEqual(
    ((await pageB()).copies as Copy[]).map((c) => [c.id, c.url, c.making ?? false]),
    [
      ['hd', null, false],
      ['light', null, false],
    ],
    'B is told its copies can be made, not that A’s are there',
  );
  assert.equal((await call('GET', `/media/${enc(slugB)}/v1?h=x&c=hd`, undefined, asOutsider)).status, 404, 'A’s hd copy isn’t B’s to play');
  assert.equal((await call('GET', `/media/${enc(slugB)}/v1?h=x&p=1`, undefined, asOutsider)).status, 404, 'nor its light copy');
  // B asks: its own copy is made, under its own storage, beside A's of the same name
  const asked = await call('POST', `/api/review/${enc(slugB)}/versions/1/copies`, { id: 'hd' }, asOutsider);
  assert.equal(asked.status, 200, asked.text);
  assert.ok((asked.json().copies as Copy[]).find((c) => c.id === 'hd')?.making, 'being made for B');
  const hd: Copy = await until(async () => ((await pageB()).copies as Copy[]).find((c) => c.id === 'hd' && c.url), 'B’s own hd copy', 90_000);
  const fileA = inWorkspace(WA, () => storage().localPath(`hd/${key}.mp4`));
  const fileB = inWorkspace(WB, () => storage().localPath(`hd/${key}.mp4`));
  assert.notEqual(fileA, fileB, 'each workspace has its own place for the copy');
  assert.ok(fs.existsSync(fileA) && fs.existsSync(fileB), `both are there: ${fileA} ${fileB}`);
  const played = await call('GET', hd.url as string, undefined, asOutsider);
  assert.ok(played.status === 200 || played.status === 302, `B plays its own: ${played.status}`);
  // and B's copy changed nothing for A
  assert.ok(((await mediaA()).copies as Copy[]).every((c) => c.url && !c.making));
});

test('a suspended workspace is read-only, and still watches: asking for a copy is not refused', async () => {
  assert.ok(ws.suspendWorkspace(WA, { by: 'operator', reason: 'a test' }));
  try {
    const write = await call('PUT', `/api/review/${enc(slug)}/folder`, { folder: 'Elsewhere' }, asOwner);
    assert.equal(write.status, 423, `a change is refused: ${write.text}`);
    const asked = await call('POST', copiesUrl(), { id: 'hd' }, asReviewer);
    assert.equal(asked.status, 200, asked.text);
    assert.ok((asked.json().copies as Copy[]).length >= 1);
  } finally {
    ws.suspendWorkspace(WA, null);
  }
});
