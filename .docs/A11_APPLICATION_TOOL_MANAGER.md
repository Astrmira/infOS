# 子应用工具管理层

> **架构基线**：[A10_APPLICATION_INTEGRATION §5.4](./A10_APPLICATION_INTEGRATION.md#54-双向-capability-与-tool-projection)、[M02_CAPABILITY_GATE](./M02_CAPABILITY_GATE.md)
> **最后更新**：2026-10-26

---

## 1. 定位

子应用（Arca、Pictoria 等）在 `toolProjections` 里声明要给主 Agent 用的工具。子应用启动、Endpoint 就绪之后，这些工具才动态注册到 `ApplicationToolManager`；能不能调用，再由通用的 `CapabilityGate` 判定：

```text
子应用内部声明的工具（manifest.toolProjections）
→ 子应用自身适配器（Endpoint / Capability Offer）
→ infOS 侧适配器（ApplicationCapabilityRuntime + 各应用 toolInvocation）
→ 子应用工具管理层（ApplicationToolManager）
→ 工具门禁层（CapabilityGate）
→ 主 Agent
```

管理层只负责回答两个问题：现在有哪些子应用工具在线，它们各属于哪个子应用。调用权限仍按现有规则判定，包括角色能力矩阵、通道约束、请求作用域（ambient / follow_up）和 Thread 级禁用，子应用工具没有任何旁路。

该层属于主应用的 Integration Foundation，管理的是宿主 Tool Projection，不承接子应用业务或改变双方适配器的职责。实际调用链保持为：

```text
主 Agent → CapabilityGate / ToolExecutor
        → 主应用侧专属适配器的工具 Handler
        → 已绑定 Capability Port / 协议传输
        → 子应用侧适配器 → 子应用公开 Operation
```

管理层不直连子应用数据库、内部服务或内部 Agent，也不决定任务所有权与取消规则。应用数据和任务仍由子应用负责，跨边界协议与授权由既有 Foundation 负责。

工具重新上线后，业务重试按各自的持久记录处理。文稿保存按原事务重取回执，见 [Arca 文稿保存与恢复](./A10_APPLICATION_INTEGRATION.md#当前-arca-文稿保存与恢复)。创作结果按运行修订交付，见 [Pictoria 宿主接入](./B30_PICTORIA_STUDIO.md)。

社交应用（`apps/social`）仍走原有的 `interact_with_social` 内置入口，不在本层范围内。

## 2. 生命周期

| 阶段 | 行为 |
| --- | --- |
| 接入 | infOS 侧适配器在装配时调用 `applicationTools.declare(realm, manifest)`，拿到一份只能操作本子应用工具的 `ApplicationToolDeclaration`。Realm 必须有效且应用 ID 与 Manifest 一致。同一子应用只能接入一次，此时尚未注册工具。 |
| 上线 | 子应用启动、Endpoint 绑定到可用的 Offer 之后，运行时调用 `declaration.online(name, handler)`，经 Realm 以宿主投影的方式注册进 `ToolRegistry`，`packageId` 为 `application:<appId>`。单个工具的定义与在线目录在同一同步调用内登记。 |
| 下线 | 断线、Offer 撤销、应用被禁用或停止时，调用 `offline` / `offlineAll`。工具会立即从 `ToolRegistry` 和管理层中整条移除。 |
| 释放 | Realm 释放时，接入记录和在线工具一并撤销，之后可以重新接入。旧声明无法重新上线，在线状态和注销完成均按 Realm 实例核对，避免影响新实例。 |

子应用工具不常驻列表：当子应用未启动或已断开连接时，主 Agent 的工具定义、角色能力配置页和会话工具菜单中同步移除其工具（见 [A10 §5.4](./A10_APPLICATION_INTEGRATION.md#54-双向-capability-与-tool-projection)）。

## 3. 排序与提示词缓存

动态工具上下线时需保持模型提示词缓存前段稳定：

- `packages/backend/src/services/agent/toolOrder.ts` 提供统一比较函数 `compareToolNames`：常驻工具排在前面，动态工具排在后面，两组内部沿用函数名字母序。
- 发给模型的函数定义（`canonicalTools`）和系统提示词中的工具说明（`CapabilityGate.describeTools`）共用此顺序。
- 装配根通过 `setDynamicToolPredicate((name) => applicationTools.has(name))` 将在线子应用工具标记为动态工具。

子应用上下线仅改变工具列表末尾，前段常驻工具保持不变；独立子应用进程未注入该判定，沿用默认字母序。

## 4. 冲突与不支持的声明

- 工具名与已在线的其他子应用工具，或主应用工具重名：上线失败并记录日志，已有工具不会被覆盖。
- 调用语义为 `open_session`：宿主还没有实现会话通道，接入时跳过并记录日志，其余工具照常工作。`submit_task` 目前与 `invoke` 走同一条调用路径。
- 每个子应用只能上下线自己 manifest 里声明过的工具（否则报 `APPLICATION_TOOL_UNDECLARED`）。

## 5. 能力配置界面

`GET /api/agents/tools` 返回的列表中，在线的子应用工具会多带一个字段：

```ts
source?: { kind: 'application'; appId: string; appName: string }
```

角色配置页会把这些工具单独归入排在最后的“子应用”分组，并显示所属子应用的名称。

### 角色勾选与 `application:*`

子应用工具不常驻列表，所以不能靠“逐个列出工具名”来记住角色的授权：子应用离线时修改别的开关，前端只能看到在线工具，逐个展开会把离线子应用的工具丢掉。为此沿用 `mcp:*` 的做法：

- 角色能力配置里写 `application:*`，表示“放行当前在线的全部子应用工具”，判定依据是工具 `packageId` 以 `application:` 开头。和 `mcp:*` 一样，只在默认作用域生效，ambient / follow_up 作用域不受影响。
- 前端从 `*` 展开为显式列表时，内置工具逐个列出，同时保留 `application:*` 与 `mcp:*`，不因当前离线丢失授权。
- 前端显示与后端均识别这两种通配符。在通配符状态下关闭单个动态工具时，把所有覆盖它的通配符展开为其余可见工具的显式白名单；保存后该工具不再被通配符放行。
- 展开后的同类新工具不自动获权，需重新勾选或恢复通配符；其他工具类别的通配符不受影响。

由于通配符并非真实工具名（若参与通道工具集求交集会被过滤），`application:*` 与 `mcp:*` 均直接从角色能力配置读取并在当前在线或已注册工具范围内求值。

## 6. 接入新的子应用

1. 在子应用 manifest 中声明 `endpoints`、`offeredCapabilities` 和 `toolProjections`。`ApplicationIntegrationService` 会校验每个投影是否绑定了已声明且已发布的 Operation。
2. 在装配根注册该子应用的 Realm，然后调用 `applicationTools.declare(realm, manifest)`。
3. 把得到的接入凭据交给 `ApplicationCapabilityRuntime`。如需定制调用方式，通过 `toolInvocation` 回调扩展。
4. 宿主投影工具统一通过 `applicationTools.declare` / `online` 注册，不直接调用 `realm.registerTool(..., { hostProjection: true })` 或 `toolRegistry.register`。
