// covers: lib/shots.ts server/routes/media.ts server/context.ts
// The original's frame for a player that rests on a light copy (GET /api/review/:slug/frame?size=still): the exact
// frame — of all the render's frames ffmpeg decodes, frame N is the one it is —, at the version's full size, as a JPEG
// several times lighter than the PNG the route gives otherwise. New stills are counted per account in a count of their
// own (lib/shots.ts STILL_LIMITS): a player's stills and the frames agents and notes ask for never use each other up;
// one made once is served again uncounted.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { startApp } from '../lib/app.ts';
import { age, FFMPEG, isolatedEnv, makeVideo } from '../lib/helpers.ts';

const PUBLIC = 'http://review.test';
const { dir } = isolatedEnv({ vars: { VR_MODE: 'server', VR_PUBLIC_URL: PUBLIC } });
const auth = await import('../../lib/auth.ts');
const store = await import('../../lib/store.ts');
const { slugify } = await import('../../lib/paths.ts');
const { RateLimit } = await import('../../lib/rateLimit.ts');
const { STILL_LIMITS, GRAB_LIMITS } = await import('../../lib/shots.ts');
const { FFPROBE } = await import('../../lib/probe.ts');
const { ctx, request } = await startApp({ headers: { Host: 'review.test' } });
after(() => ctx.mail.stop());

const owner = await auth.createUser({ email: 'olivia@example.com', name: 'Olivia', password: 'a long password', role: 'owner' });
ctx.setup.token = null;
// B-frames and keyframes far apart, as renders have them; testsrc2 moves on every frame
const W = 640;
const H = 360;
const FRAMES = 50;
const video = makeVideo(path.join(dir, 'uploads/still.mp4'), { w: W, h: H, fps: 25, dur: 2, pattern: 'testsrc2', gop: 48 });
age(video);
const review = store.createOrGetReview(video, { by: 'setup' }).review;
const slug = encodeURIComponent(slugify(review.video));
const bearer = { Authorization: `Bearer ${auth.createToken(owner.id, 'agent').token}` };
const frameUrl = (frame: number, size = '') => `/api/review/${slug}/frame?frame=${frame}${size ? `&size=${size}` : ''}`;
const get = (url: string) => request('GET', url, { headers: bearer });

/** A picture file (or frame `n` of a video) as ffmpeg decodes it: grey, at the version's size. */
function grey(file: string, n?: number): Buffer {
  const pick = n === undefined ? [] : ['-vf', `select=eq(n\\,${n})`, '-fps_mode', 'passthrough'];
  return execFileSync(FFMPEG, ['-v', 'error', '-i', file, ...pick, '-frames:v', '1', '-pix_fmt', 'gray', '-s', `${W}x${H}`, '-f', 'rawvideo', '-'], {
    maxBuffer: 1 << 26,
  });
}
const distance = (a: Buffer, b: Buffer): number => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs((a[i] as number) - (b[i] as number));
  return sum / a.length;
};
/** Where the route kept a picture of `frame` (`_s.jpg`: the still). */
const kept = (frame: number, tail: string): string => {
  const files = fs.readdirSync(path.join(dir, 'cache', 'frames')).filter((f) => f.endsWith(`_${frame}${tail}`));
  assert.equal(files.length, 1, `${frame}${tail}: ${files.join(', ')}`);
  return path.join(dir, 'cache', 'frames', files[0] as string);
};

test('the still is the exact frame of the original, full size, a JPEG far lighter than the PNG', { timeout: 300_000 }, async () => {
  for (const n of [0, 17, 31, FRAMES - 1]) {
    const r = await get(frameUrl(n, 'still'));
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.match(String(r.headers['content-type']), /^image\/jpeg/);
    assert.match(String(r.headers['cache-control']), /immutable/, 'a frame of a render never changes');
    const file = kept(n, '_s.jpg');
    const size = execFileSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], {
      encoding: 'utf8',
    }).trim();
    assert.equal(size, `${W},${H}`, 'the version’s own size');
    const still = grey(file);
    // of the frames around it, its own is the one it is — and it is that frame nearly to the pixel
    const around = [n - 2, n - 1, n, n + 1, n + 2].filter((k) => k >= 0 && k < FRAMES).map((k) => ({ k, e: distance(still, grey(video, k)) }));
    const best = around.reduce((a, b) => (b.e < a.e ? b : a));
    assert.equal(best.k, n, `frame ${n}: ${around.map((x) => `${x.k}:${x.e.toFixed(2)}`).join(' ')}`);
    assert.ok(best.e < 2, `frame ${n} differs from ffmpeg’s decode by ${best.e.toFixed(2)} of 255 on average`);
  }
  // the same frame as the route's PNG: the same picture, a fraction of the bytes
  const png = await get(frameUrl(17));
  assert.equal(png.status, 200);
  const [jpgBytes, pngBytes] = [fs.statSync(kept(17, '_s.jpg')).size, fs.statSync(kept(17, '.png')).size];
  assert.ok(jpgBytes < pngBytes / 2, `still ${jpgBytes} bytes, PNG ${pngBytes}`);
  assert.ok(distance(grey(kept(17, '_s.jpg')), grey(kept(17, '.png'))) < 2, 'the PNG and the still are one picture');
});

test('stills have a count of their own: neither uses the other’s frames up, and one made once isn’t counted again', { timeout: 300_000 }, async () => {
  assert.ok(STILL_LIMITS.perAccount >= GRAB_LIMITS.perAccount, 'a reviewer who steps and looks asks more often than an agent');
  ctx.stillGrabs = new RateLimit(2, 3600_000);
  ctx.frameGrabs = new RateLimit(1, 3600_000);
  assert.equal((await get(frameUrl(3, 'still'))).status, 200);
  assert.equal((await get(frameUrl(4, 'still'))).status, 200);
  const over = await get(frameUrl(5, 'still'));
  assert.equal(over.status, 429, over.text);
  assert.ok(Number(over.headers['retry-after']) > 0, 'says when to ask again');
  assert.equal((await get(frameUrl(3, 'still'))).status, 200, 'a still that is there is served, uncounted');
  // an agent's frame still comes: the stills took none of its count
  assert.equal((await get(frameUrl(5))).status, 200);
  assert.equal((await get(frameUrl(6))).status, 429, 'and its own limit holds');
  // …and with the frames used up, a still still comes
  ctx.stillGrabs = new RateLimit(1, 3600_000);
  assert.equal((await get(frameUrl(7, 'still'))).status, 200);
});

test('only what the route knows: another size, a frame past the end, an unknown video, nobody signed out', async () => {
  assert.equal((await get(frameUrl(1, 'huge'))).status, 400);
  assert.equal((await get(frameUrl(FRAMES, 'still'))).status, 400);
  assert.equal((await get(`/api/review/${encodeURIComponent('no-such-video')}/frame?frame=1&size=still`)).status, 404);
  assert.equal((await request('GET', frameUrl(1, 'still'))).status, 401, 'signed out');
});
