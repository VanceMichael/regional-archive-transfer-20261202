import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const fixture = (path: string) => new URL('../examples/' + path, import.meta.url);

async function parse(req: IncomingMessage) {
  let data = '';
  for await (const chunk of req) data += chunk;
  return JSON.parse(data);
}
const send = (res: ServerResponse, status: number, value: unknown) =>
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
function commit(req: IncomingMessage, res: ServerResponse, status: number, value: unknown) {
  if (status < 300 && req.headers['x-lab-drop'] === '1') return req.socket.destroy();
  return send(res, status, value);
}
type Part = { version: string; logical: string };
type Handoff = { payload: { object: string; inventoryDigest: string; parts: Part[] }; accepted: Part[] };

export function archive() {
  const receipts = new Map<string, Handoff>();
  return createServer(async (req, res) => {
    const source = /^\/source\/press-[ab]\/([a-zA-Z0-9_=.\/-]+)$/.exec(req.url ?? '');
    if (source && req.method === 'GET') {
      const path = req.url?.slice('/source/'.length) ?? '';
      if (path.split('/').some(x => x === '..' || !x)) return send(res, 404, null);
      try {
        const content = await readFile(fixture('objects/' + path));
        const etag = '"' + createHash('sha512').update(content).digest('hex') + '"';
        if (req.headers['if-match'] && req.headers['if-match'] !== etag) return send(res, 412, null);
        return res.writeHead(200, { ETag: etag }).end(content);
      } catch {
        return send(res, 404, null);
      }
    }
    const path = /^\/(handoffs|lab\/handoff-answer)\/([A-Za-z0-9-]+)$/.exec(req.url ?? '');
    if (!path) return send(res, 404, null);
    const [, area, id] = path;
    const old = receipts.get(id);
    if (req.method === 'GET' && area === 'handoffs') return send(res, old ? 200 : 404, old);
    try {
      const incoming = await parse(req);
      if (area === 'lab/handoff-answer' && req.method === 'POST') {
        if (!old) return send(res, 404, null);
        if (!Array.isArray(incoming.accepted) || incoming.accepted.some((part: Part) =>
            !old.payload.parts.some(source => part.version === source.version && part.logical === source.logical))) {
          return send(res, 422, null);
        }
        for (const item of incoming.accepted) {
          if (!old.accepted.some(part => part.version === item.version && part.logical === item.logical)) old.accepted.push(item);
        }
        return send(res, 201, old);
      }
      if (area !== 'handoffs' || req.method !== 'PUT') return send(res, 405, null);
      if (!incoming.object || !/^[a-f0-9]{128}$/.test(incoming.inventoryDigest) || !Array.isArray(incoming.parts) ||
          !incoming.parts.length || incoming.parts.some((part: Part) => !/^v[0-9]+$/.test(part.version) || !part.logical)) {
        return send(res, 422, null);
      }
      if (old && JSON.stringify(old.payload) !== JSON.stringify(incoming)) return send(res, 409, null);
      const value = old ?? { payload: incoming, accepted: [] };
      receipts.set(id, value);
      return commit(req, res, old ? 200 : 201, value);
    } catch {
      return send(res, 400, null);
    }
  });
}

type Seat = { room: string; slot: string; researcher: string; claim?: { id: string; items: string[] } };
export function reading(slots: { room: string; slot: string; capacity: number }[]) {
  const occupied = new Map<string, Seat>();
  return createServer(async (req, res) => {
    const path = /^\/seat-holds\/([A-Za-z0-9-]+)(\/claim)?$/.exec(req.url ?? '');
    if (!path) return send(res, 404, null);
    const [, id, claim] = path;
    const old = occupied.get(id);
    if (req.method === 'GET') return send(res, old ? 200 : 404, claim ? old?.claim : old);
    if (req.method !== 'POST') return send(res, 405, null);
    try {
      const incoming = await parse(req);
      if (claim) {
        if (!old || incoming.researcher !== old.researcher || !Array.isArray(incoming.items) ||
            !incoming.items.length || incoming.items.some((item: unknown) => typeof item !== 'string')) {
          return send(res, 422, null);
        }
        if (old.claim && JSON.stringify(old.claim.items) !== JSON.stringify(incoming.items)) return send(res, 409, null);
        old.claim ??= { id: 'receipt-' + id, items: incoming.items };
        return commit(req, res, 201, old.claim);
      }
      if (old) {
        return commit(req, res, old.room === incoming.room && old.slot === incoming.slot &&
          old.researcher === incoming.researcher ? 200 : 409, old);
      }
      const match = slots.find(slot => slot.room === incoming.room && slot.slot === incoming.slot);
      const active = [...occupied.values()].filter(seat => seat.room === incoming.room && seat.slot === incoming.slot);
      if (!match || !incoming.researcher || active.length >= match.capacity) return send(res, 409, null);
      const next = { room: incoming.room, slot: incoming.slot, researcher: incoming.researcher };
      occupied.set(id, next);
      return commit(req, res, 201, next);
    } catch {
      return send(res, 400, null);
    }
  });
}
