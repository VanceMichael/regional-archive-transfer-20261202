import { readFile } from 'node:fs/promises';
import { archive, reading } from './archive.ts';
import { mirror } from './mirror.ts';

const slots = JSON.parse(await readFile(new URL('../examples/reading-rooms.json', import.meta.url), 'utf-8'));
archive().listen(Number(process.env.ARCHIVE_PORT ?? 9101), '127.0.0.1');
reading(slots).listen(Number(process.env.READING_PORT ?? 9102), '127.0.0.1');
mirror().listen(Number(process.env.MIRROR_PORT ?? 9103), '127.0.0.1');
console.log('档案接收和查阅预约端口已启动');
