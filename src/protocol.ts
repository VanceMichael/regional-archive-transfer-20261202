// 公开标准子集的报文渲染：RFC 7089 application/link-format、OAI-PMH 2.0、
// ResourceSync 1.0 资源/变更清单。全部为无外部依赖的字符串模板。
import { httpDate, oaiDatestamp, type OaiCatalogRecord, type SyncEvent } from './core.ts';

export function xmlEscape(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

// ---------------------------------------------------------------------------
// RFC 7089 TimeMap（application/link-format）
// ---------------------------------------------------------------------------

export interface LinkEntry {
  url: string;
  rel: 'original' | 'memento' | 'timegate' | 'timemap';
  datetime?: Date;
  extra?: Record<string, string>;
}

export function renderLinkFormat(entries: LinkEntry[]): string {
  return entries.map(e => {
    const params: string[] = [`rel="${e.rel}"`];
    // 合成馆约统一使用 UTC 秒级 ISO（与 OAI datestamp 同粒度）。
    if (e.datetime) params.push(`datetime="${oaiDatestamp(e.datetime)}"`);
    for (const [k, v] of Object.entries(e.extra ?? {})) params.push(`${k}="${v}"`);
    return `<${e.url}>; ${params.join('; ')}`;
  }).join(',\n') + '\n';
}

/** 构造 RFC 7089 Link 头（与 link-format 同源参数）。 */
export function linkHeader(entries: LinkEntry[]): string {
  return entries.map(e => {
    const params: string[] = [`rel="${e.rel}"`];
    if (e.datetime) params.push(`datetime="${httpDate(e.datetime)}"`);
    return `<${e.url}>; ${params.join('; ')}`;
  }).join(', ');
}

// ---------------------------------------------------------------------------
// OAI-PMH 2.0
// ---------------------------------------------------------------------------

const OAI_NS = 'http://www.openarchives.org/OAI/2.0/';
const OAI_SCHEMA = 'http://www.openarchives.org/OAI/2.0/OAI-PMH.xsd';
const DC_NS = 'http://purl.org/dc/elements/1.1/';
const OAI_DC_NS = 'http://www.openarchives.org/OAI/2.0/oai_dc/';
const OAI_DC_SCHEMA = 'http://www.openarchives.org/OAI/2.0/oai_dc.xsd';

export function oaiEnvelope(verb: string | null, baseUrl: string, body: string, at: Date): string {
  const requestAttr = verb ? ` verb="${xmlEscape(verb)}"` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<OAI-PMH xmlns="${OAI_NS}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="${OAI_NS} ${OAI_SCHEMA}">
  <responseDate>${oaiDatestamp(at)}</responseDate>
  <request${requestAttr}>${xmlEscape(baseUrl)}/oai</request>
${body}
</OAI-PMH>`;
}

export function oaiError(code: string, message: string, verb: string | null, baseUrl: string, at: Date): string {
  return oaiEnvelope(verb, baseUrl, `  <error code="${xmlEscape(code)}">${xmlEscape(message)}</error>`, at);
}

export function renderIdentify(baseUrl: string, at: Date): string {
  return oaiEnvelope('Identify', baseUrl, `  <Identify>
    <repositoryName>地方报纸跨馆联合目录（合成演练）</repositoryName>
    <baseURL>${xmlEscape(baseUrl)}/oai</baseURL>
    <protocolVersion>2.0</protocolVersion>
    <adminEmail>archive@example.local</adminEmail>
    <earliestDatestamp>2026-09-15T10:00:00Z</earliestDatestamp>
    <granularity>YYYY-MM-DDThh:mm:ssZ</granularity>
    <deletedRecord>persistent</deletedRecord>
    <compression>none</compression>
    <description>
      <oai_dc:dc xmlns:oai_dc="${OAI_DC_NS}" xmlns:dc="${DC_NS}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="${OAI_DC_NS} ${OAI_DC_SCHEMA}">
        <dc:title>地方报纸跨馆联合目录</dc:title>
      </oai_dc:dc>
    </description>
  </Identify>`, at);
}

export function renderMetadataFormats(at: Date, baseUrl: string): string {
  return oaiEnvelope('ListMetadataFormats', baseUrl, `  <ListMetadataFormats>
    <metadataFormat>
      <metadataPrefix>oai_dc</metadataPrefix>
      <schema>${OAI_DC_SCHEMA}</schema>
      <metadataNamespace>${OAI_DC_NS}</metadataNamespace>
    </metadataFormat>
  </ListMetadataFormats>`, at);
}

export function renderSets(at: Date, baseUrl: string): string {
  // set 只能是当前编目区域。
  return oaiEnvelope('ListSets', baseUrl, `  <ListSets>
    <set>
      <setSpec>district-east</setSpec>
      <setName>东部区域编目区</setName>
      <setDescription>
        <oai_dc:dc xmlns:oai_dc="${OAI_DC_NS}" xmlns:dc="${DC_NS}">
          <dc:description>两家区域档案馆移交联合馆的当前编目区域</dc:description>
        </oai_dc:dc>
      </setDescription>
    </set>
  </ListSets>`, at);
}

export function renderRecordHeader(r: OaiCatalogRecord, at?: string): string {
  const stamp = r.deleted ? (r.withdrawnAt ?? r.modified) : r.modified;
  const status = r.deleted ? ` status="deleted"` : '';
  void at;
  return `    <header${status}>
      <identifier>${xmlEscape(r.identifier)}</identifier>
      <datestamp>${oaiDatestamp(new Date(stamp))}</datestamp>
      <setSpec>${xmlEscape(r.set)}</setSpec>
    </header>`;
}

export function renderDcMetadata(r: OaiCatalogRecord, includeSummary: boolean, publicUri?: string): string {
  const desc = includeSummary && !r.summaryWithheld && !r.deleted
    ? `\n        <dc:description>${xmlEscape(r.description)}</dc:description>` : '';
  const uri = publicUri ? `\n        <dc:identifier>${xmlEscape(publicUri)}</dc:identifier>` : '';
  return `    <metadata>
      <oai_dc:dc xmlns:oai_dc="${OAI_DC_NS}" xmlns:dc="${DC_NS}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="${OAI_DC_NS} ${OAI_DC_SCHEMA}">
        <dc:title>${xmlEscape(r.title)}</dc:title>${desc}${uri}
        <dc:type>text</dc:type>
        <dc:language>zh</dc:language>
        <dc:rights>见各刊赠与条款与当前公开范围</dc:rights>
      </oai_dc:dc>
    </metadata>`;
}

export interface OaiPage {
  records: OaiCatalogRecord[];
  includeSummary: (r: OaiCatalogRecord) => boolean;
  publicUri?: (r: OaiCatalogRecord) => string | undefined;
  token?: string;
  cursor: number;
  completeListSize: number;
  expiration?: Date;
}

export function renderListRecords(page: OaiPage, verb: 'ListRecords' | 'ListIdentifiers', at: Date, baseUrl: string): string {
  const blocks = page.records.map(r => {
    const header = renderRecordHeader(r);
    if (verb === 'ListIdentifiers' || r.deleted) return `  <record>\n${header}\n  </record>`;
    const meta = renderDcMetadata(r, page.includeSummary(r), page.publicUri?.(r));
    return `  <record>\n${header}\n${meta}\n  </record>`;
  }).join('\n');
  const tokenXml = page.token
    ? `\n    <resumptionToken cursor="${page.cursor}" completeListSize="${page.completeListSize}" expirationDate="${page.expiration ? oaiDatestamp(page.expiration) : ''}">${xmlEscape(page.token)}</resumptionToken>`
    : `\n    <resumptionToken cursor="${page.cursor}" completeListSize="${page.completeListSize}"/>`;
  return oaiEnvelope(verb, baseUrl, `  <${verb}>\n${blocks}${tokenXml}\n  </${verb}>`, at);
}

export function renderGetRecord(r: OaiCatalogRecord, includeSummary: boolean, publicUri?: string, at?: Date, baseUrl?: string): string {
  const now = at ?? new Date();
  const body = r.deleted
    ? `  <GetRecord>\n  <record>\n${renderRecordHeader(r)}\n  </record>\n  </GetRecord>`
    : `  <GetRecord>\n  <record>\n${renderRecordHeader(r)}\n${renderDcMetadata(r, includeSummary, publicUri)}\n  </record>\n  </GetRecord>`;
  return oaiEnvelope('GetRecord', baseUrl ?? '', body, now);
}

// ---------------------------------------------------------------------------
// ResourceSync 1.0
// ---------------------------------------------------------------------------

const RS_NS = 'http://www.openarchives.org/rs/1.0/resourcesync';
const SITEMAP_NS = 'http://www.sitemaps.org/schemas/sitemap/0.9';

export function renderSourceDescription(baseUrl: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<resourcesync xmlns="${RS_NS}" xmlns:rs="${RS_NS}">
  <rs:md capability="description"/>
  <link rel="resourcelist" href="${xmlEscape(`${baseUrl}/resource-sync/resource-list`)}"/>
  <link rel="changelist" href="${xmlEscape(`${baseUrl}/resource-sync/change-list`)}"/>
</resourcesync>`;
}

export interface RsResource {
  loc: string;
  lastmod: Date;
  hash?: string; // 已含算法前缀，如 sha512:<hex>
  change: 'created' | 'updated' | 'deleted';
}

export function renderResourceList(resources: RsResource[]): string {
  const urls = resources.filter(r => r.change !== 'deleted').map(r => {
    const md = r.hash
      ? `\n    <rs:md capability="resourcelist" hash="${xmlEscape(r.hash)}" change="${r.change}"/>`
      : `\n    <rs:md capability="resourcelist" change="${r.change}"/>`;
    return `  <url>
    <loc>${xmlEscape(r.loc)}</loc>
    <lastmod>${oaiDatestamp(r.lastmod)}</lastmod>${md}
  </url>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="${SITEMAP_NS}" xmlns:rs="${RS_NS}">
${urls}
</urlset>`;
}

export function renderChangeList(events: SyncEvent[], locFor: (e: SyncEvent) => string): string {
  // 变更清单带撤出项但不保留旧摘要：deleted 条目绝不输出 hash。
  const urls = events.map(e => {
    const loc = locFor(e);
    const md = e.kind === 'deleted'
      ? `\n    <rs:md capability="changelist" change="deleted"/>`
      : e.digest
        ? `\n    <rs:md capability="changelist" hash="sha512:${e.digest}" change="${e.kind}"/>`
        : `\n    <rs:md capability="changelist" change="${e.kind}"/>`;
    return `  <url>
    <loc>${xmlEscape(loc)}</loc>
    <lastmod>${oaiDatestamp(new Date(e.at))}</lastmod>${md}
  </url>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="${SITEMAP_NS}" xmlns:rs="${RS_NS}">
${urls}
</urlset>`;
}
