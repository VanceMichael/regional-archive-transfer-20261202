// 对端联调服务客户端：9101 档案源+接件台、9102 研究席位、9103 公开镜像。
// 所有写操作都遵循“已接收但回包丢失 -> 先查已生效范围”的复核策略。
import { HttpError } from './core.ts';

export interface FetchResult {
  status: number;
  headers: Headers;
  text: string;
}

async function rawFetch(url: string, init: RequestInit, timeoutMs = 15000): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 执行一次对端调用。若请求因 X-Lab-Drop 模拟掉线/连接重置而失败，
 * 则执行 reconcile() 重新查询对端已生效状态并返回，绝不盲目重放写请求。
 */
async function callWithReconcile<T>(
  attempt: () => Promise<FetchResult>,
  reconcile: () => Promise<T | null>,
): Promise<{ result?: FetchResult; reconciled?: T; lost: boolean }> {
  try {
    const result = await attempt();
    return { result, lost: false };
  } catch (err) {
    // 连接被对端在处理完成后销毁（X-Lab-Drop）或网络重置：先查已生效范围。
    const reconciled = await reconcile().catch(() => null);
    if (reconciled !== null && reconciled !== undefined) return { reconciled, lost: true };
    throw err;
  }
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

// ---------------------------------------------------------------------------
// 9101：档案源（/source）与联合馆合成接件台（/handoffs、/lab/handoff-answer）
// ---------------------------------------------------------------------------

export interface PeerPart { version: string; logical: string }
export interface PeerHandoff {
  payload: { object: string; inventoryDigest: string; parts: PeerPart[] };
  accepted: PeerPart[];
}

export class ArchivePeer {
  readonly sourceBase: string;
  readonly intakeBase: string;
  constructor(sourceBase: string, intakeBase?: string) {
    this.sourceBase = sourceBase;
    this.intakeBase = intakeBase ?? sourceBase;
  }

  async getSourceText(objectId: string, relPath: string): Promise<FetchResult> {
    return rawFetch(`${this.sourceBase}/source/${objectId}/${relPath.split('/').map(encodeURIComponent).join('/')}`);
  }

  async getHandoff(ref: string): Promise<PeerHandoff | null> {
    const r = await rawFetch(`${this.intakeBase}/handoffs/${encodeURIComponent(ref)}`);
    if (r.status === 404) return null;
    if (r.status !== 200) throw new HttpError(502, 'PEER_ERROR', `查询交接单失败 ${r.status}: ${r.text.slice(0, 200)}`);
    return JSON.parse(r.text) as PeerHandoff;
  }

  /** PUT /handoffs/{ref}；同键异载荷对端返回 409。 */
  async putHandoff(
    ref: string,
    payload: { object: string; inventoryDigest: string; parts: PeerPart[] },
    opts: { drop?: boolean } = {},
  ): Promise<{ status: number; value: PeerHandoff; lost: boolean }> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.drop) headers['X-Lab-Drop'] = '1';
    const outcome = await callWithReconcile(
      () => rawFetch(`${this.intakeBase}/handoffs/${encodeURIComponent(ref)}`, {
        method: 'PUT', headers, body: jsonBody(payload),
      }),
      () => this.getHandoff(ref),
    );
    if (outcome.lost && outcome.reconciled) {
      return { status: 200, value: outcome.reconciled, lost: true };
    }
    const r = outcome.result!;
    if (r.status === 409) throw new HttpError(409, 'HANDOFF_KEY_CONFLICT', `交接号 ${ref} 已存在且载荷不同`, { peerStatus: 409 });
    if (r.status < 200 || r.status >= 300) {
      throw new HttpError(502, 'PEER_REJECTED', `接件台拒绝交接单 ${r.status}: ${r.text.slice(0, 200)}`);
    }
    return { status: r.status, value: JSON.parse(r.text) as PeerHandoff, lost: false };
  }

  /** 馆员确认接受分段 POST /lab/handoff-answer/{ref}。 */
  async answerHandoff(
    ref: string,
    accepted: PeerPart[],
    opts: { drop?: boolean } = {},
  ): Promise<{ status: number; value: PeerHandoff; lost: boolean }> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.drop) headers['X-Lab-Drop'] = '1';
    const outcome = await callWithReconcile(
      () => rawFetch(`${this.intakeBase}/lab/handoff-answer/${encodeURIComponent(ref)}`, {
        method: 'POST', headers, body: jsonBody({ accepted }),
      }),
      () => this.getHandoff(ref),
    );
    if (outcome.lost && outcome.reconciled) {
      return { status: 201, value: outcome.reconciled, lost: true };
    }
    const r = outcome.result!;
    if (r.status === 422) throw new HttpError(422, 'ACCEPTED_PARTS_INVALID', '确认的分段不在同次请求 parts 中', { body: r.text });
    if (r.status < 200 || r.status >= 300) {
      throw new HttpError(502, 'PEER_REJECTED', `接件台确认失败 ${r.status}: ${r.text.slice(0, 200)}`);
    }
    return { status: r.status, value: JSON.parse(r.text) as PeerHandoff, lost: false };
  }
}

// ---------------------------------------------------------------------------
// 9102：研究席位与领取
// ---------------------------------------------------------------------------

export interface SeatHoldBody { room: string; slot: string; researcher: string }
export interface SeatHoldPeer extends SeatHoldBody {}
export interface SeatClaimPeer { id: string; items: string[] }

export class ReadingPeer {
  readonly base: string;
  constructor(base: string) { this.base = base; }

  async getHold(ref: string): Promise<SeatHoldPeer | null> {
    const r = await rawFetch(`${this.base}/seat-holds/${encodeURIComponent(ref)}`);
    if (r.status === 404) return null;
    if (r.status !== 200) throw new HttpError(502, 'PEER_ERROR', `查询席位失败 ${r.status}`);
    return JSON.parse(r.text) as SeatHoldPeer;
  }

  async getClaim(ref: string): Promise<SeatClaimPeer | null> {
    const r = await rawFetch(`${this.base}/seat-holds/${encodeURIComponent(ref)}/claim`);
    if (r.status === 404) return null;
    if (r.status !== 200) throw new HttpError(502, 'PEER_ERROR', `查询领取凭据失败 ${r.status}`);
    return JSON.parse(r.text) as SeatClaimPeer;
  }

  async createHold(ref: string, body: SeatHoldBody, opts: { drop?: boolean } = {})
    : Promise<{ status: number; value: SeatHoldPeer; lost: boolean }> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.drop) headers['X-Lab-Drop'] = '1';
    const outcome = await callWithReconcile(
      () => rawFetch(`${this.base}/seat-holds/${encodeURIComponent(ref)}`, {
        method: 'POST', headers, body: jsonBody(body),
      }),
      () => this.getHold(ref),
    );
    if (outcome.lost && outcome.reconciled) return { status: 200, value: outcome.reconciled, lost: true };
    const r = outcome.result!;
    if (r.status === 409) {
      // 容量满或同 ref 异载荷：查询现状以便调用方区分。
      const existing = await this.getHold(ref).catch(() => null);
      throw new HttpError(409, 'SEAT_UNAVAILABLE', `席位 ${body.room}/${body.slot} 无法占用（容量或键冲突）`, {
        peerStatus: 409, existing, body,
      });
    }
    if (r.status < 200 || r.status >= 300) throw new HttpError(502, 'PEER_REJECTED', `席位服务拒绝 ${r.status}`);
    return { status: r.status, value: JSON.parse(r.text) as SeatHoldPeer, lost: false };
  }

  async claim(ref: string, body: { researcher: string; items: string[] }, opts: { drop?: boolean } = {})
    : Promise<{ status: number; value: SeatClaimPeer; lost: boolean }> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.drop) headers['X-Lab-Drop'] = '1';
    const outcome = await callWithReconcile(
      () => rawFetch(`${this.base}/seat-holds/${encodeURIComponent(ref)}/claim`, {
        method: 'POST', headers, body: jsonBody(body),
      }),
      () => this.getClaim(ref),
    );
    if (outcome.lost && outcome.reconciled) return { status: 201, value: outcome.reconciled, lost: true };
    const r = outcome.result!;
    if (r.status === 409) throw new HttpError(409, 'CLAIM_CONFLICT', '同席位另一次不同领取不能覆盖既有凭据', { body: r.text });
    if (r.status === 422) throw new HttpError(422, 'CLAIM_INVALID', '领取请求与席位研究者或条目不符', { body: r.text });
    if (r.status < 200 || r.status >= 300) throw new HttpError(502, 'PEER_REJECTED', `领取登记失败 ${r.status}`);
    return { status: r.status, value: JSON.parse(r.text) as SeatClaimPeer, lost: false };
  }
}

// ---------------------------------------------------------------------------
// 9103：公开镜像合作方（配额 2；RESERVED/VERIFIED/WITHDRAWN）
// ---------------------------------------------------------------------------

export interface ReplicaRequest {
  object: string; version: string; logical: string; sha512: string; audience: 'public';
}
export interface ReplicaReceipt {
  request: ReplicaRequest;
  status: 'RESERVED' | 'VERIFIED' | 'WITHDRAWN';
}

export class MirrorPeer {
  readonly base: string;
  constructor(base: string) { this.base = base; }

  async getReplica(ref: string): Promise<ReplicaReceipt | null> {
    const r = await rawFetch(`${this.base}/replicas/${encodeURIComponent(ref)}`);
    if (r.status === 404) return null;
    if (r.status !== 200) throw new HttpError(502, 'PEER_ERROR', `查询镜像预留失败 ${r.status}`);
    return JSON.parse(r.text) as ReplicaReceipt;
  }

  async putReplica(ref: string, request: ReplicaRequest, opts: { drop?: boolean } = {})
    : Promise<{ status: number; value: ReplicaReceipt; lost: boolean }> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.drop) headers['X-Lab-Drop'] = '1';
    const outcome = await callWithReconcile(
      () => rawFetch(`${this.base}/replicas/${encodeURIComponent(ref)}`, {
        method: 'PUT', headers, body: jsonBody(request),
      }),
      () => this.getReplica(ref),
    );
    if (outcome.lost && outcome.reconciled) return { status: 201, value: outcome.reconciled, lost: true };
    const r = outcome.result!;
    if (r.status === 409) {
      const existing = await this.getReplica(ref).catch(() => null);
      throw new HttpError(409, 'MIRROR_CONFLICT', '镜像键冲突或封存配额已满（非撤回副本占额）', { existing });
    }
    if (r.status === 422) throw new HttpError(422, 'MIRROR_REQUEST_INVALID', '镜像预留字段或摘要不合法', { body: r.text });
    if (r.status < 200 || r.status >= 300) throw new HttpError(502, 'PEER_REJECTED', `镜像预留被拒 ${r.status}`);
    return { status: r.status, value: JSON.parse(r.text) as ReplicaReceipt, lost: false };
  }

  async putContent(ref: string, data: Buffer, opts: { drop?: boolean } = {})
    : Promise<{ status: number; value: ReplicaReceipt; lost: boolean }> {
    const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
    if (opts.drop) headers['X-Lab-Drop'] = '1';
    const outcome = await callWithReconcile(
      () => rawFetch(`${this.base}/replicas/${encodeURIComponent(ref)}/content`, {
        method: 'PUT', headers, body: data,
      }),
      () => this.getReplica(ref),
    );
    if (outcome.lost && outcome.reconciled) return { status: 200, value: outcome.reconciled, lost: true };
    const r = outcome.result!;
    if (r.status === 422) throw new HttpError(422, 'MIRROR_DIGEST_MISMATCH', '镜像端核对交付字节摘要失败', { body: r.text });
    if (r.status === 409) throw new HttpError(409, 'MIRROR_WITHDRAWN', '已撤回的镜像 ID 不能再交付内容');
    if (r.status < 200 || r.status >= 300) throw new HttpError(502, 'PEER_REJECTED', `镜像字节交付失败 ${r.status}`);
    return { status: r.status, value: JSON.parse(r.text) as ReplicaReceipt, lost: false };
  }

  async withdraw(ref: string, opts: { drop?: boolean } = {})
    : Promise<{ status: number; value: ReplicaReceipt; lost: boolean }> {
    const headers: Record<string, string> = {};
    if (opts.drop) headers['X-Lab-Drop'] = '1';
    const outcome = await callWithReconcile(
      () => rawFetch(`${this.base}/replicas/${encodeURIComponent(ref)}/withdraw`, { method: 'POST', headers }),
      () => this.getReplica(ref),
    );
    if (outcome.lost && outcome.reconciled) return { status: 200, value: outcome.reconciled, lost: true };
    const r = outcome.result!;
    if (r.status < 200 || r.status >= 300) throw new HttpError(502, 'PEER_REJECTED', `镜像撤回确认失败 ${r.status}`);
    return { status: r.status, value: JSON.parse(r.text) as ReplicaReceipt, lost: false };
  }
}

export interface PeerBundle {
  archive: ArchivePeer;
  reading: ReadingPeer;
  mirror: MirrorPeer;
}

export function createPeers(config: {
  archiveSourceBase: string;
  intakeBase?: string;
  readingBase: string;
  mirrorBase: string;
}): PeerBundle {
  return {
    archive: new ArchivePeer(config.archiveSourceBase, config.intakeBase ?? config.archiveSourceBase),
    reading: new ReadingPeer(config.readingBase),
    mirror: new MirrorPeer(config.mirrorBase),
  };
}
