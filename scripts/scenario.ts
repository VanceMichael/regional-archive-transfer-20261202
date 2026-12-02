// 端到端联调剧本：先 `npm run lab` 启动 9100 跨馆办理服务与 9101/9102/9103
// 三个对端，再运行 `node scripts/scenario.ts`（可用 SERVICE_PORT 覆盖）。
// 全部断言针对 HTTP 黑盒，打印每一步的办理结果；任一关键规则不满足则退出码 1。
const BASE = process.env.SERVICE_URL ?? `http://127.0.0.1:${process.env.SERVICE_PORT ?? 9100}`;
const RUN = Date.now().toString(36).slice(-6);
let failures = 0;
const check = (name: string, cond: boolean, detail?: unknown) => {
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : `  -> ${JSON.stringify(detail ?? null)}`}`);
  if (!cond) failures++;
};
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, {
    method, redirect: 'manual',
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, headers: res.headers, text, json };
}
const post = (p: string, b?: unknown, h?: Record<string, string>) => call('POST', p, b, h);
const get = (p: string, h?: Record<string, string>) => call('GET', p, undefined, h);

console.log(`== 跨馆办理联调剧本 (run ${RUN}) -> ${BASE} ==`);

// 0. 健康
const health = await get('/healthz');
check('服务与三个对端可达', health.json?.ok === true && Object.values(health.json.peers).every((p: any) => p.reachable));

// 1. 公共时间协商：旧链接在 2026-11-20 仍指向 press-a v2
const gate = await get('/press/old9', { 'Accept-Datetime': '2026-11-20T14:00:00Z' });
check('TimeGate 2026-11-20 /press/old9 -> press-a/v2 (302)', gate.status === 302 && /\/memento\/press-a\/v2$/.test(gate.headers.get('location') ?? ''), gate.status);
const mem = await get('/memento/press-a/v2');
check('Memento v2 内容与 Memento-Datetime 一致', mem.status === 200 && mem.headers.get('memento-datetime') === '2026-10-11T10:00:00Z' && mem.text.includes('补正刊标题'));
const gateNow = await get('/press/old9');
check('当前 /press/old9 归属 press-b/v1（新号不换旧引用历史）', /\/memento\/press-b\/v1$/.test(gateNow.headers.get('location') ?? ''));
const gap = await get('/press/old9', { 'Accept-Datetime': '2026-11-29T10:30:00Z' });
check('编号切换空档不跳书 (404)', gap.status === 404);
const tm = await get('/press/old9/time-map');
check('TimeMap 含 press-a v1/v2 与 press-b v1，且无受限摘要',
  ['/memento/press-a/v1', '/memento/press-a/v2', '/memento/press-b/v1'].every(s => tm.text.includes(s))
  && !tm.text.includes('restricted') && tm.headers.get('content-type')?.includes('link-format'));

// 2. OAI 与 ResourceSync
const oai = await get('/oai?verb=Identify');
check('OAI Identify 2.0 + persistent', oai.text.includes('2.0') && oai.text.includes('persistent'));
const rs = await get('/resource-sync/resource-list');
check('ResourceSync 资源清单给出可复制逻辑项与 sha512', rs.text.includes('/public/press-a/v1/read/issue.txt') && rs.text.includes('hash="sha512:'));

// 3. 交接：丢包复核 + 部分接收 + 保管移转
const HO = `HO-SC-${RUN}`;
const inv = await (await fetch('http://127.0.0.1:9101/source/press-a/inventory.json')).text();
const invDigest = await (async () => { const { createHash } = await import('node:crypto'); return createHash('sha512').update(inv).digest('hex'); })();
const parts = [{ version: 'v2', logical: 'detail/reissued-photo.txt' }, { version: 'v1', logical: 'read/issue.txt' }];
const ho = await post('/api/v1/handoffs', { ref: HO, object: 'urn:archive:press-a', inventoryDigest: invDigest, parts }, { 'X-Lab-Drop': '1' });
check('交接 PUT 丢包后自动复核且分段核验通过', ho.status === 200 && ho.json.dropSeen === true && Object.values(ho.json.verification).every((v: any) => v.ok), ho.json);
const ans = await post(`/api/v1/handoffs/${HO}/answer`, { accepted: [parts[0]] });
check('对端确认 v2 照片分段 -> 范围相符才转移保管 (RECONCILED)', ans.json?.status === 'RECONCILED' && ans.json.custody?.[0]?.receiptRef === HO, ans.json);
const stObj = await get('/api/v1/status?object=urn:archive:press-a');
check('按馆藏标识可查当前责任与已接版次', stObj.json.kind === 'object' && stObj.json.custody.some((c: any) => c.receiptRef === HO));

// 4. 研究案件：联合馆可用件兑付 + 老馆原件继续提供 + 独占 + 凭据
const RR = `RR-SC-${RUN}`;
const rr = await post('/api/v1/research-requests', {
  ref: RR, researcher: 'R-SC', at: '2026-11-20T15:00:00Z',
  items: [
    { object: 'urn:archive:press-a', version: 'v2', logical: 'detail/reissued-photo.txt', scope: 'reading-room' },
    { object: 'urn:archive:press-a', version: 'v1', logical: 'restricted/interview.txt', scope: 'research', project: 'RP-9' },
  ],
});
check('研究申请分路：union 照片 / delta 访谈，均就绪', rr.json?.items?.length === 2 && rr.json.items.some((i: any) => i.provider === 'union' && i.status === 'READY') && rr.json.items.some((i: any) => i.provider === 'delta' && i.status === 'READY'), rr.json);
const dup = await post('/api/v1/research-requests', {
  ref: `${RR}-DUP`, researcher: 'R-OTHER', at: '2026-11-20T15:00:00Z',
  items: [{ object: 'urn:archive:press-a', version: 'v2', logical: 'restricted/interview.txt', scope: 'research', project: 'RP-9' }],
});
check('同一物理原件不重复承诺给两人 (409)', dup.status === 409 && dup.json.error === 'PHYSICAL_ITEM_ALREADY_PROMISED', dup.json);
const claim = await post(`/api/v1/research-requests/${RR}/claim`, { researcher: 'R-SC', at: '2026-11-20T15:30:00Z' });
check('领取生成两份可核验凭据', claim.json?.credentials?.length === 2, claim.json);
const tokenCheck = await post('/api/v1/claims/verify', { token: claim.json.credentials[0].token });
check('凭据 HMAC 可验', tokenCheck.json?.valid === true);
const cite = await post('/api/v1/citations/check', { uri: '/press/old9', at: '2026-11-20T14:00:00Z', credentialId: claim.json.credentials.find((c: any) => c.room === 'NEW-R09').id });
check('旧引用核对确认查阅时刻版本与原使用依据', cite.json?.verified === true && cite.json.basis?.matchesSelectedVersion === true, cite.json);

// 5. 镜像：真实副本、配额、丢包回收
const MR1 = `MR-SC1-${RUN}`;
const mr1 = await post('/api/v1/mirror/replicas', { ref: MR1, object: 'urn:archive:press-a', version: 'v1', logical: 'read/issue.txt' });
check('镜像 MR1 预留并核对字节后 VERIFIED', mr1.json?.status === 'VERIFIED', mr1.json);
const MR2 = `MR-SC2-${RUN}`;
const mr2 = await post('/api/v1/mirror/replicas', { ref: MR2, object: 'urn:archive:press-b', version: 'v1', logical: 'read/issue.txt' });
check('镜像 MR2（另一刊）VERIFIED，两刊独立保持', mr2.json?.status === 'VERIFIED', mr2.json);
const wd = await post(`/api/v1/mirror/replicas/${MR1}/withdraw`, {}, { 'X-Lab-Drop': '1' });
check('镜像撤出经丢包复核取得外部回收确认', wd.json?.status === 'WITHDRAWN' && wd.json.recycleConfirmed === true && wd.json.recovered === true, wd.json);
const mr2Still = await get(`/api/v1/mirror/replicas`);
check('另一刊镜像已确认版次仍可查', mr2Still.json.replicas.some((r: any) => r.ref === MR2 && r.status === 'VERIFIED'));

// 6. 拆合确认与统一查询
const cf = await post('/api/v1/split/confirm', { evidence: 'AMEND-19', childId: 'press-a/local-1', by: 'union', at: '2027-02-04T10:00:00Z' });
check('拆合凭据经接手方核验确认并生效', cf.json?.status === 'EFFECTIVE' && cf.json.verified === true, cf.json);
const stRef = await get('/api/v1/status?reference=/press/old9');
check('按原引用查询当前归属与 TimeMap', stRef.json?.kind === 'reference' && stRef.json.current?.object === 'urn:archive:press-b', stRef.json);

console.log(`\n== 剧本完成：${failures === 0 ? '全部关键规则通过' : `${failures} 项失败`} ==`);
process.exit(failures === 0 ? 0 : 1);
