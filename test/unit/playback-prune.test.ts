// The folders of playback copies on this disk are kept under a cap, oldest first (server/playback.ts pruneProxies) —
// but never the copy that was just made: a copy bigger than the cap used to delete itself as soon as it was written,
// so the player was never given it and every ask encoded it again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { age, isolatedEnv, makeVideo, must } from '../lib/helpers.ts';

const { dir } = isolatedEnv();
const store = await import('../../lib/store.ts');
const { renderKey } = await import('../../lib/renderKey.ts');
const { queued } = await import('../../lib/jobs.ts');
const { COPY_CACHE, createPlayback } = await import('../../server/playback.ts');

const drained = async () => {
  for (let i = 0; i < 1200 && queued() > 0; i++) await new Promise((r) => setTimeout(r, 50));
};
function track(rel: string, freq: number) {
  const file = makeVideo(path.join(dir, rel), { w: 1600, h: 900, fps: 25, dur: 1, pattern: 'testsrc2', freq });
  age(file);
  const { review } = store.createOrGetReview(file, { by: 'tester' });
  const ver = must(review.versions[0], 'v1');
  return { review, ver, light: path.join(dir, 'cache', 'phone', `${renderKey(ver)}.mp4`) };
}

test('a copy bigger than the cap stays once it is made, and is not made a second time; older copies go for it', async () => {
  const pb = createPlayback(() => {});
  const first = track('proj/export/first.mp4', 500);
  const second = track('proj/export/second.mp4', 600);
  const before = COPY_CACHE.bytes;
  // smaller than any copy: every copy is "bigger than the cap"
  COPY_CACHE.bytes = 1;
  try {
    assert.equal(pb.copy(first.review, first.ver, 'light', true), null, 'being made');
    await drained();
    assert.ok(fs.existsSync(first.light), 'the copy just made is kept, whatever the cap');
    const there = pb.copy(first.review, first.ver, 'light', true);
    assert.equal(there?.file, first.light, 'asked again: it is there');
    assert.equal(queued(), 0, 'and nothing is encoded a second time');
    // the next copy made in the same folder: the older one goes, the new one stays
    fs.utimesSync(first.light, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    pb.copy(second.review, second.ver, 'light', true);
    await drained();
    assert.ok(fs.existsSync(second.light), 'the newest copy is kept');
    assert.equal(fs.existsSync(first.light), false, 'the oldest went to make room');
  } finally {
    COPY_CACHE.bytes = before;
  }
});
