import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

type Replica = { object: string; version: string; logical: string; sha512: string; audience: string };
type Receipt = { request: Replica; status: 'RESERVED' | 'VERIFIED' | 'WITHDRAWN' };
async function collect(req: IncomingMessage) {
  const buffers: Buffer[] = [];
  for await (const part of req) buffers.push(part);
  return Buffer.concat(buffers);
}

export function mirror() {
  const records = new Map<string, Receipt>();
  return createServer(async (req, res) => {
    const reply = (code: number, value: unknown, mayDrop = false) => {
      if (mayDrop && code < 300 && req.headers['x-lab-drop'] === '1') return req.socket.destroy();
      return res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    };
    const fields = /^\/replicas\/([a-z0-9-]+)(?:\/(content|withdraw))?$/i.exec(req.url ?? '');
    if (!fields) return reply(404, null);
    const [, id, component] = fields;
    const record = records.get(id);
    if (!component && req.method === 'GET') return reply(record ? 200 : 404, record);
    if (component && !record) return reply(404, null);
    if (component === 'withdraw' && req.method === 'POST' && record) {
      record.status = 'WITHDRAWN';
      return reply(200, record, true);
    }
    if (component === 'content' && req.method === 'PUT' && record) {
      if (record.status === 'WITHDRAWN') return reply(409, record);
      const data = await collect(req);
      if (createHash('sha512').update(data).digest('hex') !== record.request.sha512) return reply(422, record);
      record.status = 'VERIFIED';
      return reply(200, record, true);
    }
    if (component || req.method !== 'PUT') return reply(405, null);
    try {
      const request = JSON.parse((await collect(req)).toString());
      if (!request.object || !request.version || !request.logical || request.audience !== 'public' ||
          !/^[0-9a-f]{128}$/.test(request.sha512)) return reply(422, null);
      if (record) return reply(JSON.stringify(record.request) === JSON.stringify(request) ? 200 : 409, record, true);
      if ([...records.values()].filter(row => row.status !== 'WITHDRAWN').length >= 2) return reply(409, null);
      const next: Receipt = { request, status: 'RESERVED' };
      records.set(id, next);
      return reply(201, next, true);
    } catch {
      return reply(400, null);
    }
  });
}
