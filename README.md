# dsh-query-entry — 查询模式（单入口）

> A DeepSeek Harness plugin that adds a **Query mode**: the agent starts with a single `query` tool instead of the full tool catalog. A full-capability subagent picks the best tool or skill; tools are loaded into the session on demand, and skills come back as full instructions. Nothing is added to the tool catalog until it is needed.

给 DSH 增加一个 Agent Preset「查询模式」：会话**起始**只看到 `query` 一个工具，也看不到 skill 目录。调用 `query` 时，一个开着完整模式（默认 `standard`）的子代理在**全部工具与技能**里选出最合适的一个：

- 工具：把它的 `ToolDefinition` 注册进**当前 agent 的作用域**，下一步就能直接调用；
- 技能：用子代理模式作用域的 `ScopeKey` 读出完整正文，直接放进 `query` 的结果里。

纯插件实现：不修改 DSH 本体，也不覆盖任何随包 preset。

## 为什么这么做

- 给不需要全部工具的会话省下每轮的 schema 开销；需要什么再加载什么。
- 选择交给一个能看到完整目录的子代理，主会话不必先塞进几十个工具的定义。
- 加载后仍走 DSH 正常工具管线：权限、沙箱、审批按当前会话策略执行。

## 安装

要求：DSH `0.2.2-rc.5`（在 Windows Desktop profile 上开发与验证；bundle 本身平台无关）。

```sh
git clone https://github.com/shuiyue369/sparse-tool-invocation.git
```

然后在 DSH 里任选一种：

1. **插件 → 添加插件**，选择克隆下来的目录；
2. 或让 agent 调用：
   `plugin_manager install_bundle target="<克隆目录的绝对路径>"`。

安装后**重启 DSH**（本地 `link:` bundle 的代码更新由 plugin manager 标记为 `restart-required`），再新建会话，在模式选择器里选「**查询模式**」。

## 使用

- 先说需求，例如「读取 `README.md` 的前 20 行」：模型会先调 `query` 找到 `read`，下一步直接调用已加载的 `read`。
- 需要技能时（如「用 Python 生成带公式的 xlsx」）：`query` 选中 `office-xlsx`，完整说明会直接出现在结果里，模型按说明执行。
- 已加载的工具留在该会话工具面里；开新会话即回到只有 `query` 的状态。

## 工作方式

```
查询模式会话（起始工具面：只有 query）
  └─ query(need, kind?)
       ├─ 起一个 standard 模式的子代理（完整工具 + 技能目录）
       │    └─ 选一个，回 JSON：{ kind, name, description, keyArguments }
       ├─ 工具：从 standard preset 作用域取 ToolDefinition
       │    └─ 注册进当前 agent 作用域：exec.agent.ctx.tools.register(...)
       │         └─ 下一步直接调用
       ├─ 技能：ctx.skills.get(name, { scope: standard preset 的 ScopeKey })
       │    └─ 正文放进 query 结果（<skill_content> ...）
       └─ 返回名称 + 功能 + 关键参数 + 加载结果
```

几个关键决定：

- **按 agent 加载**：工具注册在 `exec.agent.ctx` 上，agent 释放时自动卸载；同名再次选中会替换旧注册。
- **不安装 `skill` 工具**：技能注册表按作用域分层，把 `skill` 工具装到调用者作用域后，它会去调用者的层里查名字并报 `unknown`（实测）。用 `childPreset` 的 `ScopeKey` 直接读正文，查找层和结果来源才一致。
- **屏蔽全局工具**：起始工具面用 `ctx.tools.restrict({ deny })` 挡住宿主全局工具；preset 可能早于部分宿主工具行激活，所以插件在 `tools/change` 时补扫新增全局名。
- 子代理用 `delivery: 'caller'`，不会往父会话注入完成通知。

## 配置

```yaml
- id: query-entry
  name: '@local/dsh-query-entry'   # 本 bundle 安装后的包名
  config:
    toolName: query          # 唯一入口的名字
    childPreset: standard    # 子代理使用的完整模式，也是加载定义/技能的来源
    provider: spawn          # 子代理后端
```

## 验证状态

- `node test.mjs`：覆盖工具加载、技能正文、重复加载替换、定义缺失、空参数报错。
- `node check-display.mjs`：校验 locale、图标、详情页资源与 manifest 导出。
- 进程内实测：查询模式子代理可见 `query, read`，并成功执行 `read` 读到文件内容；`ctx.skills.get('dsh-doc', { scope: standard })` 与 `office-xlsx` 均已通过临时探针取到正文。
- 完整模式内的技能端到端尚未回归；如果你在本地测出异常，欢迎提 issue。

## 仓库结构

| 文件 | 作用 |
|---|---|
| `cordis.patch.yml` | 声明 preset `query-entry`（persona + `entry.js`），不挂任何其他工具插件 |
| `entry.js` | 注册唯一的 `query` 工具；屏蔽全局工具；起子代理；按选择加载工具或技能正文 |
| `index.js` | 兼容别名：`entry.js` 改名前的旧模块 URL 仍可加载 |
| `package.json` | bundle 清单：`dsh.bundle.patch`、locale/icon 导出 |
| `locale/en.json`、`locale/zh.json` | 插件管理器里的标题、说明与详情页入口 |
| `docs/DETAIL.md`、`docs/preview.svg` | 详情页的单图说明 |
| `icon.svg` | 插件图标 |
| `test.mjs`、`check-display.mjs` | 无 DSH 运行时也能跑的单测与资源校验 |

## 已知限制

- 每次 `query` 会启动一个完整模式的子代理（一次独立模型请求），适合「按需加载」而不是高频重复查询。
- 已加载的工具会一直留在该会话工具面里；只浏览不加载时不会多出 schema。
- 技能正文会进入会话上下文；超过 32000 字符会截断并在结果里注明。
- 工具定义从 `childPreset` 的作用域复制后再注册到调用者作用域。绝大多数工具只依赖宿主服务；依赖自身 preset 隔离服务的工具（例如 `exit_plan_mode` 依赖 plan 模式）可能行为不完整。
- 本地 `link:` bundle 的代码更新需要重启 DSH 才会加载。

## License

MIT
