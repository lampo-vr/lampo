// A video loaded whole for a line slower than its lightest copy (web/src/player/wholeVideo.ts): fetched once from the
// URL the player would stream, handed over as an object URL, its progress and the line's speed told as the bytes come.
// More bytes than the cap (said up front, or arriving), an answer that isn't the video, a line that breaks, a stop:
// null, and the player streams as before. At most two stay in memory; the one pushed out and, when the player goes,
// all of them are let go.
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { createProgressStore, forgetWhole, keptWhole, loadWhole, type WholeProgress } from '../../web/src/player/wholeVideo.ts';

const BYTES = 300_000;
const body = Buffer.alloc(BYTES, 7);
/** What the stand-in media host does with a path: the bytes with or without their length, slowly, cut short, or not at all. */
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname === '/gone') return void res.writeHead(404).end('{"error":"no such copy"}');
  const head: Record<string, string | number> = { 'content-type': 'video/mp4' };
  if (url.pathname !== '/unsized') head['content-length'] = BYTES;
  res.writeHead(200, head);
  if (url.pathname === '/cut') {
    res.write(body.subarray(0, BYTES / 2));
    return void setTimeout(() => res.destroy(), 50);
  }
  if (url.pathname === '/slow') {
    // in pieces, a few a second: long enough to be stopped half-way
    let sent = 0;
    const piece = () => {
      if (res.destroyed) return;
      res.write(body.subarray(sent, sent + 10_000));
      sent += 10_000;
      if (sent < BYTES) setTimeout(piece, 60);
      else res.end();
    };
    return void piece();
  }
  res.end(body);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  forgetWhole();
  server.closeAllConnections();
  server.close();
});

const load = (path: string, cap = 1e9) => {
  const seen: WholeProgress[] = [];
  const l = loadWhole(`${base}${path}`, { cap, onProgress: (p) => seen.push({ ...p }) });
  return { ...l, seen };
};
const held = (blob: string | null | undefined): boolean => !!blob && !!resolveObjectURL(blob);

test('the whole video as an object URL: every byte, its type, its progress, and kept for the next time', async () => {
  const l = load('/v1?p=1');
  const blob = await l.done;
  assert.ok(blob?.startsWith('blob:'), String(blob));
  const got = resolveObjectURL(blob as string);
  assert.equal(got?.size, BYTES);
  assert.equal(got?.type, 'video/mp4');
  assert.deepEqual(l.seen.at(0), { loaded: 0, total: BYTES }, 'it says how much there is before the first byte');
  assert.deepEqual(l.seen.at(-1), { loaded: BYTES, total: BYTES });
  assert.equal(keptWhole(`${base}/v1?p=1`), blob, 'the same video again is there at once');
  assert.equal(keptWhole(`${base}/v1?c=hd`), undefined, 'by the URL it came from: another copy is another video');
});

test('not to be had: over the cap (said or arriving), not the video, cut short, stopped — null, and nothing kept', async () => {
  for (const [what, l] of [
    ['its length is over the cap', load('/big', BYTES - 1)],
    ['more bytes arrive than the cap, no length said', load('/unsized', BYTES - 1)],
    ['the server has no such copy', load('/gone')],
    ['the line broke half-way', load('/cut')],
    ['nobody answers', (() => loadWhole('http://127.0.0.1:1/x', { cap: 1e9, onProgress: () => {} }))()],
  ] as const) {
    assert.equal(await l.done, null, what);
  }
  for (const path of ['/big', '/unsized', '/gone', '/cut']) assert.equal(keptWhole(`${base}${path}`), undefined, path);
  // stopped half-way: the fetch ends (the server sees the connection go) and nothing comes of it
  const l = load('/slow');
  await new Promise<void>((r) => {
    const t = setInterval(() => {
      if ((l.seen.at(-1)?.loaded ?? 0) > 0) {
        clearInterval(t);
        r();
      }
    }, 10);
  });
  l.stop();
  assert.equal(await l.done, null, 'stopped');
  const at = l.seen.at(-1)?.loaded ?? 0;
  assert.ok(at > 0 && at < BYTES, `stopped at ${at} of ${BYTES} bytes`);
  // a length nobody said: the whole of it all the same, when it fits
  const unsized = load('/unsized');
  assert.ok(held(await unsized.done), 'no length said, under the cap');
  assert.equal(unsized.seen.at(0)?.total, null);
});

test('at most two stay in memory; the one pushed out is let go, and all of them when the player goes', async () => {
  forgetWhole();
  const a = await load('/a').done;
  const b = await load('/b').done;
  assert.ok(held(a) && held(b));
  const c = await load('/c').done;
  assert.equal(held(a), false, 'the oldest was let go');
  assert.ok(held(b) && held(c));
  assert.equal(keptWhole(`${base}/a`), undefined);
  // loaded again, a video counts as the newest
  const b2 = await load('/b').done;
  const d = await load('/d').done;
  assert.equal(held(c), false);
  assert.ok(held(b2) && held(d));
  forgetWhole();
  for (const x of [b, b2, c, d]) assert.equal(held(x), false, 'nothing is held once the player is gone');
});

test('the line’s speed is told from the bytes as they come: a firm reading once it has loaded a while', async () => {
  const readings: { mbps: number; firm: boolean }[] = [];
  const l = loadWhole(`${base}/slow?speed`, { cap: 1e9, onProgress: () => {}, onReading: (r) => readings.push(r) });
  assert.ok(held(await l.done));
  // 10 kB every 60 ms is about 1.3 Mbit/s
  const firm = readings.filter((r) => r.firm);
  assert.ok(firm.length > 0, `readings: ${JSON.stringify(readings)}`);
  for (const r of firm) assert.ok(r.mbps > 0.6 && r.mbps < 2.5, `a firm reading of ${r.mbps} Mbit/s for a line of about 1.3`);
});

test('progress is told to its listener by the whole percent, not by the chunk', () => {
  const store = createProgressStore();
  let heard = 0;
  const off = store.subscribe(() => heard++);
  store.set({ loaded: 0, total: 1000 });
  store.set({ loaded: 1, total: 1000 });
  store.set({ loaded: 9, total: 1000 });
  assert.equal(heard, 1, 'still 0 %');
  store.set({ loaded: 10, total: 1000 });
  assert.equal(heard, 2);
  assert.deepEqual(store.get(), { loaded: 10, total: 1000 });
  store.set(null);
  assert.equal(heard, 3);
  off();
  store.set({ loaded: 500, total: 1000 });
  assert.equal(heard, 3);
});
