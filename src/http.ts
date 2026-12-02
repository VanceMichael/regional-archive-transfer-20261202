// 跨馆办理服务 HTTP 入口：RFC 7089、OAI-PMH、ResourceSync 公开面，
// 以及馆员/办理操作的 /api/v1 JSON 接口。
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { HttpError } from './core.ts';
import { CrossArchiveService, type ServiceOptions } from './service.ts';

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += b.length;
    if (size > 4 * 1024 * 1024) throw new HttpError(413, 'BODY_TOO_LARGE', '请求体超过 4MiB');
    chunks.push(b);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf-8');
  try { return JSON.parse(text); } catch { throw new HttpError(400, 'BAD_JSON', '请求体不是合法 JSON'); }
}

function sendJson(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  const body = JSON.stringify(value, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(body);
}

function sendRaw(res: ServerResponse, result: { status: number; headers?: Record<string, string>; body: Buffer | string }): void {
  res.writeHead(result.status, result.headers ?? {});
  res.end(result.body);
}

type Handler = (ctx: {
  req: IncomingMessage; res: ServerResponse; url: URL; params: Record<string, string>;
  service: CrossArchiveService; baseUrl: string; body: any; drop: boolean;
}) => Promise<unknown> | unknown;

interface Route { method: string; pattern: RegExp; keys: string[]; handler: Handler }

function route(method: string, pattern: RegExp, handler: Handler): Route {
  const keys: string[] = [];
  const src = pattern.source.replace(/\\\//g, '/');
  const named = /\((?:\?<([a-zA-Z_]+)>)?([^)]*)\)/g;
  // 简易命名：使用 (?<name>...) 形式
  void src; void named;
  return { method, pattern, keys, handler };
}

function matchRoute(routes: Route[], method: string, pathname: string): { route: Route; params: Record<string, string> } | null {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.pattern.exec(pathname);
    if (m) {
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1] ?? ''); });
      if (m.groups) for (const [k, v] of Object.entries(m.groups)) params[k] = decodeURIComponent(v ?? '');
      return { route: r, params };
    }
  }
  return null;
}

export function createHttpServer(service: CrossArchiveService): Server {
  const routes: Route[] = [];
  const add = (method: string, pattern: RegExp, handler: Handler) => routes.push(route(method, pattern, handler));

  // -- 基础 ---------------------------------------------------------------
  add('GET', /^\/$/, ({ service, baseUrl }) => service.manifest(baseUrl));
  add('GET', /^\/healthz$/, ({ service }) => service.health());

  // -- RFC 7089：公共 URI 时间协商 ---------------------------------------
  add('GET', /^\/press\/(?<slug>[A-Za-z0-9_-]+)\/time-map$/, async ({ service, url, baseUrl, params }) => {
    const at = service.atOf(url.searchParams.get('at') ?? undefined);
    const r = await service.timeMap(`/press/${params.slug}`, at, baseUrl);
    return { status: 200, headers: { 'Content-Type': r.contentType, 'Cache-Control': 'no-store' }, body: r.body };
  });
  add('GET', /^\/timemap\/(?<slug>[A-Za-z0-9_-]+)$/, async ({ service, url, baseUrl, params }) => {
    const at = service.atOf(url.searchParams.get('at') ?? undefined);
    return service.timeMap(`/press/${params.slug}`, at, baseUrl);
  });
  add('GET', /^\/press\/(?<slug>[A-Za-z0-9_-]+)$/, async ({ service, req, url, baseUrl, params }) => {
    const headerDate = req.headers['accept-datetime'];
    const at = service.atOf(url.searchParams.get('at') ?? (Array.isArray(headerDate) ? headerDate[0] : headerDate));
    return service.negotiate(`/press/${params.slug}`, at, baseUrl);
  });
  add('HEAD', /^\/press\/(?<slug>[A-Za-z0-9_-]+)$/, async ({ service, req, url, baseUrl, params }) => {
    const headerDate = req.headers['accept-datetime'];
    const at = service.atOf(url.searchParams.get('at') ?? (Array.isArray(headerDate) ? headerDate[0] : headerDate));
    const r = await service.negotiate(`/press/${params.slug}`, at, baseUrl);
    return { __head: true, ...r };
  });
  add('GET', /^\/memento\/(?<object>[^/]+)\/(?<version>v[0-9]+)(?:\/(?<logical>.*))?$/, async ({ service, url, baseUrl, params }) => {
    const at = service.atOf(url.searchParams.get('at') ?? undefined);
    return service.serveLogical(params.object, params.version, params.logical, at, baseUrl, true);
  });
  add('GET', /^\/public\/(?<object>[^/]+)\/(?<version>v[0-9]+)\/(?<logical>.*)$/, async ({ service, url, baseUrl, params }) => {
    const at = service.atOf(url.searchParams.get('at') ?? undefined);
    return service.serveLogical(params.object, params.version, params.logical, at, baseUrl, false);
  });

  // -- OAI-PMH ------------------------------------------------------------
  add('GET', /^\/oai$/, async ({ service, url, baseUrl }) => service.handleOai(url.searchParams, baseUrl));
  add('GET', /^\/oai-pmh$/, async ({ service, url, baseUrl }) => service.handleOai(url.searchParams, baseUrl));

  // -- ResourceSync -------------------------------------------------------
  add('GET', /^\/\.well-known\/resourcesync$/, ({ service, baseUrl }) => ({
    __raw: { status: 200, headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'no-store' }, body: service.sourceDescriptionXml(baseUrl) },
  }));
  add('GET', /^\/resource-sync\/resource-list$/, async ({ service, baseUrl }) => ({
    __raw: { status: 200, headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'no-store' }, body: await service.resourceListXml(baseUrl) },
  }));
  add('GET', /^\/resource-sync\/change-list$/, ({ service, baseUrl }) => ({
    __raw: { status: 200, headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'no-store' }, body: service.changeListXml(baseUrl) },
  }));

  // -- 交接 ---------------------------------------------------------------
  add('POST', /^\/api\/v1\/handoffs$/, async ({ service, body, drop }) => service.createHandoff({ ...body, drop: body.drop ?? drop }));
  add('GET', /^\/api\/v1\/handoffs$/, ({ service }) => ({ handoffs: service.listHandoffs() }));
  add('GET', /^\/api\/v1\/handoffs\/(?<ref>[A-Za-z0-9_-]+)$/, ({ service, params }) => service.handoffView(params.ref));
  add('POST', /^\/api\/v1\/handoffs\/(?<ref>[A-Za-z0-9_-]+)\/answer$/, async ({ service, params, body, drop }) =>
    service.answerHandoff(params.ref, body.accepted ?? [], { drop: body.drop ?? drop }));
  add('POST', /^\/api\/v1\/handoffs\/(?<ref>[A-Za-z0-9_-]+)\/reconcile$/, ({ service, params }) => service.reconcileHandoff(params.ref));
  add('POST', /^\/api\/v1\/handoffs\/(?<ref>[A-Za-z0-9_-]+)\/verify$/, ({ service, params }) => service.verifyHandoff(params.ref));
  add('POST', /^\/api\/v1\/handoffs\/(?<ref>[A-Za-z0-9_-]+)\/announce$/, ({ service, params, body }) =>
    service.announceVersion({ object: body.object, version: body.version, handoffRef: params.ref }));

  // -- 缺件 / 返修 ---------------------------------------------------------
  add('POST', /^\/api\/v1\/supplements$/, ({ service, body }) => service.createSupplement(body));
  add('GET', /^\/api\/v1\/supplements$/, ({ service, url }) => ({ supplements: service.listSupplements({
    handoffRef: url.searchParams.get('handoff') ?? undefined, object: url.searchParams.get('object') ?? undefined,
    status: url.searchParams.get('status') ?? undefined,
  }) }));
  add('GET', /^\/api\/v1\/supplements\/(?<id>SUP-[A-Za-z0-9_-]+)$/, ({ service, params }) => {
    const s = service.listSupplements().find(x => x.id === params.id);
    if (!s) throw new HttpError(404, 'SUPPLEMENT_NOT_FOUND', `缺件报告 ${params.id} 不存在`);
    return s;
  });
  add('POST', /^\/api\/v1\/supplements\/(?<id>SUP-[A-Za-z0-9_-]+)\/fulfill$/, ({ service, params, body }) =>
    service.fulfillSupplement(params.id, body));
  add('POST', /^\/api\/v1\/rework$/, ({ service, body }) => service.createRework(body));
  add('GET', /^\/api\/v1\/rework$/, ({ service, url }) => ({ rework: service.listRework({
    handoffRef: url.searchParams.get('handoff') ?? undefined, object: url.searchParams.get('object') ?? undefined,
    initiator: url.searchParams.get('initiator') ?? undefined, status: url.searchParams.get('status') ?? undefined,
  }) }));
  add('GET', /^\/api\/v1\/rework\/(?<id>RW-[A-Za-z0-9_-]+)$/, ({ service, params }) => {
    const r = service.listRework().find(x => x.id === params.id);
    if (!r) throw new HttpError(404, 'REWORK_NOT_FOUND', `返修单 ${params.id} 不存在`);
    return r;
  });
  add('POST', /^\/api\/v1\/rework\/(?<id>RW-[A-Za-z0-9_-]+)\/complete$/, ({ service, params, body }) =>
    service.completeRework(params.id, body));

  // -- 访问决定 ------------------------------------------------------------
  add('POST', /^\/api\/v1\/access\/decisions$/, ({ service, body }) => service.addAccessDecision(body));
  add('GET', /^\/api\/v1\/access\/decisions$/, ({ service }) => ({ decisions: service.listAccessDecisions() }));

  // -- 研究案件 / 凭据 / 引用 ----------------------------------------------
  add('POST', /^\/api\/v1\/research-requests$/, ({ service, body, drop }) =>
    service.createResearchRequest({ ...body, drop: body.drop ?? drop }));
  add('GET', /^\/api\/v1\/research-requests$/, ({ service }) => ({ cases: [...service.ledger.cases.keys()].map(id => service.caseView(id)) }));
  add('GET', /^\/api\/v1\/research-requests\/(?<id>[A-Za-z0-9_-]+)$/, ({ service, params }) => service.caseView(params.id));
  add('POST', /^\/api\/v1\/research-requests\/(?<id>[A-Za-z0-9_-]+)\/claim$/, ({ service, params, body, drop }) =>
    service.claimResearch(params.id, { ...body, drop: body.drop ?? drop }));
  add('POST', /^\/api\/v1\/research-requests\/(?<id>[A-Za-z0-9_-]+)\/continue$/, ({ service, params, body, drop }) =>
    service.continueCase(params.id, { at: body.at, drop: body.drop ?? drop }));
  add('GET', /^\/api\/v1\/claims\/(?<id>CLM-[A-Za-z0-9_-]+)$/, ({ service, params }) => service.getCredential(params.id));
  add('POST', /^\/api\/v1\/claims\/verify$/, ({ service, body }) => service.verifyCredentialToken(body.token));
  add('POST', /^\/api\/v1\/claims\/(?<id>CLM-[A-Za-z0-9_-]+)\/consume$/, ({ service, params, body }) =>
    service.consumeCredential(params.id, body));
  add('POST', /^\/api\/v1\/citations$/, ({ service, body }) => service.registerCitation(body));
  add('GET', /^\/api\/v1\/citations$/, ({ service }) => ({ citations: service.listCitations() }));
  add('POST', /^\/api\/v1\/citations\/check$/, ({ service, body }) => service.checkCitation(body));

  // -- 拆合 / 扫描 / 替代 ---------------------------------------------------
  add('GET', /^\/api\/v1\/split-units$/, ({ service }) => ({ splits: service.listSplits() }));
  add('POST', /^\/api\/v1\/split\/confirm$/, ({ service, body }) => service.confirmSplit(body));
  add('POST', /^\/api\/v1\/scans$/, ({ service, body }) => service.registerScan(body));
  add('POST', /^\/api\/v1\/substitutions$/, ({ service, body }) => service.applySubstitution(body));

  // -- 镜像 ---------------------------------------------------------------
  add('GET', /^\/api\/v1\/mirror\/replicas$/, async ({ service, url }) => ({
    replicas: await service.listMirrors(url.searchParams.get('reconcile') === '1'),
  }));
  add('POST', /^\/api\/v1\/mirror\/replicas$/, ({ service, body, drop }) =>
    service.mirrorReplicate({ ...body, drop: body.drop ?? drop }));
  add('POST', /^\/api\/v1\/mirror\/replicas\/(?<ref>[A-Za-z0-9_-]+)\/deliver$/, ({ service, params, body, drop }) =>
    service.mirrorDeliver(params.ref, { drop: body.drop ?? drop }));
  add('POST', /^\/api\/v1\/mirror\/replicas\/(?<ref>[A-Za-z0-9_-]+)\/withdraw$/, ({ service, params, body, drop }) =>
    service.withdrawMirror(params.ref, { drop: body.drop ?? drop }));
  add('POST', /^\/api\/v1\/publication\/withdraw$/, ({ service, body, drop }) =>
    service.publicationWithdraw({ ...body, drop: body.drop ?? drop }));

  // -- OAI 管理 ------------------------------------------------------------
  add('GET', /^\/api\/v1\/oai\/records$/, ({ service }) => ({ records: service.listOaiRecords() }));
  add('POST', /^\/api\/v1\/oai\/records$/, ({ service, body }) => service.upsertOaiRecord(body));
  add('POST', /^\/api\/v1\/oai\/records\/(?<id>[^/]+)\/withdraw$/, ({ service, params, body }) =>
    service.withdrawOaiRecord(decodeURIComponent(params.id), body));
  add('POST', /^\/api\/v1\/oai\/rounds\/(?<token>RT-[A-Za-z0-9_-]+)\/invalidate$/, ({ service, params, body }) =>
    service.invalidateOaiRound(params.token, body.reason));
  add('GET', /^\/api\/v1\/oai\/rounds$/, ({ service }) => ({ rounds: service.listOaiRounds().map(r => ({ token: r.token, mode: r.mode, ids: r.ids, cursor: r.cursor, invalid: r.invalid ?? null })) }));

  // -- 统一查询 / 事件 / 馆室 ----------------------------------------------
  add('GET', /^\/api\/v1\/status$/, ({ service, url, baseUrl }) => service.statusQuery({
    handoff: url.searchParams.get('handoff') ?? undefined,
    object: url.searchParams.get('object') ?? undefined,
    reference: url.searchParams.get('reference') ?? undefined,
    id: url.searchParams.get('id') ?? undefined,
  }, baseUrl));
  add('GET', /^\/api\/v1\/events$/, ({ service, url }) => {
    const ref = url.searchParams.get('ref');
    return { events: service.ledger.events.filter(e => !ref || e.ref === ref) };
  });
  add('GET', /^\/api\/v1\/rooms$/, ({ service }) => ({ rooms: service.store.rooms }));

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const baseUrl = `http://${req.headers.host ?? '127.0.0.1'}`;
      const pathname = decodeURIComponent(url.pathname);
      const match = matchRoute(routes, req.method ?? 'GET', pathname);
      if (!match) {
        sendJson(res, 404, { error: 'NOT_FOUND', message: `没有该办理接口或公开资源: ${req.method} ${url.pathname}` });
        return;
      }
      const drop = req.headers['x-lab-drop'] === '1';
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method ?? '') ? await readBody(req) : {};
      const out = await match.route.handler({
        req, res, url, params: match.params, service, baseUrl, body: body as any, drop,
      });
      if (res.writableEnded) return;
      if (out && typeof out === 'object' && '__head' in out) {
        const r = out as { status: number; headers?: Record<string, string>; body?: string };
        res.writeHead(r.status, r.headers ?? {});
        res.end();
        return;
      }
      if (out && typeof out === 'object' && '__raw' in out) {
        const raw = (out as any).__raw as { status: number; headers?: Record<string, string>; contentType?: string; body: Buffer | string };
        sendRaw(res, {
          status: raw.status,
          headers: raw.headers ?? { 'Content-Type': `${raw.contentType ?? 'application/json'}; charset=utf-8` },
          body: raw.body ?? '',
        });
        return;
      }
      if (out && typeof out === 'object' && typeof (out as any).status === 'number' && ('body' in out || 'headers' in out || 'contentType' in out)) {
        const r = out as { status: number; headers?: Record<string, string>; contentType?: string; body?: Buffer | string };
        const headers = r.headers ?? { 'Content-Type': `${r.contentType ?? 'application/json'}; charset=utf-8` };
        sendRaw(res, { status: r.status, headers, body: r.body ?? '' });
        return;
      }
      if (out === undefined || out === null) { res.writeHead(204); res.end(); return; }
      sendJson(res, 200, out);
    } catch (e) {
      if (e instanceof HttpError) {
        if (!res.headersSent) sendJson(res, e.status, { error: e.code, message: e.message, details: e.details ?? null });
        else res.destroy();
        return;
      }
      console.error('[cross-archive] 未处理错误', e);
      if (!res.headersSent) sendJson(res, 500, { error: 'INTERNAL', message: (e as Error).message });
      else res.destroy();
    }
  });
}

export interface StartedService {
  server: Server;
  service: CrossArchiveService;
  baseUrl: string;
}

export async function createCrossArchiveServer(opts: ServiceOptions = {}, port = 0): Promise<StartedService> {
  const service = await new CrossArchiveService(opts).init();
  const server = createHttpServer(service);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('服务监听失败');
  return { server, service, baseUrl: `http://127.0.0.1:${addr.port}` };
}
