# Browser ↔ API v1

浏览器只访问相对路径 `/api`，开发期由 Vite 将该前缀原样代理至 `127.0.0.1:4311`，上线由反代转发。前端构建不引用服务端运行时代码。JSON 返回值直接为以下类型，失败为非 2xx `{error:string}`。会话使用同站 HttpOnly cookie，所有写请求带 `X-Studio: 1`，不开放跨域写入。所有路径均有 `/api` 前缀。删除成功 204。类型见 shared/types.ts。

- GET `/me` → User，首次访问建立隔离访客会话。POST `/register` 或 `/login` {name,password} → User；注册将当前游客升级。POST `/logout` → 204。管理员只由运维在服务端显式配置。
- GET `/projects` → Summary[]，POST `/projects` {title,scene} → Project。GET/PUT/DELETE `/projects/:id`，PUT {rev,title,scene} → Project，乐观锁冲突 409。所有操作按用户隔离。
- GET/PATCH `/account/preferences` → `{lastProject?,theme?,drawing?}`，仅正式账号；附 `X-Studio-Account` 当前用户 ID，不符返回 409。PATCH 仅接受这些字段的非空子集，传 null 清除。`account_preferences` 一人一行，画板须属于本人，删除画板置空指针。引导顺序：本人有效链接、最后打开、最近修改、新建示例。
- `Item.inputs` 是有序的画布引用 ID，必须存在、无重复、不成环，不允许引用生成框。`draft:true` 为无媒体和正文的生成框，描述保存在 `prompt`。单选普通元素先计入目标自身，再取直接输入，总计至多 16 项。`parents` 仅记录历史来源，旧画板不会自动把来源发给模型。`noteTone` 为 auto、yellow、blue、rose 或 green，缺省等同 auto。
- 可选的 `Item.mutedParents` 是不显示来源虚线的 ID 列表。与现有输入重合时实线优先，拆线仅修改目标的直接输入和该显示偏好；不会改变历史 `parents`、任务、素材和输入的相对次序。连线选择集按源、目标、类型区分，不持久化。
- `Scene.links` 控制其他节点的输入线，来源线独立显示。生成中用任务 `sources` 和临时占位绘制不可剪断的线；生成框优先作为来源锚点，否则连接各直接来源。占位及其线不写入画板。
- 文字可附 `Item.mentions: {start,end,itemId}[]`，至多 128 个，按 UTF-16 区间 `[start,end)` 校验 `@图N` 及顺序，不得重叠。断开的引用可保存、撤销；生成时按本框实际图片节点顺序编译图号，无效引用阻止提交。`refs` 始终是真实媒体 ID 数组，不靠提示词解析授权。
- `Scene.drawing` 和 `Item.drawing` 是参数快照，只有通道 ID、模型 ID、协议、张数、画质、比例、尺寸、自动档、格式、透明、思考及联网标记。`plan:` 前缀仅用于未连接的界面预设，不可作为生成授权。`composition` 是图片或文字的下次输入，不覆盖原始 `prompt`。任务仍以服务端查到的 `channel` 和绑定型号为准。
- GET `/image-options` → `{allow8k:boolean,videoLinks?:true}`，后者仅表示服务器启用了自有临时图入口，不包含地址。提交和出队时均重新校验。POST `/channels/batch` `{name,kind,models,url,shared,secret,startDisabled?}` → `Channel[]`，一次显式授权 1–16 个型号，事务保存，列表按提交顺序。个人配置回选首个图片模型，管理页新建不切换绘图模型。一个账户最多 64 个绑定，每次删除一个。仅新批量端点为无路径主机补全标准 API 路径。
- 批量新增与共享补绑的 `models` 元素允许旧字符串或 `{id,modelType:'image'|'text'|'video',videoProfile?}`；单项新增以及 PATCH `/channels/:id` 使用同样的分类字段。`shared/video.ts` 的内置 ID 锁定为视频，不另传 `videoProfile`。自定义视频必须同时设置 `modelType:'video'` 和 `videoProfile`（[14 个内置视频 ID](VIDEO.md) 之一）；仅 OpenAI 兼容协议，`model` 保留实际 ID。非视频不得带兼容规格，内置绘图预设不接受视频映射。PATCH 限本人私有绑定或管理员管理共享绑定，有活动任务返回 409。保留绑定 ID、重新封装凭据；`channels.modelType` 旧行 NULL 对外显示为图片。新文字绑定不允许绘图，反推和 OCR 只能使用其绑定型号；只有旧 NULL 行兼容显式指定的旧视觉型号。
- POST `/channels/batch` 可选 `startDisabled:true`，仅管理员 `shared:true` 批量新增可用。管理页新建使用该选项，所有补绑也默认停用，与模型同时写入事务。停用的绑定不进入可用渠道，管理员从 `/admin/shared` 获取含启用状态的列表。SQLite `channels.videoProfile` 为可空增量列，只有自定义视频保存该值，加入凭据关联信息；不改旧行或旧凭据格式。
- POST `/describe` {channel,media,model?} → {prompt}，仅允许已配置的真实渠道与单张授权位图；图像去元数据缩至长边不超过 1536 px。用户明确确认后请求一次，不入任务队列，60 秒超时，不自动重试。每用户最多同时 1 次，每实例最多同时 4 次。
- GET `/media` → Media[]；POST `/media` 原始图片字节，Content-Type 图片类型，X-Name 传 encodeURIComponent(name)，返回 Media；GET `/media/:id` 原图，`?thumb=1` 缩略图，`?download=1` 附件。源文件不能通过 URL 指定。
- GET `/channels` → Channel[]，总含 id 为 `preview` 的本地非 AI 试绘通道。POST `/channels` {name,kind,model,url,shared,secret} → Channel，不返回凭据。url 为 API 根路径（如 https://api.openai.com/v1）。DELETE `/channels/:id`。仅管理员可管理共享通道，访客只允许使用试绘通道。
- POST `/jobs` JobInput → Job；GET `/jobs?project=id` → Job[] 优先纳入活跃任务，再取最近更新，最多 100 条按创建时间倒序；GET `/jobs/:id` → Job；POST `/jobs/:id/cancel` → Job。任务 key 在用户内幂等；sources 是来源画布元素 ID，refs 为媒体 ID。普通多图每个 index 对应单独输出；部分成功仍为 done，失败项含脱敏 `error`，可用结果的规格差异为可选 `warning`，不计入重试。前端按 key + index 临时占位，不写 Scene；成图通过 task 字段记录来源任务。
- 单图模型编辑：`action:'outpaint'|'upscale'`，`target:{width,height,anchor?}` 为最终像素目标，记录在任务和 `Item.generation`。需已授权图像渠道、一张位图、`count:1,ratio:'auto',format:'png'`。不混用 `mask/layers/pixels/quality/thinking`、透明、搜索和自动档。前端倍率按原图两轴分别四舍五入为正整数，单边上限 16383。`tier` 必须匹配 `shared/image-target.ts` 的工作规格，入队和执行时复核。无 `target` 的旧 `upscale` 行为不变。
- `outpaint`：新画布不裁原图，至少增大一边，最多 33,554,432 像素。`target.anchor` 必填 0–8，从左上到右下逐行，4 居中，奇数余量向下取整。`prompt` 空串自动延展，否则只指导新增部分。服务端按型号制作工作画布与选区，允许回图比例相对工作图偏差不超过 2%，再还原为目标尺寸，回写原图区域校向后的 sRGB RGBA，以新 PNG 保存。
- 指定目标的 `upscale`：两轴均需放大并保持比例，最多 67,108,864 像素，不传锚点，`prompt:''`。专用模型或参考图重建只请求一次，不自动串联。足量输出才缩至目标；未放大或比例明显错误则失败。已放大但未达目标，或目标 PNG 超过 32 MiB，保留合规的上游原文件并写入 `warning`；真实尺寸与格式以返回的 `Media` 为准。
- `action:'layers'` 为单组任务：Nano Banana 3 原生通道，`refs` 仅一张授权位图，`count:1`，`tier:'2K'`，`format:'png'`。`layers:[]` 或省略为自动；指定时按底到顶列出 1–5 个前景，不含背景。固定分层指令，不混入普通创作描述。`results[0].media` 必须是对齐的 2–6 张 PNG，首张为不透明背景板，随后为有实际有效像素和透明区的前景。任一下载或保存失败，整组按失败处理，不发布残缺结果；取消保持 cancelled。重试可能再次计费。Gemini 通道应填原生 API 根路径，不能把 OpenAI 兼容路径直接当作原生路径。
- `refs` 严格按编号提交，不发送隐藏项。生成框 ID 可出现在 `sources`，不得出现在 `refs`。`preview` 的 `create` 收到 2–8 张参考图时按顺序拼版，客户端固定 `count=1`，不以用户提示词改变图像。
- 参考图数量：试绘 8、Nano Banana 3 为 14、其他 16，叠加输入像素和字节预算。一般生成登录用户 1–15 张，访客 1–8 张。4K 或自定义长边超过 2048 时最多 2 张，8K 及专项操作 1 张。自动分辨率 `autoScale` 用于复用设置；OpenAI 固定比例下实际 `tier` 取 1K，自动比例省略 `size`；`quality:auto` 省略上游画质。原生自定义用 `pixels`、`ratio:auto`、`tier:1K`，只下发自定 `imageSize`。
- GET `/admin` → Overview；PUT `/admin` {concurrency} → Overview。GET `/prompts` → {id,title,text}[]；POST `/prompts` {title,text} → {id,title,text}；DELETE `/prompts/:id`。

- 原生 2K PNG 分层以图加固定指令、HIGH 思考和 AUTO 背景请求多层，不传自定义 task。`action:'svg'` 走 `SVG_LAYERING`，不强制位图输出格式，允许一个不超过 24 MiB 的自包含 SVG 和单独 PNG 预览，不能用位图代替 SVG。按内容校验，原件与缩略图独立保存，外链和脚本不可用；用户上传仍只允许位图。

## 设计与管理增量

- GET `/branding`（公开）和 GET `/admin/branding`（管理员）→ `{name,logo,revision}`。`logo` 是同源 `/api/branding/logo?v=版本号` 或 null；该公开路径只返回当前标准化 PNG，未设置时 404。PUT `/admin/branding` 接收 `{revision,name,logo?}`，未传 logo 保持原图，null 恢复默认图标，替换时传带 MIME 的图片 Base64 data URL；仅限 PNG/JPEG/WebP，原始文件 ≤1 MiB、≤1600 万像素。站点名称去前后空格，1–24 个 Unicode 码点。不匹配的版本返回 409，更新与 `branding.update` 审计在同一事务。

- `Item.region` 保存区域 id、名称、色调、折叠状态，同一 id 的状态必须一致。折叠不改变 `inputs`、`parents` 或 `hidden`；`group` 仍单独表示叠放图片。`Item.retype` 保存授权原图 `source` 及可重新编辑的 `texts`，原图和成图均做属主校验。
- POST `/ocr` `{source,channelId,model?,confirmed:true}` → `{texts}`。只允许已登录账户和可用视觉渠道，原图副本长边不超过 2048；返回至多 48 个归一化文字框。一次发送、限时 60 秒，无自动重试。
- POST `/jobs/batch` `{project,key,confirmed:true,items}` → `Job[]`。每项是去掉 project、key 的 JobInput，必须是 create 且 `sources[0]` 为该框标识；1–16 个不同框。排队配额按图片数累计，校验和入队在同一事务。相同标识和内容重放返回原任务，冲突 409。执行后各自取消、成功或失败；不回滚上游已计费请求。普通任务不可使用 `group:` 前缀。
- 普通生成 `action:create`（含参考图）按实际文件保存 PNG/JPEG/WebP。预设或自定像素、画幅、格式不符不丢图、不改像素，不将规格差异当作失败。文件安全、有效透明度及专项任务仍单独校验。原生分层仅允许不透明 JPEG 底板无缩放转为 PNG，前景仍须原生透明 PNG。原生硬蒙版结果仅替换选区，其他像素按校正方向的原图 RGBA 还原。
- GET `/registration`、GET / POST `/channel-access` 用于展示账户策略与通行码授权。管理员接口：`/admin/users`、`/admin/registration`、`/admin/shared`、`/admin/shared/passcode`、`/admin/shared/channels/:id`（含 `/catalog` 和 `/models`）、`/admin/queue`、`/admin/queue/jobs`、`/admin/errors`、`/admin/audit-events`。旧 `/admin` 概览兼容保留。
- GET / PUT `/admin/storage` 查看或以 revision 更新写入模式。POST `/admin/storage/profiles`、PUT / DELETE `/admin/storage/profiles/:id`、POST `.../:id/test`。保存前先验证私有性与授权读写删除；响应不含访问密钥或令牌。POST `/admin/storage/cleanup/preview` `{days:7|30}`，POST `/admin/storage/cleanup` `{previewId,confirmation:'确认清理'}`，GET 同路径及 `/:id` 获取记录。数据格式见 `shared/storage.ts`。

- `PUT /api/admin/queue` 接受 `{concurrency:1..128,timeoutSeconds:30..360,paused:boolean}`，兼容的 `PUT /api/admin` 只改并发，校验一致。新库默认 2。暂停和降低并发不取消已发请求。调度按账号轮转、账号内按提交顺序逐张领取；预算为 `max(8,concurrency)`，普通远程每张 1，试绘、蒙版及中等输入占 1/8，大图、SVG 及分层占 1/2，超大任务独占。

## 视频生成及回放

- 自定义视频的 `Item.video` 与任务 `video` 都须额外带同一个 `videoProfile`。服务端按渠道记录比对后才使用该规格，不把此字段发给上游。停用或改类不抹掉草稿。GET `/admin/queue/jobs` 支持可选 `modelType=image|video`，按任务动作先筛选后分页；摘要标注 `modelType`，视频有记录时带 `progress`（含 0），不返回输入或上游任务编号。

- `draft:true` 的视频框用 `Item.video:{channel,model,ratio,seconds,resolution,mode,videoProfile?,linkCount?}` 替代 `drawing`。`mode:'last'` 只用于 H3 的独立尾帧。连线 `inputs` 含图片、文字节点 ID，图片顺序决定帧/参考编号，便签编译后与描述合并。`Item.clip:true` 只标识 MP4 成片，不是输入或连线目标。素材类型和所有权由服务端复核。
- `POST /api/jobs` 使用 `action:'video', count:1, video:{mode:'frames'|'reference'|'last',seconds,resolution,videoProfile?,linkCount?}, videoConfirmed:true`。必填非空 `prompt`、`ratio`、`channel`、`project`、`key`、有序 `refs` 和 `sources`。`tier:'1K',format:'png'` 仅兼容旧结构，不发往上游。`sources` 首项为框，之后为来源。禁止混入绘图选项、批量或通过 MCP 提交。`Item.generation` 不含确认标记。重试须重新确认，手填链接须重填。
- 手填直链时 `video.linkCount` 为 1–16，与顶层 `videoReferenceUrls` 长度相等；有本地 `refs` 时还须与其数量一致，图片只按链接发送。直链排队保存于内存，最多 15 分钟；重启前尚未派发且链接丢失的任务直接失败。不自动替换为本地图片。
- `GET /api/image-options` 自动转发开启时附带 `videoLinks:true, videoRelay:{mode:'origin'|'object',revision}`，不披露入口、服务器网卡或存储配置。仅当型号需要直链、有本地图且不使用手填时，提交顶层 `videoRelayRevision`，与手填互斥。版本不匹配返回 409，排队后变化则停止派发，已受理仍只查询。SQLite `jobs.relay_revision` 仅服务端使用；签名、参考图网址和转发版本不进入任务 input、场景或生成配方。
- 仅管理员 `GET /api/admin/video-relay` → `VideoRelayView`（`shared/video-relay.ts`），含当前方式、版本、配置来源、验证时间、网卡 IPv4、对象存储配置摘要和待清理数量。`PUT` 同路径严格提交 `{revision,mode:'manual'}`、`{revision,mode:'origin',origin}`、`{revision,mode:'object',profileId}` 或有环境入口时 `{revision,mode:'inherit'}`，返回更新视图。验证失败保留原值；并发验证 429，版本冲突 409。审计只记方式。`video_relay` 独立于媒体设置；`video_relay_objects` 只记随机对象名、配置 ID 和回收时间，阻止移除或搬移仍在用的配置。
- 内存转发只在测试或真实租约内匿名提供 GET/HEAD `/api/video-reference/<64 位随机十六进制串>.jpg`，无查询、最多 32 次或 15 分钟，任务结束即撤销。私有对象转发使用 900 秒 GET 签名，结束删除并验证，未成功则定期重试。两种模式均按连线顺序发送 JPEG 副本，验证要求和边界见 [VIDEO.md](VIDEO.md#图片怎样发送)。
- `Job.progress` 为视频进度，保存成功才到 100；`results[0].media[0]` 为成片。单条视频按 4 个排队单位计，执行占半容量，等待上限 15 分钟。重启时仅对已有上游任务编号的进行中视频恢复查询，不重发已派发的 POST。取消只停止本地等待。
- `GET/HEAD /api/media/:id` 对授权的 MP4 返回原片，支持单段 `Range: bytes=…`（206，区间错误 416）、`?thumb=1` 的 WebP 封面和 `?download=1` 原件。POST 仍只接收位图。MP4 仅由任务生成，限制与部署见 [VIDEO.md](VIDEO.md)。

## 未保存渠道的目录与画板 MCP

- 目录支持 `data[].id` 与 `models[].name`；超限优先保留本次返回的内置绘图和视频型号。自定义 ID 须以英文字母或数字开头，最长 128 位，仅允许英文字母、数字、下划线、点和短横线。含中文的「满参」仅接受内置完整 ID。悟空标准根（`shared/channel-routes.ts` 精确来源，空路径、`/v1` 或 `/v1beta`）只从同源 `/v1/models` 读取一次 Bearer 目录。新增与共享补绑允许从 OpenAI 兼容目录选择 `gemini-nano-banana-3`，该绑定独立保存为 Gemini 原生 `/v1beta`，不改变原绑定。管理端 `SharedChannel.supportsNativeBanana` 标记该特例，补绑仍默认停用。不跨主机转发，不覆盖自定义前缀。

- `POST /api/admin/channels/catalog` 仅管理员，严格传 `{kind:'openai'|'gemini',url,secret}`，返回 `{models:string[],truncated:boolean}`。与已保存渠道共用 HTTPS 目录 GET 及响应校验；裸域名自动补标准路径，保留代理前缀。每 IP 每分钟 5 次，12 秒超时、1 MiB 响应限制、最多 512 项。400 输入无效，401/403 无权，422 上游不可用或响应不兼容，429 频率过高。不创建渠道、不保存密钥、不触发模型。选好后仍用 `/api/channels/batch` 提交。
- 仅画板属主的已登录网页会话可管理连接。`GET /api/projects/:project/mcp-keys` 列本板及本人全权连接元数据；同路径 POST `{name,access:'read'|'edit',days:1|7|30}` 或 `{name,access:'full',account,role,confirmed:true,days:1|7|30}` → 201 `{key,token}`。全权校验当前账号 ID 和角色，不接受指定其他身份。令牌只返回一次；`DELETE .../mcp-keys/:id` 撤销。每画板最多 10 个单板连接，每账号另有 10 个全权连接。`GET .../mcp-updates` 返回 `{watching,base,revision,jobsVersion?}`；仅本地已保存且版本连续时自动拉取，任务版本变化触发网页检查生成记录。
- **协议例外**：`POST /api/mcp` 是独立的无状态 Streamable HTTP 传输，使用专用 Bearer，网页 Cookie 不能代替，客户端无需 `X-Studio`。每次一条 JSON-RPC 消息，接收 JSON 并声明同时接受 JSON 与 SSE，不提供独立 GET 流。请求体至多 6 MiB；每 IP 每分钟 240 次。非协议路由仍须原会话。工具与示例见 [MCP.md](MCP.md)。
- `mcp_keys` 仍只存单板授权，删除画板级联清除。新增 `mcp_accounts` 单独保存全权令牌摘要、角色快照、默认画板、期限和使用时间，角色变化使其失效；删板清空默认指针，不切换到其他画板。禁用或改密清除两类授权。`mcp_updates` 记录各板最后一段连续写入，`mcp_jobs` 仅记任务通知版本。`business-api.ts` 将已验证角色传给同一进程的业务处理器，复用权限、审计、队列、存储和归属校验；不创建网页会话。MCP 修改与网页共享 `rev` 乐观锁，不增加画板字段。

## Service boundary (internal)

`server/src/core.ts` defines the internal service contract. Use `load` for asynchronous authorized reads of local and remote media; `read` is only a synchronous local fallback. `store` accepts an origin and `discard` rechecks references. `installJobs` returns `stop`, `channels` and `queue`; `createApp` registers administration and storage separately. Tests use `createApp(dir)` or injected transports. No listen on import. Node 24 native TypeScript stripping; explicit `.ts` import suffixes. No implicit real upstream calls in tests.
