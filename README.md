# Codex Desk Buddy

Codex Desk Buddy 运行在 M5Stack Tab5 Kit（K145，ESP32-P4 + ESP32-C6）上。装入本地插画的版本以大肥鱼的海边小屋为首页。首次配对后，她在板上自己看海、读诗、画画、折纸船和翻贝壳。日常生活无需 Mac、联网或模型密钥。插入可写的 FAT32 microSD 卡，才能把经历和作品带到下次开机。

**第一次见她，可以先把手放开。** 白天第一次启动时，她会从窗边走到画室。点「手记」能翻画册，点「画室」可以自己过去看画，点「找她」再回到她身边。点「工具」可使用原来的助手和主题界面，点工具首页左上角的「回家」返回房间。完整操作、存档边界与构建方法见 [海边小屋](docs/life-room.md)。

v0.5 的 Bridge 继续提供日历、提醒、媒体、专注和可选的 Codex 集成。设备可通过 USB-C、BLE 或 Wi-Fi 连接电脑。首次配对和 Wi-Fi 配置仍通过加密认证的 USB 数据线完成。

**在 QQ 找她们。** 大肥鱼住在 Tab5，浊蒂住在 Lobuddy。两人可以分别和你私聊，彼此偶尔交换想法，各自记下想留下的细节。发「表情 小船」试试，想收到主动消息时再发「开启分享」。见 [QQ 绑定、联动与额度](docs/friends.md)。可选的[潮汐信箱](docs/tide.md)和 QQ 都跟着小屋的作息。大肥鱼睡着时可以给她留言，浊蒂仍能独立聊天。

## 当前已经实现

新增板端独立 Agent 模式：Tab5 自己调用 DeepSeek、维护有界上下文并执行亮度/音量/状态等白名单工具；录音直接发送到硅基流动转写，回答使用板上中文 TTS。配置和真机验收状态见 [独立语音助手](docs/standalone-agent.md)。正常对话不依赖 Mac Bridge，但需要 Wi-Fi 和有效的两套 API 配置；软件验证与实际声画验收分别记录。

- 专注计时支持开始、暂停、继续和完成，状态会在 Bridge 重启后恢复，并同步到浏览器和 Tab5。
- 语音便签可以转成可靠提醒；提醒支持创建、完成、稍后提醒和重启恢复，不依赖 Codex 会话存活。
- 只读日历聚合今天和接下来的事件，不会擅自创建、修改或删除日程。
- 白名单快捷场景把专注、提醒、应用与媒体动作组合为显式步骤；每次执行都返回逐步结果。
- 每日概览汇总下一条提醒、日历、专注状态和工作事件，形成设备与网页共用的桌面助理状态。
- Tab5 工具首页按时间自动切换潮汐圣庭、绯红剧场、深渊猎场和低亮度待机主题；左侧角色与环境使用局部动画，右侧显示下一项、本周额度、天气和资讯。
- 天气支持手动经纬度或用户明确授权的 Mac 自动定位；经纬度只在 Mac 内存中用于 Open-Meteo 请求，不写入设置或下发到 Tab5。
- 资讯只读取用户配置且经过安全客户端校验的 HTTPS RSS/Atom 源；设备只接收有界标题、来源和时间，不接收 HTML，也不会把订阅内容发送给模型。
- Codex App Server 与官方 Hooks 仅归一化为 `working`、`needs-attention`、`finished`、`failed` 等有限工作事件；乱序和陈旧事件会被丢弃，工具名、推理过程和完整会话列表不进入设备主界面。
- Codex 本周额度常驻 Tab5 工具首页；任务列表、任务详情、当日 Token 和等级仍只留在 Mac 端。
- 所有 Codex 任务完成提示只留在 Mac 端，不再向板子发送完成弹窗、最近通知或完成动效；提醒、专注完成和需处理提示照常显示。
- 命令执行、文件修改与额外权限请求的单次允许/拒绝；Bridge 会话使用原始 JSON-RPC 请求 ID，Desktop/CLI/IDE 会话使用官方 `PermissionRequest` Hook 返回值。只有审批详情完整时开放“允许”，屏幕放不下的请求只能拒绝或回本项目电脑控制面板处理。
- Codex Pet v1（8×9）和 v2（8×11）图集播放。
- 自定义 Pet 会校验 WebP 格式、实际尺寸、32 MiB 大小上限和 SHA‑256；声明了清单哈希时必须完全匹配。
- 9 个标准动画；v2 Pet 和内置 Pet 支持 16 个看向方向。
- 触摸/滑动、屏幕左右键、电脑下拉框、键盘方向键切换 Pet，传统主题和网页共享 Bridge 选择状态，房间里的大肥鱼独立保留。
- 浏览器和设备端中文语音提示、非阻塞提示音、时钟、电池、主题状态、天气和资讯摘要。
- 真机每 30 秒上报电量、充电状态、Wi‑Fi RSSI 和 ESP32-P4 芯片温度；Bridge 诊断同时提供 RSS/堆内存，供 24 小时验收记录器分析趋势。
- Pet 对话、提醒意图和文字关怀通过 DeepSeek 的临时只读文本会话完成；Tab5 PCM 语音先在电脑用本地 `whisper-cli` 多语言模型转写，再进入对话；项目命令仍须在设备上明确确认，并交给可选的 Codex 执行会话。
- DeepSeek 当前公开 API 是纯文本能力，项目会关闭视觉运行能力和主动摄像头调度；不会把 JPEG 静默替换成占位文本发送给模型。底层认证图片传输仍保留，等待接入明确支持视觉的模型提供方。
- 文字关怀、用户回答、白名单动作结果和后续对话使用同一个 DeepSeek 会话；会话失效时用本地摘要和近期事件恢复上下文。
- 主动开口的 TTS 播放完成后自动进入半双工聆听，静音或超时后结束本轮；AI 可继续回答并再次聆听，用户也可以随时停止。
- AI 动作严格限定为立即观察、安排复查、Tab5 亮度/音量、Mac 音量以及用户配置的应用和媒体预设；每个动作带幂等键，执行结果会回传给同一 Care 会话。
- HTTP + SSE 控制面板、会话 Cookie、CSRF 防护、命令去重和仅本机回环监听。
- USB CDC 自动发现/重连、BLE 低带宽热备和独立 Wi‑Fi WebSocket 设备服务。Tab5 的 ESP32-P4 没有原生无线电，板载 ESP32-C6 负责 BLE 与 Wi‑Fi；Pet 大文件、语音和图片只允许走 USB/Wi‑Fi。
- macOS 可捕获用户明确选择的 1280×720 显示器，经已认证的 Wi‑Fi 会话发送独立 AES‑256‑GCM JPEG 帧；Tab5 使用 ESP32-P4 硬件 JPEG 解码显示。链路断开或捕获失败时自动恢复桌面伙伴界面。
- USB 单次配对码、每设备独立密钥、HMAC 双向认证、AES‑256‑GCM 会话加密、凭据撤销、会话替换和未认证连接清理。
- ACK 窗口流控、指数退避、全量快照恢复、跨链路命令去重和 Pet 资源原子安装。
- 可实际编译为 Tab5 K145 固件的 PlatformIO 工程：1280×720 触摸界面、大尺寸 Pet、离线中文 TTS、扬声器提示、电池、RTC、看向方向、审批和 USB/Wi‑Fi 链路优先级。
- 电脑使用 Sharp 将 WebP 图集转换为设备专用的 384×416 透明 RGB565 帧；固件在 microSD 上做分块校验、断点续传、整包 SHA‑256 校验、不可变版本发布和双槽 active 指针断电回退。
- 配对后的电脑控制面板只会经 USB 加密会话写入 Wi‑Fi、Bridge 地址和端口；设备保存后自动重启。密码不进入浏览器存储、设备列表或日志。
- 已认证设备会上报板型、固件、协议、中文语音和 microSD 状态；Bridge 校验兼容性并在控制面板显示诊断结果。
- 可重复生成包含 bootloader、分区表、应用、OTA 初始化器和离线中文语音数据的完整工厂镜像；发布清单记录每个组件的偏移、大小与 SHA‑256，烧录前会再次验证。
- 固定种子的故障注入会完成 500 次 USB/Wi‑Fi 切换，并覆盖协议丢包、重复、乱序、ACK 丢失、Pet 中断续传、坏块和未完成提交；原生 C++ 另运行 50,000 次双槽断电与序号循环。
- macOS 用户级后台服务可在登录后自动启动 Bridge，并在异常退出后自动拉起。

## 快速启动

启动电脑端的 DeepSeek 对话需要 Node.js 22 或更高版本，以及从 [DeepSeek 开放平台](https://platform.deepseek.com/) 创建的 API Key。默认模型为 `deepseek-v4-flash`，请求发送到官方 `https://api.deepseek.com/chat/completions`。项目不读取 `OPENAI_API_KEY`，语音识别仍由电脑本地 Whisper 完成。

只使用 DeepSeek、完全不启动 Codex 集成：

```bash
export DEEPSEEK_API_KEY="你的 API Key"
CODEX_DESK_MODE=disabled npm start
```

可用 `DEEPSEEK_MODEL` 覆盖模型，用 `DEEPSEEK_BASE_URL` 覆盖兼容端点。Key 只从进程环境读取，不会进入项目设置、日志或设备快照。多轮消息只保存在 Bridge 进程内存中，服务重启后由已有本地摘要恢复必要的关怀上下文。

macOS 可先安装并准备本地中文转写：

```bash
brew install whisper-cpp
npm run setup:voice-transcription
```

先检查 DeepSeek 配置、电脑环境、PlatformIO 和固件发布包。关闭 Codex 集成时，诊断不会要求 Codex App Server 或 Schema：

```bash
CODEX_DESK_MODE=disabled npm run doctor
```

先运行不依赖真实 Codex 的完整演示：

```bash
npm run start:mock
```

然后打开 [http://127.0.0.1:4317](http://127.0.0.1:4317) 使用日常控制面板。动画模拟、链路遥测和模拟审批已集中到 [http://127.0.0.1:4317/debug](http://127.0.0.1:4317/debug)，不会混入日常页面。

没有实体板时，可以让临时虚拟 Tab5 自动完成一次性 USB 配对、加密会话、USB/Wi‑Fi 双链路、遥测、Pet 切换、最大规格 V2 Pet 安装、审批，以及“定时拍照 → AI 开场 → 三轮自动语音 → 动作结果回传 → 下次观察”的主动关怀闭环：

```bash
npm run test:virtual-tab5
```

该命令只使用系统临时目录和内存传输，结束后自动删除虚拟凭据；它不会给正式 Bridge 或真机固件加入免认证入口。

让真机通过局域网连接 Bridge 时，只开放独立的设备端口：

```bash
CODEX_DESK_DEVICE_HOST=0.0.0.0 npm start
```

设备连接 `ws://<电脑局域网地址>:4318/device/ws`。控制面板仍只监听 `127.0.0.1:4317`。设备协议 v5 在认证后会加密包括任务、审批、ACK、心跳、Pet 资源、语音、图片和关怀动作结果在内的全部 payload，并把设备版本与能力哈希绑定到握手证明；明文降级、方向错误、设备信息、元数据或密文篡改都会被拒绝。外层消息类型和时序元数据不加密，因此设备端口仍不应暴露到公网。

macOS 可安装用户级后台服务；它会自动启用 USB、BLE 和局域网设备端口，并在登录后持续运行。下面的 `read -s` 不会把 Key 写进 shell 历史；安装器会把它放进权限为 `0600` 的当前用户 LaunchAgent 配置，Key 不进入应用设置或日志：

```bash
read -s "DEEPSEEK_API_KEY?DeepSeek API Key: "
export DEEPSEEK_API_KEY
CODEX_DESK_MODE=disabled npm run install:macos-service
unset DEEPSEEK_API_KEY
npm run status:macos-service
```

更新代码后重新执行安装命令即可原子替换后台运行副本。日志位于 `~/Library/Logs/CodexDeskBuddy/`，卸载使用 `npm run remove:macos-service`。

USB CDC 可以指定端口，也可以自动发现：

```bash
CODEX_DESK_USB_PORT=/dev/cu.usbmodem101 npm start
CODEX_DESK_USB_AUTO=1 npm start
```

如果还需要 Codex 工作状态、额度、审批和项目命令，保持默认 `direct` 模式并启动 Bridge：

```bash
DEEPSEEK_API_KEY="你的 API Key" npm start
```

让设备同时感知 Codex Desktop、CLI 和 IDE 中运行的任务，需要启动一次 Bridge 生成本机 Token，然后安装用户级 Hooks：

```bash
npm start # 首次启动成功后按 Ctrl+C
npm run install:codex-hooks
npm start
```

安装后在 Codex 中打开 `/hooks` 检查并信任命令，再新建任务。Hooks 只发送有限生命周期元数据；详细隐私字段、卸载方式与审批边界见 [Codex 跨客户端状态同步](docs/codex-hooks.md)。

连接已经启动的托管 App Server daemon：

```bash
codex app-server daemon start
CODEX_DESK_MODE=daemon npm start
```

daemon 模式只表示 Bridge 通过官方 `proxy` 命令连接托管服务。审批按钮仍只会在 Bridge 实际收到原始审批请求时出现；项目不会猜测或伪造另一个客户端中的审批。

## 使用界面

- 在工具首页左右滑动、点左右箭头，或在网页上按 `←` / `→` 切换 Pet。
- 触摸/拖动内置或 v2 Pet，会播放最接近的 22.5° 看向方向。
- Tab5 工具首页显示动态斯卡蒂主题、下一项、本周额度、天气和资讯；专注、提醒、场景、日历和有限工作事件保留在二级页面。
- 网页根路径 `/` 是日常控制面板，可开始专注、管理提醒、运行快捷场景、查看日历与每日概览，并在折叠区配置主动关怀、隐私和设备连接。
- `/debug` 是开发诊断页，仅用于预览 9 个标准动画、调整模拟电池与链路、查看原始诊断和生成模拟审批。
- 点一下“对话”或“命令”开始说话；设备会在说话结束后自动提交，再点一下可提前结束。“命令”仍需在设备上确认并要求 Codex 在线。DeepSeek 当前公开 API 不支持图片输入，因此“拍照”分析和主动摄像头关怀暂不可用。
- “停止当前对话”会终止正在进行的关怀语音并通知设备，但不会关闭主动关怀总开关；总开关关闭后才会取消后续定时观察。
- 声音和语音需要用户点击开启，以符合浏览器的自动播放限制。
- “设备配对”生成的 6 位码只能使用一次，并在 5 分钟后过期；首次账户配对必须保持 USB 连接。配对完成后，控制面板会只向该 USB 加密会话写入 Wi‑Fi 与 Bridge 地址，设备随即重启。
- 要让鼠标自然移进 Tab5 的斯卡蒂界面，先在 BetterDisplay 中创建 1280×720 虚拟屏，再到 macOS“显示器”里把它排列到现有屏幕旁边。控制面板的“把鼠标移进 Tab5 斯卡蒂界面”区域选择 Tab5 与该虚拟屏后连接。虚拟屏只提供鼠标坐标，Bridge 通过 USB（优先）或 Wi‑Fi 发送坐标和左键状态；Tab5 保留原生界面并在本地绘制光标，不传桌面画面，也不需要“屏幕与系统录制”权限。公司认证网络下可直接使用 USB。

## 添加自定义 Pet

项目读取 `${CODEX_HOME:-$HOME/.codex}/pets/<pet-id>/`：

```text
~/.codex/pets/my-pet/
  pet.json
  spritesheet.webp
```

v2 manifest 示例：

```json
{
  "id": "my-pet",
  "displayName": "My Pet",
  "description": "A custom Codex companion.",
  "spriteVersionNumber": 2,
  "spritesheetPath": "spritesheet.webp",
  "spritesheetSha256": "可选的64位小写SHA-256"
}
```

v2 图集必须为 1536×2288；v1 图集为 1536×1872。单格均为 192×208。`spriteVersionNumber` 可以省略，此时 Bridge 按真实尺寸识别版本；如果声明了版本或 `spritesheetSha256`，文件必须匹配。图集最大 32 MiB。新 Pet 继续在电脑端制作，设备端只同步、缓存和播放成品。

真机自定义 Pet 需要一张 FAT32 microSD 卡。内置 `codex-core` 不依赖存储卡；microSD 缺失或资源损坏时固件会继续显示内置回退 Pet。

## 编译 Tab5 固件

带海边小屋的本地构建需先按 [素材与预览](docs/life-room.md#素材与预览) 生成插画包。干净检出缺少私有插画时会回退到原来的主题首页。

安装 PlatformIO Core 后，下面的命令会准备语音数据、编译固件并生成完整发布包。

```bash
npm run setup:firmware-tts
npm run build:firmware
npm run release:firmware
```

第一条命令从 Espressif 官方仓库下载固定 commit 的 ESP-SR P4 中文 TTS 文件，并逐个校验 SHA‑256。下载物不进入 Git。固件目标、PioArduino 框架和库版本都固定在 `firmware/platformio.ini`。当前构建目标为 `m5stack-tab5-p4`，使用 Tab5 专用板型把 microSD 固定到 SDMMC Slot 0，并通过 Slot 1 上的 C6 SDIO 连线启用 Wi‑Fi 与 BLE。

TTS 使用独立的 `voice_data` 分区；只烧录应用固件不会得到语音。`release:firmware` 会把 bootloader、分区表、应用和经过校验的语音数据合并为完整工厂镜像。设备到手后明确指定串口烧录：

```bash
npm run flash:firmware -- --port /dev/cu.usbmodemXXXX
```

脚本会在接触设备前校验清单、所有组件和整机镜像；普通升级按组件写入并避开 NVS，只有显式 `--erase` 才使用工厂镜像并清除配对/Wi‑Fi。完整新手安装、v0.3 恢复基线与回退步骤见 [安装与恢复](docs/install-and-recovery.md)。旧版 Tab5 已有烧录、USB、配对和触摸证据；v0.5 仍按真机清单验收。

## 验证

```bash
npm test
npm run test:virtual-tab5
npm run doctor
npm run check
npm run test:stability
npm run smoke:codex
npm run acceptance:hardware -- --device-id <已配对设备 ID>
```

- `npm test`：运行领域、协议、审批、配对、传输、Pet 资源与 HTTP 安全测试。
- `npm run test:virtual-tab5`：使用临时虚拟设备完成专注、提醒、场景、日历拒绝降级、有限 Codex 事件卡、服务重启、时间跳变、跨链路重复命令和损坏存储，并继续覆盖加密配对、28,114,944 Bytes V2 Pet、审批、USB→Wi-Fi 和主动关怀闭环。
- `npm run doctor`：检查 DeepSeek 是否已配置、Node、本地语音、PlatformIO、v0.5 发布包、v0.3 恢复镜像和普通升级的 NVS 避让；未禁用 Codex 时继续检查实际连接、必要 Schema 和 Hooks。输出不包含 API Key、线程标题或提醒正文。
- `npm run check`：先检查全部 JavaScript 语法，再运行测试。
- `npm run test:firmware`：使用本机 C++17 编译器运行不依赖硬件的固件状态机、动画、输入、重连、序号与资源恢复测试。
- `npm run setup:firmware-tts`：下载并校验 Espressif 官方离线中文 TTS 库、许可与语音数据。
- `npm run build:firmware`：使用真实 ESP32-P4 工具链链接 TTS 并编译完整 Tab5 固件。
- `npm run release:firmware`：重新构建并生成经过逐文件 SHA‑256 校验的普通升级组件和完整恢复镜像。
- `npm run flash:firmware -- --port <串口>`：默认写独立组件并保留 NVS；只有显式增加 `--erase` 才会擦除并写完整工厂镜像。
- `npm run test:stability`：运行可复现的长循环与故障注入，打印每类实际完成次数，再运行固件核心压力测试。
- `npm run smoke:codex`：真实启动 App Server 并读取最近线程，然后立即关闭。
- `npm run acceptance:hardware`：连接真机后每 30 秒保存一次原子检查点，连续 24 小时记录专注/重启恢复、提醒、场景、日历降级、Codex 事件卡、关怀对话、重复/失败、Wi‑Fi 重连、Bridge RSS、电量和芯片温度；中断后可用 `--resume <报告路径>` 继续。

## 重要边界

- 当前 Codex App Server 没有公开 Pet 列表或 Pet 选择事件。MVP 由 Desk Bridge 同步触屏和电脑控制面板，但不会写入 Codex 原生客户端的私有设置。
- Hooks 同步其他 Codex 客户端的运行和完成状态，默认不把 `PermissionRequest` 权限检查当成人工审批。跨客户端板端审批须显式设置 `CODEX_DESK_HOOK_APPROVALS=1`；未启用时不返回决定、不等待板子，保留 Codex 原生权限流程。App Server 的真实审批仍保留。
- Codex 的线程和工具调用不会驱动 v0.5 的核心体验；设备只接收本周额度以及有来源、时间和生命周期的有限工作事件，敏感详情继续留在原生 Codex 客户端。
- DeepSeek 只接管文本生成，不拥有文件、Shell、网络或设备工具。项目命令不会转交给 DeepSeek；Codex 离线或被禁用时，命令能力会保持关闭。
- 自动天气只在用户明确启用后调用 macOS Core Location 和 Open-Meteo；用户可随时在系统设置撤销定位权限。资讯没有随代码分发的默认源，本机配置可在控制面板中随时删除或替换。
- v0.5.0 软件、协议与 Tab5 固件均按自动化验证；摄像头、自动多轮语音、C6 Wi‑Fi、microSD 自定义 Pet、扬声器、音量/亮度动作和电量曲线仍需连接开发板完成物理验收，未验证项不会写成已通过。
- 鼠标接入固定使用 1280×720 虚拟屏作为 macOS 坐标空间，以 30、45 或 60 Hz 采样，经 USB 或 Wi‑Fi 发送加密指针事件。它不传 JPEG、不替换斯卡蒂原生界面；物理触摸优先，链路中断时固件会自动释放远程按键并隐藏光标。
- 设备固件已链接 Espressif ESP-SR v1.2.0 离线中文 TTS；六种状态、Pet 安装/切换和配对都在独立音频任务中播报，缺失或损坏的 `voice_data` 会安全降级为不同音型。真机语音分区已完成烧录、映射和 CRC 完整性校验，音质与音量仍需真机试听。
- BLE 只承担状态、Pet 选择和审批等小消息，不传 Pet 素材、PCM 语音或 JPEG 图片。语音识别使用电脑本地 Whisper，LLM 文本回复使用 DeepSeek API；DeepSeek 当前公开 API 不支持图片输入，因此视觉运行能力会关闭。电脑关机或退出登录时设备保留本地动画、时间和最近缓存状态，但不会伪造新的 Codex 信息。
- 控制面板固定监听 `127.0.0.1`；真机只连接独立的 `4318` 设备端口。设备 payload 已做应用层加密，但公网部署仍需额外的防火墙、WSS/反向代理和产品运维方案。

详细链路约束见 [设备协议](docs/device-protocol.md)，跨客户端状态见 [Codex Hooks](docs/codex-hooks.md)，音频实现与许可边界见 [固件音频](docs/firmware-audio.md)，故障注入边界见 [稳定性验证](docs/stability.md)，首次使用见 [安装与恢复](docs/install-and-recovery.md)，逐项结论见 [验收矩阵](docs/acceptance.md)，主动关怀完整路线见 [2026-07-30_001.md](2026-07-30_001.md)。
