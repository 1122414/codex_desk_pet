# Codex Desk 设备协议

这份协议是电脑 Bridge 和 M5Stack Tab5 K145 固件之间的稳定边界。当前仓库已经实现协议、Bridge 会话、USB CDC、Wi‑Fi WebSocket、配对凭据、Pet 资源传输和故障测试；浏览器模拟器使用同一个 Bridge 状态，但不伪装成硬件链路。

## 传输

- USB：ESP32-P4 USB CDC，使用换行分隔的 UTF-8 JSON 消息。
- Wi‑Fi：独立设备 WebSocket 服务，默认 `ws://127.0.0.1:4318/device/ws`；每个文本消息包含一条完整 JSON 消息。真机接入时显式设置 `CODEX_DESK_DEVICE_HOST=0.0.0.0`，不能暴露电脑控制面板的 `4317` 端口。
- 斯卡蒂远程鼠标的启动/停止命令走经过 ACK 的加密 JSON；高频坐标使用不进入可靠重试队列的加密心跳扩展。旧版副屏画面在 Wi‑Fi 上仍使用同一 WebSocket 的二进制消息。
- BLE：板载 ESP32-C6 提供低带宽 GATT 链路，用于拔线后的状态快照、Pet 选择和审批；资源、PCM 语音和 JPEG 图片因吞吐限制必须使用 USB 或 Wi‑Fi。
- Tab5 的 ESP32-P4 不带原生无线电，板载 ESP32-C6 同时负责 BLE 与 ESP-Hosted/SDIO Wi‑Fi。
- USB、Wi‑Fi 和 BLE 使用完全相同的认证、加密消息结构和轻量命令语义。
- USB 和 Wi‑Fi 同时在线时，USB 是首选控制链路，Wi‑Fi 保持热备；同一个 `commandId` 只能执行一次。
- 每条链路都有可靠消息在途上限；大 Pet 不会一次性灌满串口或 WebSocket 发送缓冲区。

## 消息封装

```json
{
  "version": 5,
  "id": "018f...",
  "sequence": 42,
  "type": "snapshot",
  "sentAt": 1784347200000,
  "sessionId": "经过双向认证后派生的会话 ID",
  "payload": {
    "encrypted": true,
    "algorithm": "A256GCM",
    "nonce": "12字节base64url",
    "data": "密文base64",
    "tag": "16字节认证标签base64url"
  }
}
```

字段约束：

- `version`：当前固定为 `5`；未知版本必须拒绝，不能按旧版本猜测。
- `id`：全局消息 ID，用于 ACK 和日志关联。
- `sequence`：每个方向的可靠消息独立递增。ACK、心跳和错误不占用可靠序号，使用下一个可靠序号作为关联位置，也不推进可靠接收窗口。
- `type`：配对与认证消息、业务消息、资源消息、`ack`、`heartbeat` 或 `error`。
- `sentAt`：发送端毫秒时间；Bridge 使用 Unix 时间，设备在时钟同步前可使用启动后的单调时间。它只用于关联和认证附加数据，不能跨设备比较。
- `sessionId`：认证完成后必填；会话外消息必须拒绝。
- `payload`：握手阶段是经过严格校验的明文对象；认证后的非握手消息必须是上述加密对象。解密后的 `command` 仍必须在协议白名单中。

完整消息类型：

- 配对与认证：`hello`、`pair.request`、`pair.accepted`、`pair.rejected`、`challenge`、`authenticate`、`ready`
- 状态与控制：`snapshot`、`event`、`command`
- 可靠性：`ack`、`heartbeat`、`error`
- Pet 资源：`resource.manifest`、`resource.request`、`resource.chunk`、`resource.commit`

当前命令白名单：

- `pet.select`
- `approval.decide`
- `companion.command.decide`
- `telemetry.update`
- `voice.start`
- `voice.stop`
- `assistant.voice.start`
- `assistant.voice.stop`
- `focus.start`、`focus.pause`、`focus.resume`、`focus.stop`、`focus.skip`
- `reminder.create`、`reminder.complete`、`reminder.snooze`、`reminder.dismiss`
- `scene.run`
- `event.dismiss`
- `camera.capture`
- `device.brightness.set`
- `device.volume.set`
- `display.stream.start`、`display.stream.stop`：旧版完整画面命令，只允许 Bridge 经声明 `desktopDisplay` 能力的已认证 USB 或 Wi‑Fi 会话发送。
- `pointer.input.start`、`pointer.input.stop`：只允许 Bridge 经声明触控能力的已认证 USB 或 Wi‑Fi 会话发送，固定使用 1280×720、15～60 Hz 和 64 位随机 `streamId`。
- `state.preview`
- `wifi.provision`：只允许 Bridge 经已认证的 USB 会话发送，保存网络和 Bridge 地址后设备重启。

固件 `0.5.0` 及以上收到的全量 `snapshot` 以 `assistant` 为桌面主线，包含专注、下一条提醒、只读日历摘要、白名单场景和一张有限事件卡；`task` 固定为 `null`，`tasks` 固定为空数组。旧于 `0.5.0` 且仍满足最低兼容版本的固件继续收到协议 v5 的旧任务字段，不会收到无法解析的助理状态。Codex 事件只包含标题、有限状态、发生时间和“回 Mac 查看”等动作，不包含工具名、推理文本或完整会话内容。

## 配对和双向认证

1. 电脑控制面板生成 6 位、单次使用、5 分钟过期的配对码；同时存在的配对码数量有上限。
2. 首次账户配对只开放 USB；Wi‑Fi 配对始终被拒绝。
3. Bridge 为每台设备生成独立 256 位随机密钥，凭据文件以 `0600` 权限原子写入；损坏的凭据文件会报错，绝不静默覆盖。
4. 后续连接使用设备 nonce、Bridge nonce、设备 ID、设备信息哈希和方向角色生成 HMAC-SHA256 证明，双方都验证成功后派生新的 `sessionId`。
5. 同一设备、同一传输的新认证会话会替换旧会话；撤销凭据会立即关闭该设备的所有链路。
6. Bridge 对 USB 握手默认等待 10 秒，尚未进入最终确认时可再唤醒一次。BLE 握手默认限时 30 秒，同一轮内反复收到新的 `hello` 不延长时限。已认证连接再次握手时重新计时。超时会关闭该链路，macOS 蓝牙服务可重新发现设备。收到匹配的加密 `ready` 确认后才发布在线状态。

当前配对密钥只通过 USB 本地链路下发，不会进入浏览器 API、设备列表或日志。网络配置同样只允许在已完成配对的 USB 加密会话中写入：浏览器将 Wi‑Fi 名称、密码、电脑局域网地址和端口交给本机 Bridge，Bridge 不记录密码，只经对应 USB 会话发送 `wifi.provision`。固件拒绝任何 Wi‑Fi 链路发来的配网命令，保存成功后自动重启。

## 会话加密

- `ready` 之前的配对/认证消息保持明文，但由双向 HMAC 证明保护身份；`ready` 之后的所有非握手消息都必须使用 AES‑256‑GCM，包括 ACK、心跳、错误、快照、命令和资源。
- 每个方向使用不同的 256 位会话密钥。密钥通过配对密钥对 `deviceId`、双方 nonce、协议版本和方向做 HMAC-SHA256 派生。
- `hello` 中的板型、固件、能力和健康状态先按固定字段顺序计算 SHA‑256；该哈希进入双方握手证明和会话派生，不能被中间链路静默替换。
- GCM nonce 是方向密钥对消息 ID 和序号做 HMAC-SHA256 后的前 12 字节。即使多个不可靠控制帧共享同一个可靠序号，只要消息 ID 不同，nonce 仍不复用。
- `version`、消息 ID、序号、类型、发送时间和 `sessionId` 作为 GCM 附加认证数据。修改任一元数据或密文字节都会导致认证失败。
- 认证后的明文消息会触发 `ENCRYPTION_REQUIRED` 并关闭或重新认证链路；密文认证失败会触发 `DECRYPTION_FAILED`。
- 外层消息类型、长度和时序仍可见；应用层加密保护 payload 的机密性和完整性，不等同于隐藏流量特征。

## 斯卡蒂原生界面的远程鼠标

日常控制面板不会捕获或传输 Mac 桌面。BetterDisplay 创建的 1280×720 虚拟显示器只作为 macOS 的鼠标坐标空间；Bridge 监听指针是否进入该显示器，将变化后的 `x`、`y`、左键状态和区域状态放入经过 AES-256-GCM 保护的非可靠 `heartbeat.pointer`：

```json
{
  "lastReceivedSequence": 42,
  "pointer": {
    "streamId": "0123456789abcdef",
    "x": 640,
    "y": 360,
    "buttons": 1,
    "inside": true
  }
}
```

- `x` 为 0～1279，`y` 为 0～719，`buttons` 当前只允许 `0` 或 `1`；`inside=false` 时按键必须为 `0`。
- 启动和停止命令可靠确认，高频坐标不占用可靠序号和 ACK 队列。Mac 端只在坐标、按键或进出状态变化时发送，并在区域内每 250 ms 保活。
- USB 与 Wi‑Fi 同时在线时优先 USB；BLE 不承载远程鼠标。远程鼠标和旧版完整画面流互斥。
- Tab5 在本地原生斯卡蒂画布上绘制光标，并把按下、移动、释放交给同一套触控状态机；物理触摸优先。750 ms 没收到有效坐标时会释放远程按键并隐藏光标，避免断线留下按住状态。
- 当前控制面板的 `/api/display/*` 路由保留兼容名称，但启动的是远程鼠标会话，不调用 ScreenCaptureKit，也不要求屏幕录制权限。

## 旧版副屏视频帧

为兼容已经部署的协议，设备仍保留完整画面流命令，但当前控制面板不再启动它。设备信息 v3 增加 `desktopDisplay` 能力。Bridge 只会对能力为 `true`、具备二进制发送能力的 USB 或 Wi‑Fi 会话启动旧版副屏，并在两者同时在线时优先 USB；BLE 不承载画面。`display.stream.start` 固定声明 `codec=jpeg`、`width=1280`、`height=720`、5～30 FPS 和 64 位随机 `streamId`，设备确认成功后才开始发送画面。停止命令使用同一个 `streamId`，断线时双方都直接丢弃当前会话并恢复普通界面。

每个画面是一个独立认证的二进制消息，不进入可靠重试队列：

```text
CDSF | v2 | JPEG | flags | streamId | frameId | 1280 | 720 | 密文长度 | nonce | GCM tag | JPEG 密文
 4B    1B    1B     2B       8B        4B      2B     2B       4B       12B      16B
```

- 整数使用大端；固定头共 56 字节，JPEG 明文最大 512 KiB，必须包含合法 SOI/EOI 标记。
- 每帧使用 Bridge→设备方向会话密钥。唯一 nonce 是该密钥对固定域、`streamId` 和 `frameId` 做 HMAC-SHA256 后的前 12 字节，并明确写入帧头；前 28 字节头与 32 字符 `sessionId` 一起作为 GCM 附加认证数据。
- `frameId` 从 1 单调递增且同一流内不复用。认证、会话、尺寸、流 ID 或帧序号不匹配时固件拒绝该帧。
- Wi‑Fi 使用 WebSocket 二进制消息；USB 在同一 CDC 字节流把画面拆为 `CDUC | 总帧长 | 块偏移 | 块长 | 数据` 小包，四个整数均为 4 字节大端，数据最多 4 KiB。Tab5 每消费一块便回送只包含下一偏移的本地流控行 `CDUAxxxxxxxx`，Bridge 收到后立即发送下一块；该行不进入应用协议，也不携带或确认任何业务数据，丢失时回退到保守延时。完整认证、JPEG 解码和显示后，再在加密心跳中回传 `desktopFrameId` 释放下一帧。设备会在后续心跳中重复最近一次确认，Bridge 也会在确认超时后释放窗口，避免单个心跳丢失造成永久卡帧。Bridge 以全分辨率、中等 JPEG 质量捕获虚拟屏，优先压低 USB 带宽和 Mac 编码负载；等待期间的新画面直接丢弃，不重试旧画面。
- 已启动的副屏会保留目标设备、虚拟屏和帧率作为当前运行意图。USB 或 Wi‑Fi 会话短暂断开时停止旧捕获；同一设备重新完成支持二进制画面的会话后，Bridge 自动创建新 `streamId` 并恢复捕获。用户明确停止副屏后清除此运行意图，不再自动恢复。
- Tab5 先把完整 JPEG 密文放入 PSRAM，用固定 4 KiB 内部缓冲分块完成 GCM 认证解密，再使用 ESP32-P4 JPEG 硬件解码为 1280×720 RGB565 并一次性推到屏幕；副屏运行时拒绝摄像头、语音和资源安装等会争用大块内存或媒体硬件的操作。

## 可靠性规则

1. Bridge 每 5 秒发送一次心跳；15 秒未收到任何有效消息即判定链路失效。
2. 收到重复序号时不重复执行，只重发 ACK。
3. 收到序号缺口时停止应用增量，发送代码为 `RESYNC_REQUIRED` 的 `error`，并等待新的全量 `snapshot`。
4. `snapshot` 可以跨过序号缺口并重置接收窗口；普通 `event` 不可以。
5. 控制命令必须携带独立 `commandId`；会话内和跨 USB/Wi‑Fi 链路都会去重。
6. 断线重连采用带抖动的指数退避：1、2、4、8、16 秒，之后不超过 30 秒。
7. 重新连接后先完成身份验证，再由 Bridge 主动发送最新全量快照；不能从本地缓存继续发送旧审批。
8. Pet 切换和遥测是幂等状态；审批是一次性操作，成功或失效后必须从快照中移除。
9. ACK、心跳和错误帧不进入可靠窗口；丢失它们不会制造永久序号缺口，可靠消息仍按原序号重试。

## ACK 示例

线上 ACK 仍使用加密 payload；解密后的逻辑内容为：

```json
{
  "acknowledgedId": "018f...",
  "acknowledgedSequence": 42
}
```

## 审批安全

- 设备只显示 `accept`（允许一次）和 `decline`（拒绝）。MVP 不提供会话级永久授权。
- 命令、文件修改和 `item/permissions/requestApproval` 都使用同一审批卡。额外权限允许时只回传请求中的权限子集并固定为 turn 作用域；拒绝时回传空权限集合。
- `accept` 只有在 Bridge 仍持有同一个原始 JSON-RPC 请求 ID、请求未失效、命令或文件范围可完整显示时才可用。
- 设备命令需要同时匹配 `requestId` 和一次性 `commandId`。
- 重连、序号缺口或审批被其他客户端处理后，旧按钮立即失效。
- 屏幕无法完整呈现的高风险详情必须转到电脑确认，不能用截断文本直接批准。

## Wi‑Fi 安全边界

真机版本不能直接信任局域网：

- 首次配对由 USB 或设备屏幕上的短时验证码完成。
- 每台设备保存独立、可撤销的随机凭据。
- WebSocket 建连后的设备协议必须完成 HMAC 双向认证；未配对客户端不能进入业务会话。
- 凭据不得写入日志或前端静态文件。
- 协议 v5 已提供应用层 AES‑256‑GCM 加密、认证设备信息绑定和独立可靠序号语义，并已通过篡改、方向隔离、设备信息替换、nonce 唯一性和明文降级测试；任务、审批、语音、图片和关怀动作结果 payload 不再以明文出现。
- 设备服务仍必须与控制面板分端口、限制会话数、保持凭据可撤销。公网部署还需要防火墙、速率限制和 WSS/反向代理，不能只依赖应用层加密。

## Pet 资源同步

- Bridge 发送 manifest、文件大小和 SHA-256；设备按 hash 判断是否已有缓存。
- 图集分块传输，每块带偏移、长度和校验；全部完成后再原子替换当前文件。
- USB/Wi‑Fi 资源分块受 ACK 窗口流控；BLE 明确拒绝 Pet、语音和图片传输。
- 断点续传只接受与 manifest hash 一致的临时文件。
- v1/v2 尺寸或 manifest 不匹配时拒绝安装，并保留上一个可用 Pet。
- microSD 是多 Pet 缓存的默认位置；内部 Flash 只保留固件和最小回退 Pet。
- Bridge 不会把原始 WebP 直接交给微控制器解码。它将每个 192×208 单格放大为 384×416，再转换为小端 RGB565；透明像素使用保留色 `0x0001`，原本会量化为该颜色的不透明像素改为 `0x0000`。
- `resource.manifest` 固定声明 `format=rgb565-key-v1`、单帧尺寸、帧数和透明色。v1 是 72 帧，v2 是 88 帧；设备会据此验证精确字节数，不能只相信 Bridge 声明。
- 固件先写 `<pet>.part` 和可恢复区间清单；重复区间必须与已写字节逐字节一致，否则拒绝。
- 整包 SHA‑256 通过后才重命名为以完整 hash 命名的不可变资源。active 指针使用两个带 generation 的槽位交替发布；更新任一槽位时另一个已验证槽位保持不动，断电后选择最高的可用 generation，损坏则回退上一槽或内置 Pet。

## 板端房间

「聊聊」发起的 `voice.start` 在 `mode=phone` 时可携带 `home`。它描述接通前的活动、作品数、最近的画名、长卷进度、常用配色、当前诗句、窗台纸船、最近一页的贝壳局数及最近四件事。设备只发送跟当前经历有关的字段。没有房间的固件可以省略整个对象。

Bridge 只接受已知的活动、画名、诗句、事件和有限数值，按入选总数重新计算卷数和格数。房间事实只加入模型输入，不改用户转写，也不作为设备命令。板端独立助手使用同一份本地事实。日常活动不发起语音会话。

已配对的加密 USB 通道可通过 `agent.status` 读取以下可选项。用 `node scripts/standalone-agent.mjs status` 检查时只保留必要的诊断字段，完整响应可能包含对话内容。

| 字段 | 说明 |
| --- | --- |
| `lifeReady`、`lifeVisible`、`lifeFrames`、`lifeDecodeErrors` | 房间初始化、最近是否显示房间、成功绘制次数和背景解码错误次数。打开册页时可暂停重画。计数不能证明屏幕已显示。 |
| `lifeActivity`、`lifeHour`、`lifePose`、`lifeX`、`lifeY` | 当前活动、本地小时（24 表示时间未知）、最近的姿势与脚底坐标。 |
| `lifeRoom`、`lifeView`、`lifePage`、`lifeAway` | 场景号 0 至 3 分别为白天、夜晚、画室、阁楼。视图号 0 至 6 分别为房间、手记、画册、长卷、事件、纸船、我的打算。页码从 0 开始。独自参观其他房间时 `lifeAway` 为真。 |
| `lifeRead`、`lifeInspiration` | 可选的累计阅读页数和是否支持画作建议。`lifePage` 是界面下标，只用于展示。旧固件没有新字段时只观察原有的纸船和贝壳局数。 |
| `lifeArt`、`lifeRows`、`lifeDays`、`lifeSelections`、`lifePanel` | 总作品数、当前草稿行数、累计有记录的日期数、累计入选数。可选的 `lifePanel` 仅含当前卷首幅的种子、题材、色板、星光标记和完成时间。 |
| `lifeClock`、`lifeTimer`、`lifeBoats`、`lifeFold`、`lifePairs`、`lifeGames` | 小钟分钟数、倒计时剩余秒数、已完成的纸船总数、当前折船秒数、当前已配对数和最近一页完成的贝壳局数。 |
| `lifeGeneration`、`lifeCommitted`、`lifeBackup` | 最近尝试写入的版本、已回读确认的版本、迁移时已核对的旧存档版本。LIF4 会保留该版本号，普通重启不会重新检查备份文件。 |
| `lifeSaved`、`lifeExported`、`lifeSeries`、`lifeStoreError`、`lifeDmaBlock` | 最近存档点与位图是否写齐、已检查的作品和长卷序号、存储错误枚举、当前最大连续内部 DMA 块字节数。错误 0 表示正常，其他值见 [LifeStore](../firmware/src/life_store.hpp)。 |

### 留牌与独处构思

新板子通过 `lifeApi: 1` 协商能力。`lifeUptimeMs` 是最近一次小屋更新时的毫秒计数，可与帧、已确认存档和各链路心跳交叉核对。旧心跳里的数字并非实时读数。`lifeCanSave` 表示当前可尝试，成功仍需单独回执。`lifeQuiet` 排除册页、参观其他房间、触摸后的两分钟和正在走的小钟。

下列命令使用已配对的加密 USB 连接，不在公开 HTTP 命令列表中。每次带独立的 `commandId` 和 `version: 1`。写入还要有 `at`（Unix 秒，允许过去 90 秒和未来 15 秒）和 `expected`（uint32）。设备只接收列出的字段。

| 命令 | 字段与结果 |
| --- | --- |
| `life.reserve` | `event` 为 32 位小写十六进制，`expected` 等于当前 `lifeRevision`。仅新约定增加版本。 |
| `life.query` | 只带原 `event`，查询最近已回读确认的版本。只有 `matched` 为真才返回事件号、状态和固定的到期时间 `until`。 |
| `life.release` | 仅原 `event` 和同一约定版本能解除仍生效的保留。 |
| `life.idea` | `expected` 等于独立经历序号 `lifeChange`。经过不超过 180 秒，且未处理时才可能采纳。`title` 为 2 至 16 个汉字。`need` 为无需新能力、建造、出行、作曲之一（0 至 3），`aim` 为只保留想法、不同天色、星光、换诗句之一（0 至 3）。两者不能同时为零。 |

写操作回执带 `version`、`saved` 和 `generation`。留牌另带 `revision` 和匹配结果。`lifeAgreement` 的 0 至 6 分别表示无约定、下一局、进行中、已留两张、共同收尾、已释放、已到期。未确认时只查原事件，不重发操作。板端按实际已发生的事写手记。

`lifeGoal`、`lifeReason`、`lifeStep`、`lifeAttempts`、`lifeSource`、`lifeOutcome` 对应 [Project](../firmware/lib/codex_core/src/codex_core/life.hpp) 的目标、起因、步骤、尝试次数、原画种子和成品船号。`lifeSkies` 低位起每四位表示一艘船的色板编号加一，0 代表空位。`lifeMaterial` 和 `lifeChangedAt` 标记最近一次独立经历及其时间。`lifeOpenIdea` 为可提议提示。愿望的内容、所需能力、起因和重新考虑标志是独立字段，探针不输出愿望正文。

### 画作建议

仅当单台已配对设备通过加密 USB 宣告 `lifeInspiration: true` 且两人都已回应时，Bridge 才能在该通道尝试一次 `life.inspire`。载荷只有 `command`、`commandId`、`after`（刚读到的 `lifeArt`，uint32）及 `idea`（`star`、`whale`、`sail` 或 `light`）。无公开 HTTP 转发入口。未知值、额外字段和其他传输方式会被拒绝。

返回 `accepted`。已有建议、作品数变化、尚无成品、已有草稿或睡觉时都可拒绝，不重试。建议仅在内存中影响下一幅新画，长卷选题约束仍然生效。重启清掉待用建议，该临时建议不写入 LIF4 存档。作画、展示、回复和回执均不能再发起交流。

## 语音、视觉与主动关怀

当前默认 AI 提供方 DeepSeek 只接受文本，因此 Bridge 不会宣告视觉运行能力，也不会启动主动摄像头调度。以下图片消息和安全规则仍是已实现的设备协议，供以后接入明确支持视觉输入的提供方使用。

- 设备点一下“对话”或“命令”后发送 `voice.start`，随后通过加密 `event` 发送 16 kHz、单声道 PCM 分块；说话结束或再次点按时发送 `voice.stop`。
- Bridge 把 PCM 汇成临时 WAV，使用本机 `whisper-cli` 多语言模型得到文字并立即删除临时音频；对话交给临时只读 Pet 会话，命令只进入设备确认队列，未确认时绝不创建可执行任务。
- 手动拍照或 Bridge 的主动观察调度都会发送 `camera.capture`。P4 把相机 RGB565 帧硬件编码为不超过 512 KiB 的 JPEG，依次发送 `vision.capture.begin/chunk/end`。
- Bridge 强制校验设备身份、USB/Wi‑Fi 链路、分块顺序、总大小与 SHA‑256；临时文件权限为 `0600`，多模态回合结束后立即删除。
- 新安装默认关闭主动观察；用户明确开启后才在 10～30 分钟内随机触发，AI 可根据本轮结果安排 1～120 分钟内的复查。没有固定 6 小时冷却，每台设备只保留默认 90 秒的技术性重复拍照保护。
- 图片、用户转写、动作执行结果和后续回复进入同一个只读、禁止工具的 Care 会话。AI 可以返回空话术保持安静，也可以用 `care.reply` 让设备朗读；朗读完成后设备自动进入半双工聆听，静音或超时后发送 `voice.stop`，再由同一个 Care 会话继续回答。
- `care.reply` 带 `continueListening` 和 `autoListenSeconds`。设备只在 TTS 完成后启动麦克风，不会同时播放和录音；`care.stop` 会取消待启动或正在进行的自动聆听并停止当前关怀音频。
- AI 只能提议 Bridge 设置中启用的动作：立即观察、安排复查、Tab5 亮度/音量、Mac 音量，以及用户预先配置的应用或媒体。Bridge 再做严格结构校验、范围校验、预设解析、超时和幂等去重；设备调整通过 `device.brightness.set` / `device.volume.set` 下发，并用 `command.result` 回传。
- 摄像头不会连续录像；每次观察都是一张明确边界的 JPEG。照片仅用于当前 Care 回合并在分析后删除。
- `telemetry.update` 每 30 秒上报电量、充电状态、Wi‑Fi RSSI 和 ESP32-P4 芯片温度；温度必须在 -40～125 °C 范围内。Bridge 同时在本机诊断中暴露 RSS/堆内存，用于 24 小时真机趋势验收。
