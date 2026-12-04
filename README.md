# dsh-session-backup

中文 | [English](./README.en.md) · [更新日志](./CHANGELOG.md)

在 DeepSeek Harness Web 里**彻底删除会话前自动备份**，为会话列表加上多选批量删除/批量备份，并支持一键恢复备份 —— 全部以用户插件实现，不改动任何已安装的 harness 文件。

**彻底删除能力本身也由本插件提供**（行菜单删除入口、确认对话框、级联引擎全在插件内），因此升级 harness 不会丢失删除：上游 ≥ 0.2.1-alpha.5 没有内核删除，本地 alpha.3 的内核删除行会被本插件遮蔽，两个版本都只渲染本插件这一行。

## 功能速览

| 功能 | 在哪里看到 |
| --- | --- |
| 删除前自动备份 | 无需操作 —— 确认 **彻底删除…** 时静默保存最新备份，保存成功才删日志 |
| 多选 + 批量备份/删除 | 侧边栏底部的 **多选**、每一行的复选框，以及每个会话「…」菜单里的 **选择/加入选择** |
| 备份管理器 + 一键恢复 | 侧边栏底部的 **备份**。支持逐项勾选、全选、取消选择和删除所选；可单独验证备份并在恢复后选择保留，默认仍在恢复成功后取走备份。会话置顶出现在其分组最前；原工作区已不存在的会话会出现在侧栏「未分组」下 |

空白占位行（临时的「新建会话」行）和已归档的行没有复选框：harness 不为它们渲染状态槽位也不渲染自己的操作，因此无法被选中。它们没有需要保留的对话，下一次「新建会话」会领养那个空白行。

## 备份保证

- **先备份、后删除**：单个与批量删除先尝试预备份，在停止收尾并取得写租约后再校验、保存**最终备份**，成功后才删日志。预备份的路径、读写等错误不会停止活动、清除定时任务或移除工作区记录；仅因源持续写入而无法取得一致副本时，已明确授权的「停止并删除」可以继续停止，再严格保存最终备份。最终备份失败保留已有备份与会话日志。只有持久化查询与目录检查都确认日志不存在时，才进入残留清理。
- **同一份内容只留一份**：同时比对会话日志的内容指纹（逐文件「相对路径:sha256」）与实体文件清单；日志、文件清单和内容均未变化 → 直接复用已有备份（`reused: true`），不新增目录。生成源件、登记副本或上传附件清单及内容变化，即使日志未变，也会更新最新备份的**同一路径**（`updated: true`），所以「先手动备份、再点删除」不会遗漏文件更新。新副本先完整写入并校验成功才替换旧副本，失败则保留旧备份并中止删除。重复的备份请求一律按更新处理，已有的历史备份不会被批量清理。
- **并发安全**：同一会话的备份 / 恢复 / 删除备份请求串行执行，手动备份和删除同时点也不会各写一份。
- **实体内容可恢复，未备份数据仍受保护**：version 4 备份包含符合条件的生成源件、`sessionArtifacts` 登记副本及日志引用的本地公共上传内容；恢复时连同日志还原这些已归档文件。删除会话日志成功后，本次范围为 `generated` 或 `all` 时可清理已由校验通过的副本覆盖、且无其他有效共享引用的源件或对象；`session` 与 `attachments` 保留这些文件。未备份、已变化、不安全、仍被共享引用或状态无法确认的文件一律保留。spill 与投影缓存继续保留到最后一份备份删除且原会话确认不存在；会话日志删除成功后，侧栏工作区成员关系仍即时移除。

## 可选的会话文件清理

单个与批量删除确认对话框以**删除会话**为固定基本动作，另有两个独立复选框：**上传副本**（`attachments`）与**生成内容**（`generated`）。**每次新打开两个框均不勾选，对应 `session`**；遇到活动会话后原地升级为「停止并删除」时保留勾选。四种 HTTP 范围保持不变：

| 上传副本 | 生成内容 | `deletionScope` | 删除日志成功后的附加清理 |
| --- | --- | --- | --- |
| 不勾选 | 不勾选 | `session`（默认） | 保留生成内容与上传副本 |
| 勾选 | 不勾选 | `attachments` | 仅尝试回收 DSH 保存的上传图片、文件副本；保留生成内容与登记对象 |
| 不勾选 | 勾选 | `generated` | 尝试安全清理有归属证据且已备份的生成文件与登记对象，仅移除符合下述归属条件的空目录；保留上传副本 |
| 勾选 | 勾选 | `all` | 同时尝试上述两类清理 |

上传副本清理不删除用户上传的本机原件；其他会话或保留备份仍引用的副本继续保留。自动保存的最终备份通常仍保护上传副本，因此勾选不代表立即回收或释放空间。

### 确认前查看实际影响

会话单删与批删均加载真实的**只读影响预览**，按会话列出文件来源、完整路径、候选、正常保留、缺失、未知及原因，并显示现有备份数量和“刷新最新备份”的策略。备份读取失败时数量为未知（`backups: null`），不会显示为零；预览错误或未知文件状态也不按零处理。所勾选类别尚未核验时，包含附加清理的确认按钮禁用；两个框都不勾选的 `session` 删除仍允许。预览不执行备份、停止或删除，也不承诺候选都能回收；最终备份保护上传副本的说明始终保留。

勾选附加清理时，界面随每个会话的删除请求提交 `previewToken`，冻结预览时的文件 `source` / `id`，不会扩大到后来新增的文件。token 五分钟有效；开始删除时发现变化或 token 过期，返回 `409 session-backup/preview-stale`，不执行删除，需刷新预览。进入预备份或已授权的停止阶段后才发现变化，则继续会话删除，但**跳过全部附加清理**：返回 `deleted.cleanupSkipped: { code: 'preview-stale', reason }`，对应类别为 `removed: 0`、`bytes: 0`、`retained: null`、`failed: []`。这是正常的保护性跳过，不计为清理失败，也不声称已核实保留数量。未带 token 的既有 API 调用保持兼容。

带 `previewToken` 的附加清理仅授权**本次冻结清单**：删除前撤销该会话已有的旧待清理意图，不新建或在结果处理中重新登记会话级生成内容待清理任务，避免以后新增文件被重试纳入。上传副本也不从新日志追加回收候选；最终备份仍引用并保护它们，确认缺失另列 `missing`。无 token 调用保留原有持久候选与待清理重试行为。日志删除完成后的账本或清理意图故障通过 `deleted.warnings` 明确报告，不把已删会话报告为删除失败。

执行结果分别显示实际回收数量与字节数、正常保留、确认缺失（`missing`）和检查失败；未知数量与保护性跳过单独说明，不用零代替。

### 删除备份时选择联动范围

备份记录支持逐项勾选、**全选**、**取消选择**和**删除所选**；同一会话的不同备份可分别选择。删除前读取所选备份清单，只有清单确认包含已归档的上传副本或生成内容时，才显示对应清理复选框；均默认不勾选（`session`）。没有这些文件时只显示精简的备份删除确认；旧备份无相应清单时提示无法判断，不显示该类清理选项。

**备份目录及其中的全部 payload 始终随该备份删除，删除备份快照不等于回收原位置文件**；范围决定是否另外尝试清理原位置文件，不会删除活会话：

| `deletionScope` | 本次操作 |
| --- | --- |
| `session`（默认） | 仅删除该备份；保留原位置的生成内容与上传副本 |
| `generated` | 删除该备份，并尝试安全清理其生成内容与登记对象；保留上传副本 |
| `attachments` | 删除该备份，并尝试回收日志引用的 DSH 上传副本；保留生成内容与登记对象 |
| `all` | 删除该备份，同时尝试清理生成内容、登记对象与 DSH 上传副本 |

批量删除逐份执行，每份仅采用其清单支持的清理范围；单份失败仍继续其余项，完成后可展开查看逐项结果与操作编号。确认中的备份若从刷新列表中消失，整组确认取消，需要重新选择；后来新增的备份不会加入本次删除。

生成内容清理在最后可恢复副本仍在时先验证；原会话仍存在、其他会话或备份仍有有效共享引用、文件变化、路径不安全或状态无法验证时保留原位置文件并报告原因。上传回收同样重检全部会话与保留备份引用及使用保护。本机上传原件不动。spill / 投影缓存仍仅在最后备份已移除且原会话确认不存在时清理。

会话删除和备份删除的本次选择均独立于全局清理开关。侧栏底部从 **备份** 进入，在同一窗口内切换 **备份记录 / 文件明细**；**清理设置** 保留独立入口和原有界面。每次打开备份窗口默认显示备份记录；文件明细仍按原有会话范围列出，不限于某一份备份。操作执行或保存中禁止切换和关闭，切换后原文件删除确认清单失效，需重新预览。清理设置保留既有的两个独立开关及规则说明，**均默认关闭**，只控制后续待清理重试，不决定任一次会话或备份删除的范围：

- `cleanupOnDelete`：控制生成源件与登记临时对象的后续待清理重试，仍须通过内容、引用与安全检查。
- `cleanupAttachmentsOnDelete`：控制上传图片、文件副本的后续待清理重试，仍须确认不再被任何会话或保留备份引用。

开关分别保存；开启生成内容的后续清理不会自动开启上传副本的后续回收。配置不可编辑时会说明原因，不会假报保存成功。不增加新的全局清理设置。

### 操作记录与备份校验

在 **备份** 窗口切换到 **操作记录**，可查看备份、恢复、会话删除及备份删除操作及其阶段。客户端为每次变更生成操作编号；Host 将原始授权和阶段回执写入本地操作记录。网络中断或进程退出后不会自动重放操作。使用 **核对状态** 只读检查当前文件与回执；只有仍可安全独立完成的缓存清理、工作区重新挂接或旧备份恢复步骤才提供受限重试。需要再次删除文件时，必须重新确认并发起新的操作。

备份记录里的 **验证备份** 是可选的单份检查，删除前无需手动验证。它会逐项核对会话日志指纹及生成文件、登记对象、上传内容的 SHA-256、大小和清单。旧备份缺少实体清单时会显示“有限核验”，不能当作完整健康结果。恢复默认会消费备份；勾选 **恢复后保留这份备份** 可保留验证过的恢复点。

### 按会话查看文件与打开方式

在同一窗口的 **按会话查看文件** 中展开会话，可查看已登记生成副本、待回收上传副本，以及明确交付的生成源件或其备份副本，显示名称、类型、大小、完整本机路径及当前保护状态。`DeliveredFileStore` 仅从实时会话的公共持久化读取接口及保留备份日志顶层的 `deliverables/presented` 明确交付记录提取路径；**不扫描整个工作区，也不自动收集任意 shell 输出**。

`.generated-files` 接收明确交付记录或精确配对的成功原生 `write` 调用及其 `create` 结果所证明的生成常规文件；均须位于该会话 `cwd` 内、处于 `$DSH_HOME` 外且通过安全路径检查，上传输入和用户上传原件排除在外。缺失、不合规、工作区外或无法验证的条目跳过备份，保留提示和原因。`sessionArtifacts` 登记对象则通过其归属清单进入 `.artifact-files`。备份复制内容并检查 SHA-256、大小及复制前后的文件身份稳定性，不能把“清单中看得到”当成“内容已备份”。

目录归属还要求观察器在上述同一次成功原生写入前确认父目录缺失，记录创建后的目录身份，且后续核验身份一致；历史预存目录不视为会话所有，不根据 shell 输出推断归属，也不扫描整个工作区。清理只用 `rmdir` 移除仍为空的归属目录，混合、非空、身份变化或无法验证的目录保留，绝不递归清理。

- 源件状态为 `backed-up`，且通过当前引用与安全检查时，可勾选后经二次确认删除；无需开启自动清理开关。
- `backup-only` 表示源件已清理、只剩备份内的副本，行只读；恢复所属备份会还原内容，删除所属备份才释放该副本。
- 已变化、不安全、外部或未备份的文件行只读；旧备份没有实体内容时也不能据其清理源件。

查看清单不受清理开关限制，也不自动登记工作区文件、历史孤儿或其他缓存。上传账本未保存原名时明确显示摘要标识；同内容命名别名列出各路径但大小只计一份，共享对象可能在多个会话中出现。清单显示当前或记录大小，均不代表可释放空间。

点击具体路径会展开 **打开方式**，可选择文件管理器定位、使用默认应用打开，或复制完整路径。原生动作发生在运行 DSH 的 Host 上，不一定是浏览器所在设备；Host 无桌面能力时保留复制路径。打开文件会按来源重新核对归属、路径及可用性；备份复制、清理与恢复另行执行内容和身份校验。缺失或不安全文件只允许复制路径，不会打开。展开清单与打开文件本身不构成删除授权。

### 多选删除与二次确认

手动文件移除在 **文件明细** 中操作：逐项勾选或选择某会话全部可清理文件后 **删除所选**，也可选择删除全部，包含尚未展开的会话；符合条件的 `backed-up` 源件可参与，`backup-only` 及其他只读行排除。第一次点击只生成确认清单；核对范围、数量和文件名，勾选确认声明后再明确确认删除。取消不会删文件。确认清单 5 分钟失效且仅可执行一次，预览之后新增的文件不会被加入。会话删除对话框中的范围选择则授权该次删除的相应文件清理。

手动删除是独立授权，不要求打开自动清理开关，也不会删除会话或备份。执行前重新验证备份内容、文件身份、大小、SHA-256、路径及其他会话或备份的有效共享引用；上传副本仍执行原有引用与使用保护。文件被修改、替换、改成链接、权限不安全，或无法确认备份与引用状态时保留，并分别报告实际删除、保留和失败。删除全部不会扩大到未备份的工作区文件或用户上传原件，也不释放备份内副本。

### 已登记临时文件

生成方可通过 `ctx.get('sessionArtifacts').save(sessionId, filename, bytes)` 新建并登记文件，存放在 `$DSH_HOME/session-artifacts/objects/<sessionId>/`；归属清单独立保存在 `session-artifacts/registry/`。接口接收内容字节，不接受已有文件路径。未登记文件不会自动成为登记对象；符合上述证据与安全条件的生成源件使用独立的 `.generated-files` 备份流程。

version 4（以及已有的 version 3）备份把校验通过的登记对象内容复制到 `.artifact-files`，恢复时按原 id 还原对象及归属。本次删除范围为 `generated` 或 `all` 时，确认会话日志删除成功后，尝试清理由已验证副本覆盖、且无其他有效共享引用的原对象；带 `previewToken` 时仅处理冻结清单，不登记后续会话级待清理任务，无 token 时仍在最终备份成功后记录待清理标记。`session` 与 `attachments` 范围保留原对象，不受全局开关影响。手动清理仍走文件明细的预览与二次确认，不要求会话已删除。保留备份缺少对象副本、清单损坏、内容变化或引用状态不明时均保留原对象，不能仅凭日志备份授权删除。

无 token 删除路径的失败记录跨重启保留，后续待清理重试由既有开关控制；token 清理不转为会话级后续重试。个别归属清单损坏时保留原文件并显示原因，不阻塞健康清单的读取与处理。恢复会话会取消临时文件的待清理标记，取消失败时仍完成恢复并在界面显示 `cleanupWarning`；列表刷新失败也不会把已成功的恢复显示成失败。登记操作只支持单个 Host 进程写入同一存储。上传副本按本次会话或备份删除范围及后续待清理重试开关处理，备份内副本通过删除所属备份释放，spill / 投影缓存仍按最后备份保护规则保留。

### 上传的图片和文件副本

上传副本与用户原件独立。version 4 将日志引用的本地公共上传 canonical 内容复制到 `.attachment-files`，记录字节数、SHA-256 及普通文件所需的名称别名；不读取或归档用户上传的本机原件。恢复时重新验证 payload，补回缺失的内容对象及名称别名，同内容目标可复用，不同内容或不安全目标拒绝恢复并保留备份；失败时回滚本次创建的文件，不删除既有对象，无法安全回滚时报告保留原因。

无 token 的会话删除与备份删除沿用从本次日志登记上传回收候选的行为，清单保存在 `$DSH_HOME/attachment-cleanup/registry/`；带 token 的会话删除不从新日志追加候选，只报告冻结清单中受最终备份保护或确认缺失的上传副本。不扫描清除历史孤儿对象。扫描会覆盖全部物理日志代次（含 zstd 压缩）、历史、分叉与压缩前记录，以及所有保留备份；无法完整读取或引用发生变化时保留候选并报告原因。

**即使选择 `attachments` 或 `all`，删除会话通常也不会立即回收附件**，因为自动保存的最终备份仍引用它们。删除备份时，仅本次 `attachments` 或 `all` 授权尝试回收其上传副本，不由全局开关决定；`cleanupAttachmentsOnDelete` 只控制后续待清理重试。最后一份引用消失后仍须通过完整安全检查；其他会话仍引用或恢复了会话时也会保留。普通文件的内容对象与内部同内容命名硬链接一并校验、回收；不符内容、替换文件、符号链接及额外硬链接会保留。此上传副本回收流程不删除用户原件、工作区文件、请求图片派生缓存或临时上传文件；合规生成源件按前述删除范围、后续重试设置或手动确认单独清理。界面分别显示实际回收数量与字节数、保留/暂缓数量、确认缺失和失败原因；无 token 会话删除或备份删除登记的候选跨重启保留并可重试，token 的本次授权不转为后续广泛回收。

安全回收要求单个标准 Web Host、匹配的本地附件和会话存储。附件观察器会在本地附件服务可用时尽早安装；若插件是在 Web 监听启动后热启用，当前附件后端会继续保护候选，直到后端被替换。当前 Host 运行期间新上传、读取或解析过宿主路径的附件会保护到该附件后端退出，避免尚未提交到会话的上传被误删。SDK/ACP、自定义启动写入方及多个 Host 共用存储不在支持范围内；不要在这些部署中选择上传副本回收或开启其后续回收开关。

回收失败及观察器启用过晚会写入 Host 日志，日志前缀为 `session-backup:`；仍被引用的正常保留只在界面显示，不单独写日志。插件不创建独立的清理日志文件。

本插件的逐版变更见 [更新日志](./CHANGELOG.md)；截图生成方的接入与 DSH 核心逐版更新日志仍需核心源码工程，本插件没有代替它们。

## 快速开始

1. 安装见下方 [安装](#安装)，装完重启一次 `dsh web`。
2. **备份**：单个会话「…」菜单 → **立即备份**；勾选多个 → 侧栏底部 **备份选中**。
3. **删除**：**彻底删除…**；勾选多个 → **删除选中**。核对只读影响预览，按需勾选上传副本与生成内容；两框默认不勾选，仅删除会话。所选附加清理类别未核验时不可确认；仅删会话仍可继续。会话正在运行时，对话框原地升级为「停止并删除」并保留勾选。
4. **查看 / 恢复**：侧栏底部 **备份** → **恢复**，同时恢复该备份已归档的生成文件、登记对象与上传内容。会话置顶出现在其分组最前，侧栏自动刷新，无需手动刷新页面。
5. **删除备份**：在备份管理器点击删除，核对提示后按需勾选上传副本与生成内容；默认仅删备份，全部备份内副本随之删除，原位置文件是否回收另经安全检查。

## 备份存放位置

```
$DSH_HOME/backups/sessions/<sessionId>/<timestamp>-<title>/
├── session.v4.jsonl.zstd        # 会话自身目录中的文件，原样复制
├── …
├── .generated-files/            # 合规生成文件的内容副本
├── .artifact-files/             # sessionArtifacts 登记对象的内容副本
├── .attachment-files/           # 日志引用的本地公共上传内容及名称别名
└── backup.json                  # version: 4；会话信息、日志与三类实体文件清单
```

目录名是本地时间戳（`20261017-184533`）加上会话的**当前标题**，并针对文件系统做了净化（`/ \ : * ? " < > |` 和控制字符替换为空格，最长 48 个字符，若无可用内容则为 `untitled`）。同一秒内的两次备份会得到 `-1`、`-2` … 后缀。`session.lock` 和 `.DS_Store` 永远不会进入备份；`backup.json` 及三个实体副本目录不会被当作会话日志复制回去。

version 4 包含会话目录，以及成功捕获的生成源件、登记对象和本地公共上传内容。`backup.json` 必须同时包含 `generatedFiles`、`artifactFiles`、`attachmentFiles` 三个 manifest（可为空清单）；缺少所需 manifest 不会被当作旧版无 payload 备份跳过校验。清单记录对应路径、大小与 SHA-256，复制过程检查文件身份稳定性。缺失或不合规的生成源件会跳过并说明保留原因；日志引用的上传副本缺失、损坏或无法验证时，新备份失败并保留会话及已有备份。删除备份会清除该备份内的所有内容副本；原位置文件另按本次范围及删除前的副本验证结果尝试清理。恢复将生成源件写回原路径、登记对象按原 id 还原，并补回缺失的上传内容对象及名称别名。恢复前先验证副本及目标：同内容可复用，不同内容或不安全目标拒绝恢复，不覆盖现有文件，也不消费该备份；失败回滚本次创建项，安全检查不允许回滚的项会保留并报告。

其中 `generatedFiles` payload v2 保留文件 `entries`，新增有证据的目录归属 `directories`，并兼容 v1 payload。恢复归属回执（receipt sidecar）保留可验证的文件与目录归属，使恢复后再次备份仍可核验；不会据历史预存目录补认归属。

旧 version 3 仍恢复已有的 `generatedFiles` / `artifactFiles` 内容，但上传附件只有日志引用，沿用原有依赖本地上传存储的恢复语义；不会补入历史上未归档的上传实体。更早没有实体副本的备份仍可恢复日志，不承诺恢复未曾备份的文件，也不能授权清理其原件。spill / 投影缓存仍在原有本地存储，本轮不改变其格式。备份不扫描全工作区，只包含实际捕获的文件，不是包含任意工作区文件、整个上传存储和全部缓存的独立迁移包。

## 删除引擎的工作原理

删除的整条链路都在本插件内，不经过任何内核方法 —— 上游 rc.2 没有 `ctx.remote.session.deleteSession`，本插件也不依赖它：

1. **菜单行**：注册到官方插槽 `sidebar.workspaces.session.menu.item`，同时用**双注册**保证任何内核只出现一行删除 —— `id: 'delete'` 以 `priority: -1` 注册一个渲染 `null` 的遮蔽行（把本地 alpha.3 自带的内核删除行挡掉，与注册先后无关）；`id: 'session-delete'`、`order: 460` 注册本插件真正的删除行（紧挨「归档会话」之后）。上游 rc.2 没有内核删除行，遮蔽行是惰性的，菜单顺序与 alpha.3 完全一致。
2. **确认对话框**：注入 `shell.overlay`，单个与批量删除均为固定删除会话动作，加上传副本与生成内容两个独立复选框；每次新打开均不勾选，映射为 `session`，另外三种组合仍映射为 `attachments`、`generated`、`all`。真实只读预览展示影响和未知状态，所选类别未核验时禁止附加清理确认，`session` 仍可继续；附加清理请求携带冻结范围的 `previewToken`。先备份、后按本次范围和 token 约束清理符合条件的文件；其他工作区文件与上传用户原件保留，派生缓存继续遵守最后备份保护。
3. **活动闸门（409 升级）**：宿主问 `workspace/session-activity` 瀑布（与内核归档同一组 provider）。有活动时返回 `409 workspace/session-active` 并携带活动清单 —— 客户端把**同一个对话框**原地升级为「停止并彻底删除此会话？」+ 活动列表 + 「停止并删除」按钮，与内核的 busy 升级行为逐字节一致。
4. **预备份与停止**：先读取持久化状态并检查目录，读取异常立即拒绝。日志存在时先保存预备份；`stopActivity: true` 才发 `workspace/session-stop`（停止 agent/jobs/subagent 回合，宿主的 schedule provider 同时清掉活动定时行），再 quiesce 裸 agent、detach store 条目并等活动闸门转空。空闲删除不调用停止事件。停止操作本身不可回滚：如果停止后的最终备份才失败，会话日志和已有备份保留，但已停止的活动、已清除的定时行不会恢复。
5. **级联**：取得独占写租约 → 保存含收尾事件与合规实体内容的最终备份 → 按 token 一次性授权或无 token 兼容规则处理待清理意图 → 清除 schedule 定时行（失败即中止）→ 删除日志并复检 → 移除侧栏工作区成员关系 → 按本次范围、安全与引用规则清理源件和对象，保留或清理 spill / 投影缓存 → 发出 `api-session/removed`。文件系统删除全程持有租约；调用自带租约的原生 `remove()` 前释放插件租约。`generated` 与 `all` 可回收已由校验通过的副本覆盖且无其他有效共享引用的源件和对象；`session` 与 `attachments` 保留，不受全局开关影响。未备份、已变化、不安全或状态不明的文件保留。spill / 投影缓存仅在最后备份删除且原会话不存在后清理；只有 `attachments` 与 `all` 授权处理上传副本，无 token 路径才从日志登记回收候选，且仍检查全部会话与备份引用。日志已删后发生的清理、账本或意图更新故障通过 `deleted.warnings` 明确报告，不会把已完成的日志删除报告为失败。未纳入备份的文件与上传用户原件不动。
6. **备份先行**：预备份与最终备份共用原路径，并同时比对日志内容与实体文件清单；源件变化会刷新副本，未变化时复用。复制检查 SHA-256、大小与稳定身份，失败不会发布不完整副本。备份、恢复目标及其存储目录的符号链接被拒绝，防止链接把复制或清单写入重定向到其他位置。

同一会话、相同 `deletionScope` 与 `stopActivity` 的并发删除共享结果；并发选项不同则返回 409，不沿用第一次请求的范围。无 token 的重复删除仍以本次范围为准，并在相同的内容、引用及安全检查通过后尝试相应清理。无 token 删除在先前失败后改用较窄范围，会清除不再授权类别的陈旧待清理意图；清除意图不删除文件内容。spill / 投影缓存仍受最后备份保护，未知状态保留相关文件。

schedule 服务未配置时，该可选清理步骤跳过；服务存在时，优先使用 `catalog` 与 `edit`，仅按任务当前目标匹配会话，通过 `expectedUpdatedAt` 防止并发修改，并校验删除回执及清理后无残余任务。仍兼容原生 `deleteSessionTasks`，或配套的旧版 `list` 与 `delete`；具备旧版 `list` 时同样在清理后复查。接口不兼容、查询返回异常、版本冲突、清理或复检失败均中止日志删除。只有原生 `deleteSessionTasks` 而无查询接口时，依其成功返回的清理契约继续。

备份失败时的语义：

| 失败情形 | 结果 |
| --- | --- |
| 备份路由返回真实错误（磁盘满、冲突……） | 删除**被拒绝**，错误对话框显示原因 |
| 日志删除后清理、账本或意图更新失败 | 删除成功，响应含明确的 `deleted.warnings`；内容副本保留在备份内，派生缓存仍受最后备份保护；token 清理不转为后续会话级重试，其他后续操作仍须重新验证文件与引用 |
| 会话已无目录可供备份 | 无可复制内容；不存在的会话仍按原语义返回 404 |
| 活动闸门拒绝（会话正在运行） | 409 升级到「停止并彻底删除」对话框，等用户二次确认 |
| schedule 服务接口不兼容、清理失败，或可用查询接口的返回异常 / 复检仍有任务 | 日志删除中止（`gateway/internal`），防止日志被定时投递复活；未配置 schedule 服务不属于失败 |

## HTTP 路由

十九个路由路径都注册在 Host 连接的 `/api` 之下，由浏览器按文档相对路径访问（`.slice(1)`），并返回 JSON：

| 方法 | 路径 | 请求体 | 响应 |
| --- | --- | --- | --- |
| `GET` | `/api/session.backup.list` | — | `{ backups: [...] }`，最新的在前；每项含 `version` 与 `payloads: { generated, artifacts, attachments }`，仅表示清单声明的恢复能力，内容完整性在恢复时验证 |
| `POST` | `/api/session.backup.create` | `{ sessionId, beforeDelete? }` | `{ backup }`，含 `path`、`title`、`dirName`、`bytes`、`consistent`、`reused`（完全相同则复用）、`updated`（内容变化则更新原目录）；默认更新最新备份，显式 `beforeDelete: false` 才保留为独立历史快照 |
| `POST` | `/api/session.backup.delete-preview` | `{ sessionIds: [...] }`，包含 1–100 个会话 id | `{ preview: { groups: [{ sessionId, title, files, errors, backups, token, expiresAt, backupPolicy: 'refresh-latest' }], errors: [] } }`；真实只读影响预览，备份读取失败为 `backups: null`，不得按零处理；每组 token 五分钟有效 |
| `POST` | `/api/session.backup.delete` | `{ sessionId, stopActivity?, deletionScope?, previewToken? }`；`deletionScope` 为 `session`（省略时默认）、`generated`、`attachments` 或 `all`；无 token 调用保持兼容 | `{ deleted }`，含实际采用的 `deleted.deletionScope`，所选类别可含 `deleted.cleanup` / `deleted.attachments`。带 token 时冻结预览的 `source` / `id`，初始变化或过期返回 409 `session-backup/preview-stale` 且不删除；进入预备份或授权停止后变化则继续删除会话，返回 `deleted.cleanupSkipped: { code: 'preview-stale', reason }` 并跳过全部附加清理，对应类别为 `removed: 0, bytes: 0, retained: null, failed: []`，不计清理失败。非法范围 400，活动闸门拒绝时 409 + `details.activity`，同会话并发选项冲突 409 `session-backup/conflict`，未知 id 404，schedule 清理失败 500 `gateway/internal` |
| `POST` | `/api/session.backup.restore` | `{ path }` | `{ restored }`，含 `generatedFiles`、`artifactFiles`、`attachmentFiles` 的 `restored` / `existing` 统计，`attachmentFiles.legacy` 标记旧备份无上传 payload；另含 `attached`、`placement`、`workspaceId` / `reason`、`backupConsumed`、`pinned`。会话已存在返回 409；实体目标冲突或不安全时拒绝、回滚本次创建项并保留备份 |
| `POST` | `/api/session.backup.remove` | `{ path, deletionScope? }`；接受 `session`（省略默认）、`generated`、`attachments`、`all` | `{ removed }`，含实际采用的 `removed.deletionScope`；全部备份内 payload 随备份删除，所选原位置清理可返回 `removed.cleanup` / `removed.attachments`。活会话或其他备份导致的正常跳过通过 `removed.cleanupSkipped` 返回（`code: session-exists` 含 `source: persistence / memory / directory`，或 `code: retained-backup`），不代表实际存在残留文件；清单内实际保留/失败见对应类别结果，状态检查或操作失败仍报告警告。派生缓存仅在最后备份已删且原会话不存在时清理；非法范围 400 |
| `GET` / `POST` | `/api/session.backup.cleanup-settings` | 读取无请求体；保存为 `{ cleanupOnDelete?: boolean, cleanupAttachmentsOnDelete?: boolean }`，至少一项 | `{ settings: { cleanupOnDelete, cleanupAttachmentsOnDelete, editable, pending, attachmentPending, pendingErrors?, attachmentPendingErrors? } }`；分别报告两类清单损坏，设置不可保存时返回 409 |
| `POST` | `/api/session.backup.cleanup-retry` | `{}` | `{ results, settings }`；仅重试已开启类别，两个开关均关闭时返回 409；生成源件和登记对象须确认会话不存在、内容备份与引用保护有效，附件按全部引用判断 |
| `GET` | `/api/session.backup.cleanup-inventory` | — | `{ groups, errors, desktop }`；按会话汇总登记对象、上传副本、交付源件及备份状态；`backup-only` 等受保护行只读 |
| `POST` | `/api/session.backup.cleanup-files` | `{ sessionId }` | `{ sessionId, files, errors }`；来源为 `artifacts`、`attachments` 或 `delivered`；是否可选取决于备份、安全与引用状态 |
| `POST` | `/api/session.backup.cleanup-file-action` | `{ sessionId, source, id, path, action }`；`action` 为 `reveal` 或 `open` | 重新确认文件归属及可用性后执行文件管理器定位或默认应用打开，返回 Host 原生动作结果；支持交付源件及可用的备份副本，打开不授权删除；不接受应用列表查询或指定应用参数 |
| `POST` | `/api/session.backup.cleanup-remove-preview` | `{ scope: "selected", items: [{ sessionId, source, id }] }` 或 `{ scope: "all" }` | `{ plan }`；五分钟有效的单次删除确认清单，接受通过检查的登记对象、上传副本及已备份交付源件，排除 `backup-only` 和其他只读行 |
| `POST` | `/api/session.backup.cleanup-remove` | `{ token, confirmed: true }` | `{ result }`；执行冻结清单并重新检查保护条件，分别返回删除、保留和失败 |
| `GET` | `/api/session.backup.operations` | — | `{ operations, errors }`；列出可读取的本地操作回执，并单独报告损坏或无法读取的记录 |
| `POST` | `/api/session.backup.operation-check` | `{ operationId }` | `{ operation, assessment }`；只读核对当前状态，不会自动续做文件删除 |
| `POST` | `/api/session.backup.operation-retry` | `{ operationId }` | `{ operation, assessment }`；仅运行回执确认仍安全、可独立完成的剩余步骤 |
| `POST` | `/api/session.backup.contents` | `{ path }` | `{ contents }`；只读返回单份备份清单条目、全部记录数 `counts` 与实际归档数 `includedCounts`，分类计数不受展示条目截断影响 |
| `POST` | `/api/session.backup.verify` | `{ path }` | `{ verification }`；检查日志指纹与所有适用的实体 payload，返回 `healthy`、`limited` 或 `invalid` 及分项结果 |
| `POST` | `/api/session.backup.health` | `{}` | `{ health }`；只读扫描整个备份库，报告根目录状态、汇总、逐份核验结果和问题；状态为 `empty`、`healthy`、`limited`、`invalid` 或 `unavailable`，不会修复、移动或删除文件；全量扫描可能耗时 |

`sessionId` 必须匹配普通的 id 模式；备份路由接收的路径会校验在备份库根目录内。文件打开仅接受该会话清单中明确记录的来源、标识和路径；文件删除只接受清单内已通过检查的对象或已备份源件，不接受任意本机路径或备份内副本。标题来自 `sessionQuery` 服务（`readTitle`），读不到时回退为 `untitled`。在复制一个正在运行的会话之前，host 会通过 `sessions` 服务把内存中的日志落盘 —— 与 `dsh-session-log-export` 使用的是同一道屏障 —— 并在复制后重新校验每个文件的大小，因此仍在追加的日志会被重新复制，最终还会按 SHA-256 比较源与副本。若源持续变化、刷新或复制失败，请求报错且保留旧备份，不发布不完整副本。

`create`、`delete`、`restore`、`remove` 四类变更路由可接受可选的 `operationId`，响应附带该编号；省略时 Host 会生成编号。`restore` 另接受 `keepBackup?: boolean`，默认 `false`，即成功后消费备份。

`readTitle` 的返回既可能是裸字符串，也可能是标题提供方的快照记录（`{ title, source, eventSeq, … }`），具体取决于该 profile 拥有哪种查询服务；两种形式都会被解包，所以备份会以侧边栏显示的标题命名，而不是一个笼统的 `untitled`。

## 恢复还会把会话放回侧边栏

把目录复制回去只是恢复的一半。删除会话会做两件事 —— 移除目录*以及*从其 Workspace 记录中丢掉该 id —— 而侧边栏列出的是 Workspace 成员关系，不是原始的目录树。

所以 `restore` 最后会通过 harness 自己的 API 重新附加该 id：`workspace.attachSession(sessionId)`。该调用会从持久化层重新读取恢复后会话的头部，并且除非其 `cwd` 解析到该 Workspace 的路径，否则拒绝附加，因此恢复不会把会话挂到错误的项目上。

**恢复成功后会删除该备份**（恢复 = 取回，响应里 `backupConsumed: true`）。version 4 会先验证三类实体 manifest 与副本，将生成源件还原到原路径、登记对象按原 id 恢复，并恢复缺失的上传 canonical 对象及必要名称别名。同内容目标可复用，不同内容或不安全目标拒绝恢复；失败回滚本次创建项，保留既有文件，安全条件变化无法回滚时报告。会话已存在（409）、内容冲突及其他恢复拒绝均不消费备份。旧 v3 保留生成/登记实体恢复能力，上传仍按日志引用的旧语义处理，不补历史 payload；更早无实体副本的备份仍可恢复日志，但不能恢复或清理未备份原件。成功后的备份删除是 best-effort：清理失败不会让一次已经成功的恢复失败，此时 `backupConsumed: false` 如实上报。

恢复成功后，客户端会**立即刷新侧栏列表**（不需要手动刷新页面），并把该会话**置顶到其分组最前**——工作区组和「未分组」组都生效（registry pin 是全局的，置顶帧实时推给浏览器）。置顶是 best-effort：会话已归档等拒绝不影响恢复结果，此时响应里 `pinned: false`。

没有匹配工作区的会话也不会消失：rc.2 的侧栏有原生的「未分组」分组，不属于任何工作区的会话显示在那里（删除一个工作区时也是同样行为 —— 它的会话进入「未分组」）。`placement` 说明这次恢复的落位：

| `restored.placement` | 含义 |
| --- | --- |
| `workspace` | 已重新附加；`workspaceId` 指明是哪个 Workspace，会话回到原分组并置顶到最前（侧栏自动刷新，无需手动刷新页面） |
| `ungrouped` | 文件已恢复，会话显示在侧栏「未分组」下 —— 没有 Workspace 匹配日志的 `cwd`（例如原工作区已被删除），或该 profile 没有 `workspaceRegistry` |
| `unknown` | 罕见：恢复后的日志头部不可读，或 `attachSession` 拒绝 —— 文件已恢复，`reason` 说明原因 |

附加失败绝不会让整个请求失败：数据字节已经恢复。

## 两个面：`index.js` 与 `client.js`

Harness 会用两套不同的模块系统加载本包两次：

| 面 | 文件 | 消费方 |
| --- | --- | --- |
| host（Node） | `index.js` | `dsh`，通过 `exports["."]` 导入 |
| 浏览器 | `client.js` | web host，通过 `exports["./client"]` |

Web host 会把每个 `dsh.client.platform: "web"` 包的客户端文件拼接成一批**经典脚本**，从 `/plugins/...` 提供服务，因此 `client.js` 必须用 `window.__ModuleLoader__.load({ id, factory })` 注册自身。若直接交给它原生 ESM，整批脚本都会以 `SyntaxError: Unexpected token 'export'` 失败，启动画面会报告 `import failed (see console for the import error)`。

`client.js` 由 `src/client.mjs` 生成 —— 永远不要直接编辑它：

```sh
node scripts/build-client.mjs   # 编辑 src/client.mjs 后重新生成 client.js
```

构建脚本会把每条 ESM import 改写为同一标识符的 `require()`（`react` 和 `@deepseek-ai/dsh-client-ui-primitives` 是种子词），去掉 `export` 同时记录导出的名称，遇到 Node 内建模块、`export default` 或任何它无法承载的形式都会立即报错。

## 测试

```sh
npm test
```

纯 Node 测试套件，跑在系统临时目录上，**不需要启动 harness、真实会话或网络**：

| 套件 | 覆盖 |
| --- | --- |
| `test/delete-routes.mjs` | 删除引擎两版 seam（alpha.3 / rc.2）、活动拒绝与停止升级、写租约、幂等 |
| `test/restore-route.mjs` | 恢复 = 取回（消费备份）、工作区重挂载、置顶与置顶被拒 |
| `test/reuse-backup.mjs` | 内容指纹复用：不变内容不重复写入 |
| `test/backup-delete-regression.mjs` | 「先备份再删除」只留一份：内容变化、并发、停止时收尾事件、备份失败中止删除 |
| `test/client-delete-flow.mjs` | 浏览器侧真实 `createActions` 的请求序列：删除只调一次、恢复后刷新侧栏；双复选框四种映射、预览请求与失败/重试状态、单删/批删 token 传递 |
| `test/artifacts.mjs` | 登记持久化、修改和链接保留、跨实例并发登记与清理 |
| `test/cleanup-routes.mjs` | 默认关闭、先备份后清理、失败重试、恢复保护与配置保存 |
| `test/attachments.mjs` | 上传引用、压缩日志、对象和命名链接、损坏保留、使用观察器与持久候选 |
| `test/attachment-routes.mjs` | 独立开关、最终备份保留引用、删除最后备份回收、恢复与重试保护 |
| `test/client-cleanup-flow.mjs` | 两个开关独立保存、失败状态、附件回收统计、视图切换与忙碌保护；单删/批删影响预览、备份多选、按清单显示清理选项、冻结确认、逐项结果及过期列表响应保护 |
| `test/cleanup-concurrency.mjs` | 恢复先于删除时重新核验日志、待清理标记损坏时仍完成恢复 |
| `test/deletion-scopes.mjs` | 每请求四范围、默认与校验、全局开关独立、并发选项及缩小范围时清除旧意图 |
| `test/deletion-preview.mjs` | 真实只读预览、备份未知状态、冻结 source/id、五分钟过期与初始变化 409、进入预备份/授权停止后变化时继续删会话并保护性跳过附加清理 |
| `test/generated-observer.mjs` | 原生 write/create 的新文件与缺失父目录证据，排除预存目录、失败及重叠归属 |
| `test/generated-files.mjs` | 生成文件与目录的备份、校验、恢复和保守清理，payload 兼容与归属回执 |
| `test/generated-lifecycle.mjs` | 删除、实体恢复、重新备份、共享引用及上传原件保护 |
| `test/backup-library-health.mjs` | 全库只读扫描：空库、不可用根目录、健康/旧版/损坏备份、不安全条目与暂存项 |

## 安装

从 npm：

```sh
dsh plugin --profile <你的 profile> add dsh-session-backup
```

> ⚠️ npm 上的发布可能滞后于本仓库。要确保拿到最新行为，请从 GitHub 或本地检出安装。

从 GitHub（固定 tag 或 commit 可获得可复现的安装）：

```sh
dsh plugin --profile <你的 profile> add github:overspread/dsh-session-backup
```

从本地检出：

```sh
dsh plugin --profile <你的 profile> add /path/to/session-backup
dsh --profile <你的 profile> --dump-config   # 应能看到 "# == dsh-session-backup" 这一层
```

然后重启 `dsh web` 服务 —— host 会在内存中缓存每个包解析出的客户端包路径，因此新增、移除或重新指向 `exports["./client"]` 只有在全新启动时才会生效。

## 可经受 harness 升级

插件位于你的 profile（`~/.dsh/profiles/<name>`）中，而不是已安装的 harness 内部，所以升级 `dsh` 不会移除它。卸载用 `dsh plugin --profile <name> remove dsh-session-backup`。

## 发布

发布新版本：

```sh
node scripts/build-client.mjs
npm version patch
npm publish                # 需要 npm 登录；tarball 会带上构建出的 client.js
git push --follow-tags
```

本包没有运行时依赖；打包前请先运行构建，以便 tarball 中的 `client.js` 与当前的 `src/client.mjs` 一致。`package.json` 中的 `files` 列表会把 `node_modules` 和 `src/` 排除在 tarball 之外。

## 许可证

[MIT](./LICENSE) © overspread。

这是一个个人的社区插件。它不由 DeepSeek 开发、背书或支持，也不是 DeepSeek Harness 发行版的一部分。备份和清理登记存储位于你的 `$DSH_HOME`；合规交付源件位于会话 `cwd` 内、`$DSH_HOME` 外，插件会备份其内容，按本次会话或备份删除范围、后续待清理重试设置或独立双步确认安全删除源件，并在恢复时写回原路径。上传用户原件不删除，外部、未备份、已变化或不安全文件保留。安装前请审阅源码。

## 自动发布到 npm

发布由 GitHub Actions 完成，本地不需要 `npm publish` 或验证码。打 tag 即发布：

```sh
# 先改 package.json 的 version，再打同名 tag
git tag v0.4.4
git push origin v0.4.4
```

工作流 `.github/workflows/publish.yml` 会依次：校验 tag 与 `package.json` 版本一致 → `npm ci` → 构建 `client.js` 并检查它未过期 → 跑测试 → 以 `npm publish --provenance` 发布 → 触发 npmmirror 同步。

需要先在 npmjs.com 该包设置里添加 **Trusted Publisher**：仓库 `overspread/dsh-session-backup`，工作流文件名 `publish.yml`。之后 CI 用 OIDC 短期凭据发布，无需任何长期 npm token，也无需本机 2FA。

手动发布仍然可用（`npm publish`），会要求输入验证码。
