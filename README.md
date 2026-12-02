# 地方报纸跨馆联调

使用 Node.js 22.18 及以上 22.x 运行 TypeScript（Node 原生类型擦除，无需外部包）。
`contracts/` 是冻结的馆约与公开标准子集；`examples/` 是全部合成资料：OCFL 1.1（SHA-512 子集）对象、
赠与条款 `donors.ndjson`、公共 URI 生效表 `references.csv`、OAI 描述事实 `descriptions.json`、
馆室席位 `reading-rooms.json`、拆合映射 `holdings-crosswalk.ndjson`。

## 进程与端口

| 端口 | 进程 | 角色 |
| --- | --- | --- |
| 9100 | `src/` 跨馆办理服务（本任务交付物） | 面向读者/合作方的协议面 + 馆员办理 API |
| 9101 | `lab/archive.ts` | 老馆 OCFL 源 `/source/...` 与联合馆合成接件台 `/handoffs`、`/lab/handoff-answer` |
| 9102 | `lab/archive.ts`（`reading()`） | 研究席位 `/seat-holds` 与真实领取 `/claim` |
| 9103 | `lab/mirror.ts` | 公开镜像合作方 `/replicas`（配额 2、RESERVED/VERIFIED/WITHDRAWN） |

`npm run lab` 会在同一进程启动 9101/9102/9103，并额外启动 9100 办理服务（已把对端基址指向上述端口）。
也可以分开运行：先 `npm run lab`（只起三个对端），再 `npm start` 启动办理服务；
后者可用 `ARCHIVE_URL`/`ARCHIVE_SOURCE_URL`/`INTAKE_URL`、`READING_URL`、`MIRROR_URL`、
`SERVICE_PORT`（默认 9100）、`SERVICE_NOW`（冻结业务时钟，ISO）覆盖。

接件、席位、镜像与办理台账均在运行进程内保留。`X-Lab-Drop: 1` 仍是对端“已记录但丢回包”的演练开关；
办理服务的所有写客户端在连接失败后都会先 `GET` 复核对端已生效范围，再决定是否采用复核结果。

## 验证

- `npm test`：`node --test test/*.test.ts`。`test/connectivity.test.ts`、`test/crosswalk.test.ts`
  检查对象文件与对端联调入口；`test/service.test.ts` 用独立动态端口启动三套对端与办理服务，
  覆盖时间协商、TimeMap 权限过滤、OAI 轮次、交接 receipts/补件/重验、物理独占与凭据、
  retainIssued、镜像配额与回收确认、拆合与同版替代等全部主线规则（18 个用例）。
- `npm run scenario`：对正在运行的 `npm run lab`（默认 `http://127.0.0.1:9100`）跑 22 项黑盒检查剧本，
  可用 `SERVICE_URL` 指向别处。

## 公开协议面（办理服务 9100）

- RFC 7089：
  - `GET /press/old9`、`GET /press/new9` 带 `Accept-Datetime`（ISO 或 HTTP-date）做 TimeGate，
    302 到当时同一刊物、已发布且公开快照完整的最接近版本（等距取较早）；响应含 `Vary: Accept-Datetime` 与
    original/timegate/timemap 的 `Link`。不带协商头时按当前时钟选当前版本；也支持 `?at=`。
  - `GET /press/{uri}/time-map`（`application/link-format`）汇总该 URI 各生效区间内的版本快照，
    按当前发布限制过滤；`GET /timemap/{slug}` 为别名。
  - `GET /memento/{objectId}/{version}[/{logical...}]` 直连 Memento，返回 `Memento-Datetime`（UTC ISO）、
    原 URI 链接与 `X-SHA512`；`GET /public/{objectId}/{version}/{logical...}` 是 ResourceSync 使用的
    可复制逻辑项实际字节位置。受限项的摘要/路径不会出现在 TimeMap、OAI 或清单中。
  - 旧路径按 `references.csv` 的半开区间 `[from,to)` 归属；`/press/old9` 在 2026-11-29T10:00 起属
    `/press/new9` 的 press-a，2026-12-01T08:00 起又归属 press-b；切换空档无候选时返回 404，绝不跳到另一刊物当前页。
- OAI-PMH 2.0：`GET /oai?verb=Identify|ListMetadataFormats|ListSets|GetRecord|ListIdentifiers|ListRecords`，
  仅 `oai_dc`、UTC 秒级 datestamp、`persistent` 删除、from/until 双端包含、set 仅 `district-east`；
  连续页用服务端 resumptionToken（续页只带 token），轮次开始即冻结记录身份与次序；
  轮中收紧权限时已发页不追改、未发页去掉受限摘要；token 可被管理员置失效（`badResumptionToken`）后重采；
  下一轮增量可见更正与删除。`pageSize` 为演练分页参数（默认 50，上限 200）。
- ResourceSync 1.0：`GET /.well-known/resourcesync` 源描述，
  `GET /resource-sync/resource-list`（`rs:md` 含 `hash="sha512:..."`、`change` 与 `<loc>` 来源位置），
  `GET /resource-sync/change-list`（撤出项 `change="deleted"` 且不带旧摘要）。清单每次按当前权限实时生成，
  `Cache-Control: no-store`，旧客户端缓存清单不能绕开期限。

## 馆员/办理 API（`/api/v1`，`GET /` 返回完整清单）

- 交接：`POST /api/v1/handoffs`（逐包核验 OCFL 摘要/旁证/物理实体后提交接件台，支持丢包复核）、
  `GET /api/v1/handoffs`、`GET .../handoffs/{ref}`、`POST .../{ref}/answer`（馆员确认 accepted）、
  `POST .../{ref}/reconcile`（先查对端生效范围，仅把“范围相符且核验完整”的分段登记为 union 保管并写入接收证明）、
  `POST .../{ref}/verify`、`POST .../{ref}/announce`。
- 补件/返修：`POST /api/v1/supplements`、`GET .../supplements`、`POST .../supplements/{id}/fulfill`
  （自动开重验单）；`POST /api/v1/rework`、`GET .../rework`、`POST .../rework/{id}/complete`，
  均记录发起馆（`delta`/`union`）与历史，可按交接号/对象查询。
- 访问决定：`POST /api/v1/access/decisions`（restrict/downgrade/withdraw/restore，带生效时刻；
  立即影响 Memento/TimeMap/OAI 摘要/ResourceSync/镜像新领）。
- 研究：`POST /api/v1/research-requests`（每条目可带自身 scope/project；按条款与当前限制判定，
  按保管位置分路到 OLD-R18 或 NEW-R09 席位，同物理摘要全局独占；容量满转 `WAITING_SEAT`）、
  `GET .../research-requests/{id}`、`POST .../{id}/claim`（调用 9102 真实领取并签发 HMAC 凭据，
  重复/重放返回同一凭据）、`POST .../{id}/continue`（未领部分按最新条款重判；
  `retainIssued=false` 到期即停，已发凭据永久可查）。
- 凭据与引用：`GET /api/v1/claims/{id}`、`POST /api/v1/claims/verify`（验签）、
  `POST /api/v1/claims/{id}/consume`；`POST /api/v1/citations`、`POST /api/v1/citations/check`
  （核对查阅日期、选中版本与凭据原使用依据是否同版）。
- 拆合/替代：`GET /api/v1/split-units`、`POST /api/v1/split/confirm`（接手方确认 + OCFL 完整核验 +
  生效时刻后才激活）；`POST /api/v1/scans`（登记同版新扫描字节与摘要）；
  `POST /api/v1/substitutions`（只允许同对象同版次替代具体缺项，不改 references 归属与旧引用解析）。
- 镜像编排：`POST /api/v1/mirror/replicas`（公开范围闸门 + 同内容去重 + 预留后交付字节）、
  `POST .../{ref}/deliver`、`POST .../{ref}/withdraw`（以 9103 回包/复核到 WITHDRAWN 为回收确认）、
  `GET /api/v1/mirror/replicas?reconcile=1`；`POST /api/v1/publication/withdraw` 编排撤权限+镜像回收。
- OAI 管理：`POST /api/v1/oai/records`（补刊/更正）、`POST /api/v1/oai/records/{id}/withdraw`（persistent 删除）、
  `POST /api/v1/oai/rounds/{token}/invalidate`。
- 查询：`GET /api/v1/status?handoff=...|object=urn:...|reference=/press/old9|id=CLM-...`
  汇总当前责任、已接版次、未完成义务；`GET /api/v1/events` 为全量留痕；`GET /api/v1/rooms` 为席位配置。

## 代码地图

- `src/core.ts`：时间/摘要工具、CSV/NDJSON 装载、OCFL 1.1 核验（inventory 旁证、manifest 物理路径、
  逻辑唯一性、实体 SHA-512）、赠与条款匹配、版本选择、进程内台账（交接/保管/补件/返修/案件/凭据/
  拆合/扫描/替代/镜像/OAI 轮次/同步事件/物理锁）。
- `src/peers.ts`：9101/9102/9103 客户端与丢包后 GET 复核策略。
- `src/protocol.ts`：link-format、OAI-PMH 2.0 XML、ResourceSync XML 渲染。
- `src/service.ts`：全部跨馆办理编排与业务规则。
- `src/http.ts`：HTTP 路由、响应分派、`createCrossArchiveServer` 动态端口工厂。
- `src/main.ts`：9100 独立启动入口；`lab/index.ts`：一键启动对端 + 办理服务。

正式业务规则、文件布局与协议范围以 `contracts/` 五份馆约和其中链接的公开标准子集为准；
本实现不引入任何外部依赖，所有馆藏、条款、席位与身份均为本地合成资料。
