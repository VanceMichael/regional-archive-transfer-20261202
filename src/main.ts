// 跨馆办理服务独立启动入口。对端联调服务默认回环 9101/9102/9103，
// 可用 ARCHIVE_URL/READING_URL/MIRROR_URL 或各自 *_BASE 覆盖；
// 本服务端口由 SERVICE_PORT 控制（默认 9100），SERVICE_NOW 可冻结业务时钟。
import { createCrossArchiveServer } from './http.ts';

const port = Number(process.env.SERVICE_PORT ?? 9100);
const { server, baseUrl } = await createCrossArchiveServer({}, port);

server.on('error', err => {
  console.error('跨馆办理服务启动失败', err);
  process.exit(1);
});

console.log(`跨馆办理服务已启动: ${baseUrl}`);
console.log('  公共时间协商: /press/old9、/press/new9（Accept-Datetime）');
console.log('  OAI-PMH:      /oai');
console.log('  ResourceSync: /resource-sync/resource-list、/change-list');
console.log('  馆员 API:     /api/v1（GET / 查看清单）');

const shutdown = () => { server.close(() => process.exit(0)); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
