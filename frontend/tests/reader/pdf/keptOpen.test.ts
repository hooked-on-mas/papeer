import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KeptOpen, type Opened } from '../../../src/features/reader/pdf/keptOpen.ts';

const wait = (ms = 12) => new Promise(resolve => setTimeout(resolve, ms));

function setup(limits: { count: number; bytes: number } = { count: 2, bytes: 100 }) {
  const log: string[] = [], library = {}, kept = new KeptOpen<Opened & { name: string }>({ ...limits, settleMs: 5 });
  const make = (name: string, byteLength = 10) => {
    const value = { name, byteLength, broken: false, rest: () => { log.push(`rest ${name}`); }, close: () => { log.push(`close ${name}`); } };
    return () => { log.push(`open ${name}`); return Promise.resolve(value); };
  };
  return { log, library, kept, make };
}

test('what was open a moment ago is there at once, and only the latest few stay open', async () => {
  const { log, library, kept, make } = setup(); kept.keepFor(library);
  for (const name of ['a', 'b', 'c']) { const lease = kept.take(library, name, make(name)); assert.equal(lease.value, null); await lease.opened; lease.release(); lease.release(); await wait(); }
  assert.deepEqual(log, ['open a', 'rest a', 'open b', 'rest b', 'open c', 'close a', 'rest c'].sort((x, y) => log.indexOf(x) - log.indexOf(y)));
  const again = kept.take(library, 'b', make('b')); assert.equal(again.value?.name, 'b');
  // While it is used it does not count, and it is the latest once it is let go.
  const other = kept.take(library, 'd', make('d')); await other.opened; other.release(); await wait();
  assert.deepEqual(log.filter(line => line.startsWith('close')), ['close a']);
  again.release(); await wait();
  assert.deepEqual(log.filter(line => line.startsWith('close')), ['close a', 'close c']);
});

test('what was only opened ahead gives way to what was read', async () => {
  const { log, library, kept, make } = setup({ count: 3, bytes: 100 }); kept.keepFor(library);
  for (const paper of ['a', 'b', 'c']) {
    const read = kept.take(library, paper, make(paper)), ahead = kept.take(library, `${paper} translated`, make(`${paper} translated`));
    await Promise.all([read.opened, ahead.opened]); read.release(); ahead.release(true); await wait();
  }
  for (const paper of ['a', 'b', 'c']) assert.equal(kept.take(library, paper, make(paper)).value?.name, paper);
  assert.deepEqual(log.filter(line => line.startsWith('close')).sort(), ['close a translated', 'close b translated', 'close c translated']);
});

test('one that is large is not kept, and does not push out the small ones', async () => {
  const { log, library, kept, make } = setup(); kept.keepFor(library);
  for (const [name, size] of [['small', 10], ['large', 101]] as const) { const lease = kept.take(library, name, make(name, size)); await lease.opened; lease.release(); }
  await wait(); assert.deepEqual(log.slice(2).sort(), ['close large', 'rest small']);
});

test('a handover between two users leaves it as it is', async () => {
  const { log, library, kept, make } = setup({ count: 0, bytes: 0 }); kept.keepFor(library);
  const first = kept.take(library, 'a', make('a')); await first.opened; first.release();
  const second = kept.take(library, 'a', make('a')); assert.equal(second.value?.name, 'a'); await wait();
  assert.deepEqual(log, ['open a']);
  second.release(); await wait(); assert.deepEqual(log, ['open a', 'close a']);
});

test('nothing stays open once its library is closed, and a library never gets what another one opened', async () => {
  const { log, library, kept, make } = setup(), leave = kept.keepFor(library), other = {};
  const lease = kept.take(library, 'a', make('a')); await lease.opened;
  assert.equal(kept.take(other, 'a', make('a')).value, null);
  leave(); await wait(); assert.ok(!log.includes('close a'), 'it is still being read');
  lease.release(); await wait(); assert.deepEqual(log.filter(line => line === 'close a').length, 1);
});

test('what could not be opened, turned out broken or was asked to be opened anew is not used again', async () => {
  const { log, library, kept, make } = setup(); kept.keepFor(library);
  const failing = kept.take(library, 'a', () => Promise.reject(new Error('missing')));
  await assert.rejects(failing.opened); failing.release();
  const value = { name: 'a', byteLength: 1, broken: true, rest: () => assert.fail(), close: () => { log.push('close broken'); } };
  const broken = kept.take(library, 'a', () => Promise.resolve(value)); await broken.opened; broken.release(); await wait();
  assert.deepEqual(log, ['close broken']);
  const old = kept.take(library, 'b', make('b')); await old.opened; kept.forget(library, 'b');
  const anew = kept.take(library, 'b', make('b')); assert.equal(anew.value, null); await anew.opened; await wait();
  assert.deepEqual(log, ['close broken', 'open b', 'open b']);
  old.release(); await wait(); assert.equal(log[log.length - 1], 'close b');
});

test('one that nobody waits for any more is still put to rest when it has opened', async () => {
  const { log, library, kept, make } = setup(); kept.keepFor(library);
  let arrive = () => {}; const open = make('a');
  const lease = kept.take(library, 'a', () => new Promise<void>(resolve => { arrive = resolve; }).then(open));
  lease.release(); await wait(); arrive(); await wait();
  assert.deepEqual(log, ['open a', 'rest a']);
});
