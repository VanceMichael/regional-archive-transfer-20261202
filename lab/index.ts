import { readFile } from 'node:fs/promises';
import { archive, reading } from './archive.ts';
import { mirror } from './mirror.ts';
import { createCrossArchiveServer } from '../src/http.ts';
import { createPeers } from '../src/peers.ts';

const slots = JSON.parse(await readFile(new URL('../examples/reading-rooms.json', import.meta.url), 'utf-8'));

const archivePort = Number(process.env.ARCHIVE_PORT ?? 9101);
const readingPort = Number(process.env.READING_PORT ?? 9102);
const mirrorPort = Number(process.env.MIRROR_PORT ?? 9103);
const servicePort = Number(process.env.SERVICE_PORT ?? 9100);

archive().listen(archivePort, '127.0.0.1');
reading(slots).listen(readingPort, '127.0.0.1');
mirror().listen(mirrorPort, '127.0.0.1');
console.log('档案接收和查阅预约端口已启动');

// 同一进程内启动跨馆办理服务，并把对端基址指向上面三个联调端口。
const peers = createPeers({
  archiveSourceBase: `http://127.0.0.1:${archivePort}`,
  intakeBase: `http://127.0.0.1:${archivePort}`,
  readingBase: `http://127.0.0.1:${readingPort}`,
  mirrorBase: `http://127.0.0.1:${mirrorPort}`,
});
const { server: service } = await createCrossArchiveServer({ peers }, servicePort);
service.on('error', err => console.error('跨馆办理服务端口启动失败（可能 SERVICE_PORT 被占用）', err));
console.log(`跨馆办理服务已启动: http://127.0.0.1:${servicePort}（协议面与 /api/v1）`);
