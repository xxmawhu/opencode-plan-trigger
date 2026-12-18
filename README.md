# plan-trigger

面向 OpenCode 用户。

OpenCode 插件。监控项目根目录下的 `plan/`，新写入完成的 plan 文件会立即注入当前会话，提示词为：

> 请严格遵守{plan-path}的内容，完成所有的任务

其中 `{plan-path}` 为项目内相对路径，形如 `./plan/2026-11-02_refactor.md`。

## 环境要求

- OpenCode 1.x 或 2.x（同一份安装同时服务两代宿主）
- 无需安装任何 npm 依赖

## 安装

从 GitHub 拉取仓库后执行安装脚本：

```bash
git clone https://github.com/xxmawhu/opencode-plan-trigger.git
cd opencode-plan-trigger
./install.sh
```

克隆使用 HTTPS，匿名只读，不需要 GitHub 账号、SSH 密钥或仓库访问权限。

安装布局遵循 OpenCode 插件安装契约 v1：

- 入口（两代共用同一文件）：`~/.config/opencode/plugin/plan-trigger.ts`
- 共享库（在插件扫描目录之外）：`~/.config/opencode/plan-trigger-lib/`

安装同时满足三条约束：

- 库在扫描区外：宿主不会把 `plan-trigger-lib/` 当插件加载。
- 单次生效：一个入口文件，每进程只激活一次。
- 零告警验收：两个宿主启动日志均无 `failed to load plugin`。

重新执行 `./install.sh` 即可升级，重复安装结果一致。仓库已配置 `post-merge` hook，`git pull` 后会自动重新安装。

安装日志写入仓库 `log/install.<日期>.log`。若该目录不可写（只读副本、他人属主等），日志降级到 stderr，安装照常完成。

验证：重启 OpenCode，在任意项目写入一个非空 `plan/*.md`，随后查看运行日志出现 `injected plan prompt`。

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

## 日志

- 运行日志：`~/.local/state/opencode-plan-trigger/plan-trigger.log`
- 安装日志：`log/install.YYYYMMDD.log`

多个 OpenCode 进程（不同宿主、不同节点）共用同一 `~/.local/state/opencode-plan-trigger/` 时，同一 plan 路径只注入一次：派发前写入状态目录的 claim 记录在进程间互斥，成功送达后转为永久记录。

启动日志每条都带两个摘要：

```json
{"message":"plan-trigger loaded","extra":{"digest":"<已加载>","diskDigest":"<磁盘当前>"}}
```

两者一致表示进程运行的就是磁盘上的版本；不一致说明安装件已升级但进程未重启：

```bash
rg 'plan-trigger' ~/.local/state/opencode-plan-trigger/plan-trigger.log | tail -3
rg 'installed lib digest' log/install.*.log | tail -1
```

出现 `plan-trigger running copy differs from disk` 时重启会话即可应用新版本。

## 卸载

```bash
rm -rf ~/.config/opencode/plugin/plan-trigger.ts \
       ~/.config/opencode/plan-trigger-lib
```

旧版本遗留的 `~/.config/opencode/plugin/plan-trigger-lib` 与
`~/.config/opencode/plugins/plan-trigger` 会被 `install.sh` 自动删除。

## 常见问题

**没有触发注入**

确认 plan 文件非空、扩展名任意但文件名不以 `.` 开头，并查看运行日志是否有 `injected plan prompt`。

**编辑 plan 后不再注入**

设计行为：同一路径只注入一次。需要再次触发时，换一个文件名。删除同路径重建也不会重注。

**升级后如何生效**

插件更新后重启 OpenCode/会话即可生效。旧状态文件与 claim 记录可保留，新版本按路径去重，无需手工清理；若希望某个已记录路径重新注入，删除对应的 `~/.local/state/opencode-plan-trigger/state-*.json` 与 `claims/` 下对应记录后重启。

判断进程是否仍运行旧版本：运行日志里 `plan-trigger loaded` 的 `digest` 与 `diskDigest` 不一致、或出现 `plan-trigger running copy differs from disk` 即为未重启。

**同一 plan 被两个 OpenCode 进程同时监控**

两个进程共用同一状态目录时仍只注入一次：派发前的 claim 记录跨进程互斥，送达后的记录在进程间共享。若两者使用不同的状态目录（例如不同用户账号），则各自独立去重。

**注入了但会话没有开始执行**

注入会发送到最近活跃的会话；当前没有打开会话时，排队等待新会话出现后再注入。

**启动日志出现 `failed to load plugin`**

重新执行 `./install.sh`。若仍出现，检查 `~/.config/opencode/plugin/` 与
`~/.config/opencode/plugins/` 下是否残留旧版库目录。