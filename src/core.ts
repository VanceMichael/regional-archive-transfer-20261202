// 跨馆办理服务 —— 基础领域层：时间/摘要工具、合成馆藏装载、OCFL 1.1 核验、
// 赠与条款匹配与进程内责任台账。所有时间均以 UTC 处理。
import { createHash, randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';

// ---------------------------------------------------------------------------
// 错误与通用工具
// ---------------------------------------------------------------------------

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const sha512Hex = (data: Buffer | string): string =>
  createHash('sha512').update(data).digest('hex');

export const randomId = (prefix: string, bytes = 6): string =>
  `${prefix}-${randomBytes(bytes).toString('hex').slice(0, 12)}`;

/** 解析 ISO-8601（含 Z / 偏移）或 RFC 1123 HTTP 日期；失败返回 null。 */
export function parseTime(value?: string | number | Date | null): Date | null {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') return new Date(value);
  const text = String(value).trim();
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : new Date(ms);
}

export const iso = (d: Date): string => d.toISOString();

/** OAI 要求的 UTC 秒级 datestamp：YYYY-MM-DDThh:mm:ssZ */
export const oaiDatestamp = (d: Date): string => d.toISOString().slice(0, 19) + 'Z';

/** RFC 7089 link-format 的 datetime 使用 HTTP-date；同时保留 ISO 供业务比对。 */
export const httpDate = (d: Date): string => d.toUTCString();

/** 半开区间 [from, to)；to 为空表示开放。from 缺省视为无限早。 */
export function inInterval(at: Date, from?: string | null, to?: string | null): boolean {
  const f = parseTime(from);
  const t = parseTime(to);
  if (f && at.getTime() < f.getTime()) return false;
  if (t && at.getTime() >= t.getTime()) return false;
  return true;
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}

export function signToken(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function verifyTokenSignature(token: string, secret: string): boolean {
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = signToken(payload, secret);
  if (sig.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
}

/** 极简 CSV 解析（合成 references.csv 无引号字段，仍兼容引号）。 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c === '\r') { /* skip */ }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.length > 1 || (r.length === 1 && r[0] !== ''));
}

export async function readNdjson<T>(url: URL): Promise<T[]> {
  const text = await readFile(url, 'utf-8');
  return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as T);
}

// ---------------------------------------------------------------------------
// 合成资料类型
// ---------------------------------------------------------------------------

export interface ReferenceRow {
  uri: string;
  object: string; // urn:archive:press-a
  from: string;
  to: string; // '' = 开放
}

export type Scope = 'public' | 'reading-room' | 'research';

export interface Grant {
  grant: string;
  object: string;
  logical: string;
  versions: string[];
  scope: Scope;
  project?: string;
  from: string;
  until: string | null;
  retainIssued: boolean;
}

export interface DescriptionRecord {
  identifier: string;
  object: string;
  created: string;
  modified: string;
  set: string;
  title: string;
  description: string;
}

export interface RoomSlot {
  room: string;
  site: string; // old | joint
  slot: string;
  from: string;
  to: string;
  capacity: number;
}

export interface CrosswalkRow {
  oldId: string;
  owner: string;
  revision: string;
  childId: string;
  childOwner: string;
  oldLogical: string;
  relationship: string;
  evidence: string;
  effective: string;
}

export interface PartRef {
  version: string;
  logical: string;
}

export interface LogicalLocation extends PartRef {
  objectId: string;
  urn: string;
  digest: string;
  physical: string;
}

export interface PartVerification {
  key: string; // version/logical
  ok: boolean;
  objectId: string;
  version: string;
  logical: string;
  digest?: string;
  physical?: string;
  reasons: string[];
}

// ---------------------------------------------------------------------------
// OCFL 1.1 SHA-512 子集仓库（直接读取随项目冻结的 examples/objects）
// ---------------------------------------------------------------------------

interface OcflInventory {
  id: string;
  type: string;
  digestAlgorithm: string;
  head: string;
  manifest: Record<string, string[]>;
  versions: Record<string, { created: string; message?: string; state: Record<string, string[]> }>;
}

export interface OcflObject {
  objectId: string;
  urn: string;
  dir: URL;
  inventory: OcflInventory;
  inventoryBytes: Buffer;
  inventoryDigest: string;
  sidecarDigest: string | null;
  versionSidecars: Record<string, string | null>;
}

export class FixtureStore {
  readonly root: URL;
  readonly objects = new Map<string, OcflObject>(); // objectId -> object
  readonly byUrn = new Map<string, OcflObject>();
  references: ReferenceRow[] = [];
  grants: Grant[] = [];
  descriptions: DescriptionRecord[] = [];
  rooms: RoomSlot[] = [];
  crosswalk: CrosswalkRow[] = [];

  constructor(root?: URL) {
    this.root = root ?? new URL('../examples/', import.meta.url);
  }

  async load(): Promise<this> {
    const objectsDir = new URL('objects/', this.root);
    for (const objectId of ['press-a', 'press-b']) {
      const dir = new URL(`${objectId}/`, objectsDir);
      const inventoryBytes = await readFile(new URL('inventory.json', dir));
      const inventory = JSON.parse(inventoryBytes.toString('utf-8')) as OcflInventory;
      let sidecarDigest: string | null = null;
      try {
        const side = (await readFile(new URL('inventory.json.sha512', dir), 'utf-8')).trim();
        sidecarDigest = side.split(/\s+/)[0] ?? null;
      } catch { sidecarDigest = null; }
      const versionSidecars: Record<string, string | null> = {};
      for (const version of Object.keys(inventory.versions)) {
        try {
          const side = (await readFile(new URL(`${version}/inventory.json.sha512`, dir), 'utf-8')).trim();
          versionSidecars[version] = side.split(/\s+/)[0] ?? null;
        } catch { versionSidecars[version] = null; }
      }
      const obj: OcflObject = {
        objectId, urn: inventory.id, dir, inventory,
        inventoryBytes, inventoryDigest: sha512Hex(inventoryBytes),
        sidecarDigest, versionSidecars,
      };
      this.objects.set(objectId, obj);
      this.byUrn.set(obj.urn, obj);
    }
    const csv = await readFile(new URL('references.csv', this.root), 'utf-8');
    const [, ...rows] = parseCsv(csv);
    this.references = rows.map(([uri, object, from, to]) => ({ uri, object, from, to: to ?? '' }));
    this.grants = await readNdjson<Grant>(new URL('donors.ndjson', this.root));
    this.descriptions = JSON.parse(await readFile(new URL('descriptions.json', this.root), 'utf-8')) as DescriptionRecord[];
    this.rooms = JSON.parse(await readFile(new URL('reading-rooms.json', this.root), 'utf-8')) as RoomSlot[];
    this.crosswalk = await readNdjson<CrosswalkRow>(new URL('holdings-crosswalk.ndjson', this.root));
    return this;
  }

  /** 接受 objectId（press-a）或 URN（urn:archive:press-a）。 */
  object(ref: string): OcflObject | undefined {
    return this.objects.get(ref) ?? this.byUrn.get(ref);
  }

  /** 按请求时刻归属公共 URI：返回该时刻生效的引用行（半开区间）。 */
  resolveReference(uri: string, at: Date): ReferenceRow | null {
    const matches = this.references.filter(r => r.uri === uri && inInterval(at, r.from, r.to || null));
    if (!matches.length) return null;
    // 理论上同一 URI 同一时刻只有一行；若出现重叠，from 最晚者优先。
    matches.sort((a, b) => (parseTime(a.from)?.getTime() ?? 0) - (parseTime(b.from)?.getTime() ?? 0));
    return matches[matches.length - 1];
  }

  /** 某版本 state 中的全部逻辑项（逻辑路径唯一映射到摘要）。 */
  logicalLocations(objectId: string, version: string): LogicalLocation[] {
    const obj = this.objects.get(objectId);
    const ver = obj?.inventory.versions[version];
    if (!obj || !ver) return [];
    const out: LogicalLocation[] = [];
    for (const [digest, logicals] of Object.entries(ver.state)) {
      for (const logical of logicals) {
        const physical = obj.inventory.manifest[digest]?.[0];
        out.push({ objectId, urn: obj.urn, version, logical, digest, physical: physical ?? '' });
      }
    }
    return out;
  }

  findLogical(objectRef: string, version: string, logical: string): LogicalLocation | null {
    const obj = this.object(objectRef);
    if (!obj) return null;
    return this.logicalLocations(obj.objectId, version).find(l => l.logical === logical) ?? null;
  }

  async readPhysical(objectId: string, physical: string): Promise<Buffer> {
    if (physical.split('/').some(seg => seg === '..' || seg === '')) {
      throw new HttpError(400, 'BAD_PATH', `非法物理路径: ${physical}`);
    }
    return readFile(new URL(physical, this.objects.get(objectId)!.dir));
  }

  /** 逐包核验：逻辑唯一、manifest 可还原物理路径、实体摘要一致。 */
  async verifyLocation(loc: LogicalLocation): Promise<PartVerification> {
    const reasons: string[] = [];
    const key = `${loc.version}/${loc.logical}`;
    const obj = this.objects.get(loc.objectId);
    if (!obj) return { key, ok: false, ...loc, reasons: ['对象不存在'] };
    // 逻辑路径在该版本 state 内必须唯一
    const all = this.logicalLocations(loc.objectId, loc.version);
    const sameLogical = all.filter(l => l.logical === loc.logical);
    if (sameLogical.length !== 1) reasons.push(`逻辑路径在版本 state 中不唯一（${sameLogical.length} 条）`);
    if (!/^[a-z0-9._-]+(?:\/[a-z0-9._-]+)+$/i.test(loc.logical) || loc.logical.includes('..')) {
      reasons.push('逻辑路径不是对象内有效相对路径');
    }
    if (!loc.physical) reasons.push('manifest 缺少该摘要对应的物理路径');
    let actualDigest: string | undefined;
    if (loc.physical) {
      try {
        const buf = await this.readPhysical(loc.objectId, loc.physical);
        actualDigest = sha512Hex(buf);
        if (actualDigest !== loc.digest) reasons.push('实体 SHA-512 与 state/manifest 摘要不一致');
      } catch {
        reasons.push(`物理文件不可读: ${loc.physical}`);
      }
    }
    return { key, ok: reasons.length === 0, objectId: loc.objectId, version: loc.version, logical: loc.logical, digest: loc.digest, physical: loc.physical, reasons };
  }

  /** 对象级 inventory 摘要与 .sha512 旁证核对。 */
  verifyInventoryEvidence(objectId: string, claimedDigest?: string): {
    ok: boolean; actual: string; sidecar: string | null; claimed?: string; reasons: string[];
  } {
    const obj = this.objects.get(objectId);
    const reasons: string[] = [];
    if (!obj) return { ok: false, actual: '', sidecar: null, claimed: claimedDigest, reasons: ['对象不存在'] };
    if (obj.sidecarDigest && obj.sidecarDigest !== obj.inventoryDigest) {
      reasons.push('对象级 inventory.json 的 SHA-512 旁证不一致');
    }
    if (claimedDigest && claimedDigest !== obj.inventoryDigest) {
      reasons.push('交接单 inventoryDigest 与对象 inventory 实际摘要不一致');
    }
    // 各版 inventory 旁证必须与其版本 inventory 字节一致（由调用方在需要时深入核验）。
    void Object.keys(obj.versionSidecars);
    return {
      ok: reasons.length === 0,
      actual: obj.inventoryDigest,
      sidecar: obj.sidecarDigest,
      claimed: claimedDigest,
      reasons,
    };
  }
}

// ---------------------------------------------------------------------------
// 赠与条款与公开范围判定
// ---------------------------------------------------------------------------

export interface AccessPolicy {
  /** 运营期访问决定（撤下/降级/恢复），按生效时刻判断。 */
  decisions: AccessDecision[];
}

export interface AccessDecision {
  id: string;
  object: string; // URN
  scope: Scope;
  action: 'restrict' | 'downgrade' | 'withdraw' | 'restore';
  toScope?: Scope;
  at: string; // 决定记录时间
  effectiveAt: string; // 生效时间
  reason?: string;
}

/** 某条款在 at 时刻是否覆盖给定逻辑项与版本、且受众范围匹配。 */
export function grantApplies(g: Grant, loc: { urn: string; version: string; logical: string }, scope: Scope, at: Date, project?: string): boolean {
  if (g.object !== loc.urn || g.logical !== loc.logical) return false;
  if (!g.versions.includes(loc.version)) return false;
  if (g.scope !== scope) return false;
  // 带项目限定的研究条款必须与申请项目 exact match；无项目请求不能借用 RP-9 条款。
  if (g.project && project !== g.project) return false;
  return inInterval(at, g.from, g.until);
}

/** 运营决定是否在 at 时刻禁止某 URN+scope 的访问。 */
export function decisionBlocks(decisions: AccessDecision[], urn: string, scope: Scope, at: Date): AccessDecision | null {
  let blocker: AccessDecision | null = null;
  for (const d of decisions) {
    if (d.object !== urn || d.scope !== scope) continue;
    if (!inInterval(at, d.effectiveAt, null)) continue; // 决定自 effectiveAt 起持续
    if (d.action === 'restore') { blocker = null; continue; }
    if (d.action === 'withdraw' || d.action === 'restrict') blocker = d;
    if (d.action === 'downgrade' && d.toScope && d.toScope !== scope) blocker = d;
  }
  return blocker;
}

export interface PublicItemEvaluation {
  loc: LogicalLocation;
  grant: Grant | null;
  allowed: boolean;
  reason?: string;
  verified: boolean;
}

/**
 * 计算某版本在 at 时刻的公开快照组成：仅含有公开 grant、未被运营决定阻断、
 * 且实体摘要核验完整的逻辑项。
 */
export async function evaluatePublicSnapshot(
  store: FixtureStore,
  decisions: AccessDecision[],
  objectId: string,
  version: string,
  at: Date,
  verifier?: (loc: LogicalLocation) => Promise<PartVerification>,
): Promise<PublicItemEvaluation[]> {
  const locs = store.logicalLocations(objectId, version);
  const out: PublicItemEvaluation[] = [];
  for (const loc of locs) {
    const grant = store.grants.find(g => grantApplies(g, loc, 'public', at)) ?? null;
    const block = decisionBlocks(decisions, loc.urn, 'public', at);
    const verification = verifier ? await verifier(loc) : await store.verifyLocation(loc);
    let allowed = Boolean(grant) && !block && verification.ok;
    let reason: string | undefined;
    if (!grant) reason = '无匹配的公开赠与条款';
    else if (block) reason = `运营访问决定 ${block.id}（${block.action}）阻断公开范围`;
    else if (!verification.ok) reason = `实体核验未通过: ${verification.reasons.join('；')}`;
    if (allowed) reason = undefined;
    out.push({ loc, grant, allowed, reason, verified: verification.ok });
  }
  return out;
}

/** 选择 TimeGate 版本：created <= at 中最接近 at 者；等距取较早版本。 */
export function pickClosestVersion(versions: { version: string; created: string }[], at: Date): string | null {
  const eligible = versions
    .map(v => ({ version: v.version, created: parseTime(v.created) }))
    .filter((v): v is { version: string; created: Date } => v.created !== null && v.created.getTime() <= at.getTime());
  if (!eligible.length) return null;
  eligible.sort((a, b) => {
    const da = at.getTime() - a.created.getTime();
    const db = at.getTime() - b.created.getTime();
    if (da !== db) return da - db; // 时间间距最小
    return a.created.getTime() - b.created.getTime(); // 相同间距选较早
  });
  return eligible[0].version;
}

// ---------------------------------------------------------------------------
// 进程内责任台账（跨馆办理服务自己的状态；对端 lab 另有其状态）
// ---------------------------------------------------------------------------

export interface EventRecord {
  seq: number;
  at: string;
  type: string;
  ref?: string;
  detail?: unknown;
}

export interface HandoffSession {
  ref: string;
  object: string;
  objectId: string;
  inventoryDigest: string;
  parts: PartRef[];
  createdAt: string;
  updatedAt: string;
  dropSeen?: boolean;
  peerAccepted: PartRef[];
  peerLastCheckedAt?: string;
  inventoryEvidence: { ok: boolean; actual: string; sidecar: string | null; reasons: string[] };
  verification: Record<string, PartVerification>;
  finalized: string[]; // 已据此转移保管的 key
  status: 'OFFERED' | 'RECONCILED' | 'BLOCKED';
  note?: string;
}

export interface CustodyRecord {
  key: string; // urn|version|logical
  object: string;
  objectId: string;
  version: string;
  logical: string;
  digest: string;
  physical: string;
  owner: 'delta' | 'union';
  receiptRef: string; // 对端外部收件编号
  inventoryDigest: string; // 对应输入摘要
  acceptedAt: string; // 对端确认范围时间（我们复核时刻）
  verifiedAt: string;
  announced: boolean;
}

export interface Supplement {
  id: string;
  handoffRef?: string;
  object: string;
  objectId: string;
  version?: string;
  logical?: string;
  reason: string;
  kind: 'MISSING_CONTENT' | 'DIGEST_MISMATCH' | 'INVENTORY_EVIDENCE' | 'SCOPE_MISMATCH' | 'OTHER';
  requestedBy: 'delta' | 'union';
  owner: 'delta' | 'union'; // 被请求补件方
  status: 'OPEN' | 'FULFILLED' | 'CLOSED';
  createdAt: string;
  history: { at: string; by: string; note: string }[];
}

export interface ReworkCase {
  id: string;
  kind: 'REPAIR' | 'REVERIFY';
  initiator: 'delta' | 'union';
  handoffRef?: string;
  object: string;
  objectId: string;
  version?: string;
  logical?: string;
  reason: string;
  status: 'OPEN' | 'DONE';
  createdAt: string;
  history: { at: string; by: string; action: string; note?: string }[];
}

export interface CaseItem {
  key: string; // version/logical
  object: string;
  objectId: string;
  version: string;
  logical: string;
  digest: string;
  physical: string;
  scope: Scope;
  project?: string;
  grantId?: string;
  grantSnapshot?: Grant;
  provider: 'delta' | 'union' | 'pending';
  unitId?: string;
  status: 'PENDING' | 'READY' | 'CLAIMED' | 'BLOCKED' | 'WAITING_SEAT';
  reason?: string;
  seatRef?: string;
  credentialId?: string;
  claimedAt?: string;
  deliveredDigest?: string;
  substitutionId?: string;
}

export interface SeatHoldRecord {
  ref: string;
  room: string;
  slot: string;
  researcher: string;
  caseId: string;
  itemKeys: string[];
  peerClaim?: { id: string; items: string[] };
}

export interface ClaimCredential {
  id: string;
  token: string;
  holdRef: string;
  caseId: string;
  researcher: string;
  room: string;
  slot: string;
  issuedAt: string;
  basis: { grantId: string; scope: Scope; project?: string; retainIssued: boolean; grant: Grant };
  items: { key: string; object: string; version: string; logical: string; sha512: string; provider: 'delta' | 'union'; grantId?: string; deliveredSha512?: string; substitutionId?: string }[];
  consumed: { at: string; note?: string }[];
}

export interface CitationRecord {
  id: string;
  uri: string;
  accessedAt: string;
  researcher?: string;
  note?: string;
  credentialId?: string;
  createdAt: string;
}

export interface SplitDecisionRecord {
  evidence: string;
  childId: string;
  oldId: string;
  revision: string;
  oldLogical: string;
  childOwner: string;
  relationship: string;
  effective: string;
  confirmations: string[];
  verified: boolean;
  verifyReasons: string[];
  status: 'REGISTERED' | 'CONFIRMED' | 'EFFECTIVE';
  updatedAt: string;
}

export interface ScanRecord {
  id: string;
  object: string;
  objectId: string;
  version: string;
  logical: string;
  sha512: string;
  bytes?: Buffer;
  sourceUrl?: string;
  registeredAt: string;
  note?: string;
}

export interface SubstitutionRecord {
  id: string;
  caseId?: string;
  itemKey?: string;
  requested: PartRef & { object: string; objectId: string };
  alternative: { scanId?: string; object: string; objectId: string; version: string; logical: string; sha512: string; sameVersion: boolean; evidence: string };
  chosenBy: string;
  at: string;
  status: 'APPLIED';
}

export interface MirrorRequest {
  object: string;
  version: string;
  logical: string;
  sha512: string;
  audience: 'public';
}

export interface MirrorAssignment {
  ref: string;
  request: MirrorRequest;
  status: 'RESERVED' | 'VERIFIED' | 'WITHDRAWN';
  createdAt: string;
  updatedAt: string;
  deliveredAt?: string;
  withdrawnAt?: string;
  recycleConfirmed?: boolean;
  recovered?: boolean;
  dedupOf?: string;
  note?: string;
}

export interface OaiCatalogRecord {
  identifier: string;
  objectUrn: string;
  set: string;
  title: string;
  description: string;
  created: string; // ISO
  modified: string; // ISO（datestamp 来源）
  deleted?: boolean;
  withdrawnAt?: string;
  summaryWithheld?: boolean;
  publishAt?: string; // 整组延迟发布到期
  verified: boolean;
}

export interface OaiQuery {
  from?: string;
  until?: string;
  set?: string;
  prefix: string;
  pageSize: number;
}

export interface OaiRound {
  token: string;
  mode: 'records' | 'identifiers';
  query: OaiQuery;
  ids: string[];
  cursor: number;
  createdAt: number;
  expiresAt: number;
  invalid?: string;
}

export interface SyncEvent {
  seq: number;
  at: string;
  kind: 'created' | 'updated' | 'deleted';
  loc: string;
  object?: string;
  version?: string;
  logical?: string;
  digest?: string;
}

export class Ledger {
  events: EventRecord[] = [];
  handoffs = new Map<string, HandoffSession>();
  custody = new Map<string, CustodyRecord>(); // key urn|version|logical
  supplements = new Map<string, Supplement>();
  rework = new Map<string, ReworkCase>();
  accessDecisions = new Map<string, AccessDecision>();
  cases = new Map<string, ResearchCase>();
  seats = new Map<string, SeatHoldRecord>();
  credentials = new Map<string, ClaimCredential>();
  citations = new Map<string, CitationRecord>();
  splits = new Map<string, SplitDecisionRecord>(); // key evidence+childId+oldLogical
  scans = new Map<string, ScanRecord>();
  substitutions = new Map<string, SubstitutionRecord>();
  mirrors = new Map<string, MirrorAssignment>();
  oaiRecords = new Map<string, OaiCatalogRecord>();
  oaiRounds = new Map<string, OaiRound>();
  syncEvents: SyncEvent[] = [];
  /** 物理原件占用锁：objectId:digest -> 承诺方。同一物理摘要不得同时许给两人。 */
  physicalLocks = new Map<string, { caseId: string; researcher: string; at: string; credentialId?: string }>();
  private seq = 0;
  private syncSeq = 0;

  event(type: string, detail?: unknown, ref?: string, at?: string): EventRecord {
    const rec: EventRecord = { seq: ++this.seq, at: at ?? new Date().toISOString(), type, ref, detail };
    this.events.push(rec);
    return rec;
  }

  addSyncEvent(e: Omit<SyncEvent, 'seq'>): SyncEvent {
    const rec: SyncEvent = { ...e, seq: ++this.syncSeq };
    this.syncEvents.push(rec);
    return rec;
  }

  custodyKey(objectUrn: string, version: string, logical: string): string {
    return `${objectUrn}|${version}|${logical}`;
  }

  physicalKey(objectId: string, digest: string): string {
    return `${objectId}:${digest}`;
  }
}

export interface ResearchCase {
  id: string;
  ref?: string;
  researcher: string;
  project?: string;
  scope: Scope;
  at: string;
  items: CaseItem[];
  seatRefs: string[];
  status: 'OPEN' | 'PARTIAL' | 'DONE' | 'BLOCKED';
  createdAt: string;
  fingerprint: string;
  coordinationDeadline?: string;
}
