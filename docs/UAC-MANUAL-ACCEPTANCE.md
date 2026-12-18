# 管理员档位（真实 UAC）手动验收步骤

> 状态：**手动验收，未自动验证**。自动化测试（`tests/permissions-elevated.test.mjs`）使用
> `MY_AGENT_ELEVATION_TEST_DIRECT=1` 直接 spawn 验证协议与生命周期，**不弹 UAC**；
> 真实 UAC 只能在本机由人操作确认，不能把 Direct 测试当作真实 UAC 已验证。

环境：Windows 10/11；本机已按 README 启动面板（默认 `http://127.0.0.1:8790`）；`MY_AGENT_ELEVATION_TEST_DIRECT` 未设置。

## 步骤

1. **前置**
   - 打开一个特派委员的「委员设置」，当前档位为「受限」或「用户权限」。
   - 记下 `data/members/<id>/elevation-runtime.json` 是否存在（应不存在或为旧状态）。

2. **UAC 弹出**
   - 在设置页选「管理员权限」→ 勾选确认 → 点「应用权限档位」。
   - 期望：Windows 弹出 UAC 对话框（标题是 Node.js / node.exe，来自 `kernel/elevated-worker.mjs`）。
   - 记录：UAC 是否弹出（是 / 否）。

3. **确认后获得管理员 Token**
   - 点「是」。
   - 期望：设置页显示「当前档位：管理员权限」，执行环境状态 running（显示 pid/port）。
   - 验证：`elevation-runtime.json` 已生成，且**不含** token 字段（只含 pid / port / memberId / home / startedAt / elevated）。
   - 验证：`elevation-runtime.json` 的 pid 对应的进程在任务管理器里可见（node.exe，提升）。

4. **主 Host 仍是普通权限**
   - 在普通 PowerShell 中：`(Get-Process -Id <Host 进程 pid>).Path`，或看任务管理器该进程是否带「已提升」标记。
   - 期望：主面板/内核进程不是提升状态（普通用户完整性级别）；只有提升 worker 是管理员。

5. **取消 UAC 时原档位不变**
   - 先把档位切回「用户权限」，再切「管理员权限」并触发 UAC；在 UAC 对话框点「否（取消）」。
   - 期望：设置页仍显示「用户权限」，`member.json` 的 `profile.permissionLevel` 仍是 user；没有新增 `elevation-runtime.json`。
   - 期望：没有留下管理员进程（任务管理器里没有多余的提升 node.exe）。

6. **启动失败 / 超时 / 降级时无孤儿提升进程**
   - 在管理员档位下点降级到「用户权限」。
   - 期望：提升进程被结束（`elevation-runtime.json` 消失、任务管理器里该 pid 不存在），档位确实变成 user；若进程没停下来，界面报错且档位保持不变。
   - 模拟启动失败（可选）：临时改坏 worker 路径时切管理员档位，期望报启动超时/失败，原档位不变，无残留进程。

7. **Worker 的子进程与 MCP 继承管理员权限**
   - 在管理员档位下让委员执行一个简单工具调用（例如 `process_run` 跑 `whoami /groups` 或 `read` 一个普通文件）。
   - 期望：该工具在提升 worker 内运行（事件 `elevation: true`）；由它派生的子进程/ MCP 进程同样以管理员身份运行（可在任务管理器看进程完整性/属主验证）。
   - 另外确认：Worker 的 MCP 子进程只拿到白名单环境变量 + 显式 env，不含 Host 的模型密钥。

## 结果记录

| 日期 | 步骤 | 结果（通过/失败） | 备注 |
|---|---|---|---|
| （待填） | 2 UAC 弹出 | | |
| （待填） | 3 确认后 running | | |
| （待填） | 4 主 Host 非提升 | | |
| （待填） | 5 取消不变档 | | |
| （待填） | 6 降级无孤儿 | | |
| （待填） | 7 子进程继承 | | |

**注意**：在有人完成上表之前，任何报告里都不得声称「真实 UAC 已验证」。
