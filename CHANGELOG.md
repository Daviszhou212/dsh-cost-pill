# Changelog

本文件记录对外可见的变更。版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## 0.2.1 — 2026-12-29

**兼容 DSH 0.4.0-rc.2**

- 放宽 `engines.dsh` 到 `>=0.1.5-rc.1 <0.5.0`（原上限 `<0.3.0` 导致 0.4.0-rc.2 下
  插件被 `incompatible-version` 拒绝加载），`peerDependencies` 中的 DSH 包范围同步放宽。
- `peerDependencies.react` 改为 `^18.2.0 || ^19.0.0`：Web/Desktop 客户端已运行 React 19。
- `dsh.compatibility.dshReleases` 增加 `0.4.0-rc.2: compatible`。
- 插槽 `order` 从 1 改为 2：官方 `dsh-client-ui-chat` 现注册 `activity`(0) 与 `usage`(1)
  两个 dock 条目，避免与 `usage` 同序排序不确定。

## 0.2.0 — 2026-10-20

**改进（对标 dsh-glm-quota-dock 的五项工程实践）**

- **会话门控改用 modelSelection 投影**：座位组件读取框架向会话作用域插槽提供的
  模型选择投影，会话发出第一个请求前即可判定是否走 Coding Plan 路由（provider 含
  `coding` 且模型以 `glm` 开头）。已知非 GLM 会话**完全零额度请求**（此前无差别轮询，
  只在展示层过滤）；GLM 会话冷启动（尚无计费样本）即开始拉额度。投影不可用时回退
  原有的计费样本前缀判定（`isZaiView`）。
- **stale 降级**：余额与额度路由在上游失败且存在成功缓存时，原样返回上次数据并打
  `stale: true` + `lastError`，`fetchedAt` 保持原值——一次上游抖动不再把好数据顶成
  「余额不可用 / 额度不可用」。面板小节标题在 stale 时标注「陈旧 / stale」。
- **轮询节流**：三路轮询（余额 / 额度 / 树汇总）合并为一个调度器。页面不可见
  （`visibilitychange`）完全停止；空闲（默认 5 分钟无键鼠输入）降频到 5 分钟一轮；
  恢复操作或切回页面立即补一轮。
- **轮询参数由宿主下发**：余额与额度路由的 payload 携带 `client` 段
  （`pollMs.balance/quota/tree`、`idleAfterMs`、`idlePollMs`），调参只改宿主一处，
  客户端不再硬编码周期（各路默认间隔保持 5min / 2min / 30s 不变）。
- **5h 重置倒计时**：pill 与面板标题的额度摘要追加 5 小时窗口的重置倒计时
  （如 `额度 5h 69% · 7d 79% · 2h05m`），随轮询周期刷新。

## 0.1.10 — 2026-10-20

**修复（未定价会话把「单价」行渲染成 undefined）**

- 根因：`viewOf` 对未定价模型不输出 `rates`，但投影 wire 用 schemastery 序列化时，
  会对缺失的嵌套字段也走一遍 schema，给每个模型补出 `rates: { offpeak: {}, peak: {} }`。
  客户端盲取 `models[0].rates` 得到真值空对象，单价行渲染成
  「缓存命中 undefined · 未命中 undefined · 输出 undefined（空闲）」。
- 修复：单价改为取第一个 `priced === true` 且 `rates.offpeak.input` 为有限数的模型；
  没有任何可显示的单价时，数值行不渲染，但「价目来源」行保留（只显示可以显示的
  信息），整段不再因缺价而消失或出现字面 undefined。
- 新增冒烟用例：纯未定价会话（wire 补出的空 rates）面板不出现 `undefined`、
  不渲染单价数值行、价目来源仍显示。

## 0.1.9 — 2026-10-17

**清理（删除客户端 `sessions.list` 死代码——0.2 适配的遗留部分）**

- DSH 0.2 的客户端 `sessions` 面只剩
  `retain / using / retainInfo / refreshProjections / refresh / search / fork / scope / binding`，
  旧的 `sessions.list.getSnapshot().byId` 扫描与 `sessions.list.subscribe` 在新运行时
  恒为 `undefined`（被守卫静默吞掉，等于没有兜底）。会话 id 现在只取
  `conversation.composer.dock` 这个 `scope: "session"` 插槽注入的标准 prop
  `sessionId`（插槽按会话重实例化，座位带着新鲜 id 重挂载）；客户端 `inject`
  相应从 `['slots','locale','sessions']` 收缩为 `['slots','locale']`。
- 顺手清理：`mountCostUi` 里重复声明的 `var panelSignature`（0.1.8 引入，无语义
  影响）；README 里 0.1.8 意外重复的「归因」条目。
- 宿主半边无需改动：`ctx.sessionProjections.register` 与
  `ctx.webServer.register({ kind: 'exact', path, handler })` 在 0.2.0-rc.2 中均未变。

## 0.1.8 — 2026-10-10

**新功能（zai-coding-cn 会话显示 GLM Coding Plan 剩余额度）**

- 会话的计费样本来自 `zai-coding-cn/*` 时，pill 主位从金额切换为
  「额度 5h 68% · 7d 79%」（**剩余**百分比：优先 `remaining / limit` 精确计算，
  缺字段退回 100 − percentage），DeepSeek 余额段在该模式下隐藏；额度查询失败
  （无 Key / 401 / 断网）优雅降级回金额显示，面板给对应错误文案。
- 面板新增「GLM Coding Plan 用量」小节：套餐档位（`level`）、5 小时窗 / 周窗的
  「剩余 8184 / 12000 · 68% · 重置于 14:35」与手动刷新；剩余 ≤ 20% 标红
  （`zaiQuota.warnThreshold` 可配）。
- 新增 `lib/zai-quota.js` 与 loopback 路由 `/api/cost-pill/zai-quota`：查询
  `GET {host}/api/monitor/usage/quota/limit`（`Authorization` 头直接放 Key，
  **无 Bearer 前缀**）。实测口径：`unit: 3` = 5h 窗、`unit: 6` = 周窗、
  `percentage` = 已用百分比（0–100）；`TOKENS_LIMIT` / `CREDIT_LIMIT` 大小写
  不敏感同收，`unit` 缺失时按重置时间启发式兜底（cc-switch 同款，避免周期末
  两桶标反），`TIME_LIMIT` 归 MCP 月度。TTL 缓存 + 单飞闸 + `?refresh=1`，
  结构对齐余额路由；Key 只在宿主进程内使用，绝不回传浏览器。
- 连接事实从 settings 的 `llm-pi-ai.providers.zai-coding-cn` 读取
  （`apiKeyEnv` / `baseUrl`），Key 经 credentials 缝解析；额度端点域名随编码
  端点自动映射（bigmodel.cn ↔ open.bigmodel.cn，z.ai ↔ api.z.ai）。
- 接口形状经 2026-10-10 open.bigmodel.cn 个人 Pro 套餐实测校准；团队套餐
  （`?type=2` + org/project 头）结构预留未实现。

## 0.1.7 — 2026-10-02

**适配 DSH 0.2.0-rc.2（元数据门禁）**

- `engines.dsh` 与 4 个 `@deepseek-ai/*` peer 范围从 `^0.1.5-rc.1`
  放宽为 `^0.1.5-rc.1 || ^0.2.0-rc.1`，并在 `dsh.compatibility.dshReleases` 补登记
  `0.2.0-rc.2`。此前桌面端升到 0.2.0-rc.2 后，插件被判定 peer 不兼容而拒绝加载。

## 0.1.6 — 2026-09-24

**修复（子代理树在前端从未生效：会话 id 取不到）**

- **症状与 0.1.5 修的 v4 问题不同**：宿主树路由数据齐全（直接 GET
  `/api/cost-pill/tree?session=…` 返回完整子代理树），但浏览器端的
  `loadTree()` 一次都没发出过——pill 永远只显示本会话费用，面板
  「子代理会话」区永不出现，`.catch` 静默吞掉，无任何报错。
- **根因**：`currentSessionId()` 读 `ctx.sessions.list.getSnapshot().current`，
  而真实 sessions store 的快照**没有 `current` 字段**（官方插件一律用
  `byId` + `retainedBy.mainView > 0` 找当前会话）。id 恒为 `undefined`，
  `loadTree()` 开头就 return。冒烟测试用带 `.current` 的 ctx 替身，
  所以从未暴露。
- **修法**：插槽是 `scope: "session"`，cordis 客户端运行时的标准 props 就携带
  `sessionId`——座位组件把它直接传进命令式 UI，`loadTree()` 优先使用；缺省时
  回退到官方同款 `byId` 扫描（不再读 `.current`）。测试改为经 props 传
  sessionId，与真实挂载路径一致。
- 实测：重启后历史会话（含 5 个子代理、子代理占 60% 费用的真实案例）面板即出
  「子代理会话」拆分，pill 显示含树总费用。

## 0.1.5 — 2026-09-24

**修复（适配 DSH 0.1.7-alpha.2 的 v4 会话日志）**

- **子代理 / agent-team 费用归集在 alpha.2 上完全失效**：`lib/tree.js` 两处硬编码
  `session.v3.jsonl.zstd`，而 alpha.2 起新会话只写 `session.v4.jsonl.zstd` ——
  `listWorkspaceSessions` 扫不到任何子会话头部，`sessionLogFile` 对 v4-only 会话
  必然落空，树路由恒返回 `total=0 / count=0`。客户端因「无子代理」静默回退为仅
  本会话费用，面板「子代理会话」区永不出现，全程无任何报错。
- 现按 **v4 优先、v3 兜底**探测日志文件名（升级前的老会话两代并存，v3 是死数据，
  必须优先 v4）。归集条件 `origin === 'subagent'` 无需改动：实测 agent-team 队员的
  会话头部即 subagent 语义（`origin: 'subagent'`、`parentSession`、`delegationDepth`），
  天然被覆盖。
- 已在真实磁盘数据上验证（1 本体会话 + 1 subagent + 1 agent-team 队员的树正确归集
  与计价），57 项测试全过。

## 0.1.4 — 2026-09-20

**修复（适配 DSH 0.1.7-alpha.1）**

- **面板透明**：alpha 把 `--dsw-specific-menu` 从不透明色改为半透明（浅 `#f8f9fa94` /
  深 `#30313680`），官方面板配套加了毛玻璃 `backdrop-filter`。本插件的面板只抄了背景
  色没抄模糊，内容直接透底。现已补上
  `backdrop-filter:var(--dsw-menu-backdrop-filter, blur(40px) saturate(150%))`
  （带 fallback，旧版无此变量时也不受影响）。
- sep 分隔点颜色 `--dsw-alias-separator-primary` 在 alpha 里被官方 CSS 引用却无人定义
  （上游回归），兜底到 `--dsw-alias-label-tertiary`。
- pill 字号对齐 alpha 的官方统计行（`calc(--dsh-content-font-size-secondary - 1px)`）。
- 已核对面板用到的全部 22 个主题 token：除上述三处外其余在 alpha 中均有定义。

## 0.1.3 — 2026-09-20

**修复**

- **pill 钉不到最右 + 挤压官方 pill 的真正根因**：放置逻辑依赖官方 StatsPills 根节点
  的 `data-composer-stats` 标记，但该属性在当前 DSH 版本里**并不存在**（全仓库可证），
  合并分支从未激活 —— pill 长期处于独立态，其 `width:100%` 把同行的官方 pill 挤出
  省略号；上一版加在合并态上的 `order:999` 自然也从未生效。
  现改为纯插槽方案：官方 stats（order 0）与本插件（order 1）都是
  `conversation.composer.dock` 列表插槽的占用者，位置由插槽契约保证；pill 根节点改为
  紧凑项（`flex:none`，不再 `width:100%`），`margin-left:auto` 钉在 dock 行最右端、
  ContextMeter 左侧；删除全部搬运/观察者代码；面板改为右对齐锚定（贴右不溢出视口）。

## 0.1.2 — 2026-09-20

**修复**

- 合并态 pill 钉在官方统计行**最右端**（`order:999` + `margin-left:auto`）——此前
  `appendChild` 挂到行尾后，React 重渲染会把后插入的官方节点排到它后面。
- pill / 面板主金额在存在未定价模型时带「+」后缀：未定价用量此前被静默按 0 计入，
  显示 ¥0.0000 但 token 数照涨，极具误导性（面板里本来就有「价格未知」行）。

**新增**

- 内置价目加入 `glm-5.3-flash`（zai-coding-cn 路由）：标准价 输入 0.8 / 缓存命中
  0.23 / 输出 2.8 元/M，不分峰谷（bigmodel.cn，2026-09-20 核对；限时五折已到期不采用）。
  GLM Coding 套餐用户注意：套餐额度内边际成本为 0，此数为按 API 价的等效估算。
- 核验日期更新为 2026-09-20（DeepSeek 价目同日复核无变化）。

## 0.1.1 — 2026-09-18

**修复**

- **子代理树汇总从未生效**（价格只显示本会话、比真实消耗低数倍）：
  - `findWorkspaceDir` / `sessionLogFile` 拼路径时漏掉了 `sessions/<工作区目录>/`
    这一层，任何会话都定位不到日志（`workspace-not-found`）；且顶层会话目录带
    `session-` 前缀而子代理不带，归一化后的 id 拼不出真实目录名 —— 现在两种写法都探测。
  - `createTreeSource` 闭包引用了不在作用域内的 `holder`，树路由一被调用就抛
    `ReferenceError`；客户端把失败静默吞掉后永远回退到「仅本会话」费用。现在价目
    持有器作为参数传入。
  - `balance.enabled=false` 会连带跳过树路由注册 —— 两个独立功能解耦。
  - `sessionsRoot()` 未设 `DSH_HOME` 时默认 `~`，对齐 DSH 的 `${DSH_HOME:-$HOME/.dsh}`
    约定改为 `~/.dsh`。
  - 补齐真实磁盘布局下的树路由端到端测试（此前 0 覆盖，以上问题全部漏网）。
- 在线抓取的价目条目过 `sanitizeRates`：缺省桶（如官方页没有的 `cacheWrite`）继承
  内置价，而不是静默按 0 元计。
- `listWorkspaceSessions` 只解压日志首帧读头部，不再为读 200 字节的头整本解压。

## 0.1.0 — 2026-09-10

首个版本。

**功能**

- 在输入框下方的统计行内，加一枚与官方统计 pill 同款风格的「本会话 API 费用」胶囊：
  显示费用、账户余额与缓存命中率，点击向上展开明细面板。
- 费用来自官方 `sessionProjections` 投影（`costPill` 键），按每条 provider 上报的
  `assistant/message` usage 样本折叠，按样本时间归属高峰/空闲时段分别计价。
- 账户余额来自宿主侧 **loopback-only** 精确路由 `/api/cost-pill/balance`，走提供商
  自己的 `GET /user/balance`；API Key 只在宿主进程内解析使用，不下发浏览器、不落盘。
- 面板内容：计费时段、四个 token 桶、高峰/空闲金额、缓存命中率、账户余额（含充值/
  赠送拆分与手动刷新）、分模型明细、单价表与核验日期。
- 内置价目逐条核对自官方定价页（核对于 2026-09-10），并有「价格门禁」单测防止被
  无意改动；`pricing` 配置可覆盖任意模型（支持完整 `provider/model` 键与最长前缀匹配）。

**兼容性**

- 在 DSH `0.1.5-rc.1` 上验证（客户端与宿主两侧）。
- 合并进官方统计行依赖官方自带的 `data-composer-stats` 属性；该属性不存在时自动降级
  为独占一行的居中布局，功能不受影响。

**已知限制**

- 不做跨调价的历史分段：历史样本一律按当前价目重算。
- 未提供设置卡片：价格覆盖与余额阈值通过插件行 `config` 配置。
- 金额为估算值（中转折扣、赠送额度、按小时计费的缓存存储无法从会话 token 推算）。
