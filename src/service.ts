// 跨馆办理服务领域编排：把冻结馆藏、赠与条款与三个对端联调服务串联成
// 可查询、可复核、可凭据消费的跨馆办理流程。
import { randomBytes } from 'node:crypto';
import {
  FixtureStore, Ledger, HttpError, randomId, sha512Hex, parseTime, iso, oaiDatestamp,
  inInterval, grantApplies, decisionBlocks, evaluatePublicSnapshot, pickClosestVersion,
  signToken, verifyTokenSignature, stableJson,
  type AccessDecision, type CaseItem, type CitationRecord, type ClaimCredential,
  type HandoffSession, type LogicalLocation, type MirrorAssignment, type OaiCatalogRecord,
  type OaiRound, type PartRef, type PublicItemEvaluation, type ResearchCase,
  type ReworkCase, type ScanRecord, type SeatHoldRecord, type SplitDecisionRecord,
  type SubstitutionRecord, type Supplement,
} from './core.ts';
import { createPeers, type PeerBundle, type PeerPart, type ReplicaRequest } from './peers.ts';
import {
  renderChangeList, renderGetRecord, renderListRecords, renderLinkFormat,
  renderMetadataFormats, renderIdentify, renderSets, renderSourceDescription,
  renderResourceList, oaiError,
  type LinkEntry, type OaiPage, type RsResource,
} from './protocol.ts';

export interface ServiceOptions {
  store?: FixtureStore;
  peers?: PeerBundle;
  now?: () => Date;
  secret?: string;
}

export interface Selection {
  uri: string;
  at: Date;
  row: { uri: string; object: string; from: string; to: string } | null;
  objectId: string | null;
  urn: string | null;
  version: string | null;
  items: PublicItemEvaluation[];
  allowed: PublicItemEvaluation[];
}

const envOr = (key: string, fallback: string): string => process.env[key] ?? fallback;

export class CrossArchiveService {
  readonly store: FixtureStore;
  readonly ledger = new Ledger();
  readonly peers: PeerBundle;
  readonly clock: () => Date;
  readonly secret: string;

  constructor(opts: ServiceOptions = {}) {
    this.store = opts.store ?? new FixtureStore();
    this.peers = opts.peers ?? createPeers({
      archiveSourceBase: envOr('ARCHIVE_SOURCE_URL', envOr('ARCHIVE_URL', 'http://127.0.0.1:9101')),
      intakeBase: envOr('INTAKE_URL', envOr('ARCHIVE_URL', 'http://127.0.0.1:9101')),
      readingBase: envOr('READING_URL', 'http://127.0.0.1:9102'),
      mirrorBase: envOr('MIRROR_URL', 'http://127.0.0.1:9103'),
    });
    const fixedNow = process.env.SERVICE_NOW ? parseTime(process.env.SERVICE_NOW) : null;
    this.clock = opts.now ?? (fixedNow ? () => fixedNow! : () => new Date());
    this.secret = opts.secret ?? process.env.SERVICE_SECRET ?? randomBytes(16).toString('hex');
  }

  async init(): Promise<this> {
    await this.store.load();
    this.seedCatalog();
    this.seedSplits();
    await this.seedSyncEvents();
    this.ledger.event('service-started', { at: iso(this.clock()) });
    return this;
  }

  // -- 初始化种子 -----------------------------------------------------------

  private seedCatalog(): void {
    for (const d of this.store.descriptions) {
      const rec: OaiCatalogRecord = {
        identifier: d.identifier, objectUrn: d.object, set: d.set, title: d.title,
        description: d.description, created: d.created, modified: d.modified, verified: true,
      };
      this.ledger.oaiRecords.set(rec.identifier, rec);
    }
  }

  private seedSplits(): void {
    for (const row of this.store.crosswalk) {
      const key = `${row.evidence}|${row.childId}|${row.oldLogical}`;
      const rec: SplitDecisionRecord = {
        evidence: row.evidence, childId: row.childId, oldId: row.oldId, revision: row.revision,
        oldLogical: row.oldLogical, childOwner: row.childOwner, relationship: row.relationship,
        effective: row.effective, confirmations: [], verified: false, verifyReasons: [],
        status: 'REGISTERED', updatedAt: iso(this.clock()),
      };
      this.ledger.splits.set(key, rec);
    }
  }

  private async seedSyncEvents(): Promise<void> {
    const at = this.clock();
    for (const obj of this.store.objects.values()) {
      for (const [version, meta] of Object.entries(obj.inventory.versions)) {
        const st = await this.versionStatus(obj.objectId, version, at);
        for (const e of st.allowed) {
          this.ledger.addSyncEvent({
            at: meta.created, kind: 'created', object: obj.urn, version,
            logical: e.loc.logical, digest: e.loc.digest,
          });
        }
      }
    }
  }

  // -- 时间与 URL 工具 -------------------------------------------------------

  atOf(input?: string | number | Date | null): Date {
    return parseTime(input) ?? this.clock();
  }

  abs(baseUrl: string, path: string): string {
    return `${baseUrl.replace(/\/$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
  }

  contentPath(objectId: string, version: string, logical: string): string {
    const tail = logical.split('/').map(seg => encodeURIComponent(seg)).join('/');
    return `/public/${encodeURIComponent(objectId)}/${encodeURIComponent(version)}/${tail}`;
  }

  mementoPath(objectId: string, version: string): string {
    return `/memento/${encodeURIComponent(objectId)}/${encodeURIComponent(version)}`;
  }

  referenceForVersion(urn: string, versionCreatedIso: string): { uri: string; row: ReturnType<FixtureStore['resolveReference']> } | null {
    const vc = parseTime(versionCreatedIso);
    if (!vc) return null;
    const row = this.store.references
      .filter(r => r.object === urn && inInterval(vc, r.from, r.to || null))
      .sort((a, b) => (parseTime(a.from)?.getTime() ?? 0) - (parseTime(b.from)?.getTime() ?? 0))
      .pop();
    return row ? { uri: row.uri, row } : null;
  }

  currentPublicUri(urn: string, at: Date): string | undefined {
    const rows = this.store.references.filter(r => r.object === urn && inInterval(at, r.from, r.to || null));
    return rows.length ? rows[rows.length - 1].uri : undefined;
  }

  // -- 公开发现：RFC 7089 ----------------------------------------------------

  /** 某版本在 at 时刻的公开快照状态；应公开项必须全部核验完整。 */
  async versionStatus(objectId: string, version: string, at: Date) {
    const decisions = [...this.ledger.accessDecisions.values()];
    const items = await evaluatePublicSnapshot(this.store, decisions, objectId, version, at);
    const grantedUnverified = items.filter(e => e.grant && !e.verified);
    const allowed = items.filter(e => e.allowed);
    return { items, allowed, eligible: allowed.length > 0 && grantedUnverified.length === 0 };
  }

  async selectAt(uri: string, at: Date): Promise<Selection | null> {
    const row = this.store.resolveReference(uri, at);
    if (!row) return null;
    const obj = this.store.object(row.object);
    if (!obj) return { uri, at, row: null, objectId: null, urn: row.object, version: null, items: [], allowed: [] };
    const versionMeta = Object.entries(obj.inventory.versions).map(([version, m]) => ({ version, created: m.created }));
    const eligible: string[] = [];
    const statuses = new Map<string, Awaited<ReturnType<CrossArchiveService['versionStatus']>>>();
    for (const v of versionMeta) {
      const st = await this.versionStatus(obj.objectId, v.version, at);
      statuses.set(v.version, st);
      if (st.eligible) eligible.push(v.version);
    }
    const picked = pickClosestVersion(versionMeta.filter(v => eligible.includes(v.version)), at);
    const st = picked ? statuses.get(picked) : undefined;
    return {
      uri, at, row, objectId: obj.objectId, urn: obj.urn, version: picked,
      items: st?.items ?? [], allowed: st?.allowed ?? [],
    };
  }

  /** TimeGate：Accept-Datetime 协商，302 到具体 Memento。 */
  async negotiate(uri: string, at: Date, baseUrl: string): Promise<{
    status: number; contentType?: string; headers?: Record<string, string>; body?: string;
  }> {
    const sel = await this.selectAt(uri, at);
    if (!sel || !sel.version || !sel.objectId) {
      return {
        status: 404, contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: 'NO_PUBLIC_CANDIDATE', uri, at: iso(at), reason: '该时刻该 URI 没有同一刊物可公开且摘要完整的历史快照；不跳到其他刊物' }),
      };
    }
    const location = this.abs(baseUrl, this.mementoPath(sel.objectId, sel.version));
    const original = this.abs(baseUrl, uri);
    const timemap = this.abs(baseUrl, `${uri}/time-map`);
    return {
      status: 302,
      headers: {
        Location: location,
        'Vary': 'Accept-Datetime',
        'Cache-Control': 'no-store',
        Link: `<${original}>; rel="original", <${original}>; rel="timegate", <${timemap}>; rel="timemap"`,
      },
    };
  }

  async timeMap(uri: string, at: Date, baseUrl: string): Promise<{ contentType: string; body: string; entries: LinkEntry[] }> {
    const rows = this.store.references.filter(r => r.uri === uri);
    const entries: LinkEntry[] = [{ url: this.abs(baseUrl, uri), rel: 'original' }];
    const seen = new Set<string>();
    for (const row of rows) {
      const obj = this.store.object(row.object);
      if (!obj) continue;
      const from = parseTime(row.from);
      const to = parseTime(row.to);
      for (const [version, meta] of Object.entries(obj.inventory.versions)) {
        const created = parseTime(meta.created);
        if (!created) continue;
        if (from && created.getTime() < from.getTime()) continue;
        if (to && created.getTime() >= to.getTime()) continue; // 边界时刻归新编号
        const dedup = `${obj.objectId}/${version}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        const st = await this.versionStatus(obj.objectId, version, at);
        if (!st.eligible) continue; // 按当前发布限制过滤撤出范围
        entries.push({
          url: this.abs(baseUrl, this.mementoPath(obj.objectId, version)),
          rel: 'memento', datetime: created, extra: { 'x-object': obj.urn },
        });
      }
    }
    return { contentType: 'application/link-format; charset=utf-8', body: renderLinkFormat(entries), entries };
  }

  /** Memento 直连或公开逻辑项内容；按当前（或 ?at= 指定）发布限制过滤。 */
  async serveLogical(
    objectRef: string, version: string, logicalSuffix: string | undefined,
    at: Date, baseUrl: string, asMemento: boolean,
  ): Promise<{ status: number; headers: Record<string, string>; body: Buffer | string }> {
    const obj = this.store.object(objectRef);
    if (!obj) return this.jsonError(404, 'UNKNOWN_OBJECT', `对象 ${objectRef} 不存在`);
    const versionMeta = obj.inventory.versions[version];
    if (!versionMeta) return this.jsonError(404, 'UNKNOWN_VERSION', `对象 ${obj.urn} 没有版次 ${version}`);
    let loc: LogicalLocation | null = null;
    if (logicalSuffix) {
      const logical = decodeURIComponent(logicalSuffix).replace(/^\/+/, '');
      loc = this.store.findLogical(obj.objectId, version, logical);
      if (!loc) return this.jsonError(404, 'LOGICAL_NOT_FOUND', `${version}/${logical} 不在该版本 state 中`);
    } else {
      loc = this.store.findLogical(obj.objectId, version, 'read/issue.txt')
        ?? this.store.logicalLocations(obj.objectId, version)[0] ?? null;
      if (!loc) return this.jsonError(404, 'EMPTY_VERSION', `${version} 没有逻辑项`);
    }
    const st = await this.versionStatus(obj.objectId, version, at);
    const ev = st.items.find(e => e.loc.logical === loc!.logical);
    if (!ev?.allowed) {
      return this.jsonError(403, 'PUBLIC_ACCESS_DENIED', `该逻辑项当前不可公开提供：${ev?.reason ?? '无有效公开范围'}`, {
        object: obj.urn, version, logical: loc.logical,
      });
    }
    const buf = await this.store.readPhysical(obj.objectId, loc.physical);
    const origin = this.referenceForVersion(obj.urn, versionMeta.created);
    const originalUri = origin?.uri ?? '/press/old9';
    const headers: Record<string, string> = {
      'Content-Type': 'text/plain; charset=utf-8',
      'ETag': `"${loc.digest}"`,
      'X-OCFL-Object': obj.urn,
      'X-OCFL-Version': version,
      'X-SHA512': loc.digest,
      'Cache-Control': 'no-cache',
      'Vary': 'Accept-Datetime',
      'Link': `<${this.abs(baseUrl, originalUri)}>; rel="original", <${this.abs(baseUrl, `${originalUri}/time-map`)}>; rel="timemap"`,
    };
    if (asMemento) headers['Memento-Datetime'] = versionMeta.created;
    return { status: 200, headers, body: buf };
  }

  private jsonError(status: number, code: string, message: string, details?: unknown) {
    return { status, headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify({ error: code, message, details }) };
  }

  // -- 交接办理 --------------------------------------------------------------

  async createHandoff(input: {
    ref?: string; object?: string; objectId?: string; inventoryDigest?: string;
    parts: PartRef[]; drop?: boolean;
  }): Promise<HandoffView> {
    const ref = input.ref?.trim() || randomId('HO');
    const objectRef = input.object ?? (input.objectId ? `urn:archive:${input.objectId}` : undefined);
    if (!objectRef) throw new HttpError(422, 'BAD_REQUEST', '需要 object 或 objectId');
    const obj = this.store.object(objectRef);
    if (!obj) throw new HttpError(422, 'UNKNOWN_OBJECT', `馆藏中没有对象 ${objectRef}`);
    const parts: PeerPart[] = (input.parts ?? []).map(p => ({ version: String(p.version), logical: String(p.logical) }));
    if (!parts.length) throw new HttpError(422, 'BAD_REQUEST', 'parts 不能为空');
    for (const p of parts) {
      if (!/^v[0-9]+$/.test(p.version) || !p.logical) throw new HttpError(422, 'BAD_PART', `非法分段 ${JSON.stringify(p)}`);
    }
    const payload = { object: obj.urn, inventoryDigest: input.inventoryDigest ?? obj.inventoryDigest, parts };
    const existing = this.ledger.handoffs.get(ref);
    if (existing && stableJson({ object: existing.object, inventoryDigest: existing.inventoryDigest, parts: existing.parts }) !== stableJson(payload)) {
      throw new HttpError(409, 'HANDOFF_KEY_CONFLICT', `交接号 ${ref} 在本馆台账中已有不同载荷`);
    }

    const invEvidence = this.store.verifyInventoryEvidence(obj.objectId, payload.inventoryDigest);
    await this.crossCheckSourceInventory(obj.objectId, payload.inventoryDigest, invEvidence);

    const verification: HandoffSession['verification'] = {};
    for (const p of parts) {
      const key = `${p.version}/${p.logical}`;
      const loc = this.store.findLogical(obj.objectId, p.version, p.logical);
      verification[key] = loc
        ? await this.store.verifyLocation(loc)
        : { key, ok: false, objectId: obj.objectId, version: p.version, logical: p.logical, reasons: ['版本 state 中找不到该逻辑项；不能跨对象猜补'] };
    }

    let peerValue = existing ? { payload: { object: existing.object, inventoryDigest: existing.inventoryDigest, parts: existing.parts }, accepted: existing.peerAccepted } : null;
    let lost = false;
    try {
      const r = await this.peers.archive.putHandoff(ref, payload, { drop: !!input.drop });
      peerValue = r.value;
      lost = r.lost;
    } catch (e) {
      if (e instanceof HttpError && e.code === 'HANDOFF_KEY_CONFLICT') {
        const peer = await this.peers.archive.getHandoff(ref).catch(() => null);
        if (peer && stableJson(peer.payload) === stableJson(payload)) peerValue = peer;
        else throw e;
      } else throw e;
    }

    const nowIso = iso(this.clock());
    const session: HandoffSession = existing ?? {
      ref, object: obj.urn, objectId: obj.objectId, inventoryDigest: payload.inventoryDigest,
      parts, createdAt: nowIso, updatedAt: nowIso, peerAccepted: [], finalized: [],
      inventoryEvidence: invEvidence, verification, status: 'OFFERED',
    };
    session.inventoryDigest = payload.inventoryDigest;
    session.parts = parts;
    session.verification = verification;
    session.inventoryEvidence = invEvidence;
    session.peerAccepted = peerValue?.accepted ?? session.peerAccepted;
    session.updatedAt = nowIso;
    if (lost) session.dropSeen = true;
    this.ledger.handoffs.set(ref, session);
    this.ledger.event('handoff-offered', { ref, parts: parts.length, lost, evidenceOk: invEvidence.ok }, ref);

    for (const p of parts) {
      const v = verification[`${p.version}/${p.logical}`];
      if (v && !v.ok) {
        this.openSupplement({
          handoffRef: ref, object: obj.urn, objectId: obj.objectId, version: p.version, logical: p.logical,
          reason: v.reasons.join('；'),
          kind: v.reasons.some(r => r.includes('摘要') || r.includes('SHA')) ? 'DIGEST_MISMATCH' : 'MISSING_CONTENT',
          requestedBy: 'union', owner: 'delta',
        }, nowIso);
      }
    }
    if (!invEvidence.ok) {
      this.openSupplement({
        handoffRef: ref, object: obj.urn, objectId: obj.objectId,
        reason: `清单旁证不一致：${invEvidence.reasons.join('；')}`, kind: 'INVENTORY_EVIDENCE',
        requestedBy: 'union', owner: 'delta',
      }, nowIso);
    }
    return this.handoffView(ref);
  }

  private async crossCheckSourceInventory(objectId: string, claimedDigest: string, invEvidence: HandoffSession['inventoryEvidence']): Promise<void> {
    try {
      const r = await this.peers.archive.getSourceText(objectId, 'inventory.json');
      if (r.status !== 200) return;
      const digest = sha512Hex(r.text);
      if (digest !== claimedDigest) invEvidence.reasons.push('对端 /source 的 inventory.json 摘要与交接输入摘要不一致');
      const side = await this.peers.archive.getSourceText(objectId, 'inventory.json.sha512');
      if (side.status === 200) {
        const sideDigest = side.text.trim().split(/\s+/)[0];
        if (sideDigest && sideDigest !== digest) invEvidence.reasons.push('对端 inventory.json.sha512 旁证与实际摘要不一致');
      }
      invEvidence.ok = invEvidence.reasons.length === 0;
    } catch {
      // 源交叉核验不可用时以随项目冻结仓库的核验为准；接件台调用失败会单独报错。
    }
  }

  async answerHandoff(ref: string, accepted: PeerPart[], opts: { drop?: boolean } = {}): Promise<HandoffView> {
    const session = this.requireHandoff(ref);
    const norm = (accepted ?? []).map(a => ({ version: String(a.version), logical: String(a.logical) }));
    for (const a of norm) {
      if (!session.parts.some(p => p.version === a.version && p.logical === a.logical)) {
        throw new HttpError(422, 'ACCEPTED_PARTS_INVALID', 'accepted 成员必须来自同次请求的 parts');
      }
    }
    const r = await this.peers.archive.answerHandoff(ref, norm, { drop: !!opts.drop });
    session.peerAccepted = r.value.accepted;
    if (r.lost) session.dropSeen = true;
    this.ledger.event('handoff-answered', { ref, accepted: norm, lost: r.lost }, ref);
    return this.reconcileHandoff(ref);
  }

  /** 复核：先查对端已生效范围，再把“范围相符且核验完整”的分段登记为保管移转。 */
  async reconcileHandoff(ref: string): Promise<HandoffView> {
    const session = this.requireHandoff(ref);
    const peer = await this.peers.archive.getHandoff(ref);
    if (!peer) throw new HttpError(409, 'PEER_HANDOFF_MISSING', `对端查无交接单 ${ref}，无法确认生效范围`);
    session.peerAccepted = peer.accepted;
    session.peerLastCheckedAt = iso(this.clock());
    const nowIso = iso(this.clock());
    const invNow = this.store.verifyInventoryEvidence(session.objectId, session.inventoryDigest);
    session.inventoryEvidence = invNow;
    let allFinalized = true;
    for (const ap of peer.accepted) {
      const key = `${ap.version}/${ap.logical}`;
      const loc = this.store.findLogical(session.objectId, ap.version, ap.logical);
      const v = loc ? await this.store.verifyLocation(loc) : session.verification[key];
      session.verification[key] = v!;
      if (loc && v?.ok && invNow.ok) {
        const ck = this.ledger.custodyKey(session.object, ap.version, ap.logical);
        const prev = this.ledger.custody.get(ck);
        this.ledger.custody.set(ck, {
          key: ck, object: session.object, objectId: session.objectId, version: ap.version, logical: ap.logical,
          digest: loc.digest, physical: loc.physical, owner: 'union', receiptRef: ref,
          inventoryDigest: session.inventoryDigest, acceptedAt: nowIso, verifiedAt: nowIso,
          announced: prev?.announced ?? false,
        });
        if (!session.finalized.includes(key)) session.finalized.push(key);
        this.ledger.event('custody-transferred', { key: ck, receipt: ref, segment: ap }, ref);
      } else {
        allFinalized = false;
        const reason = !invNow.ok ? invNow.reasons.join('；') : (v?.reasons.join('；') ?? '逻辑项不存在');
        this.openSupplement({
          handoffRef: ref, object: session.object, objectId: session.objectId,
          version: ap.version, logical: ap.logical,
          reason: `对端已确认接收，但本馆核验不能接手：${reason}`,
          kind: !invNow.ok ? 'INVENTORY_EVIDENCE' : 'DIGEST_MISMATCH',
          requestedBy: 'union', owner: 'delta',
        }, nowIso);
      }
    }
    const acceptedKeys = peer.accepted.map(a => `${a.version}/${a.logical}`);
    session.status = peer.accepted.length === 0 ? 'OFFERED'
      : acceptedKeys.every(k => session.finalized.includes(k)) && allFinalized ? 'RECONCILED' : 'BLOCKED';
    session.updatedAt = nowIso;
    this.ledger.event('handoff-reconciled', { ref, accepted: peer.accepted.length, status: session.status }, ref);
    return this.handoffView(ref);
  }

  async verifyHandoff(ref: string): Promise<HandoffView> {
    const session = this.requireHandoff(ref);
    const inv = this.store.verifyInventoryEvidence(session.objectId, session.inventoryDigest);
    session.inventoryEvidence = inv;
    for (const p of session.parts) {
      const key = `${p.version}/${p.logical}`;
      const loc = this.store.findLogical(session.objectId, p.version, p.logical);
      session.verification[key] = loc
        ? await this.store.verifyLocation(loc)
        : { key, ok: false, objectId: session.objectId, version: p.version, logical: p.logical, reasons: ['逻辑项不存在'] };
    }
    session.updatedAt = iso(this.clock());
    this.ledger.event('handoff-reverified', { ref }, ref);
    return this.handoffView(ref);
  }

  async announceVersion(input: { object: string; version: string; handoffRef?: string }) {
    const obj = this.store.object(input.object);
    if (!obj) throw new HttpError(422, 'UNKNOWN_OBJECT', `对象 ${input.object} 不存在`);
    const recs = [...this.ledger.custody.values()].filter(c =>
      c.objectId === obj.objectId && c.version === input.version && (!input.handoffRef || c.receiptRef === input.handoffRef));
    if (!recs.length) {
      throw new HttpError(409, 'NO_MATCHING_RECEIPT', `版次 ${obj.urn}@${input.version} 没有范围相符的对端接收证明，不能宣布接手可用`);
    }
    for (const c of recs) c.announced = true;
    const at = iso(this.clock());
    this.ledger.event('version-announced', { object: obj.urn, version: input.version, handoffRef: input.handoffRef ?? null, parts: recs.map(c => c.logical) }, input.handoffRef);
    return {
      object: obj.urn, objectId: obj.objectId, version: input.version, announcedAt: at,
      parts: recs.map(c => ({ logical: c.logical, digest: c.digest, receiptRef: c.receiptRef })),
    };
  }

  private requireHandoff(ref: string): HandoffSession {
    const s = this.ledger.handoffs.get(ref);
    if (!s) throw new HttpError(404, 'HANDOFF_NOT_FOUND', `没有交接号 ${ref}`);
    return s;
  }

  handoffView(ref: string): HandoffView {
    const s = this.requireHandoff(ref);
    const supplements = [...this.ledger.supplements.values()].filter(x => x.handoffRef === ref);
    const custody = s.finalized
      .map(k => [...this.ledger.custody.values()].find(c => c.receiptRef === ref && `${c.version}/${c.logical}` === k))
      .filter((c): c is NonNullable<typeof c> => !!c);
    return {
      ref: s.ref, object: s.object, objectId: s.objectId, inventoryDigest: s.inventoryDigest,
      parts: s.parts, status: s.status, createdAt: s.createdAt, updatedAt: s.updatedAt,
      dropSeen: !!s.dropSeen, peerAccepted: s.peerAccepted, peerLastCheckedAt: s.peerLastCheckedAt ?? null,
      inventoryEvidence: s.inventoryEvidence, verification: s.verification, finalized: s.finalized,
      custody: custody.map(c => ({ key: c!.key, version: c!.version, logical: c!.logical, digest: c!.digest, owner: c!.owner, receiptRef: c!.receiptRef, announced: c!.announced })),
      supplements: supplements.map(x => this.supplementView(x)),
    };
  }

  listHandoffs(): HandoffView[] {
    return [...this.ledger.handoffs.keys()].map(ref => this.handoffView(ref));
  }

  // -- 缺件报告与返修重验 ----------------------------------------------------

  openSupplement(input: {
    handoffRef?: string; object: string; objectId: string; version?: string; logical?: string;
    reason: string; kind: Supplement['kind']; requestedBy: 'delta' | 'union'; owner: 'delta' | 'union';
  }, atIso?: string): Supplement {
    const nowIso = atIso ?? iso(this.clock());
    const s: Supplement = {
      id: randomId('SUP'), status: 'OPEN', createdAt: nowIso,
      history: [{ at: nowIso, by: input.requestedBy, note: input.reason }], ...input,
    };
    this.ledger.supplements.set(s.id, s);
    this.ledger.event('supplement-opened', { id: s.id, kind: s.kind, object: s.object, version: s.version, logical: s.logical }, input.handoffRef);
    return s;
  }

  createSupplement(body: Parameters<CrossArchiveService['openSupplement']>[0]): Supplement {
    return this.openSupplement(body);
  }

  supplementView(s: Supplement) {
    return { ...s };
  }

  listSupplements(filter: { handoffRef?: string; object?: string; status?: string } = {}): Supplement[] {
    return [...this.ledger.supplements.values()].filter(s =>
      (!filter.handoffRef || s.handoffRef === filter.handoffRef)
      && (!filter.object || s.object === filter.object || s.objectId === filter.object)
      && (!filter.status || s.status === filter.status));
  }

  fulfillSupplement(id: string, body: { by?: string; note?: string; newHandoffRef?: string }): { supplement: Supplement; rework: ReworkCase } {
    const s = this.ledger.supplements.get(id);
    if (!s) throw new HttpError(404, 'SUPPLEMENT_NOT_FOUND', `缺件报告 ${id} 不存在`);
    const at = iso(this.clock());
    s.status = 'FULFILLED';
    s.history.push({ at, by: body.by ?? s.owner, note: body.note ?? '补件已提交' });
    const rw = this.createRework({
      kind: 'REVERIFY', initiator: 'union', handoffRef: s.handoffRef, object: s.object, objectId: s.objectId,
      version: s.version, logical: s.logical, reason: `补件 ${s.id} 已到（${body.note ?? '未附说明'}），需重新核验`,
    });
    this.ledger.event('supplement-fulfilled', { id, newHandoffRef: body.newHandoffRef ?? null }, s.handoffRef);
    return { supplement: s, rework: rw };
  }

  createRework(input: {
    kind?: ReworkCase['kind']; initiator: 'delta' | 'union'; handoffRef?: string;
    object: string; objectId: string; version?: string; logical?: string; reason: string;
  }): ReworkCase {
    const at = iso(this.clock());
    const r: ReworkCase = {
      id: randomId('RW'), kind: input.kind ?? 'REPAIR', initiator: input.initiator,
      handoffRef: input.handoffRef, object: input.object, objectId: input.objectId,
      version: input.version, logical: input.logical, reason: input.reason, status: 'OPEN',
      createdAt: at, history: [{ at, by: input.initiator, action: 'opened', note: input.reason }],
    };
    this.ledger.rework.set(r.id, r);
    this.ledger.event('rework-opened', { id: r.id, kind: r.kind, initiator: r.initiator }, input.handoffRef);
    return r;
  }

  completeRework(id: string, body: { by?: string; note?: string }): ReworkCase {
    const r = this.ledger.rework.get(id);
    if (!r) throw new HttpError(404, 'REWORK_NOT_FOUND', `返修单 ${id} 不存在`);
    r.status = 'DONE';
    r.history.push({ at: iso(this.clock()), by: body.by ?? r.initiator, action: 'completed', note: body.note ?? '重验完成' });
    this.ledger.event('rework-completed', { id }, r.handoffRef);
    return r;
  }

  listRework(filter: { handoffRef?: string; object?: string; initiator?: string; status?: string } = {}): ReworkCase[] {
    return [...this.ledger.rework.values()].filter(r =>
      (!filter.handoffRef || r.handoffRef === filter.handoffRef)
      && (!filter.object || r.object === filter.object || r.objectId === filter.object)
      && (!filter.initiator || r.initiator === filter.initiator)
      && (!filter.status || r.status === filter.status));
  }

  // -- 运营访问决定（范围下调/撤下/恢复）-------------------------------------

  async addAccessDecision(input: {
    object: string; scope?: AccessDecision['scope']; action: AccessDecision['action'];
    toScope?: AccessDecision['scope']; at?: string; effectiveAt?: string; reason?: string;
  }): Promise<{ decision: AccessDecision; syncEvents: number }> {
    const at = this.atOf(input.at);
    const effectiveAt = this.atOf(input.effectiveAt ?? input.at);
    const d: AccessDecision = {
      id: randomId('DEC'), object: input.object, scope: input.scope ?? 'public',
      action: input.action, toScope: input.toScope, at: iso(at), effectiveAt: iso(effectiveAt), reason: input.reason,
    };
    this.ledger.accessDecisions.set(d.id, d);
    for (const r of this.ledger.oaiRecords.values()) {
      if (r.objectUrn !== d.object) continue;
      if (d.action === 'restore') r.summaryWithheld = false;
      else if (d.scope === 'public' && ['withdraw', 'restrict', 'downgrade'].includes(d.action)) r.summaryWithheld = true;
    }
    const syncEvents = await this.syncAccessEffects(d, effectiveAt);
    this.ledger.event('access-decision', { id: d.id, object: d.object, scope: d.scope, action: d.action }, d.id);
    return { decision: d, syncEvents };
  }

  private async syncAccessEffects(d: AccessDecision, at: Date): Promise<number> {
    const obj = this.store.object(d.object);
    if (!obj || d.scope !== 'public') return 0;
    let count = 0;
    for (const version of Object.keys(obj.inventory.versions)) {
      const st = await this.versionStatus(obj.objectId, version, at);
      if (d.action === 'restore') {
        for (const e of st.allowed) {
          this.ledger.addSyncEvent({ at: iso(this.clock()), kind: 'created', object: obj.urn, version, logical: e.loc.logical, digest: e.loc.digest });
          count++;
        }
      } else if (st.allowed.length === 0) {
        // 撤出项进入变更清单但不保留旧摘要。
        for (const e of st.items) {
          if (e.grant) {
            this.ledger.addSyncEvent({ at: iso(this.clock()), kind: 'deleted', object: obj.urn, version, logical: e.loc.logical });
            count++;
          }
        }
      }
    }
    return count;
  }

  listAccessDecisions(): AccessDecision[] {
    return [...this.ledger.accessDecisions.values()];
  }

  // -- 研究预约、领取凭据与旧引用核对 ----------------------------------------

  private pickRoomSlot(provider: CaseItem['provider'], room?: string, slot?: string) {
    const wantSite = provider === 'union' ? 'joint' : 'old';
    const cfg = this.store.rooms.find(r => r.room === room && r.slot === slot)
      ?? (room ? this.store.rooms.find(r => r.room === room) : undefined)
      ?? this.store.rooms.find(r => r.site === wantSite && (!slot || r.slot === slot))
      ?? this.store.rooms.find(r => r.site === wantSite);
    if (!cfg) throw new HttpError(422, 'NO_ROOM', `reading-rooms.json 中没有 ${wantSite} 馆室席位`);
    return cfg;
  }

  /** 在指定馆区按偏好顺序占用席位；首选槽容量满时换同区其他时段槽位。 */
  private async createSeatGroup(args: {
    caseId: string; index: number; researcher: string; site: 'old' | 'joint';
    preferredRoom?: string; preferredSlot?: string; itemKeys: string[]; drop: boolean;
  }): Promise<{ seat: SeatHoldRecord; lost: boolean } | null> {
    const { caseId, index, researcher, site, preferredRoom, preferredSlot, itemKeys, drop } = args;
    const all = this.store.rooms.filter(r => r.site === site);
    const preferred = all.find(r => r.room === preferredRoom && (!preferredSlot || r.slot === preferredSlot))
      ?? (preferredRoom ? all.find(r => r.room === preferredRoom) : undefined)
      ?? (preferredSlot ? all.find(r => r.slot === preferredSlot) : undefined);
    const candidates: typeof all = [];
    if (preferred) candidates.push(preferred);
    for (const r of all) if (!candidates.includes(r)) candidates.push(r);
    const safeCase = caseId.replace(/[^A-Za-z0-9-]/g, '-');
    for (let ci = 0; ci < candidates.length; ci++) {
      const cfg = candidates[ci];
      const seatRef = ci === 0
        ? `SEAT-${safeCase}-${index}`
        : `SEAT-${safeCase}-${index}-${cfg.slot.replace(/[^A-Za-z0-9-]/g, '-')}`;
      try {
        const r = await this.peers.reading.createHold(
          seatRef, { room: cfg.room, slot: cfg.slot, researcher }, { drop },
        );
        const seat: SeatHoldRecord = { ref: seatRef, room: cfg.room, slot: cfg.slot, researcher, caseId, itemKeys };
        this.ledger.seats.set(seatRef, seat);
        return { seat, lost: r.lost };
      } catch (e) {
        if (e instanceof HttpError && e.code === 'SEAT_UNAVAILABLE') continue;
        throw e;
      }
    }
    return null;
  }

  private async resolveRequestItem(raw: {
    unitId?: string; object?: string; objectId?: string; version: string; logical: string;
  }, at: Date): Promise<{ loc: LogicalLocation; unitId?: string; split?: SplitDecisionRecord }> {
    if (raw.unitId) {
      const candidates = [...this.ledger.splits.values()].filter(s =>
        s.childId === raw.unitId && (!raw.logical || s.oldLogical === raw.logical));
      const sp = candidates.find(s => s.status === 'CONFIRMED' || s.status === 'EFFECTIVE') ?? candidates[0];
      if (!sp) throw new HttpError(422, 'UNIT_NOT_FOUND', `拆合单位 ${raw.unitId} 在拆合映射中没有凭据`);
      const loc = this.store.findLogical(sp.oldId, sp.revision, sp.oldLogical);
      if (!loc) throw new HttpError(422, 'SPLIT_SOURCE_MISSING', `拆合凭据指向的 ${sp.oldId}@${sp.revision}/${sp.oldLogical} 不在 OCFL 仓库`);
      void at;
      return { loc, unitId: sp.childId, split: sp };
    }
    const objectRef = raw.object ?? (raw.objectId ? `urn:archive:${raw.objectId}` : undefined);
    if (!objectRef) throw new HttpError(422, 'BAD_REQUEST', '条目需要 object/objectId 或 unitId');
    const obj = this.store.object(objectRef);
    if (!obj) throw new HttpError(422, 'UNKNOWN_OBJECT', `对象 ${objectRef} 不存在`);
    const loc = this.store.findLogical(obj.objectId, raw.version, raw.logical);
    if (!loc) throw new HttpError(422, 'LOGICAL_NOT_FOUND', `${raw.version}/${raw.logical} 不在 ${obj.urn} 状态中`);
    return { loc };
  }

  async createResearchRequest(input: {
    ref?: string; researcher: string; scope?: CaseItem['scope']; project?: string;
    items: { unitId?: string; object?: string; objectId?: string; version: string; logical: string; scope?: CaseItem['scope']; project?: string }[];
    at?: string; room?: string; slot?: string; drop?: boolean; coordinationDeadline?: string;
  }): Promise<ResearchCaseView> {
    const at = this.atOf(input.at);
    const researcher = input.researcher?.trim();
    if (!researcher) throw new HttpError(422, 'BAD_REQUEST', 'researcher 必填');
    if (!input.items?.length) throw new HttpError(422, 'BAD_REQUEST', 'items 不能为空');
    const scope: CaseItem['scope'] = input.scope ?? (input.project ? 'research' : 'reading-room');
    const id = input.ref?.trim() || randomId('CASE');
    const fingerprint = stableJson({
      researcher, project: input.project ?? null, scope,
      items: input.items.map(i => ({
        u: i.unitId ?? null, o: i.object ?? i.objectId ?? null, v: i.version, l: i.logical,
        s: i.scope ?? null, p: i.project ?? null,
      })),
    });
    const existing = this.ledger.cases.get(id);
    if (existing) {
      if (existing.fingerprint === fingerprint) return this.caseView(id);
      throw new HttpError(409, 'CASE_CONFLICT', `研究案件 ${id} 已存在且申请载荷不同`);
    }

    const items: CaseItem[] = [];
    for (const raw of input.items) {
      const { loc, unitId, split } = await this.resolveRequestItem(raw, at);
      // 一次实际申请可含不同范围：每条逻辑项按自身 scope/project 核对条款，
      // 未显式指定时继承案件级范围。
      const itemScope: CaseItem['scope'] = raw.scope ?? scope;
      const itemProject = raw.project ?? input.project;
      const grants = this.store.grants.filter(g => grantApplies(g, loc, itemScope, at, itemProject));
      const grant = grants[0] ?? null;
      const block = decisionBlocks([...this.ledger.accessDecisions.values()], loc.urn, itemScope, at);
      const ck = this.ledger.custodyKey(loc.urn, loc.version, loc.logical);
      const custody = this.ledger.custody.get(ck);
      let provider: CaseItem['provider'] = custody?.owner === 'union' ? 'union' : 'delta';
      let status: CaseItem['status'] = 'READY';
      let reason: string | undefined;
      if (!grant) { status = 'BLOCKED'; reason = `没有匹配 ${scope} 范围${input.project ? `（项目 ${input.project}）` : ''} 的赠与条款`; }
      else if (block) { status = 'BLOCKED'; reason = `运营访问决定 ${block.id} 阻断 ${scope} 范围`; }
      if (split) {
        const effective = parseTime(split.effective) ?? at;
        const ownerConfirmed = split.confirmations.includes(split.childOwner);
        if (!split.verified || !ownerConfirmed) {
          status = 'PENDING'; reason = '拆合凭据尚未经接手方真实确认并完成对应对象/完整版本核验';
        } else if (at.getTime() < effective.getTime()) {
          status = 'PENDING'; reason = `拆合决定约定 ${split.effective} 生效，当前尚未到生效时刻`;
        } else {
          provider = split.childOwner === 'union' ? 'union' : 'delta';
        }
      }
      const pk = this.ledger.physicalKey(loc.objectId, loc.digest);
      const lock = this.ledger.physicalLocks.get(pk);
      if (lock && lock.caseId !== id) {
        throw new HttpError(409, 'PHYSICAL_ITEM_ALREADY_PROMISED',
          `同一物理原件（${loc.objectId} 摘要 ${loc.digest.slice(0, 12)}…）已承诺给 ${lock.researcher} 的案件 ${lock.caseId}，拆合不能重复预定`,
          { lock });
      }
      items.push({
        key: `${loc.version}/${loc.logical}`, object: loc.urn, objectId: loc.objectId,
        version: loc.version, logical: loc.logical, digest: loc.digest, physical: loc.physical,
        scope: itemScope, project: itemProject, grantId: grant?.grant, grantSnapshot: grant ?? undefined,
        provider, unitId, status, reason,
      });
    }

    // 按提供方馆区分组（联合馆 joint / 老馆 old），同组一次席位占用。
    const siteGroups = new Map<string, { provider: CaseItem['provider']; items: CaseItem[] }>();
    for (const ci of items) {
      if (ci.status !== 'READY') continue;
      const site = ci.provider === 'union' ? 'joint' : 'old';
      if (!siteGroups.has(site)) siteGroups.set(site, { provider: ci.provider, items: [] });
      siteGroups.get(site)!.items.push(ci);
    }

    const seatRefs: string[] = [];
    let gi = 0;
    for (const [site, g] of siteGroups) {
      gi++;
      const created = await this.createSeatGroup({
        caseId: id, index: gi, researcher, site: site as 'old' | 'joint',
        preferredRoom: input.room, preferredSlot: input.slot,
        itemKeys: g.items.map(i => i.key), drop: !!input.drop,
      });
      if (!created) {
        for (const ci of g.items) { ci.status = 'WAITING_SEAT'; ci.reason = `${site} 馆区配置的席位容量均满，须等待重新回答`; }
        continue;
      }
      seatRefs.push(created.seat.ref);
      for (const ci of g.items) ci.seatRef = created.seat.ref;
      for (const ci of g.items) {
        this.ledger.physicalLocks.set(this.ledger.physicalKey(ci.objectId, ci.digest), {
          caseId: id, researcher, at: iso(at),
        });
      }
      if (created.lost) this.ledger.event('seat-hold-recovered', { seatRef: created.seat.ref }, id);
    }

    const status: ResearchCase['status'] = items.every(i => i.status === 'CLAIMED') ? 'DONE'
      : items.some(i => i.status === 'READY' || i.status === 'CLAIMED') ? 'OPEN' : 'BLOCKED';
    const tc: ResearchCase = {
      id, ref: input.ref, researcher, project: input.project, scope, at: iso(at), items,
      seatRefs, status, createdAt: iso(this.clock()), fingerprint,
      coordinationDeadline: input.coordinationDeadline,
    };
    this.ledger.cases.set(id, tc);
    this.ledger.event('research-case-created', { id, researcher, items: items.length, seatRefs }, id);
    return this.caseView(id);
  }

  async claimResearch(caseId: string, input: {
    researcher?: string; items?: (string | PartRef)[]; at?: string; drop?: boolean;
  } = {}): Promise<{ case: ResearchCaseView; credentials: CredentialView[] }> {
    const c = this.requireCase(caseId);
    const researcher = input.researcher ?? c.researcher;
    if (researcher !== c.researcher) throw new HttpError(403, 'RESEARCHER_MISMATCH', '领取研究者与席位预约人不一致');
    const at = this.atOf(input.at);
    const wantedKeys = input.items?.length
      ? new Set(input.items.map(x => typeof x === 'string' ? x : `${x.version}/${x.logical}`))
      : null;
    let targets = c.items.filter(i => i.status === 'READY' && i.seatRef && (!wantedKeys || wantedKeys.has(i.key)));
    // 幂等重放：请求的条目此前已合法领取 -> 直接返回既有凭据，不覆盖。
    const replayCredIds = new Set<string>();
    if (wantedKeys) {
      for (const key of wantedKeys) {
        const ci = c.items.find(i => i.key === key);
        if (ci?.credentialId) replayCredIds.add(ci.credentialId);
      }
    }
    if (!targets.length) {
      const replay = [...this.ledger.credentials.values()].filter(cr =>
        cr.caseId === c.id && (!wantedKeys || replayCredIds.has(cr.id)));
      if (replay.length) return { case: this.caseView(c.id), credentials: replay.map(cr => this.credentialView(cr)) };
      throw new HttpError(409, 'NO_CLAIMABLE_ITEMS', '指定条目当前没有可领取的就绪席位');
    }
    const bySeat = new Map<string, CaseItem[]>();
    for (const ci of targets) {
      const list = bySeat.get(ci.seatRef!) ?? [];
      list.push(ci);
      bySeat.set(ci.seatRef!, list);
    }
    const credentials: ClaimCredential[] = [];
    for (const [seatRef, cis] of bySeat) {
      const seat = this.ledger.seats.get(seatRef);
      if (!seat) throw new HttpError(500, 'SEAT_RECORD_MISSING', `本馆台账缺少席位 ${seatRef}`);
      const keys = cis.map(ci => ci.key);
      const sameKeys = (a: string[], b: string[]) => stableJson([...a].sort()) === stableJson([...b].sort());
      const existingCred = [...this.ledger.credentials.values()].find(cr => cr.holdRef === seatRef);
      if (existingCred && sameKeys(existingCred.items.map(i => i.key), keys)) {
        credentials.push(existingCred);
        for (const ci of cis) { ci.status = 'CLAIMED'; ci.credentialId = existingCred.id; ci.claimedAt = existingCred.issuedAt; }
        continue;
      }
      const r = await this.peers.reading.claim(seatRef, { researcher, items: keys }, { drop: !!input.drop });
      seat.peerClaim = r.value;
      const grant0 = cis[0].grantSnapshot;
      const cid = randomId('CLM');
      const issuedAt = iso(at);
      const credItems = cis.map(ci => ({
        key: ci.key, object: ci.object, version: ci.version, logical: ci.logical,
        sha512: ci.substitutionId ? (ci.deliveredDigest ?? ci.digest) : ci.digest,
        provider: ci.provider, grantId: ci.grantId,
        deliveredSha512: ci.substitutionId ? ci.deliveredDigest : undefined,
        substitutionId: ci.substitutionId,
      }));
      const payloadB64 = Buffer.from(JSON.stringify({ cid, holdRef: seatRef, caseId: c.id, researcher, issuedAt, items: credItems })).toString('base64url');
      const token = `${payloadB64}.${signToken(payloadB64, this.secret)}`;
      const cred: ClaimCredential = {
        id: cid, token, holdRef: seatRef, caseId: c.id, researcher,
        room: seat.room, slot: seat.slot, issuedAt,
        basis: {
          grantId: grant0?.grant ?? cis[0].grantId ?? 'UNSPECIFIED',
          scope: cis[0].scope, project: cis[0].project,
          retainIssued: grant0?.retainIssued ?? true,
          grant: grant0 ?? ({
            grant: 'UNSPECIFIED', object: cis[0].object, logical: cis[0].logical,
            versions: [cis[0].version], scope: cis[0].scope, from: '', until: null, retainIssued: true,
          }),
        },
        items: credItems, consumed: [],
      };
      this.ledger.credentials.set(cid, cred);
      for (const ci of cis) {
        ci.status = 'CLAIMED'; ci.credentialId = cid; ci.claimedAt = issuedAt;
        const lock = this.ledger.physicalLocks.get(this.ledger.physicalKey(ci.objectId, ci.digest));
        if (lock) lock.credentialId = cid;
      }
      this.ledger.event('claim-issued', { credentialId: cid, seatRef, items: keys, lost: r.lost }, c.id);
      credentials.push(cred);
    }
    c.status = c.items.every(i => i.status === 'CLAIMED') ? 'DONE'
      : c.items.some(i => i.status === 'CLAIMED') ? 'PARTIAL' : 'OPEN';
    return { case: this.caseView(c.id), credentials: credentials.map(cr => this.credentialView(cr)) };
  }

  /** 重新评估未领取部分：到期且 retainIssued=false 的条款不再继续。 */
  async continueCase(caseId: string, input: { at?: string; drop?: boolean } = {}): Promise<ResearchCaseView> {
    const c = this.requireCase(caseId);
    const at = this.atOf(input.at);
    for (const ci of c.items) {
      if (ci.status === 'CLAIMED') continue;
      const loc = this.store.findLogical(ci.objectId, ci.version, ci.logical);
      if (!loc) { ci.status = 'BLOCKED'; ci.reason = '源逻辑项当前不可用'; continue; }
      if (ci.unitId) {
        const sp = [...this.ledger.splits.values()].find(s => s.childId === ci.unitId);
        if (sp) {
          const effective = parseTime(sp.effective) ?? at;
          if (sp.verified && sp.confirmations.includes(sp.childOwner) && at.getTime() >= effective.getTime()) {
            ci.provider = sp.childOwner === 'union' ? 'union' : 'delta';
            ci.status = ci.seatRef ? 'READY' : 'PENDING';
            ci.reason = undefined;
          }
        }
      }
      const grants = this.store.grants.filter(g => grantApplies(g, loc, ci.scope, at, c.project));
      const g = grants[0] ?? null;
      if (!g) {
        const snap = ci.grantSnapshot;
        if (snap && snap.retainIssued === false) {
          ci.status = 'BLOCKED';
          ci.reason = `条款 ${snap.grant} 已到期且 retainIssued=false：尚未完成的领取不继续；已发领取证据仍可查`;
        } else if (snap) {
          ci.status = 'BLOCKED';
          ci.reason = `条款 ${snap.grant} 当前不再覆盖该范围（历史领取证据保留可查）`;
        } else {
          ci.status = 'BLOCKED'; ci.reason = '当前没有有效赠与条款';
        }
        continue;
      }
      ci.grantId = g.grant; ci.grantSnapshot = g;
      const block = decisionBlocks([...this.ledger.accessDecisions.values()], loc.urn, ci.scope, at);
      if (block) { ci.status = 'BLOCKED'; ci.reason = `运营访问决定 ${block.id} 阻断`; continue; }
      if (ci.status === 'WAITING_SEAT') {
        const cfg = this.pickRoomSlot(ci.provider);
        const seatRef = `SEAT-${c.id.replace(/[^A-Za-z0-9-]/g, '-')}-retry-${ci.key.replace(/[^A-Za-z0-9-]/g, '-')}`;
        try {
          const r = await this.peers.reading.createHold(seatRef, { room: cfg.room, slot: cfg.slot, researcher: c.researcher }, { drop: !!input.drop });
          this.ledger.seats.set(seatRef, { ref: seatRef, room: cfg.room, slot: cfg.slot, researcher: c.researcher, caseId: c.id, itemKeys: [ci.key] });
          ci.seatRef = seatRef; ci.status = 'READY'; ci.reason = undefined;
          c.seatRefs.push(seatRef);
          this.ledger.physicalLocks.set(this.ledger.physicalKey(ci.objectId, ci.digest), { caseId: c.id, researcher: c.researcher, at: iso(at) });
          if (r.lost) this.ledger.event('seat-hold-recovered', { seatRef }, c.id);
        } catch (e) {
          if (e instanceof HttpError && e.code === 'SEAT_UNAVAILABLE') { ci.reason = `席位 ${cfg.room}/${cfg.slot} 仍不可用`; }
          else throw e;
        }
      } else if (ci.status === 'PENDING' && !ci.seatRef) {
        // 拆合刚生效等情形：补建席位
        const cfg = this.pickRoomSlot(ci.provider);
        const seatRef = `SEAT-${c.id.replace(/[^A-Za-z0-9-]/g, '-')}-late-${ci.key.replace(/[^A-Za-z0-9-]/g, '-')}`;
        try {
          await this.peers.reading.createHold(seatRef, { room: cfg.room, slot: cfg.slot, researcher: c.researcher }, { drop: !!input.drop });
          this.ledger.seats.set(seatRef, { ref: seatRef, room: cfg.room, slot: cfg.slot, researcher: c.researcher, caseId: c.id, itemKeys: [ci.key] });
          ci.seatRef = seatRef; ci.status = 'READY'; ci.reason = undefined;
          c.seatRefs.push(seatRef);
          this.ledger.physicalLocks.set(this.ledger.physicalKey(ci.objectId, ci.digest), { caseId: c.id, researcher: c.researcher, at: iso(at) });
        } catch (e) {
          if (e instanceof HttpError && e.code === 'SEAT_UNAVAILABLE') { ci.status = 'WAITING_SEAT'; ci.reason = `席位 ${cfg.room}/${cfg.slot} 不可用`; }
          else throw e;
        }
      } else if (ci.status !== 'CLAIMED') {
        ci.status = 'READY'; ci.reason = undefined;
      }
    }
    c.status = c.items.every(i => i.status === 'CLAIMED') ? 'DONE'
      : c.items.some(i => i.status === 'CLAIMED') ? 'PARTIAL' : 'OPEN';
    this.ledger.event('case-continued', { id: c.id, at: iso(at) }, c.id);
    return this.caseView(c.id);
  }

  requireCase(id: string): ResearchCase {
    const c = this.ledger.cases.get(id);
    if (!c) throw new HttpError(404, 'CASE_NOT_FOUND', `研究案件 ${id} 不存在`);
    return c;
  }

  caseView(id: string): ResearchCaseView {
    const c = this.requireCase(id);
    return {
      id: c.id, ref: c.ref ?? null, researcher: c.researcher, project: c.project ?? null, scope: c.scope,
      at: c.at, status: c.status, createdAt: c.createdAt, coordinationDeadline: c.coordinationDeadline ?? null,
      seatRefs: c.seatRefs,
      items: c.items.map(ci => ({
        key: ci.key, object: ci.object, objectId: ci.objectId, version: ci.version, logical: ci.logical,
        sha512: ci.digest, physical: ci.physical, scope: ci.scope, project: ci.project ?? null,
        grantId: ci.grantId ?? null, provider: ci.provider, unitId: ci.unitId ?? null,
        status: ci.status, reason: ci.reason ?? null, seatRef: ci.seatRef ?? null,
        credentialId: ci.credentialId ?? null, claimedAt: ci.claimedAt ?? null,
        deliveredSha512: ci.substitutionId ? (ci.deliveredDigest ?? ci.digest) : null,
        substitutionId: ci.substitutionId ?? null,
        grantBasis: ci.grantSnapshot ? {
          grant: ci.grantSnapshot.grant, scope: ci.grantSnapshot.scope, project: ci.grantSnapshot.project ?? null,
          from: ci.grantSnapshot.from, until: ci.grantSnapshot.until, retainIssued: ci.grantSnapshot.retainIssued,
        } : null,
      })),
      seats: c.seatRefs.map(ref => {
        const s = this.ledger.seats.get(ref);
        if (!s) return null;
        const cfg = this.store.rooms.find(r => r.room === s.room && r.slot === s.slot);
        return {
          ref: s.ref, room: s.room, slot: s.slot, researcher: s.researcher, itemKeys: s.itemKeys,
          peerClaim: s.peerClaim ?? null,
          windowFrom: cfg?.from ?? null, windowTo: cfg?.to ?? null, capacity: cfg?.capacity ?? null,
        };
      }).filter(Boolean),
      credentials: [...this.ledger.credentials.values()].filter(cr => cr.caseId === c.id).map(cr => this.credentialView(cr)),
    };
  }

  credentialView(cr: ClaimCredential): CredentialView {
    return {
      id: cr.id, token: cr.token, holdRef: cr.holdRef, caseId: cr.caseId, researcher: cr.researcher,
      room: cr.room, slot: cr.slot, issuedAt: cr.issuedAt, basis: cr.basis, items: cr.items,
      consumed: cr.consumed,
    };
  }

  getCredential(id: string): CredentialView {
    const cr = this.ledger.credentials.get(id);
    if (!cr) throw new HttpError(404, 'CREDENTIAL_NOT_FOUND', `领取凭据 ${id} 不存在`);
    return this.credentialView(cr);
  }

  verifyCredentialToken(token: string): { valid: boolean; credential: CredentialView | null; payload?: unknown } {
    const dot = token.lastIndexOf('.');
    if (dot <= 0) return { valid: false, credential: null };
    const payloadB64 = token.slice(0, dot);
    if (!verifyTokenSignature(token, this.secret)) return { valid: false, credential: null };
    let payload: { cid: string } & Record<string, unknown>;
    try { payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8')); }
    catch { return { valid: false, credential: null }; }
    const cr = this.ledger.credentials.get(payload.cid);
    return { valid: !!cr, credential: cr ? this.credentialView(cr) : null, payload };
  }

  consumeCredential(id: string, body: { at?: string; note?: string } = {}): CredentialView {
    const cr = this.ledger.credentials.get(id);
    if (!cr) throw new HttpError(404, 'CREDENTIAL_NOT_FOUND', `领取凭据 ${id} 不存在`);
    cr.consumed.push({ at: iso(this.atOf(body.at)), note: body.note });
    this.ledger.event('credential-consumed', { id, count: cr.consumed.length }, id);
    return this.credentialView(cr);
  }

  registerCitation(input: { uri: string; accessedAt?: string; researcher?: string; note?: string; credentialId?: string }): CitationRecord {
    const rec: CitationRecord = {
      id: randomId('CIT'), uri: input.uri, accessedAt: iso(this.atOf(input.accessedAt)),
      researcher: input.researcher, note: input.note, credentialId: input.credentialId,
      createdAt: iso(this.clock()),
    };
    this.ledger.citations.set(rec.id, rec);
    this.ledger.event('citation-registered', { id: rec.id, uri: rec.uri, accessedAt: rec.accessedAt }, rec.id);
    return rec;
  }

  listCitations(): CitationRecord[] {
    return [...this.ledger.citations.values()];
  }

  /** 核对旧引用：该 URI 在查阅日期指向哪个刊物版本，以及申请者的原使用依据。 */
  async checkCitation(input: { uri: string; at?: string; credentialId?: string }): Promise<CitationCheck> {
    const at = this.atOf(input.at);
    const sel = await this.selectAt(input.uri, at);
    const report: CitationCheck = {
      uri: input.uri, at: iso(at),
      resolution: sel?.row ? { object: sel.urn, objectId: sel.objectId, rowFrom: sel.row.from, rowTo: sel.row.to } : null,
      selectedVersion: sel?.version ?? null,
      mementoPath: sel?.version && sel.objectId ? this.mementoPath(sel.objectId, sel.version) : null,
      verified: false, basis: null,
    };
    if (input.credentialId) {
      const cred = this.ledger.credentials.get(input.credentialId);
      if (!cred) throw new HttpError(404, 'CREDENTIAL_NOT_FOUND', `凭据 ${input.credentialId} 不存在`);
      const covers = cred.items.filter(i => i.object === sel?.urn && i.version === sel?.version);
      report.basis = {
        credentialId: cred.id, token: cred.token, researcher: cred.researcher, issuedAt: cred.issuedAt,
        holdRef: cred.holdRef, room: cred.room, slot: cred.slot,
        matchesSelectedVersion: covers.length > 0,
        coveredKeys: covers.map(i => i.key),
        grants: [...new Set(cred.items.map(i => i.grantId).filter(Boolean))] as string[],
      };
      report.verified = !!sel?.version && covers.length > 0;
    } else {
      report.verified = !!sel?.version;
    }
    return report;
  }

  // -- 拆合决定、新扫描与合法替代 ---------------------------------------------

  listSplits(): SplitDecisionRecord[] {
    return [...this.ledger.splits.values()];
  }

  async confirmSplit(input: { evidence: string; childId: string; oldLogical?: string; by: string; at?: string }): Promise<SplitDecisionRecord> {
    const key = [...this.ledger.splits.keys()].find(k => k.startsWith(`${input.evidence}|${input.childId}|`)
      && (!input.oldLogical || k.endsWith(`|${input.oldLogical}`)));
    const sp = key ? this.ledger.splits.get(key)! : null;
    if (!sp) throw new HttpError(404, 'SPLIT_NOT_FOUND', `拆合凭据 ${input.evidence}/${input.childId} 不存在`);
    const loc = this.store.findLogical(sp.oldId, sp.revision, sp.oldLogical);
    const v = loc ? await this.store.verifyLocation(loc) : null;
    sp.verified = !!v?.ok;
    sp.verifyReasons = v?.reasons ?? ['源逻辑项缺失'];
    if (!sp.confirmations.includes(input.by)) sp.confirmations.push(input.by);
    const at = this.atOf(input.at);
    const effective = parseTime(sp.effective) ?? at;
    sp.status = sp.verified && sp.confirmations.includes(sp.childOwner)
      ? (at.getTime() >= effective.getTime() ? 'EFFECTIVE' : 'CONFIRMED')
      : 'REGISTERED';
    sp.updatedAt = iso(this.clock());
    this.ledger.event('split-confirmed', { evidence: sp.evidence, childId: sp.childId, by: input.by, status: sp.status, verified: sp.verified }, sp.evidence);
    return sp;
  }

  registerScan(input: {
    id?: string; object: string; version: string; logical: string;
    content?: string; contentBase64?: string; sha512?: string; sourceUrl?: string; note?: string;
  }): ScanRecord {
    const buf = input.contentBase64 ? Buffer.from(input.contentBase64, 'base64')
      : input.content !== undefined ? Buffer.from(input.content, 'utf-8') : Buffer.alloc(0);
    const digest = sha512Hex(buf);
    if (input.sha512 && input.sha512 !== digest) {
      throw new HttpError(422, 'SCAN_DIGEST_MISMATCH', `新扫描摘要 ${digest} 与申报 ${input.sha512} 不一致`);
    }
    const rec: ScanRecord = {
      id: input.id ?? randomId('SCAN'), object: input.object, objectId: this.store.object(input.object)?.objectId ?? input.object,
      version: input.version, logical: input.logical, sha512: digest, bytes: buf,
      sourceUrl: input.sourceUrl, registeredAt: iso(this.clock()), note: input.note,
    };
    this.ledger.scans.set(rec.id, rec);
    this.ledger.event('scan-registered', { id: rec.id, object: rec.object, version: rec.version, logical: rec.logical, digest }, rec.id);
    return rec;
  }

  /**
   * 选用“确定为同一版本”的新扫描替代缺项。严格约束：替代必须同对象同版次，
   * 仅可用于具体交付；不得改写 references 归属或旧引用解析。
   */
  applySubstitution(input: {
    caseId?: string; itemKey?: string;
    requested: { object: string; version: string; logical: string };
    alternative: { scanId?: string; object?: string; version?: string; logical?: string; sha512?: string; evidence: string };
    chosenBy: string; at?: string;
  }): SubstitutionRecord {
    const reqObj = this.store.object(input.requested.object);
    if (!reqObj) throw new HttpError(422, 'UNKNOWN_OBJECT', `请求对象 ${input.requested.object} 不存在`);
    const requestedLoc = this.store.findLogical(reqObj.objectId, input.requested.version, input.requested.logical);
    if (!requestedLoc) throw new HttpError(422, 'REQUESTED_ITEM_MISSING', '被替代的缺项不在 OCFL 版本状态中');
    let altDigest = input.alternative.sha512 ?? '';
    let altObject = input.alternative.object ?? input.requested.object;
    let altVersion = input.alternative.version ?? input.requested.version;
    let altLogical = input.alternative.logical ?? input.requested.logical;
    if (input.alternative.scanId) {
      const scan = this.ledger.scans.get(input.alternative.scanId);
      if (!scan) throw new HttpError(404, 'SCAN_NOT_FOUND', `新扫描 ${input.alternative.scanId} 不存在`);
      altDigest = scan.sha512; altObject = scan.object; altVersion = scan.version; altLogical = scan.logical;
    }
    // 同一版本约束：不能用新旧版拼替代。
    if (altObject !== input.requested.object || altVersion !== input.requested.version) {
      throw new HttpError(409, 'NOT_SAME_VERSION', '替代内容必须确定为同一对象同一版次的新扫描；不得跨版本拼合');
    }
    if (!/^[a-f0-9]{128}$/.test(altDigest)) throw new HttpError(422, 'BAD_DIGEST', '替代摘要必须是 SHA-512 hex');
    const rec: SubstitutionRecord = {
      id: randomId('SUB'), caseId: input.caseId, itemKey: input.itemKey,
      requested: { object: input.requested.object, objectId: reqObj.objectId, version: input.requested.version, logical: input.requested.logical },
      alternative: { scanId: input.alternative.scanId, object: altObject, objectId: reqObj.objectId, version: altVersion, logical: altLogical, sha512: altDigest, sameVersion: true, evidence: input.alternative.evidence },
      chosenBy: input.chosenBy, at: iso(this.atOf(input.at)), status: 'APPLIED',
    };
    this.ledger.substitutions.set(rec.id, rec);
    if (input.caseId && input.itemKey) {
      const c = this.ledger.cases.get(input.caseId);
      const ci = c?.items.find(i => i.key === input.itemKey);
      if (ci) { ci.substitutionId = rec.id; ci.deliveredDigest = altDigest; }
    }
    this.ledger.event('substitution-applied', { id: rec.id, requested: rec.requested, alternative: rec.alternative, chosenBy: input.chosenBy }, input.caseId);
    return rec;
  }

  // -- 公开镜像编排与 ResourceSync --------------------------------------------

  async mirrorReplicate(input: {
    ref?: string; object: string; version: string; logical: string; drop?: boolean;
  }): Promise<MirrorView & { deduplicated?: boolean }> {
    const at = this.clock();
    const loc = this.store.findLogical(input.object, input.version, input.logical);
    if (!loc) throw new HttpError(422, 'LOGICAL_NOT_FOUND', `${input.version}/${input.logical} 不存在`);
    const st = await this.versionStatus(loc.objectId, loc.version, at);
    const ev = st.items.find(e => e.loc.logical === loc.logical);
    if (!ev?.allowed) {
      throw new HttpError(403, 'SCOPE_NOT_PUBLIC', `该逻辑项当前不在公开范围或未完整核验，不能向镜像新领：${ev?.reason ?? '未知'}`, { reason: ev?.reason });
    }
    const request: ReplicaRequest = { object: loc.urn, version: loc.version, logical: loc.logical, sha512: loc.digest, audience: 'public' };
    const dedupKey = `${request.object}|${request.version}|${request.logical}|${request.sha512}`;
    const dup = [...this.ledger.mirrors.values()].find(m =>
      m.status !== 'WITHDRAWN' && `${m.request.object}|${m.request.version}|${m.request.logical}|${m.request.sha512}` === dedupKey);
    if (dup) {
      const fresh = await this.peers.mirror.getReplica(dup.ref).catch(() => null);
      if (fresh) dup.status = fresh.status;
      this.ledger.event('mirror-dedup', { ref: dup.ref });
      return { ...this.mirrorView(dup.ref), deduplicated: true };
    }
    const ref = input.ref?.trim() || randomId('MR');
    if (this.ledger.mirrors.has(ref)) throw new HttpError(409, 'MIRROR_REF_EXISTS', `镜像预留号 ${ref} 已存在`);
    let rec: MirrorAssignment;
    try {
      const r = await this.peers.mirror.putReplica(ref, request, { drop: !!input.drop });
      rec = { ref, request, status: r.value.status, createdAt: iso(this.clock()), updatedAt: iso(this.clock()) };
      if (r.lost) rec.recovered = true;
      this.ledger.mirrors.set(ref, rec);
    } catch (e) {
      if (e instanceof HttpError && e.code === 'MIRROR_CONFLICT') {
        throw new HttpError(409, 'MIRROR_QUOTA_OR_KEY', '镜像端拒绝预留：封存配额为 2（待核实仍占额、已撤回不占）或同键冲突', e.details);
      }
      throw e;
    }
    try {
      const buf = await this.store.readPhysical(loc.objectId, loc.physical);
      const cr = await this.peers.mirror.putContent(ref, buf);
      if (cr.value.status === 'VERIFIED') rec.status = 'VERIFIED';
      rec.deliveredAt = iso(this.clock());
      rec.updatedAt = rec.deliveredAt;
      if (cr.lost) rec.recovered = true;
    } catch (e) {
      this.ledger.event('mirror-content-pending', { ref, error: (e as Error).message }, ref);
    }
    this.ledger.event('mirror-replicated', { ref, status: rec.status }, ref);
    return this.mirrorView(ref);
  }

  async mirrorDeliver(ref: string, opts: { drop?: boolean } = {}): Promise<MirrorView> {
    const rec = this.requireMirror(ref);
    if (rec.status === 'WITHDRAWN') throw new HttpError(409, 'MIRROR_WITHDRAWN', '已撤回的镜像 ID 不能再交付');
    const loc = this.store.findLogical(rec.request.object, rec.request.version, rec.request.logical);
    if (!loc) throw new HttpError(500, 'SOURCE_MISSING', '预留对应的源逻辑项缺失');
    const buf = await this.store.readPhysical(loc.objectId, loc.physical);
    const r = await this.peers.mirror.putContent(ref, buf, opts);
    rec.status = r.value.status === 'VERIFIED' ? 'VERIFIED' : rec.status;
    rec.deliveredAt = iso(this.clock());
    rec.updatedAt = rec.deliveredAt;
    if (r.lost) rec.recovered = true;
    this.ledger.event('mirror-delivered', { ref, status: rec.status }, ref);
    return this.mirrorView(ref);
  }

  async withdrawMirror(ref: string, opts: { drop?: boolean } = {}): Promise<MirrorView> {
    const rec = this.requireMirror(ref);
    const r = await this.peers.mirror.withdraw(ref, opts);
    rec.status = 'WITHDRAWN';
    rec.withdrawnAt = iso(this.clock());
    rec.recycleConfirmed = r.value.status === 'WITHDRAWN';
    rec.recovered = r.lost;
    rec.updatedAt = rec.withdrawnAt;
    this.ledger.event('mirror-withdraw-confirmed', { ref, confirmed: rec.recycleConfirmed, lost: r.lost }, ref);
    return this.mirrorView(ref);
  }

  async listMirrors(reconcile = false): Promise<MirrorView[]> {
    const out: MirrorView[] = [];
    for (const ref of this.ledger.mirrors.keys()) {
      if (reconcile) {
        const rec = this.ledger.mirrors.get(ref)!;
        const p = await this.peers.mirror.getReplica(ref).catch(() => null);
        if (p) {
          rec.status = p.status;
          if (p.status === 'WITHDRAWN') { rec.recycleConfirmed = true; rec.withdrawnAt ??= iso(this.clock()); }
        }
      }
      out.push(this.mirrorView(ref));
    }
    return out;
  }

  private requireMirror(ref: string): MirrorAssignment {
    const m = this.ledger.mirrors.get(ref);
    if (!m) throw new HttpError(404, 'MIRROR_NOT_FOUND', `镜像预留 ${ref} 不在本馆编排台账`);
    return m;
  }

  mirrorView(ref: string): MirrorView {
    const m = this.requireMirror(ref);
    return {
      ref: m.ref, request: m.request, status: m.status, createdAt: m.createdAt, updatedAt: m.updatedAt,
      deliveredAt: m.deliveredAt ?? null, withdrawnAt: m.withdrawnAt ?? null,
      recycleConfirmed: !!m.recycleConfirmed, recovered: !!m.recovered, dedupOf: m.dedupOf ?? null, note: m.note ?? null,
    };
  }

  async publicationWithdraw(input: { object: string; reason?: string; at?: string; mirrorRef?: string; drop?: boolean }) {
    const decision = await this.addAccessDecision({
      object: input.object, scope: 'public', action: 'withdraw', reason: input.reason ?? '馆方撤出公开部分', at: input.at,
    });
    let mirror: MirrorView | null = null;
    if (input.mirrorRef) mirror = await this.withdrawMirror(input.mirrorRef, { drop: input.drop });
    return { decision, mirror };
  }

  async resourceListXml(baseUrl: string): Promise<string> {
    const at = this.clock();
    const resources: RsResource[] = [];
    for (const obj of this.store.objects.values()) {
      for (const [version, meta] of Object.entries(obj.inventory.versions)) {
        const st = await this.versionStatus(obj.objectId, version, at);
        for (const e of st.allowed) {
          resources.push({
            loc: this.abs(baseUrl, this.contentPath(obj.objectId, version, e.loc.logical)),
            lastmod: parseTime(meta.created) ?? at, hash: `sha512:${e.loc.digest}`, change: 'created',
          });
        }
      }
    }
    return renderResourceList(resources);
  }

  changeListXml(baseUrl: string): string {
    return renderChangeList(this.ledger.syncEvents, e => this.syncEventUrl(baseUrl, e));
  }

  sourceDescriptionXml(baseUrl: string): string {
    return renderSourceDescription(baseUrl);
  }

  private syncEventUrl(baseUrl: string, e: { object?: string; version?: string; logical?: string }): string {
    const obj = e.object ? this.store.object(e.object) : undefined;
    const oid = obj?.objectId ?? e.object ?? 'unknown';
    return this.abs(baseUrl, this.contentPath(oid, e.version ?? 'v1', e.logical ?? ''));
  }

  // -- OAI-PMH ---------------------------------------------------------------

  listOaiRecords(): OaiCatalogRecord[] {
    return [...this.ledger.oaiRecords.values()];
  }

  upsertOaiRecord(input: {
    identifier: string; objectUrn?: string; set?: string; title: string; description: string;
    created?: string; modified?: string; publishAt?: string; verified?: boolean;
  }): OaiCatalogRecord {
    const nowIso = iso(this.clock());
    const existing = this.ledger.oaiRecords.get(input.identifier);
    const rec: OaiCatalogRecord = existing ?? {
      identifier: input.identifier, objectUrn: input.objectUrn ?? 'urn:archive:unknown',
      set: input.set ?? 'district-east', title: input.title, description: input.description,
      created: input.created ?? nowIso, modified: input.modified ?? nowIso, verified: input.verified ?? true,
    };
    rec.title = input.title; rec.description = input.description;
    if (input.objectUrn) rec.objectUrn = input.objectUrn;
    if (input.set) rec.set = input.set;
    if (input.modified) rec.modified = input.modified;
    else if (!existing) rec.modified = nowIso;
    else rec.modified = nowIso; // 更正产生新 datestamp
    if (input.publishAt !== undefined) rec.publishAt = input.publishAt;
    if (input.verified !== undefined) rec.verified = input.verified;
    this.ledger.oaiRecords.set(rec.identifier, rec);
    this.ledger.event('oai-record-upsert', { identifier: rec.identifier, modified: rec.modified }, rec.identifier);
    return rec;
  }

  withdrawOaiRecord(identifier: string, body: { at?: string; reason?: string } = {}): OaiCatalogRecord {
    const r = this.ledger.oaiRecords.get(identifier);
    if (!r) throw new HttpError(404, 'OAI_RECORD_NOT_FOUND', `OAI 标识 ${identifier} 不存在`);
    const at = iso(this.atOf(body.at));
    r.deleted = true; r.withdrawnAt = at; r.modified = at;
    this.ledger.event('oai-record-deleted', { identifier, at, reason: body.reason ?? null }, identifier);
    return r;
  }

  invalidateOaiRound(token: string, reason?: string): OaiRound {
    const round = this.ledger.oaiRounds.get(token);
    if (!round) throw new HttpError(404, 'OAI_ROUND_NOT_FOUND', `采收轮 ${token} 不存在或已过期`);
    round.invalid = reason ?? '轮次因目录变动无法继续';
    this.ledger.event('oai-round-invalidated', { token, reason: round.invalid });
    return round;
  }

  listOaiRounds(): OaiRound[] {
    return [...this.ledger.oaiRounds.values()];
  }

  private oaiBoundary(q: URLSearchParams): { from: Date | null; until: Date | null } {
    const norm = (v: string | null, endOfDay: boolean): Date | null => {
      if (!v) return null;
      let d = parseTime(v);
      if (!d && /^\d{4}-\d{2}-\d{2}$/.test(v.trim())) d = new Date(`${v.trim()}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`);
      if (!d) throw new HttpError(400, 'BAD_ARGUMENT', `非法 OAI 日期: ${v}`);
      return d;
    };
    return { from: norm(q.get('from'), false), until: norm(q.get('until'), true) };
  }

  private oaiStamp(r: OaiCatalogRecord): Date {
    return parseTime(r.deleted ? r.withdrawnAt ?? r.modified : r.modified) ?? this.clock();
  }

  private oaiVisible(r: OaiCatalogRecord, now: Date): boolean {
    if (!r.verified) return false;
    if (r.publishAt) {
      const p = parseTime(r.publishAt);
      if (p && now.getTime() < p.getTime()) return false; // 整组延迟发布：到期且已核实才进入
    }
    return true;
  }

  private publicRestricted(urn: string, at: Date): boolean {
    return !!decisionBlocks([...this.ledger.accessDecisions.values()], urn, 'public', at);
  }

  async handleOai(q: URLSearchParams, baseUrl: string): Promise<{ status: number; contentType: string; body: string }> {
    const at = this.clock();
    const verb = q.get('verb');
    const token = q.get('resumptionToken');
    const xml = (body: string, status = 200) => ({ status, contentType: 'text/xml; charset=utf-8', body });
    const err = (code: string, msg: string, v: string | null = verb) => xml(oaiError(code, msg, v, baseUrl, at));
    if (token) return this.oaiContinue(token, verb, baseUrl, at);
    if (!verb) return err('badVerb', '缺少 verb 参数', null);
    switch (verb) {
      case 'Identify': return xml(renderIdentify(baseUrl, at));
      case 'ListMetadataFormats': return xml(renderMetadataFormats(at, baseUrl));
      case 'ListSets': return xml(renderSets(at, baseUrl));
      case 'GetRecord': {
        const id = q.get('identifier');
        const prefix = q.get('metadataPrefix') ?? 'oai_dc';
        if (!id) return err('badArgument', 'GetRecord 需要 identifier');
        if (prefix !== 'oai_dc') return err('cannotDisseminateFormat', `不支持的元数据格式 ${prefix}`);
        const r = this.ledger.oaiRecords.get(id);
        if (!r) return err('idDoesNotExist', `标识 ${id} 不存在`);
        const include = !r.deleted && !r.summaryWithheld && !this.publicRestricted(r.objectUrn, at);
        return xml(renderGetRecord(r, include, this.currentPublicUri(r.objectUrn, at) ?? undefined, at, baseUrl));
      }
      case 'ListIdentifiers':
      case 'ListRecords':
        return this.oaiList(verb, q, baseUrl, at);
      default:
        return err('badVerb', `不支持的 verb: ${verb}`);
    }
  }

  private oaiList(verb: string, q: URLSearchParams, baseUrl: string, at: Date) {
    const prefix = q.get('metadataPrefix');
    if (!prefix) return Promise.resolve(this.oaiErrorResponse('badArgument', 'List* 需要 metadataPrefix', verb, baseUrl, at));
    if (prefix !== 'oai_dc') return Promise.resolve(this.oaiErrorResponse('cannotDisseminateFormat', `不支持的元数据格式 ${prefix}`, verb, baseUrl, at));
    const set = q.get('set');
    if (set && set !== 'district-east') return Promise.resolve(this.oaiErrorResponse('badSet', `未知 set: ${set}（set 只能是当前编目区域）`, verb, baseUrl, at));
    let bounds: { from: Date | null; until: Date | null };
    try { bounds = this.oaiBoundary(q); }
    catch (e) {
      if (e instanceof HttpError) return Promise.resolve(this.oaiErrorResponse(e.code === 'BAD_ARGUMENT' ? 'badArgument' : 'badArgument', e.message, verb, baseUrl, at));
      throw e;
    }
    const pageSize = Math.min(200, Math.max(1, Number(q.get('pageSize') ?? 50) || 50));
    const recs = [...this.ledger.oaiRecords.values()]
      .filter(r => this.oaiVisible(r, at))
      .filter(r => !set || r.set === set)
      .filter(r => {
        const s = this.oaiStamp(r).getTime();
        if (bounds.from && s < bounds.from.getTime()) return false;
        if (bounds.until && s > bounds.until.getTime()) return false;
        return true;
      })
      .sort((a, b) => this.oaiStamp(a).getTime() - this.oaiStamp(b).getTime() || a.identifier.localeCompare(b.identifier));
    const ids = recs.map(r => r.identifier);
    if (!ids.length) return Promise.resolve(this.oaiErrorResponse('noRecordsMatch', '该 from/until/set 边界内没有记录', verb, baseUrl, at));
    const tokenId = randomId('RT');
    const round: OaiRound = {
      token: tokenId, mode: verb === 'ListRecords' ? 'records' : 'identifiers',
      query: { from: q.get('from') ?? undefined, until: q.get('until') ?? undefined, set: set ?? undefined, prefix, pageSize },
      ids, cursor: 0, createdAt: Date.now(), expiresAt: Date.now() + 3600_000,
    };
    this.ledger.oaiRounds.set(tokenId, round);
    return Promise.resolve(this.oaiPage(round, baseUrl, at));
  }

  private oaiErrorResponse(code: string, msg: string, verb: string, baseUrl: string, at: Date) {
    return { status: 200, contentType: 'text/xml; charset=utf-8', body: oaiError(code, msg, verb, baseUrl, at) };
  }

  private oaiContinue(token: string, verb: string | null, baseUrl: string, at: Date) {
    const round = this.ledger.oaiRounds.get(token);
    if (!round) return this.oaiErrorResponse('badResumptionToken', 'resumptionToken 无效或本馆无此采收轮', verb, baseUrl, at);
    if (round.invalid) return this.oaiErrorResponse('badResumptionToken', `采收轮已按变动失效：${round.invalid}；请以初始参数重新采收`, verb, baseUrl, at);
    if (Date.now() > round.expiresAt) {
      this.ledger.oaiRounds.delete(token);
      return this.oaiErrorResponse('badResumptionToken', 'resumptionToken 已过期', verb, baseUrl, at);
    }
    return Promise.resolve(this.oaiPage(round, baseUrl, at));
  }

  private oaiPage(round: OaiRound, baseUrl: string, at: Date) {
    const start = round.cursor;
    const sliceIds = round.ids.slice(start, start + round.query.pageSize);
    round.cursor = start + sliceIds.length;
    const recs = sliceIds.map(id => this.ledger.oaiRecords.get(id)).filter((r): r is OaiCatalogRecord => !!r);
    const hasMore = round.cursor < round.ids.length;
    const page: OaiPage = {
      records: recs, cursor: round.cursor, completeListSize: round.ids.length,
      token: hasMore ? round.token : undefined, expiration: new Date(round.expiresAt),
      includeSummary: (r) => !r.deleted && !r.summaryWithheld && !this.publicRestricted(r.objectUrn, at),
      publicUri: (r) => this.currentPublicUri(r.objectUrn, at) ?? undefined,
    };
    const verb = round.mode === 'records' ? 'ListRecords' : 'ListIdentifiers';
    return { status: 200, contentType: 'text/xml; charset=utf-8', body: renderListRecords(page, verb, at, baseUrl) };
  }

  // -- 统一责任查询与健康 ----------------------------------------------------

  async statusQuery(q: { handoff?: string; object?: string; reference?: string; id?: string }, baseUrl?: string): Promise<unknown> {
    if (q.handoff) return { kind: 'handoff', handoff: this.handoffView(q.handoff), rework: this.listRework({ handoffRef: q.handoff }), supplements: this.listSupplements({ handoffRef: q.handoff }) };
    if (q.reference) {
      const at = this.clock();
      const sel = await this.selectAt(q.reference, at);
      const rows = this.store.references.filter(r => r.uri === q.reference);
      return {
        kind: 'reference', uri: q.reference, at: iso(at),
        rows: rows.map(r => ({ object: r.object, from: r.from, to: r.to || null })),
        current: sel ? { object: sel.urn, version: sel.version, memento: sel.version && sel.objectId ? this.abs(baseUrl ?? 'http://127.0.0.1', this.mementoPath(sel.objectId, sel.version)) : null } : null,
        timeMap: baseUrl ? this.abs(baseUrl, `${q.reference}/time-map`) : `${q.reference}/time-map`,
      };
    }
    if (q.object) {
      const obj = this.store.object(q.object);
      if (!obj) throw new HttpError(404, 'OBJECT_NOT_FOUND', `馆藏标识 ${q.object} 未知`);
      const custody = [...this.ledger.custody.values()].filter(c => c.objectId === obj.objectId || c.object === obj.urn);
      const handoffs = this.listHandoffs().filter(h => h.objectId === obj.objectId);
      return {
        kind: 'object', object: obj.urn, objectId: obj.objectId, head: obj.inventory.head,
        versions: Object.entries(obj.inventory.versions).map(([v, m]) => ({ version: v, created: m.created })),
        custody: custody.map(c => ({ version: c.version, logical: c.logical, owner: c.owner, receiptRef: c.receiptRef, announced: c.announced, digest: c.digest })),
        references: this.store.references.filter(r => r.object === obj.urn),
        crosswalk: this.store.crosswalk.filter(c => c.oldId === obj.objectId),
        handoffs: handoffs.map(h => ({ ref: h.ref, status: h.status, parts: h.parts, peerAccepted: h.peerAccepted, finalized: h.finalized })),
        openSupplements: this.listSupplements({ object: obj.urn }).filter(s => s.status === 'OPEN'),
        openRework: this.listRework({ object: obj.urn }).filter(r => r.status === 'OPEN'),
        splits: this.listSplits().filter(s => s.oldId === obj.objectId),
      };
    }
    if (q.id) {
      const cred = this.ledger.credentials.get(q.id);
      if (cred) return { kind: 'credential', credential: this.credentialView(cred) };
      const c = this.ledger.cases.get(q.id);
      if (c) return { kind: 'case', case: this.caseView(q.id) };
      const sup = this.ledger.supplements.get(q.id);
      if (sup) return { kind: 'supplement', supplement: sup };
      const rw = this.ledger.rework.get(q.id);
      if (rw) return { kind: 'rework', rework: rw };
      const mir = this.ledger.mirrors.get(q.id);
      if (mir) return { kind: 'mirror', mirror: this.mirrorView(q.id) };
      const cit = this.ledger.citations.get(q.id);
      if (cit) return { kind: 'citation', citation: cit };
      throw new HttpError(404, 'NOT_FOUND', `未找到标识 ${q.id} 对应的责任记录`);
    }
    throw new HttpError(400, 'BAD_QUERY', '需要 handoff、object、reference 或 id 参数之一');
  }

  async health(): Promise<{ ok: boolean; at: string; peers: Record<string, { reachable: boolean }> }> {
    const probe = async (fn: () => Promise<unknown>) => {
      try { await fn(); return { reachable: true }; } catch { return { reachable: false }; }
    };
    const [archive, reading, mirror] = await Promise.all([
      probe(() => this.peers.archive.getHandoff('__health__')),
      probe(() => this.peers.reading.getHold('__health__')),
      probe(() => this.peers.mirror.getReplica('__health__')),
    ]);
    return { ok: true, at: iso(this.clock()), peers: { archive: archive, reading, mirror } };
  }

  manifest(baseUrl: string) {
    return {
      service: '地方报纸跨馆办理服务',
      version: '1.0.0',
      at: iso(this.clock()),
      protocols: {
        memento: [
          `GET ${baseUrl}/press/old9`, `GET ${baseUrl}/press/new9  (Accept-Datetime 时间协商)`,
          `GET ${baseUrl}/press/{uri}/time-map (application/link-format)`,
          `GET ${baseUrl}/memento/{objectId}/{version}`,
          `GET ${baseUrl}/public/{objectId}/{version}/{logical...}`,
        ],
        oaiPmh: `GET ${baseUrl}/oai?verb=Identify|ListSets|ListMetadataFormats|GetRecord|ListIdentifiers|ListRecords`,
        resourceSync: [
          `GET ${baseUrl}/.well-known/resourcesync`,
          `GET ${baseUrl}/resource-sync/resource-list`,
          `GET ${baseUrl}/resource-sync/change-list`,
        ],
        admin: '/api/v1/（handoffs、supplements、rework、research-requests、claims、citations、splits、scans、substitutions、mirror、oai、status）',
      },
      peers: { archive: this.peers.archive.intakeBase, reading: this.peers.reading.base, mirror: this.peers.mirror.base },
    };
  }
}

export type HandoffView = ReturnType<CrossArchiveService['handoffView']>;
export type ResearchCaseView = ReturnType<CrossArchiveService['caseView']>;
export type CredentialView = ReturnType<CrossArchiveService['credentialView']>;
export type MirrorView = ReturnType<CrossArchiveService['mirrorView']>;
export interface CitationCheck {
  uri: string; at: string;
  resolution: { object: string; objectId: string; rowFrom: string; rowTo: string } | null;
  selectedVersion: string | null; mementoPath: string | null;
  verified: boolean;
  basis: {
    credentialId: string; token: string; researcher: string; issuedAt: string; holdRef: string;
    room: string; slot: string; matchesSelectedVersion: boolean; coveredKeys: string[]; grants: string[];
  } | null;
}
