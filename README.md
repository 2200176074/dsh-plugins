# DSH 插件合集

三个 DeepSeek Harness（dsh / dsh-go）插件，来自同一台手机的日常使用与调试。

## dsh-codebuddy-cli

复用 CodeBuddy CLI 的登录态，把 CodeBuddy 侧的模型接入 DSH。

来源：上游 [fu827707013/dsh-codebuddy-cli](https://github.com/fu827707013/dsh-codebuddy-cli) v0.4.6（MIT）。
本目录是本地修改版，改动集中在模型能力面：

- `resolveUpstreamReasoning` 折叠上游的单数 `effort` 形态（`effort` + `summary`，无 `supportedEfforts`）为完整档位梯形；原实现读成空数组，这些型号在思考深度里一个可选项都没有。
- 新增 `REFUSES_OFF_MODEL_IDS`：声明 `canDisableThinking: true` 但线上拒绝 `off` 的型号不再提供该档位。
- 新增 `dropRefusedReasoning`：老会话带着 `off` 出网时丢弃该字段。
- 静态名册按实测能力值重写（16 条，随上游 `/v3/config` 逐项核对）。

最近一次对齐（2026-11-27）：上游新增 `glm-5.4`（1M 上下文 / 32K 输出 / x0.69 / 可关思考），
`kimi-k3-1` 的档位由 `low/high/xhigh` 变为 `low/high/max`。

实测依据：`deepseek-v4.1-flash`、`deepseek-v4-pro` 发 `reasoning_effort: "off"` 返回 code 11133；
`glm-5.4`、`glm-5.2`、`kimi-k3-1`、`kimi-k2.8-preview`、`mimo-v2.6-pro` 的 `off` 实测 200，保留可关；
单数 `effort` 形态（`mimo-v2.6-pro`）`low` 与 `xhigh` 分别实测 200，整条梯形可调；
识图 16/16 通过（单张纯色 PNG 判色验证）。

## dsh-model-sync（模型更新）

dsh-go 原生插件。输入框上方「模型更新」胶囊 + 面板，比对 dsh-codebuddy-cli 与
WorkBuddy 当前提供的模型，并按**能力**对齐 —— 不只是名字。

比对维度：名称、上下文、输出上限、积分倍率、识图、思考档位、能否关思考、仅推理、默认档。

对齐做两件事：

1. **静态名册**（`lib/installed.js`）— 改写 codebuddy 插件的 `FALLBACK_CODEBUDDY_MODELS`。
   文件名带构建哈希，按内容定位而非写死路径。原件存 `.orig`（只写一次），
   每次改写前存 `.bak`。
2. **运行时解析**（`lib/patcher.js`）— 整函数替换 `resolveUpstreamReasoning`，
   注入 `REFUSES_OFF_MODEL_IDS`、`SINGULAR_EFFORT_LADDER`、`dropRefusedReasoning`。
   幂等：重复点不叠加，上游插件升版后点一次重新套上。

为什么两件事都要做：静态名册只在冷启动或上游拉不到时兜底，真正把上游响应投影成
选型面板的是运行时那段代码。名册写对了、这段没对，实际用起来仍是旧能力面。

## dsh-wb-credits（WB 积分）

dsh-go 原生插件。读本机已登录的 CodeBuddy / WorkBuddy 账号，把剩余积分画在
dsh-go 原生界面：输入框统计条一行 + 点击展开明细面板（合计积分、各套餐剩余进度、
当前模型倍率）。支持手动刷新与每日签到。

凭证只在本机读取（`$DSH_HOME` 下的登录态），不上传、不落盘副本。

## 安装

```sh
# dsh 网页版 / 桌面端
npx -y @deepseek-ai/dsh plugin --profile web add <本仓库路径或 npm 包>

# dsh-go 手机版原生插件（模型更新、WB 积分）
dsh plugin --profile web add /path/to/plugin-dir
```

两个 dsh-go 原生插件不是 Cordis bundle，装在 `$DSH_HOME/dsh-go/plugins/` 下。

## 许可

`dsh-codebuddy-cli` 沿用上游 MIT（Copyright (c) 2026 Corrine Hu），见其目录内 LICENSE。
其余两个为本地插件，MIT。
