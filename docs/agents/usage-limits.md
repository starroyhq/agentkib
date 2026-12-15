# 达到使用上限

本页介绍 Claude Code、Codex、DeepSeek Harness（DSH）、Devin 和 Antigravity 会话达到使用上限时的提示，以及支持自动继续的场景。共用的上限与自动继续规则见[使用上限处理](../../packages/backend/src/usage-limit.ts)，各 Agent 的执行路径负责读取原生结果和安排继续。

## 会话照常可用

这一轮按失败结束，结果是确定的。会话保持空闲、可以发送；之前 Claude Code 的这一轮被当作“结果待核对”，会话随之只读。

- **Claude Code**（2.1.299 起，2.1.323 实测于二进制）：被拒绝的请求变成一条 `error: "rate_limit"` 的 assistant 消息，带 `api_error: "usage_limit_reached"` 和 `api_error_params.rate_limit_info`（`resetsAt` 以秒计，`rateLimitType` 如 `five_hour`、`seven_day`、`seven_day_opus`），接着是 `is_error` 的 `result`（HTTP 429）。2.1.263 只在 `rate_limit_event` 里给出限额，AgentKib 两处都读。Claude Code 进程不退出，也不按登录失败那样换新进程。
- **Codex**（0.167.0）：`error` 通知和失败的 `turn/completed` 带 `codexErrorInfo: "usageLimitExceeded"`，不带重置时间。AgentKib 像 Codex 桌面端一样读 `account/rateLimits/read`：用完的窗口里最晚重置的那个决定重置时间；读不到就不说时间。
- **DSH**（0.2.2-rc.2）：一轮以错误码 `QUOTA` 或 `ACCOUNT_QUOTA` 结束（插件 0.8.1 起把错误码和原文带给 AgentKib）。DSH 自己不会重试这类错误，也没有重置时间。
- **Devin**。AgentKib 在 `devin acp` 的轮次结束时，读取 ACP 错误正文或错误码（如 `-32011`）识别额度耗尽。ACP 的轮次结果不提供重置时间，账户的每日或每周重置时间可从交互式 CLI 的 `/usage` 面板读取。AgentKib 在后台的伪终端里启动一次交互式 `devin`（会话的工作区为当前目录，用户平常的登录），键入 `/usage` 读出面板，最多 20 秒，每次碰到上限至多一次；按原文说的窗口（daily、weekly）取重置时间，没说时取用完的窗口里最晚重置的那个。读不出就没有时间。AgentKib 通过 CLI 登录状态核对同一账号，不读取凭据文件，也不替用户回答 Devin 先问的问题。重置时间读取实现在 [Devin 的用量模块](../../packages/backend/src/agents/devin/devin-usage.ts)，会话操作见[Devin](devin.md)。
- **Antigravity**。ACP 返回额度耗尽或限流类错误时，AgentKib 显示 `antigravity-usage-limited` 对应的提示。当前只显示失败原因。

## 提示

桌面和 Web 在会话标题旁显示额度状态。已排上自动继续时显示「等待额度」和计划继续时间，当天只写时间，跨天加日期。仍受限且未安排自动继续时显示「额度已用完」。桌面和 Web 的会话里没有单独的续跑开关。用户可以随时发送消息继续。

Devin 会话受限时，切换模型只会更新下一轮的设置。会话空闲且队列没有暂停时，手动发送一条新消息会让队首按原顺序尝试一次。队首重试前连续发送多条消息，也只触发一次重试。撤回其中一条不会取消其他消息触发的重试，全部撤回才会取消。若再次达到上限，剩余消息继续等待。仅有 Worker 汇报入队不会触发这次手动重试。

## 重置后自动继续

按 Claude Code 2.1.323 的 “Continue automatically at usage limit”（订阅账户默认开启，只在交互界面里有，`claude -p` 由宿主自己做）：

- 已知的周期额度按重置时间安排，在重置后 30 到 90 秒之间发出。电脑睡过继续时间时，唤醒后处理到期会话，同一 Agent 的多条会话错开发送。
- 发出的是 Claude Code 自己的那句话（Codex 用同样的话，去掉 claude.ai；Devin 的说的是 Devin 的额度，“Your Devin usage quota has reset…”）。它是给模型的，不是用户写的，所以和 Claude Code 一样不出现在对话记录里。
- Claude Code 有排队的消息或 Worker 汇报时，先发它们。托管 Codex 的续跑先完成，宿主队列再按原顺序放行。正在查询额度、续跑又撞上限，或用户已暂停队列时，宿主待发保持原顺序。Claude Code 会话的目标、Codex 因上限暂停的目标（`usageLimited`）随之恢复。
- 继续之后又碰到上限：时间已过还没恢复的，60 秒、再 300 秒后再试；用户没有发消息的情况下最多连续 3 次，之后停下，由用户继续。
- 等待期间用户发消息就按用户的消息来（立即发送），不再自动继续。
- **由用户选择，默认自动继续**。桌面设置里的“达到使用上限时，重置后自动继续”对这台电脑上的所有会话生效，桌面和 Web 读取同一项设置。旧客户端仍可取消已安排的续跑。如果全局设置开启，旧客户端可以在重置前重新安排被取消或暂停的周期额度，从零计次。
- 设置关掉、重置时间未知或余额用尽时，等待用户继续。AgentKib 保留用户取消续跑和暂停队列的决定。Claude Code 可以在队列仍暂停时续跑被额度打断的一轮，原待发继续等候。用户暂停项目 Agent 的委派时，AgentKib 会等委派恢复再派发额度续跑。
- 以那一轮发送消息的设备的名义发出。Claude Code 会话走计划任务，发送前按这台设备当时的权限检查。Codex 和 Devin 会话在这台设备的授权变化时不再自动继续，Devin 会话重新排上时以点选的设备的名义发出。DSH 会话不知道重置时间，无法自动继续。Devin 会话的 `/usage` 读不出时间时也一样。
- **重启之后**：托管 Claude Code 和 Codex 的保持保留原来的重置时间、续跑时间和尝试次数。能核验的账号归属以本机加盐摘要保存，读不到时留空。符合条件的 Claude Code 会话按保留的排期继续。Codex 在重启后的续跑前重新读取当前账号额度，能核实预约属于旧账号时会清除旧预约。换号前应清空 [Codex 原生队列](../UPGRADING.md#更新至-0374)。Codex 无法在新运行代核验远程设备的原授权时保留手动状态。Devin 保留原来的跨重启手动规则。
- **版本往返**：0.37.3 能打开 0.37.4 的账本。旧版读 Claude Code 保持时仍按当时的重启规则显示为手动，忽略 Codex 保持。升回 0.37.4 时可以恢复原样保留的记录。旧版期间的新 Codex 限额只在旧版内存里，当时清除或消费的状态也不会同步到新版记录。

## 项目 Agent

- 由 AgentKib 运行的 Claude Code 项目 Agent：Worker 汇报在会话自己的队列里等，重置后按原有规则派发。
- 连接终端的 Claude Code 项目 Agent：桥接插件 0.5.4 起在本轮以 `rate_limit` 结束时暂停领取和提交汇报。Claude Code 发出额度自动继续通知、随后一轮正常结束，或用户在终端自己发送消息时恢复。能读到已用满的额度窗口时，在最晚的重置时间后延迟 30–90 秒尝试恢复；否则在五分钟后尝试一次。待领取的汇报留在 AgentKib，新版 AgentKib 会显示限流暂停。组织策略有时会跳过插件的限流钩子，这时终端继续依赖 Claude Code 自身的处理。
- Codex 项目 Agent：等待期间委派暂停（`usage-limit`）。自动继续成功、查活确认限额解除，或用户在这个会话里发消息后，委派继续，暂存的汇报合成一条送出。
- Devin 项目 Agent：额度限制生效时，新的 Worker 汇报留在编排侧，已入宿主队列的项目保留原位。读不到可信的重置时间时，项目 Agent 显示「需要你处理」。等额度可用后，在该会话手动发送一条消息。若宿主队列已暂停，先恢复队列。已排期时由同一会话尝试续跑，成功后才恢复委派和投递。
- DSH 项目 Agent：DSH 没有重置时间，暂存的汇报等用户在项目 Agent 会话里发消息，或在面板里恢复委派后再送出。
- Worker：项目 Agent 收到限额类型和已知的重置、续跑时间。限额仍生效时，`worker_send` 返回 `worker-usage-limited`。若重置时间已过且没有安排自动续跑，`worker_send` 可以照常发送。缺少重置时间时，等会话解除限额。需要手动继续时，复用手机的“需要你处理”提醒。
- Codex Worker：项目 Agent 发送前会重查当前账号的额度。登录信息变化也会触发核对，核对使用登录文件的元数据和 Codex 的额度接口。账号确认可用后清除旧限制并正常投递。若仍受限，返回本次查询的重置时间。暂时无法核对时保留原限制。

## 没有做的

- 接近上限的预警（Claude Code 的 `allowed_warning`、Codex 的用量百分比）不在会话里提示，额度页面照旧显示。
- 连接终端的 Claude Code 由原终端处理上限和自动继续。桥接插件只控制项目 Agent 汇报的领取和提交。
- Windows 上读不出 Devin 的重置时间（没有 `script(1)`），Devin 会话只有提示。
