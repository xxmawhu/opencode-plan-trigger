# plan-trigger

面向 OpenCode 用户。

OpenCode 插件。监控项目根目录下的 `plan/`，新写入完成的 plan 文件会立即注入当前会话，提示词为：

> 请严格遵守{plan-path}的内容，完成所有的任务

其中 `{plan-path}` 为项目内相对路径，形如 `./plan/2026-11-02_refactor.md`。

## 环境要求

- OpenCode 1.x 或 2.x（同一份包同时服务两代宿主）
- 插件无第三方运行时依赖

## 安装

插件已发布到 npm：`opencode-plan-trigger`。

### OpenCode v2

```bash
opencode plugin add opencode-plan-trigger
```

该命令把插件加入全局配置 `opencode.json`（默认 `~/.config/opencode/opencode.json`）的 `plugins` 数组。也可以手动编辑：

```json
{
  "plugins": ["opencode-plan-trigger"]
}
```

安装或修改配置后重启 OpenCode。需要固定版本时写 `opencode-plan-trigger@<版本>`，例如 `opencode-plan-trigger@0.1.0`。

### OpenCode v1

在 `opencode.json` 的 `plugin` 数组加入包名，然后重启 OpenCode：

```json
{
  "plugin": ["opencode-plan-trigger"]
}
```

同一份配置不要同时写 `plugin` 与 `plugins` 两个键。

### 从旧版手动安装迁移

若曾用旧版复制脚本安装过，先删除旧文件，避免与 npm 包重复加载：

```bash
rm -rf ~/.config/opencode/plugin/plan-trigger.ts \
       ~/.config/opencode/plan-trigger-lib \
       ~/.config/opencode/plugins/plan-trigger
```

## 使用

在项目根目录创建 `plan/` 目录，写入任意 `.md` 文件即可。文件保存后约 1 秒触发注入；同一路径的 plan 只注入一次，之后编辑（勾选任务、追加跟踪记录）不会再次注入。

```bash
your-project/
  plan/
    2026-11-02_refactor.md
```

说明：

- 空文件不触发，等待写入内容后再注入。
- 隐藏文件、`.gitkeep`、`.tmp` / `.part` / `.swp` 等临时文件忽略。
- 插件启动时，修改时间早于 10 分钟的 plan 文件记为基线不注入；10 分钟内新写入的文件仍会正常注入。已记录的路径即使之后内容变化或短暂消失，也不会再次注入。
- 删除同路径后重建不会重新注入（避免编辑器原子保存被误判为新 plan）；需要再次触发时换一个文件名。
- 插件按最近的 `.git` 或 `plan/` 目录确定项目根；会话目录切换到子目录时仍监控项目根 `plan/`，不会为子目录另建 watcher。
- 项目根下没有 `plan/` 时最多轮询 30 分钟，超时停止并记录一条日志；停止后不再重建 watcher，创建目录后需重启会话才会重新监控。
- 目录变化偶尔漏检时会在 30 秒内自动复查补上。
- 当前没有可用会话时，注入任务会排队等待，最长保留 30 分钟。
- `~/.local/state/opencode-plan-trigger/` 写入去重记录。

## 更新与卸载

OpenCode v2：

```bash
opencode plugin check
opencode plugin update opencode-plan-trigger
opencode plugin remove opencode-plan-trigger
```

OpenCode v1 手动修改 `opencode.json` 的 `plugin` 数组后重启。

## 验证

插件运行日志在 `~/.local/state/opencode-plan-trigger/plan-trigger.log`。启动后确认日志出现 `plan-trigger loaded`，且 `digest` 与 `diskDigest` 一致：

```bash
tail -n 20 ~/.local/state/opencode-plan-trigger/plan-trigger.log
```

在任意项目写入一个非空 `plan/*.md`，日志出现 `injected plan prompt` 表示注入成功。

`digest` 是进程启动时加载的库摘要，`diskDigest` 是磁盘上的库摘要。两者不一致或出现 `plan-trigger running copy differs from disk` 时，重启会话或重启 OpenCode 即可加载新版本。

## 日志

- 运行日志：`~/.local/state/opencode-plan-trigger/plan-trigger.log`

多个 OpenCode 进程（不同宿主、不同节点）共用同一 `~/.local/state/opencode-plan-trigger/` 时，同一 plan 路径只注入一次：派发前写入状态目录的 claim 记录在进程间互斥，成功送达后转为永久记录。

## 常见问题

**没有触发注入**

确认 plan 文件非空、扩展名任意但文件名不以 `.` 开头，并查看运行日志是否有 `injected plan prompt`。

**编辑 plan 后不再注入**

设计行为：同一路径只注入一次。需要再次触发时，换一个文件名。删除同路径重建也不会重注。

**升级后如何生效**

插件更新后重启 OpenCode 或重启会话即可生效。旧状态文件与 claim 记录可保留，新版本按路径去重，无需手工清理；若希望某个已记录路径重新注入，删除对应的 `~/.local/state/opencode-plan-trigger/state-*.json` 与 `claims/` 下对应记录后重启。

判断进程是否仍运行旧版本：运行日志里 `plan-trigger loaded` 的 `digest` 与 `diskDigest` 不一致、或出现 `plan-trigger running copy differs from disk` 即为未重启。

**同一 plan 被两个 OpenCode 进程同时监控**

两个进程共用同一状态目录时仍只注入一次：派发前的 claim 记录跨进程互斥，送达后的记录在进程间共享。若两者使用不同的状态目录（例如不同用户账号），则各自独立去重。

**注入了但会话没有开始执行**

注入会发送到最近活跃的会话；当前没有打开会话时，排队等待新会话出现后再注入。

**启动日志出现 `failed to load plugin`**

确认 `opencode.json` 已按对应宿主版本登记 `opencode-plan-trigger`，且 `plugin` / `plugins` 两个键没有混写；随后执行 `/reload`（v1 重启 OpenCode）。若仍失败，升级 OpenCode 后重试。
