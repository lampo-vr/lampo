// Light copies for any device (server/playback.ts LIGHT_COPIES): a version too heavy for a reviewer's connection plays
// from a copy at most 1920 px (`hd`) or 1280 px (`light`, the phone's copy) on the long side. The rule for what a
// player is told (lib/types.ts MediaInfo): every device learns `mbps` and `copies` — the rungs that are there, are
// being made or can be asked for — and a copy is made only when a player asks (POST …/copies; a phone's by opening
// the version, as before). `phone` stays a phone's alone. A copy keeps every frame at its own time, so frame N of a
// copy is frame N of the render; one that would be no lighter than the render that plays as it is isn't offered, and
// isn't made a second time. Review links get the same choice, and never the original through it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { startApp } from '../lib/app.ts';
import { age, FFMPEG, isolatedEnv, makeVideo, md5, slugOf, until } from '../lib/helpers.ts';

const { dir } = isolatedEnv();
const store = await import('../../lib/store.ts');
const shares = await import('../../lib/shares.ts');
const { FFPROBE } = await import('../../lib/probe.ts');
const { renderKey } = await import('../../lib/renderKey.ts');
const { queued } = await import('../../lib/jobs.ts');
const { WORTH_SHARE } = await import('../../server/playback.ts');

function track(rel: string, opts: Parameters<typeof makeVideo>[1]): { slug: string; file: string } {
  const file = makeVideo(path.join(dir, rel), { fps: 25, dur: 2, pattern: 'testsrc2', gop: 48, ...opts });
  age(file);
  store.createOrGetReview(file, { by: 'tester' });
  return { slug: slugOf(file), file };
}
// bigger than both rungs; within the hd rung; a second video for a set link; one that plays as it is and is light
const big = track('proj/export/big.mp4', { w: 2560, h: 1440 });
const mid = track('proj/export/mid.mp4', { w: 1600, h: 900 });
const other = track('proj/export/other.mp4', { w: 1600, h: 900, freq: 660 });
const plain = track('proj/export/plain.mp4', { w: 1600, h: 900, gop: 10, freq: 550 });
const small = track('proj/export/small.mp4', { w: 320, h: 180 });

const { port } = await startApp({ token: 'test-token', loadSessions: async () => [] });

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

interface Reply {
  status: number;
  body: Buffer;
  // biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field
  json: () => any;
}
interface Ask {
  method?: string;
  ua?: string;
  /** A visitor from elsewhere (a review link); otherwise the machine's own owner. */
  guest?: boolean;
  body?: unknown;
  headers?: Record<string, string>;
}
const call = (url: string, { method = 'GET', ua = MAC, guest = false, body, headers = {} }: Ask = {}): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: url,
        method,
        headers: {
          'user-agent': ua,
          ...(guest ? { 'x-forwarded-for': '203.0.113.9' } : {}),
          ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({ status: res.statusCode || 0, body: buf, json: () => JSON.parse(buf.toString('utf8')) });
        });
      },
    );
    req.on('error', reject);
    req.end(data ?? undefined);
  });

const probe = (file: string, entries: string): string =>
  execFileSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', entries, '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim();
/** Every video frame's presentation time, in order. */
const frameTimes = (file: string): number[] =>
  probe(file, 'packet=pts_time')
    .split('\n')
    .filter(Boolean)
    .map(Number)
    .sort((a, b) => a - b);
/** The longest run of frames between keyframes. */
const longestGop = (file: string): number => {
  let gap = 0;
  let worst = 0;
  for (const line of probe(file, 'packet=flags').split('\n')) {
    if (!line) continue;
    if (line.includes('K')) gap = 0;
    else worst = Math.max(worst, ++gap);
  }
  return worst + 1;
};
/** Every frame of a file as ffmpeg decodes it, small and grey: enough to tell a frame from its neighbours. */
const W = 96;
const H = 54;
function decoded(file: string): Buffer[] {
  const raw = execFileSync(
    FFMPEG,
    ['-v', 'error', '-i', file, '-vf', `scale=${W}:${H}`, '-pix_fmt', 'gray', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'],
    {
      maxBuffer: 1 << 28,
    },
  );
  const frames: Buffer[] = [];
  for (let at = 0; at + W * H <= raw.length; at += W * H) frames.push(raw.subarray(at, at + W * H));
  return frames;
}
const distance = (a: Buffer, b: Buffer): number => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs((a[i] as number) - (b[i] as number));
  return sum / a.length;
};
/** Frame N of the copy is frame N of the render: of all the render's frames, its own is the one it looks like. */
function sameFrames(copy: string, render: string, what: string): void {
  const got = decoded(copy);
  const want = decoded(render);
  assert.equal(got.length, want.length, `${what}: every frame`);
  for (const [n, frame] of got.entries()) {
    let best = 0;
    for (let m = 1; m < want.length; m++) if (distance(frame, want[m] as Buffer) < distance(frame, want[best] as Buffer)) best = m;
    assert.equal(best, n, `${what}: its frame ${n} is the render’s frame ${best}`);
  }
  const times = frameTimes(copy);
  for (const [i, t] of frameTimes(render).entries())
    assert.ok(Math.abs((times[i] as number) - t) < 1e-3, `${what}: frame ${i} at ${times[i]}, the render has it at ${t}`);
}

interface Copy {
  id: 'hd' | 'light';
  url: string | null;
  making?: boolean;
  width: number;
  height: number;
  mbps?: number;
}
const enc = encodeURIComponent;
const mediaOf = async (slug: string, ua = MAC) => (await call(`/api/review/${enc(slug)}`, { ua })).json().media[1];
const ask = (slug: string, id: string, opts: Ask = {}) => call(`/api/review/${enc(slug)}/versions/1/copies`, { method: 'POST', body: { id }, ...opts });
/** The copy once it plays (a background job: up to a minute on a loaded machine). */
const made = (slug: string, id: string): Promise<Copy> =>
  until(
    async () => ((await mediaOf(slug)).copies as Copy[] | undefined)?.find((c) => c.id === id && c.url),
    `the ${id} copy of ${path.basename(slug)}`,
    90_000,
  );
const idle = () => until(() => queued() === 0, 'the job queue to empty', 90_000);
async function fetched(url: string, name: string, opts: Ask = {}): Promise<string> {
  const r = await call(url, opts);
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  const file = path.join(dir, name);
  fs.writeFileSync(file, r.body);
  return file;
}

test('a computer is told the rungs a version has; nothing is made until its player asks, then once', async () => {
  const before = await mediaOf(big.slug);
  assert.equal(before.phone, undefined, '`phone` stays a phone’s');
  assert.deepEqual(
    before.copies,
    [
      { id: 'hd', url: null, width: 1920, height: 1080 },
      { id: 'light', url: null, width: 1280, height: 720 },
    ],
    'both rungs can be made, heaviest first; none is there or on its way',
  );
  assert.ok(before.mbps > 0, 'how heavy the version plays');
  const key = renderKey(store.loadReview(big.slug)?.versions[0] as { hash: string });
  await idle();
  assert.equal(fs.existsSync(path.join(dir, 'cache', 'hd', `${key}.mp4`)), false, 'telling made nothing');
  // its URL is the copy's bytes or nothing, and asking for the bytes never makes them
  assert.equal((await call(`/media/${enc(big.slug)}/v1?h=x&c=hd`)).status, 404);
  await idle();
  assert.equal((await mediaOf(big.slug)).copies[0].making, undefined, 'a GET of its URL started nothing');

  const asked = await ask(big.slug, 'hd');
  assert.equal(asked.status, 200, asked.body.toString());
  const hd = (asked.json().copies as Copy[])[0] as Copy;
  assert.deepEqual({ id: hd.id, url: hd.url, making: hd.making }, { id: 'hd', url: null, making: true }, 'the answer says it is being made');
  assert.equal((asked.json().copies as Copy[])[1]?.making, undefined, 'only the copy asked for');
  await ask(big.slug, 'hd');
  const copy = await made(big.slug, 'hd');
  assert.match(copy.url as string, /[?&]c=hd(&|$)/, 'its own URL');
  assert.ok((copy.mbps as number) > 0 && (copy.mbps as number) < before.mbps, `lighter than what plays: ${copy.mbps} of ${before.mbps} Mbit/s`);
  assert.equal(((await mediaOf(big.slug)).copies as Copy[])[1]?.url, null, 'the other rung still waits for an ask');
  for (const bad of [{}, { id: 'original' }, { id: ['hd'] }, { id: 'hd/../x' }]) {
    const r = await call(`/api/review/${enc(big.slug)}/versions/1/copies`, { method: 'POST', body: bad });
    assert.equal(r.status, 400, `${JSON.stringify(bad)}: ${r.body}`);
  }
  assert.equal((await call(`/api/review/${enc(big.slug)}/versions/7/copies`, { method: 'POST', body: { id: 'hd' } })).status, 404, 'a version it has not');
});

test('each rung is the render frame for frame: same frames at the same times, a keyframe every 10, no B-frames', async () => {
  await ask(big.slug, 'light');
  await ask(mid.slug, 'hd');
  const render = big.file;
  const rungs: [string, { slug: string; file: string }, string, string][] = [
    ['hd', big, '1920,1080', 'hd of a 2560×1440 render'],
    ['light', big, '1280,720', 'light of a 2560×1440 render'],
    ['hd', mid, '1600,900', 'hd of a 1600×900 render (its own size)'],
  ];
  for (const [id, video, size, what] of rungs) {
    const copy = await made(video.slug, id);
    const file = await fetched(copy.url as string, `${path.basename(video.slug)}-${id}.mp4`);
    assert.equal(probe(file, 'stream=width,height'), size, what);
    assert.deepEqual([copy.width, copy.height].join(','), size, `${what}: the size it was told with`);
    assert.equal(probe(file, 'stream=has_b_frames'), '0', `${what}: no B-frames`);
    assert.ok(longestGop(file) <= 10, `${what}: a keyframe every 10 frames (longest run ${longestGop(file)})`);
    sameFrames(file, video.file, what);
    assert.equal(md5(fs.readFileSync(file)) === md5(fs.readFileSync(video.file)), false, `${what}: never the render’s own bytes`);
  }
  // the light rung is the phone's copy: one set of bytes under one URL, and a phone is told of it as before
  const light = await made(big.slug, 'light');
  assert.match(light.url as string, /[?&]p=1(&|$)/);
  assert.equal((await mediaOf(big.slug, IPHONE)).phone, light.url);
  assert.equal((await mediaOf(big.slug)).phone, undefined, 'a computer chooses from `copies`; `phone` is not for it');
  assert.ok(fs.statSync(render).size > 0);
});

test('a copy no lighter than the render that plays as it is isn’t offered, and isn’t made twice', async () => {
  // short keyframe gaps and already light: the scrub copy is never made, the render plays as it is
  const key = renderKey(store.loadReview(plain.slug)?.versions[0] as { hash: string });
  const hdFile = path.join(dir, 'cache', 'hd', `${key}.mp4`);
  assert.deepEqual(
    ((await mediaOf(plain.slug)).copies as Copy[]).map((c) => c.id),
    ['hd', 'light'],
    'unknown until one is made',
  );
  await ask(plain.slug, 'hd');
  await until(async () => !((await mediaOf(plain.slug)).copies as Copy[] | undefined)?.some((c) => c.id === 'hd'), 'the hd rung to be dropped', 90_000);
  await idle();
  assert.equal(fs.existsSync(hdFile), false, 'its bytes were not kept');
  const mark = JSON.parse(fs.readFileSync(path.join(dir, 'cache', 'copies', `${key}.json`), 'utf8'));
  assert.deepEqual(mark, { dropped: ['hd'] }, 'remembered by render');
  // asked again: nothing starts
  const again = await ask(plain.slug, 'hd');
  assert.equal(again.status, 200);
  assert.equal(
    (again.json().copies as Copy[]).some((c) => c.id === 'hd'),
    false,
  );
  assert.equal(queued(), 0, 'no second encode');
  // the phone's rung is kept whatever it weighs: a phone is told of it as ever, a computer only if it is clearly lighter
  const phoneUrl: string = await until(async () => (await mediaOf(plain.slug, IPHONE)).phone, 'the phone copy', 90_000);
  const copy = fs.statSync(path.join(dir, 'cache', 'phone', `${key}.mp4`)).size;
  const render = fs.statSync(plain.file).size;
  const forDesk = ((await mediaOf(plain.slug)).copies as Copy[] | undefined)?.some((c) => c.id === 'light') ?? false;
  assert.equal(forDesk, copy <= render * WORTH_SHARE, `light copy ${copy} bytes, render ${render}: offered to a computer only when clearly lighter`);
  assert.ok(
    ((await mediaOf(plain.slug, IPHONE)).copies as Copy[]).some((c) => c.id === 'light' && c.url === phoneUrl),
    'a phone’s list names the copy it plays',
  );
});

test('a small version has no copies, and neither URL streams anything', async () => {
  const m = await mediaOf(small.slug);
  assert.equal(m.copies, undefined);
  assert.ok(m.mbps > 0);
  assert.deepEqual((await ask(small.slug, 'hd')).json(), { copies: [] });
  assert.equal((await call(`/media/${enc(small.slug)}/v1?c=hd`)).status, 404);
  // a version within the light rung's size gets only that one
  const hd720 = track('proj/export/hd720.mp4', { w: 1280, h: 720, freq: 700 });
  assert.deepEqual(
    ((await mediaOf(hd720.slug)).copies as Copy[]).map((c) => `${c.id} ${c.width}×${c.height}`),
    ['light 1280×720'],
  );
});

test('review links: the same choice for a visitor’s computer, on a watch-only link too, and never the original', async () => {
  const watch = shares.createShare(mid.slug, { label: 'Watch', comment: false, approve: false, download: 'off' }).token;
  const id = (await call(`/api/g/${watch}`, { guest: true })).json().videos[0].slug;
  const page = `/api/g/${watch}/review/${id}`;
  // the link plays its preview (never the original): once that is there, its copies are told
  const first = await until(
    async () => {
      const d = (await call(page, { guest: true })).json();
      return d.media ? d : null;
    },
    'the link’s own copy',
    90_000,
  );
  assert.ok(first.copies.length >= 1, JSON.stringify(first.copies));
  assert.equal(first.phoneMedia, undefined, '`phoneMedia` stays a phone’s');
  const own = { origin: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}` };
  const asked = await call(`${page}/copies`, { method: 'POST', guest: true, body: { id: 'light' }, headers: own });
  assert.equal(asked.status, 200, asked.body.toString());
  const light: Copy = await until(
    async () => ((await call(page, { guest: true })).json().copies as Copy[] | undefined)?.find((c) => c.id === 'light' && c.url),
    'the link’s light copy',
    90_000,
  );
  assert.match(light.url as string, new RegExp(`^/media/g/${watch}/`), 'under the link’s own media path');
  const bytes = (await call(light.url as string, { guest: true })).body;
  assert.notEqual(md5(bytes), md5(fs.readFileSync(mid.file)), 'never the original');
  const owner = ((await mediaOf(mid.slug)).copies as Copy[]).find((c) => c.id === 'light') as Copy;
  assert.equal(md5(bytes), md5((await call(owner.url as string)).body), 'the version’s one light copy');
  // neither does the hd rung hand out the render on a link that doesn't offer it (mid's hd is its own size)
  const hd = (first.copies as Copy[]).find((c) => c.id === 'hd') as Copy;
  const hdBytes = (await call(`/media/g/${watch}/${id}/v1?c=hd`, { guest: true })).body;
  assert.ok(hd, 'the hd rung made for the team is the link’s too');
  assert.notEqual(md5(hdBytes), md5(fs.readFileSync(mid.file)));

  // only the link's own page asks; a bad rung or a version the link doesn't show is refused
  const foreign = await call(`${page}/copies`, {
    method: 'POST',
    guest: true,
    body: { id: 'light' },
    headers: { origin: 'https://evil.example', host: own.host },
  });
  assert.equal(foreign.status, 403, 'another site’s page');
  assert.equal((await call(`${page}/copies`, { method: 'POST', guest: true, body: { id: 'original' }, headers: own })).status, 400);
  assert.equal((await call(`${page}/copies?v=9`, { method: 'POST', guest: true, body: { id: 'light' }, headers: own })).status, 404);
  assert.equal((await call(`/api/g/nope/review/${id}/copies`, { method: 'POST', guest: true, body: { id: 'light' }, headers: own })).status, 404);
});

test('a set link asks for its own videos only, by the ids it gave them', async () => {
  const set = shares.createShare({ slugs: [mid.slug, other.slug] }, { label: 'Two', download: 'preview' }).token;
  const videos = (await call(`/api/g/${set}`, { guest: true })).json().videos as { slug: string; name: string }[];
  const own = { origin: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}` };
  const theirs = videos.find((v) => v.name === 'other.mp4') as { slug: string };
  await until(async () => (await call(`/api/g/${set}/review/${theirs.slug}`, { guest: true })).json().media, 'the set’s copy of the video', 90_000);
  const ok = await call(`/api/g/${set}/review/${theirs.slug}/copies`, { method: 'POST', guest: true, body: { id: 'light' }, headers: own });
  assert.equal(ok.status, 200, ok.body.toString());
  assert.ok((ok.json().copies as Copy[]).some((c) => c.id === 'light'));
  // a video outside the set, by its real name or by another link's id for it: not part of this link
  const single = shares.createShare(big.slug, { label: 'One' }).token;
  const bigId = (await call(`/api/g/${single}`, { guest: true })).json().videos[0].slug;
  for (const name of [bigId, enc(big.slug)]) {
    const r = await call(`/api/g/${set}/review/${name}/copies`, { method: 'POST', guest: true, body: { id: 'light' }, headers: own });
    assert.equal(r.status, 404, `${name}: ${r.body}`);
  }
  await idle();
});

test('deleting a video takes its light copies with it', async () => {
  const gone = track('proj/export/gone.mp4', { w: 1600, h: 900, freq: 800 });
  await ask(gone.slug, 'hd');
  await ask(gone.slug, 'light');
  await made(gone.slug, 'hd');
  await made(gone.slug, 'light');
  const key = renderKey(store.loadReview(gone.slug)?.versions[0] as { hash: string });
  const files = ['hd', 'phone'].map((d) => path.join(dir, 'cache', d, `${key}.mp4`));
  for (const f of files) assert.ok(fs.existsSync(f), f);
  assert.ok(store.removeVideo(gone.slug, 'tester'));
  await store.removalsSettled();
  assert.deepEqual(
    files.filter((f) => fs.existsSync(f)).map((f) => path.relative(dir, f)),
    [],
    'both copies went with their video',
  );
});
