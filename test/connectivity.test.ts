import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { test, type TestContext } from 'node:test';
import { archive, reading } from '../lab/archive.ts';
import { mirror } from '../lab/mirror.ts';

async function base(t: TestContext, peer: Server) {
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  t.after(() => peer.close());
  const addr = peer.address();
  if (!addr || typeof addr === 'string') throw Error('无法取得端口');
  return 'http://127.0.0.1:' + addr.port;
}
const hash = (data: string) => createHash('sha512').update(data).digest('hex');
const data = (path: string) => readFile(new URL('../examples/' + path, import.meta.url), 'utf-8');

test('提供源档案、物理位置及各自的校验旁证', async t => {
  const url = await base(t, archive());
  const raw = await fetch(url + '/source/press-a/inventory.json').then(r => r.text());
  const inventory = JSON.parse(raw);
  const digest = await fetch(url + '/source/press-a/inventory.json.sha512').then(r => r.text());
  assert.equal(digest.trim(), hash(raw) + ' inventory.json');
  const key = Object.keys(inventory.versions.v2.state).find(d => inventory.versions.v2.state[d].includes('detail/reissued-photo.txt'));
  assert.ok(key);
  const photo = await fetch(url + '/source/press-a/' + inventory.manifest[key][0]).then(r => r.text());
  assert.equal(hash(photo), key);
});

test('接收后的独立分段确认可查证', async t => {
  const url = await base(t, archive());
  const inventoryDigest = hash(await data('objects/press-a/inventory.json'));
  const parts = [{ version: 'v2', logical: 'detail/reissued-photo.txt' }, { version: 'v1', logical: 'read/issue.txt' }];
  const handoff = JSON.stringify({ object: 'urn:archive:press-a', inventoryDigest, parts });
  await assert.rejects(fetch(url + '/handoffs/T-1', { method: 'PUT', headers: { 'X-Lab-Drop': '1' }, body: handoff }));
  assert.deepEqual((await fetch(url + '/handoffs/T-1').then(r => r.json())).accepted, []);
  const answer = await fetch(url + '/lab/handoff-answer/T-1', { method: 'POST', body: JSON.stringify({ accepted: [parts[0]] }) });
  assert.deepEqual((await answer.json()).accepted, [parts[0]]);
});

test('席位被使用及真实领取分别可查', async t => {
  const url = await base(t, reading(JSON.parse(await data('reading-rooms.json'))));
  const body = JSON.stringify({ room: 'OLD-R18', slot: 'SR-41', researcher: 'R-18' });
  assert.equal((await fetch(url + '/seat-holds/R5', { method: 'POST', body })).status, 201);
  assert.equal((await fetch(url + '/seat-holds/R6', { method: 'POST', body })).status, 409);
  const items = ['v1/restricted/interview.txt'];
  const claimed = await fetch(url + '/seat-holds/R5/claim', { method: 'POST', body: JSON.stringify({ researcher: 'R-18', items }) });
  assert.equal((await claimed.json()).id, 'receipt-R5');
  assert.deepEqual((await fetch(url + '/seat-holds/R5/claim').then(r => r.json())).items, items);
});

test('镜像核对交付字节，并明确返回撤出结果', async t => {
  const url = await base(t, mirror());
  const content = await data('objects/press-a/v1/content/issue.txt');
  const request = { object: 'urn:archive:press-a', version: 'v1', logical: 'read/issue.txt', sha512: hash(content), audience: 'public' };
  const endpoint = url + '/replicas/RE-1';
  assert.equal((await fetch(endpoint, { method: 'PUT', body: JSON.stringify(request) })).status, 201);
  assert.equal((await fetch(endpoint + '/content', { method: 'PUT', body: 'wrong' })).status, 422);
  assert.equal((await fetch(endpoint + '/content', { method: 'PUT', body: content }).then(r => r.json())).status, 'VERIFIED');
  await assert.rejects(fetch(endpoint + '/withdraw', { method: 'POST', headers: { 'X-Lab-Drop': '1' } }));
  assert.equal((await fetch(endpoint).then(r => r.json())).status, 'WITHDRAWN');
});
