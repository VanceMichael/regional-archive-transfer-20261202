import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { test, type TestContext } from 'node:test';
import { archive, reading } from '../lab/archive.ts';
import { mirror } from '../lab/mirror.ts';
import { createCrossArchiveServer } from '../src/http.ts';
import { createPeers } from '../src/peers.ts';
import { pickClosestVersion } from '../src/core.ts';

const rooms = JSON.parse(readFileSync(new URL('../examples/reading-rooms.json', import.meta.url), 'utf-8'));
const inventoryDigest = createHash('sha512')
  .update(readFileSync(new URL('../examples/objects/press-a/inventory.json', import.meta.url)))
  .digest('hex');
const h512 = (s: string) => createHash('sha512').update(s).digest('hex');

interface Harness {
  baseUrl: string;
  aBase: string;
  rBase: string;
  mBase: string;
  service: Awaited<ReturnType<typeof createCrossArchiveServer>>['service'];
}

async function listen(server: Server, t: TestContext): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法取得动态端口');
  return `http://127.0.0.1:${addr.port}`;
}

async function harness(t: TestContext, clockNow?: string): Promise<Harness> {
  const aBase = await listen(archive(), t);
  const rBase = await listen(reading(rooms), t);
  const mBase = await listen(mirror(), t);
  const peers = createPeers({ archiveSourceBase: aBase, intakeBase: aBase, readingBase: rBase, mirrorBase: mBase });
  const started = await createCrossArchiveServer(
    clockNow ? { peers, now: () => new Date(clockNow) } : { peers }, 0,
  );
  t.after(() => started.server.close());
  return { baseUrl: started.baseUrl, aBase, rBase, mBase, service: started.service };
}

async function req(base: string, path: string, init: RequestInit = {}) {
  // 时间协商测试需要直接观察 302，不自动跟随。
  const res = await fetch(base + path, { redirect: 'manual', ...init });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}
const post = (base: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  req(base, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const put = (base: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  req(base, path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const get = (base: string, path: string, headers: Record<string, string> = {}) =>
  req(base, path, { headers });

const tokenOf = (xml: string): string | null => {
  const m = xml.match(/<resumptionToken[^>]*>([^<]+)<\/resumptionToken>/);
  return m ? m[1] : null;
};

// ---------------------------------------------------------------------------
test('TimeGate 按请求时刻把旧 URI 定位到当时同一刊物的正确版本', async t => {
  const h = await harness(t, '2026-12-02T20:00:00Z');

  const gateOld = await get(h.baseUrl, '/press/old9', { 'Accept-Datetime': '2026-11-20T14:00:00Z' });
  assert.equal(gateOld.status, 302);
  assert.match(gateOld.headers.get('location') ?? '', /\/memento\/press-a\/v2$/);
  assert.equal(gateOld.headers.get('vary'), 'Accept-Datetime');
  assert.match(gateOld.headers.get('link') ?? '', /rel="timegate"/);

  const mem = await get(h.baseUrl, '/memento/press-a/v2');
  assert.equal(mem.status, 200);
  assert.equal(mem.headers.get('memento-datetime'), '2026-10-11T10:00:00Z');
  assert.equal(mem.headers.get('x-sha512'), 'acc6450a3cb6afd26eb963237ad9e563434583d7cd2e3ee09231036d6916ded5f5289b1d324297fd08e2bd991b4308f3449718bd6cf99b3305a2f2524eaa0cc9');
  assert.match(mem.text, /补正刊标题和活动日期/);
  assert.match(mem.headers.get('link') ?? '', /<http:\/\/[^/]+\/press\/old9>; rel="original"/);

  const gateNew = await get(h.baseUrl, '/press/new9', { 'Accept-Datetime': '2026-11-29T10:30:00Z' });
  assert.match(gateNew.headers.get('location') ?? '', /\/memento\/press-a\/v3$/);
  const mem3 = await get(h.baseUrl, '/memento/press-a/v3');
  assert.match(mem3.text, /下一次校对/);
  assert.equal(mem3.headers.get('memento-datetime'), '2026-11-29T10:00:00Z');

  // 当前时刻（冻结时钟 2026-12-02）旧地址已归属 press-b 增刊。
  const gateNow = await get(h.baseUrl, '/press/old9');
  assert.match(gateNow.headers.get('location') ?? '', /\/memento\/press-b\/v1$/);
  const memB = await get(h.baseUrl, '/memento/press-b/v1');
  assert.match(memB.text, /云桥旧报道增刊/);

  // 编号切换的空档：旧 URI 无生效映射，不得跳到别的刊物当前页。
  const gap = await get(h.baseUrl, '/press/old9', { 'Accept-Datetime': '2026-11-29T10:30:00Z' });
  assert.equal(gap.status, 404);
  assert.equal(gap.json.error, 'NO_PUBLIC_CANDIDATE');
});

test('TimeMap 与 Memento 版本/权限一致且不泄漏受限摘要', async t => {
  const h = await harness(t, '2026-12-02T20:00:00Z');
  const tm = await get(h.baseUrl, '/press/old9/time-map');
  assert.equal(tm.status, 200);
  assert.match(tm.headers.get('content-type') ?? '', /application\/link-format/);
  for (const expected of ['/memento/press-a/v1', '/memento/press-a/v2', '/memento/press-b/v1']) {
    assert.ok(tm.text.includes(expected), `TimeMap 应含 ${expected}`);
  }
  assert.ok(!tm.text.includes('/memento/press-a/v3'), 'old9 的 TimeMap 不应把 v3（属 new9 生效期）列为旧地址快照');
  assert.ok(tm.text.includes('datetime="2026-10-11T10:00:00Z"'));
  for (const leak of ['restricted', 'interview', 'draft', '89ba51d61055dd76']) {
    assert.ok(!tm.text.toLowerCase().includes(leak.toLowerCase()), `TimeMap 不得泄漏受限项: ${leak}`);
  }
  const tmNew = await get(h.baseUrl, '/press/new9/time-map');
  assert.ok(tmNew.text.includes('/memento/press-a/v3'));
  assert.ok(!tmNew.text.includes('/memento/press-a/v2'));

  // PUB-2 照片在 2026-12-01T10:00 到期：历史时点可取，当前被过滤。
  const photoPast = await get(h.baseUrl, '/public/press-a/v1/detail/article-photo.txt?at=2026-11-20T00:00:00Z');
  assert.equal(photoPast.status, 200);
  assert.equal(photoPast.headers.get('x-sha512'), 'd60b358ddf2068dd6c55e30286e322b01e72f5aca3a76375f08938028ca99b0867de0a90c1beade00ceeb8488cf82b5b74f9f5437a8ca81962a88714db503c86');
  const photoNow = await get(h.baseUrl, '/public/press-a/v1/detail/article-photo.txt');
  assert.equal(photoNow.status, 403);
  assert.equal(photoNow.json.error, 'PUBLIC_ACCESS_DENIED');
});

test('版本选择等距时取较早版本', () => {
  const picked = pickClosestVersion([
    { version: 'v1', created: '2026-09-15T10:00:00Z' },
    { version: 'v2', created: '2026-10-11T10:00:00Z' },
  ], new Date('2026-10-23T10:00:00Z')); // 距 v1 38 天、距 v2 12 天 -> v2
  assert.equal(picked, 'v2');
  const tie = pickClosestVersion([
    { version: 'v1', created: '2026-09-15T10:00:00Z' },
    { version: 'v2', created: '2026-11-29T10:00:00Z' },
  ], new Date('2026-10-22T10:00:00Z')); // 两边均 37 天 -> 较早 v1
  assert.equal(tie, 'v1');
});

test('OAI-PMH 基础动词与 oai_dc 记录', async t => {
  const h = await harness(t);
  const id = await get(h.baseUrl, '/oai?verb=Identify');
  assert.match(id.text, /<protocolVersion>2\.0<\/protocolVersion>/);
  assert.match(id.text, /<deletedRecord>persistent<\/deletedRecord>/);
  const fmt = await get(h.baseUrl, '/oai?verb=ListMetadataFormats');
  assert.ok(fmt.text.includes('<metadataPrefix>oai_dc</metadataPrefix>'));
  const sets = await get(h.baseUrl, '/oai?verb=ListSets');
  assert.ok(sets.text.includes('<setSpec>district-east</setSpec>'));
  assert.ok(!sets.text.includes('district-west'));
  const badSet = await get(h.baseUrl, '/oai?verb=ListRecords&metadataPrefix=oai_dc&set=district-west');
  assert.ok(badSet.text.includes('<error code="badSet">'));
  const rec = await get(h.baseUrl, '/oai?verb=GetRecord&identifier=oai:paper.local:press-a&metadataPrefix=oai_dc');
  assert.equal(rec.status, 200);
  assert.ok(rec.text.includes('<dc:title>云桥日报第九期</dc:title>'));
  assert.ok(rec.text.includes('公开版勘误'));
  const badFmt = await get(h.baseUrl, '/oai?verb=ListRecords&metadataPrefix=marc21');
  assert.ok(badFmt.text.includes('cannotDisseminateFormat'));
});

// ---------------------------------------------------------------------------
test('交接：丢包后复核生效范围、逐包核验、范围相符才转移保管', async t => {
  const h = await harness(t);
  const parts = [
    { version: 'v2', logical: 'detail/reissued-photo.txt' },
    { version: 'v1', logical: 'read/issue.txt' },
  ];
  // 模拟“已记录但回包丢失”：服务应自行 GET 复核并继续。
  const created = await post(h.baseUrl, '/api/v1/handoffs', {
    ref: 'HO-1', object: 'urn:archive:press-a', inventoryDigest, parts,
  }, { 'X-Lab-Drop': '1' });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.dropSeen, true);
  assert.deepEqual(created.json.peerAccepted, []);
  assert.ok(Object.values(created.json.verification).every((v: any) => v.ok));

  // 对端确实已记录（丢包没有造成重复键或丢失）。
  const peerGot = await get(h.aBase, '/handoffs/HO-1');
  assert.equal(peerGot.status, 200);
  assert.deepEqual(peerGot.json.accepted, []);

  // 馆员只确认其中一个分段；服务复核后仅该段转移保管。
  const answered = await post(h.baseUrl, '/api/v1/handoffs/HO-1/answer', { accepted: [parts[0]] });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.json.status, 'RECONCILED');
  assert.equal(answered.json.custody.length, 1);
  assert.equal(answered.json.custody[0].version, 'v2');
  assert.equal(answered.json.custody[0].logical, 'detail/reissued-photo.txt');
  assert.equal(answered.json.custody[0].owner, 'union');
  assert.equal(answered.json.custody[0].receiptRef, 'HO-1');

  const peerAfter = await get(h.aBase, '/handoffs/HO-1');
  assert.deepEqual(peerAfter.json.accepted, [parts[0]]);

  // 宣布该版次接手可用；无接收证明的版次不能宣布。
  const ann = await post(h.baseUrl, '/api/v1/handoffs/HO-1/announce', { object: 'urn:archive:press-a', version: 'v2' });
  assert.equal(ann.status, 200);
  assert.equal(ann.json.parts[0].logical, 'detail/reissued-photo.txt');
  const annBad = await post(h.baseUrl, '/api/v1/handoffs/HO-1/announce', { object: 'urn:archive:press-a', version: 'v3' });
  assert.equal(annBad.status, 409);
  assert.equal(annBad.json.error, 'NO_MATCHING_RECEIPT');

  // 同号异载荷 -> 409。
  const conflict = await post(h.baseUrl, '/api/v1/handoffs', {
    ref: 'HO-1', object: 'urn:archive:press-a', inventoryDigest, parts: [parts[1]],
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error, 'HANDOFF_KEY_CONFLICT');

  // 统一查询：按交接号与馆藏标识都能看到责任与已接版次。
  const byHandoff = await get(h.baseUrl, '/api/v1/status?handoff=HO-1');
  assert.equal(byHandoff.json.kind, 'handoff');
  assert.equal(byHandoff.json.handoff.status, 'RECONCILED');
  const byObject = await get(h.baseUrl, '/api/v1/status?object=urn:archive:press-a');
  assert.equal(byObject.json.kind, 'object');
  assert.ok(byObject.json.custody.some((c: any) => c.receiptRef === 'HO-1' && c.announced));
});

test('清单旁证不一致或缺实体时定位缺项并发起补件/重验', async t => {
  const h = await harness(t);
  // 错误的 inventoryDigest（清单旁证不一致）。
  const bad = await post(h.baseUrl, '/api/v1/handoffs', {
    ref: 'HO-2', object: 'urn:archive:press-a', inventoryDigest: '0'.repeat(128),
    parts: [{ version: 'v1', logical: 'read/issue.txt' }],
  });
  assert.equal(bad.status, 200);
  assert.equal(bad.json.inventoryEvidence.ok, false);
  const sups = await get(h.baseUrl, '/api/v1/supplements?handoffRef=HO-2');
  assert.ok(sups.json.supplements.some((s: any) => s.kind === 'INVENTORY_EVIDENCE' && s.status === 'OPEN'));

  const answered = await post(h.baseUrl, '/api/v1/handoffs/HO-2/answer', {
    accepted: [{ version: 'v1', logical: 'read/issue.txt' }],
  });
  assert.equal(answered.json.status, 'BLOCKED');
  assert.equal(answered.json.finalized.length, 0);
  assert.equal(answered.json.custody.length, 0);

  // 不存在的逻辑项：逐包核验说明哪项不能接手。
  const missing = await post(h.baseUrl, '/api/v1/handoffs', {
    ref: 'HO-3', object: 'urn:archive:press-a', inventoryDigest,
    parts: [{ version: 'v2', logical: 'does/not-exist.txt' }],
  });
  assert.equal(missing.json.verification['v2/does/not-exist.txt'].ok, false);
  const sups3 = await get(h.baseUrl, '/api/v1/supplements?handoffRef=HO-3');
  assert.ok(sups3.json.supplements.some((s: any) => s.kind === 'MISSING_CONTENT' && s.logical === 'does/not-exist.txt'));

  // 补件履行 -> 生成可继续查询的重验单并完成。
  const supId = sups.json.supplements.find((s: any) => s.kind === 'INVENTORY_EVIDENCE').id;
  const fulfilled = await post(h.baseUrl, `/api/v1/supplements/${supId}/fulfill`, { by: 'delta', note: '补交对象级 inventory 旁证' });
  assert.equal(fulfilled.status, 200);
  assert.equal(fulfilled.json.supplement.status, 'FULFILLED');
  const rwId = fulfilled.json.rework.id;
  const rwList = await get(h.baseUrl, '/api/v1/rework?handoff=HO-2');
  assert.ok(rwList.json.rework.some((r: any) => r.id === rwId && r.initiator === 'union'));
  const done = await post(h.baseUrl, `/api/v1/rework/${rwId}/complete`, { by: 'union', note: '旁证复核通过' });
  assert.equal(done.json.status, 'DONE');
});

// ---------------------------------------------------------------------------
test('研究案件：跨馆分路、物理原件独占、可消费凭据与旧引用依据核对', async t => {
  const h = await harness(t);
  // 先让联合馆真正持有 v2 重新签发照片（范围相符的接收证明）。
  await post(h.baseUrl, '/api/v1/handoffs', {
    ref: 'HO-C', object: 'urn:archive:press-a', inventoryDigest,
    parts: [{ version: 'v2', logical: 'detail/reissued-photo.txt' }],
  });
  await post(h.baseUrl, '/api/v1/handoffs/HO-C/answer', {
    accepted: [{ version: 'v2', logical: 'detail/reissued-photo.txt' }],
  });

  // 同一申请含两类范围：馆内照片由联合馆兑付；研究访谈仍由老馆提供。
  const created = await post(h.baseUrl, '/api/v1/research-requests', {
    ref: 'RR-1', researcher: 'R-18', at: '2026-11-20T15:00:00Z',
    items: [
      { object: 'urn:archive:press-a', version: 'v2', logical: 'detail/reissued-photo.txt', scope: 'reading-room' },
      { object: 'urn:archive:press-a', version: 'v1', logical: 'restricted/interview.txt', scope: 'research', project: 'RP-9' },
    ],
  });
  assert.equal(created.status, 200, created.text);
  const c1 = created.json;
  const photoItem = c1.items.find((i: any) => i.logical === 'detail/reissued-photo.txt');
  const interviewItem = c1.items.find((i: any) => i.logical === 'restricted/interview.txt');
  assert.equal(photoItem.status, 'READY');
  assert.equal(photoItem.provider, 'union');
  assert.equal(photoItem.grantId, 'RES-14');
  assert.match(photoItem.seatRef, /^SEAT-RR-1-/);
  assert.equal(interviewItem.status, 'READY');
  assert.equal(interviewItem.provider, 'delta');
  assert.equal(interviewItem.grantId, 'RES-12');
  assert.ok(c1.seats.some((s: any) => s.room === 'NEW-R09' && s.slot === 'SR-43'));
  assert.ok(c1.seats.some((s: any) => s.room === 'OLD-R18' && s.slot === 'SR-41'));

  // 同一物理摘要（v1/v2 interview 共享 draft 实体）不能再承诺给第二人。
  const dup = await post(h.baseUrl, '/api/v1/research-requests', {
    ref: 'RR-2', researcher: 'R-19', at: '2026-11-20T15:00:00Z',
    items: [{ object: 'urn:archive:press-a', version: 'v2', logical: 'restricted/interview.txt', scope: 'research', project: 'RP-9' }],
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error, 'PHYSICAL_ITEM_ALREADY_PROMISED');

  // 实际领取：每席位生成可核验凭据。
  const claimed = await post(h.baseUrl, '/api/v1/research-requests/RR-1/claim', { researcher: 'R-18', at: '2026-11-20T15:30:00Z' });
  assert.equal(claimed.status, 200, claimed.text);
  assert.equal(claimed.json.credentials.length, 2);
  const unionCred = claimed.json.credentials.find((c: any) => c.room === 'NEW-R09');
  const oldCred = claimed.json.credentials.find((c: any) => c.room === 'OLD-R18');
  assert.equal(unionCred.items[0].provider, 'union');
  assert.equal(unionCred.items[0].grantId, 'RES-14');
  assert.equal(oldCred.items[0].provider, 'delta');
  assert.equal(oldCred.items[0].grantId, 'RES-12');

  // 令牌可验；凭据可查、可消费留痕。
  const verified = await post(h.baseUrl, '/api/v1/claims/verify', { token: unionCred.token });
  assert.equal(verified.json.valid, true);
  assert.equal(verified.json.credential.id, unionCred.id);
  const consumed = await post(h.baseUrl, `/api/v1/claims/${unionCred.id}/consume`, { note: '签到核验' });
  assert.equal(consumed.json.consumed.length, 1);
  const badToken = await post(h.baseUrl, '/api/v1/claims/verify', { token: unionCred.token.split('.')[0] + '.deadbeef' });
  assert.equal(badToken.json.valid, false);

  // 重复领取幂等返回同一凭据。
  const replay = await post(h.baseUrl, '/api/v1/research-requests/RR-1/claim', { researcher: 'R-18' });
  assert.deepEqual(replay.json.credentials.map((c: any) => c.id).sort(), [unionCred.id, oldCred.id].sort());

  // 对端席位确有真实领取记录（receipt-<seatRef>）。
  const peerClaim = await get(h.rBase, `/seat-holds/${oldCred.holdRef}/claim`);
  assert.equal(peerClaim.json.id, `receipt-${oldCred.holdRef}`);
  assert.deepEqual(peerClaim.json.items, ['v1/restricted/interview.txt']);

  // 旧引用核对：查阅日期 + 原使用依据（凭据覆盖同一 v2 版本）。
  const cite = await post(h.baseUrl, '/api/v1/citations/check', {
    uri: '/press/old9', at: '2026-11-20T14:00:00Z', credentialId: unionCred.id,
  });
  assert.equal(cite.status, 200);
  assert.equal(cite.json.selectedVersion, 'v2');
  assert.equal(cite.json.verified, true);
  assert.equal(cite.json.basis.matchesSelectedVersion, true);
  assert.ok(cite.json.basis.grants.includes('RES-14'));
  assert.equal(cite.json.basis.researcher, 'R-18');

  // 读者登记参考书目后可查。
  const reg = await post(h.baseUrl, '/api/v1/citations', { uri: '/press/old9', accessedAt: '2026-11-20T14:00:00Z', researcher: 'R-18' });
  assert.equal(reg.status, 200);
  assert.match(reg.json.id, /^CIT-/);
});

test('retainIssued=false：已发旧领取证据可查，未领部分到期后停止', async t => {
  const h = await harness(t, '2026-12-02T20:00:00Z');
  // 同一研究请求含 v1/v2 两个版本的同一受限逻辑项（共享物理原件，一个席位）。
  const created = await post(h.baseUrl, '/api/v1/research-requests', {
    ref: 'RR-4', researcher: 'R-18', at: '2026-11-29T09:00:00Z',
    items: [
      { object: 'urn:archive:press-a', version: 'v1', logical: 'restricted/interview.txt', scope: 'research', project: 'RP-9' },
      { object: 'urn:archive:press-a', version: 'v2', logical: 'restricted/interview.txt', scope: 'research', project: 'RP-9' },
    ],
  });
  assert.equal(created.status, 200, created.text);
  const seatRef = created.json.seats[0].ref;

  // 先合法领取 v1（条款 11-29T10:00 到期前）。
  const claimed = await post(h.baseUrl, '/api/v1/research-requests/RR-4/claim', {
    researcher: 'R-18', items: ['v1/restricted/interview.txt'], at: '2026-11-29T09:05:00Z',
  });
  assert.equal(claimed.status, 200, claimed.text);
  const cred = claimed.json.credentials[0];
  assert.equal(cred.basis.grantId, 'RES-12');
  assert.equal(cred.basis.retainIssued, false);

  // 后续按最新适用限制办理未领取的 v2。
  const cont = await post(h.baseUrl, '/api/v1/research-requests/RR-4/continue', { at: '2026-12-02T12:00:00Z' });
  const v2 = cont.json.items.find((i: any) => i.key === 'v2/restricted/interview.txt');
  assert.equal(v2.status, 'BLOCKED');
  assert.match(v2.reason, /retainIssued=false/);
  const v1 = cont.json.items.find((i: any) => i.key === 'v1/restricted/interview.txt');
  assert.equal(v1.status, 'CLAIMED');

  // 已完成的合法领取证据仍可核验，且能核对 2026-09-20 时的旧引用（当时选中 v1）。
  const got = await get(h.baseUrl, `/api/v1/claims/${cred.id}`);
  assert.equal(got.status, 200);
  const verify = await post(h.baseUrl, '/api/v1/claims/verify', { token: cred.token });
  assert.equal(verify.json.valid, true);
  const cite = await post(h.baseUrl, '/api/v1/citations/check', {
    uri: '/press/old9', at: '2026-09-20T10:00:00Z', credentialId: cred.id,
  });
  assert.equal(cite.json.selectedVersion, 'v1');
  assert.equal(cite.json.basis.matchesSelectedVersion, true);
  assert.equal(cite.json.basis.issuedAt, '2026-11-29T09:05:00.000Z');
  void seatRef;
});

// ---------------------------------------------------------------------------
test('OAI 采收轮：分页身份次序冻结、轮中收紧不泄漏余页摘要、失效可重采', async t => {
  const h = await harness(t, '2026-12-02T20:00:00Z');
  await post(h.baseUrl, '/api/v1/oai/records', {
    identifier: 'oai:test:beta', objectUrn: 'urn:archive:test-beta', set: 'district-east',
    title: '测试补刊', description: 'BETA-SUMMARY-MARKER 受限摘要',
    created: '2026-11-30T00:00:00Z', modified: '2026-11-30T00:00:00Z',
  });

  // pageSize=1：次序按 datestamp：press-a(11-29) -> beta(11-30) -> press-b(12-01)。
  const p1 = await get(h.baseUrl, '/oai?verb=ListRecords&metadataPrefix=oai_dc&from=2026-09-01T00:00:00Z&until=2026-12-31T00:00:00Z&pageSize=1');
  assert.equal(p1.status, 200);
  assert.ok(p1.text.includes('oai:paper.local:press-a'));
  const token1 = tokenOf(p1.text);
  assert.ok(token1);

  // 轮次进行中权限收紧：beta 摘要被撤。
  const dec = await post(h.baseUrl, '/api/v1/access/decisions', {
    object: 'urn:archive:test-beta', scope: 'public', action: 'withdraw', at: '2026-12-02T12:00:00Z',
  });
  assert.equal(dec.status, 200);

  // 续页只带 resumptionToken（不附初始参数）。
  const p2 = await get(h.baseUrl, `/oai?verb=ListRecords&resumptionToken=${encodeURIComponent(token1!)}`);
  assert.ok(p2.text.includes('oai:test:beta'));
  assert.ok(p2.text.includes('测试补刊')); // 书目身份/标题仍在
  assert.ok(!p2.text.includes('BETA-SUMMARY-MARKER'), '未发送的余页不得带刚受限的摘要');
  const token2 = tokenOf(p2.text);
  assert.ok(token2);
  const p3 = await get(h.baseUrl, `/oai?verb=ListRecords&resumptionToken=${encodeURIComponent(token2!)}`);
  assert.ok(p3.text.includes('oai:paper.local:press-b'));
  assert.equal(tokenOf(p3.text), null); // 末页

  // 变动使一轮无法继续 -> 规范 badResumptionToken，采收方可重新采收。
  const r = await get(h.baseUrl, '/oai?verb=ListIdentifiers&metadataPrefix=oai_dc&pageSize=1');
  const rt = tokenOf(r.text);
  assert.ok(rt);
  await post(h.baseUrl, `/api/v1/oai/rounds/${rt}/invalidate`, { reason: '编目边界变更' });
  const dead = await get(h.baseUrl, `/oai?verb=ListIdentifiers&resumptionToken=${encodeURIComponent(rt!)}`);
  assert.ok(dead.text.includes('<error code="badResumptionToken">'));
  const restart = await get(h.baseUrl, '/oai?verb=ListRecords&metadataPrefix=oai_dc&from=2026-09-01T00:00:00Z&pageSize=20');
  assert.equal(restart.status, 200);
  assert.ok(restart.text.includes('oai:test:beta'));
});

test('OAI 下一轮增量可见更正与 persistent 删除', async t => {
  const h = await harness(t);
  // 更正 press-a（新 datestamp + 新摘要）。
  await post(h.baseUrl, '/api/v1/oai/records', {
    identifier: 'oai:paper.local:press-a', objectUrn: 'urn:archive:press-a', set: 'district-east',
    title: '云桥日报第九期', description: '公开版勘误（第二次更正）', modified: '2026-12-02T12:00:00Z',
  });
  // 撤下 press-b 公开书目。
  const wd = await post(h.baseUrl, '/api/v1/oai/records/oai:paper.local:press-b/withdraw', { at: '2026-12-02T12:30:00Z' });
  assert.equal(wd.status, 200);

  const inc = await get(h.baseUrl, '/oai?verb=ListRecords&metadataPrefix=oai_dc&from=2026-12-01T08:00:00Z&until=2026-12-02T23:59:59Z');
  assert.equal(inc.status, 200);
  assert.ok(inc.text.includes('公开版勘误（第二次更正）'));
  // 删除记录以 persistent deleted header 出现且不带元数据摘要。
  const deletedBlock = inc.text.split('<record>').find(b => b.includes('oai:paper.local:press-b')) ?? '';
  assert.match(deletedBlock, /<header[^>]*status="deleted">/);
  assert.ok(!deletedBlock.includes('<metadata>'));
  const getDel = await get(h.baseUrl, '/oai?verb=GetRecord&identifier=oai:paper.local:press-b&metadataPrefix=oai_dc');
  assert.match(getDel.text, /status="deleted"/);
});

// ---------------------------------------------------------------------------
test('镜像：摘要核对取字节、配额去重、丢包回收确认、降级停新领与清单撤项', async t => {
  const h = await harness(t);
  const req1 = { ref: 'MR-1', object: 'urn:archive:press-a', version: 'v1', logical: 'read/issue.txt' };
  const r1 = await post(h.baseUrl, '/api/v1/mirror/replicas', req1);
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.json.status, 'VERIFIED');
  const peer1 = await get(h.mBase, '/replicas/MR-1');
  assert.equal(peer1.json.status, 'VERIFIED');
  assert.equal(peer1.json.request.sha512, '23f74c1ec1b097797b20a4c26670f3ff7b0d8223208da87af2c3483300a233db6e5a739cbb7baecd1ca73c0cedc320c0438e8d3105658bc94dfd2f89b2733378');

  const r2 = await post(h.baseUrl, '/api/v1/mirror/replicas', { ref: 'MR-2', object: 'urn:archive:press-b', version: 'v1', logical: 'read/issue.txt' });
  assert.equal(r2.json.status, 'VERIFIED');

  // ResourceSync 清单含实际可复制位置与 hash。
  const rl = await get(h.baseUrl, '/resource-sync/resource-list');
  assert.match(rl.headers.get('content-type') ?? '', /application\/xml/);
  assert.equal(rl.headers.get('cache-control'), 'no-store');
  assert.ok(rl.text.includes('/public/press-a/v1/read/issue.txt'));
  assert.ok(rl.text.includes('hash="sha512:23f74c1e'));
  const cl = await get(h.baseUrl, '/resource-sync/change-list');
  assert.ok(cl.text.includes('change="created"'));

  // 配额 2 满：第三个不同副本被拒。
  const quota = await post(h.baseUrl, '/api/v1/mirror/replicas', { ref: 'MR-3', object: 'urn:archive:press-a', version: 'v2', logical: 'read/issue.txt' });
  assert.equal(quota.status, 409);
  assert.equal(quota.json.error, 'MIRROR_QUOTA_OR_KEY');
  const mr3Peer = await get(h.mBase, '/replicas/MR-3');
  assert.equal(mr3Peer.status, 404); // 没有预留，不占额

  // 同一内容重复申请去重：不产生第二份待查/完整副本。
  const dup = await post(h.baseUrl, '/api/v1/mirror/replicas', { ref: 'MR-9', object: 'urn:archive:press-a', version: 'v1', logical: 'read/issue.txt' });
  assert.equal(dup.json.deduplicated, true);
  assert.equal(dup.json.ref, 'MR-1');
  const mr9 = await get(h.mBase, '/replicas/MR-9');
  assert.equal(mr9.status, 404);

  // 撤出 MR-1：模拟回包丢失，服务复核到对端已 WITHDRAWN 才确认回收。
  const wd = await post(h.baseUrl, '/api/v1/mirror/replicas/MR-1/withdraw', {}, { 'X-Lab-Drop': '1' });
  assert.equal(wd.status, 200, wd.text);
  assert.equal(wd.json.status, 'WITHDRAWN');
  assert.equal(wd.json.recycleConfirmed, true);
  assert.equal(wd.json.recovered, true);
  assert.equal((await get(h.mBase, '/replicas/MR-1')).json.status, 'WITHDRAWN');

  // 撤回不占配额：MR-3 现在可以完成。
  const r3 = await post(h.baseUrl, '/api/v1/mirror/replicas', { ref: 'MR-3', object: 'urn:archive:press-a', version: 'v2', logical: 'read/issue.txt' });
  assert.equal(r3.json.status, 'VERIFIED');

  // 另一刊已独立取到的版本保持可查。
  const list = await get(h.baseUrl, '/api/v1/mirror/replicas?reconcile=1');
  const mr2 = list.json.replicas.find((x: any) => x.ref === 'MR-2');
  assert.equal(mr2.status, 'VERIFIED');

  // 公开范围下调后不能新领该范围；已保存版次仍可查。
  await post(h.baseUrl, '/api/v1/access/decisions', { object: 'urn:archive:press-b', scope: 'public', action: 'downgrade', toScope: 'reading-room' });
  const blocked = await post(h.baseUrl, '/api/v1/mirror/replicas', { ref: 'MR-8', object: 'urn:archive:press-b', version: 'v1', logical: 'read/issue.txt' });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error, 'SCOPE_NOT_PUBLIC');
  assert.equal((await get(h.mBase, '/replicas/MR-8')).status, 404);
  assert.equal((await get(h.mBase, '/replicas/MR-2')).json.status, 'VERIFIED');

  // 清单按当前权限重新生成（旧清单不能绕开）：press-b 移出资源清单，变更清单带无摘要撤出项。
  const rl2 = await get(h.baseUrl, '/resource-sync/resource-list');
  assert.ok(!rl2.text.includes('/public/press-b/v1/read/issue.txt'));
  const cl2 = await get(h.baseUrl, '/resource-sync/change-list');
  const bBlocks = cl2.text.split('<url>').filter(b => b.includes('/public/press-b/v1/read/issue.txt'));
  assert.ok(bBlocks.length >= 2, '变更清单应同时保留种子 created 与撤出 deleted 记录');
  const delBlock = bBlocks.find(b => b.includes('change="deleted"')) ?? '';
  assert.match(delBlock, /change="deleted"/);
  assert.ok(!delBlock.includes('sha512:'), '撤出项不得保留旧摘要');

  // 联合馆实际取得外部回收确认后撤出 press-b 镜像（编排式撤出）。
  const pubWd = await post(h.baseUrl, '/api/v1/publication/withdraw', { object: 'urn:archive:press-b', mirrorRef: 'MR-2', reason: '公开范围下调' });
  assert.equal(pubWd.status, 200);
  assert.equal(pubWd.json.mirror.status, 'WITHDRAWN');
  assert.equal(pubWd.json.mirror.recycleConfirmed, true);

  // 丢包式预留复核后仍能交付完整字节。
  const r4 = await post(h.baseUrl, '/api/v1/mirror/replicas', { ref: 'MR-4', object: 'urn:archive:press-a', version: 'v3', logical: 'read/issue.txt' }, { 'X-Lab-Drop': '1' });
  assert.equal(r4.status, 200, r4.text);
  assert.equal(r4.json.status, 'VERIFIED');
  assert.equal(r4.json.recovered, true);
});

// ---------------------------------------------------------------------------
test('拆合：确认前不可用、确认后按子单位续办且物理件不得重复预定、同版替代不改归属', async t => {
  const h = await harness(t, '2027-02-04T10:00:00Z');
  const units = await get(h.baseUrl, '/api/v1/split-units');
  assert.equal(units.json.splits.length, 2);
  assert.ok(units.json.splits.some((s: any) => s.childId === 'press-a/local-1' && s.status === 'REGISTERED'));

  // 确认前发起子单位请求：条目 PENDING，不占席位。
  const before = await post(h.baseUrl, '/api/v1/research-requests', {
    ref: 'RR-S0', researcher: 'R-30', at: '2027-02-04T10:00:00Z',
    items: [{ unitId: 'press-a/local-1', version: 'v2', logical: 'read/issue.txt', scope: 'public' }],
  });
  assert.equal(before.status, 200);
  assert.equal(before.json.items[0].status, 'PENDING');
  assert.equal(before.json.seats.length, 0);

  // 接手方确认真实对象与完整版本后生效。
  const conf1 = await post(h.baseUrl, '/api/v1/split/confirm', { evidence: 'AMEND-19', childId: 'press-a/local-1', by: 'union', at: '2027-02-04T10:05:00Z' });
  assert.equal(conf1.status, 200, conf1.text);
  assert.equal(conf1.json.status, 'EFFECTIVE');
  assert.equal(conf1.json.verified, true);
  const conf2 = await post(h.baseUrl, '/api/v1/split/confirm', { evidence: 'AMEND-19', childId: 'press-a/local-2', by: 'delta', at: '2027-02-04T10:05:00Z' });
  assert.equal(conf2.json.status, 'EFFECTIVE');

  // 继续办理：PENDING 转为 READY 并补建联合馆席位。
  const cont = await post(h.baseUrl, '/api/v1/research-requests/RR-S0/continue', { at: '2027-02-04T10:10:00Z' });
  assert.equal(cont.json.items[0].status, 'READY');
  assert.equal(cont.json.items[0].provider, 'union');
  assert.equal(cont.json.seats.length, 1);
  const claimed = await post(h.baseUrl, '/api/v1/research-requests/RR-S0/claim', { researcher: 'R-30', at: '2027-02-04T10:20:00Z' });
  assert.equal(claimed.status, 200, claimed.text);
  assert.equal(claimed.json.credentials[0].items[0].object, 'urn:archive:press-a');
  assert.equal(claimed.json.credentials[0].items[0].provider, 'union');

  // 拆出的同一物理内容不能借老标识重复预定。
  const dup = await post(h.baseUrl, '/api/v1/research-requests', {
    ref: 'RR-S2', researcher: 'R-31', at: '2027-02-04T10:20:00Z',
    items: [{ object: 'urn:archive:press-a', version: 'v2', logical: 'read/issue.txt', scope: 'public' }],
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error, 'PHYSICAL_ITEM_ALREADY_PROMISED');

  // 另一馆交出确定为同一版本的新扫描：可登记并选作合法替代交付缺项。
  const scanContent = '云桥日报第九期，同版新扫描补底。';
  const scan = await post(h.baseUrl, '/api/v1/scans', {
    object: 'urn:archive:press-a', version: 'v1', logical: 'read/issue.txt', content: scanContent, note: 'AMEND-20 同版重扫',
  });
  assert.equal(scan.status, 200);
  const newDigest = h512(scanContent);
  assert.equal(scan.json.sha512, newDigest);

  const rr3 = await post(h.baseUrl, '/api/v1/research-requests', {
    ref: 'RR-S3', researcher: 'R-32', at: '2027-02-04T10:30:00Z',
    items: [{ object: 'urn:archive:press-a', version: 'v1', logical: 'read/issue.txt', scope: 'public' }],
  });
  assert.equal(rr3.status, 200, rr3.text);
  const sub = await post(h.baseUrl, '/api/v1/substitutions', {
    caseId: 'RR-S3', itemKey: 'v1/read/issue.txt', chosenBy: 'catalog-admin',
    requested: { object: 'urn:archive:press-a', version: 'v1', logical: 'read/issue.txt' },
    alternative: { scanId: scan.json.id, evidence: 'AMEND-20：另一馆确认同一 v1 版本的新扫描' },
  });
  assert.equal(sub.status, 200);
  assert.equal(sub.json.alternative.sameVersion, true);
  const claimed3 = await post(h.baseUrl, '/api/v1/research-requests/RR-S3/claim', { researcher: 'R-32', at: '2027-02-04T10:40:00Z' });
  assert.equal(claimed3.json.credentials[0].items[0].sha512, newDigest);
  assert.ok(claimed3.json.credentials[0].items[0].substitutionId);

  // 不能跨版本拼替代。
  const cross = await post(h.baseUrl, '/api/v1/substitutions', {
    chosenBy: 'admin',
    requested: { object: 'urn:archive:press-a', version: 'v1', logical: 'read/issue.txt' },
    alternative: { version: 'v2', sha512: 'a'.repeat(128), evidence: '错误的跨版拼合' },
  });
  assert.equal(cross.status, 409);
  assert.equal(cross.json.error, 'NOT_SAME_VERSION');

  // 替代不改变旧引用归属：2026-09-20 的 /press/old9 仍选 press-a v1。
  const cite = await post(h.baseUrl, '/api/v1/citations/check', { uri: '/press/old9', at: '2026-09-20T10:00:00Z' });
  assert.equal(cite.json.resolution.object, 'urn:archive:press-a');
  assert.equal(cite.json.selectedVersion, 'v1');
  const obj = await get(h.baseUrl, '/api/v1/status?object=urn:archive:press-a');
  assert.equal(obj.json.references.length, 2);
  assert.deepEqual(obj.json.references.map((r: any) => r.uri).sort(), ['/press/new9', '/press/old9']);
  assert.ok(obj.json.crosswalk.some((c: any) => c.childId === 'press-a/local-1'));
});

test('服务清单与事件流可查询', async t => {
  const h = await harness(t);
  const m = await get(h.baseUrl, '/');
  assert.equal(m.status, 200);
  assert.ok(m.json.protocols.oaiPmh.includes('/oai'));
  const ev = await get(h.baseUrl, '/api/v1/events');
  assert.ok(Array.isArray(ev.json.events));
  assert.ok(ev.json.events.some((e: any) => e.type === 'service-started'));
  const rooms = await get(h.baseUrl, '/api/v1/rooms');
  assert.equal(rooms.json.rooms.length, 3);
});
