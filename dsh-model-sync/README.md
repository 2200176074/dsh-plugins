# local-model-sync（模型更新）

输入框上方的「模型更新」胶囊 + 面板。比对 dsh-codebuddy-cli 与 WorkBuddy
当前提供的模型，并按**能力**对齐，不只是名字。

## 比什么

`lib/upstream.js` 的 `diffRosters` 逐型号比：

- 名称、上下文长度、输出上限、积分倍率
- 识图（supportsImages）
- 思考档位（supportedEfforts）
- 能否关思考（canDisableThinking）
- 仅推理（onlyReasoning）
- 默认档（defaultEffort）
- 是否推理（supportsReasoning）
- 促销徽章（badges）

只在名字和上下文上比是历史缺陷：`onlyReasoning` 从 true 变 false、
`canDisableThinking` 从可关变不可关，都不会被算成差异，于是「检查更新」说
已是最新，实际选型能力是错的。

## 对齐时改什么

两条独立的路径，缺一条都不算对齐：

1. **静态名册**（`lib/installed.js`）
   改写 codebuddy 插件里 `FALLBACK_CODEBUDDY_MODELS`。这只在冷启动、
   上游拉不到时兜底用。文件名带构建哈希，所以按内容定位，不写死。

2. **运行时解析**（`lib/patcher.js`）
   把 `resolveUpstreamReasoning` 整函数替换掉，并注入 `REFUSES_OFF_MODEL_IDS`、
   `SINGULAR_EFFORT_LADDER`、`dropRefusedReasoning`。这才是把上游响应投影成
   选型面板的那段代码 —— 名册对了这段没对，实际用起来仍是旧能力面。

补丁是幂等的：整函数替换 + 幂等判断，重复执行不叠加，上游插件升版后点一次
「对齐能力」即可重新套上。

## 能力判定依据

不是照抄上游声明，是实测过的：

- `deepseek-v4.1-flash`、`deepseek-v4-pro` 声明可关思考，但线上发
  `reasoning_effort: "off"` 回 11133。所以它们不进可关列表；老会话带着
  off 出网时 `dropRefusedReasoning` 会把字段删掉。
- 单数 `effort` 形态（`mimo-v2.6-pro`）不是「只有一档」，实测整条梯形可调，
  折叠成 low/medium/high/xhigh/max。

## 补丁「在位」和「生效」是两件事

插件代码是引擎启动时读进内存的，之后对 `.js` 的写入只影响下一次启动。只看文件
内容会让面板在「刚打完补丁、还没重启」时谎报已就位 —— 那时点开选型面板看到的
仍是旧能力面。

`lib/patcher.js` 的 `patchFreshness` 读插件自己写的心跳文件
（`.codebuddy-host-heartbeat.json`，含注册时刻与 pid），拿文件 mtime 比注册时刻：
晚 1 秒以上即判定这份代码是在当前进程载入之后写的，面板会提示先去重启。

## 面板

- 「检查更新」只读，报告能力级差异 + 运行时补丁状态
- 「对齐能力」写名册 + 打运行时补丁，写前备份 `.pre-capalign-<时间戳>`
- 改完要重启引擎（设置 › 本机引擎 › 重启）
