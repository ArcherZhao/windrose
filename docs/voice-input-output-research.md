# Windrose 语音输入与输出方案调研

2026-12-09（2026-12-12 补充业界前沿调研与落地选型）

## 选型建议

**最新收敛方案见独立设计 RFC：[通勤熄屏全双工语音方案（本地算力优先）](commute-voice-plan.md)。** 针对 Windrose 首要攻克的「手机离桌遥控 / 通勤熄屏通话」场景，已收敛为：**iOS（Swift）与 Android（Kotlin）分别原生实现极简语音壳并深度复用现有 PWA WebView + 现有 ECS 自托管 LiveKit（单端口 UDP 7882，TURN/TLS 备用端口为模式 A 的 5349 或模式 B 的 443）+ Mac 工作机本地 Apple Silicon 算力承载完整语音流水线（含机主声纹门控、Smart Turn、Qwen3-ASR/TTS 与原文分段可打断朗读）**。

以下章节保留最初面向纯 Web/PWA 与云/本地基础能力的调研基线，并补充 2025–2026 年业界语音 Agent 前沿实践作为对照。

若仅在浏览器端做轻量化补充，可先验证「听写到可编辑草稿」和「点击朗读已交付结果」。输入先验证系统听写；需要 Windrose 自带录音按钮时，用 `getUserMedia()` 和 `MediaRecorder` 录一段，在工作机调用语音转文字（STT），用户修改后确认发送。输出先用浏览器 `speechSynthesis`。目标设备缺少合适的中文音色或需要跨设备统一音色时，再接独立的文字转语音（TTS）服务。 [录音 API](https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder) · [设备音色](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesis/getVoices)

工作机转写优先按部署地区和录音去向选型。已有 OpenAI API 凭据且部署满足支持地区要求时，先试 `gpt-transcribe`。重点覆盖中国大陆时，先试百炼。要求工作机能离线推理时，先试 sherpa-onnx。 [OpenAI 文件转写](https://developers.openai.com/api/docs/guides/speech-to-text) · [百炼非实时识别](https://help.aliyun.com/zh/model-studio/non-realtime-speech-recognition-user-guide) · [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)

## 浏览器 Web/PWA

| 能力 | 可行路径 | 兼容性与数据流 |
| --- | --- | --- |
| 原生语音识别 | `SpeechRecognition` 或 `webkitSpeechRecognition`，可设 `lang = 'zh-CN'`，直接将识别结果填入草稿。无需给 Windrose 配语音服务账号。 | API 支持有限。Safari 的实现使用 Siri 的识别引擎，部分浏览器默认把音频交给远程识别服务。可以检查 `processLocally`、`available()` 和目标语言包后显式启用设备识别，中文离线能力按设备验证。适合作为可选能力。WebKit 已有 iOS Safari 和主屏幕 PWA 中识别不返回结果的报告，需分别验证。 [MDN Web Speech](https://developer.mozilla.org/en-US/docs/Web/API/Web_Speech_API/Using_the_Web_Speech_API) · [WebKit 实现](https://webkit.org/blog/11648/new-webkit-features-in-safari-14-1/) · [WebKit 问题记录](https://bugs.webkit.org/show_bug.cgi?id=321436) |
| 录音后转写 | `getUserMedia({ audio: true })` 获取麦克风，`MediaRecorder` 录音，停止后发送完整 Blob。 | 麦克风要求安全上下文和授权。普通局域网 HTTP 入口通常拿不到麦克风。用 `MediaRecorder.isTypeSupported()` 协商格式，并根据最终 Blob 类型和服务端支持决定是否转码。WebKit 早期支持 MP4/AAC，Safari 18.4 增加 WebM/Opus。锁屏和切后台可能影响录制或数据事件。 [麦克风权限](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia) · [格式检测](https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder/isTypeSupported) · [WebKit MP4](https://webkit.org/blog/11353/mediarecorder-api/) · [WebKit WebM](https://webkit.org/blog/16574/webkit-features-in-safari-18-4/) · [录音数据事件](https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder/dataavailable_event) |
| 原生朗读 | `speechSynthesis.getVoices()` 读取设备音色，监听 `voiceschanged`，按目标语言选择音色。点击朗读，可停止。无需给 Windrose 配 TTS 账号。 | 音色、自然度、中文覆盖随设备变化。`SpeechSynthesisVoice.localService` 区分设备与远程音色。要求文本留在设备时只选本地音色。云端生成音频时还需处理 `<audio>` 的用户交互和自动播放策略。 [音色列表](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesis/getVoices) · [本地音色](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesisVoice/localService) · [自动播放规则](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Autoplay) |

## 云服务

| 方案 | 中文和接口 | 费用、地区与取舍 |
| --- | --- | --- |
| OpenAI | `gpt-transcribe` 通过 `/v1/audio/transcriptions` 接收录音，含 MP4、WebM，上限 25 MB。可给 `languages`、`keywords`、`prompt`，支持 `zh-cn`、`zh-tw`、`zh-hk`、`cmn`、`yue` 等提示。实时转写可用 `gpt-live-transcribe`，输出部分和最终文本。 | 文件转写官方列价 0.0045 美元/分钟。API 支持地区列有新加坡，中国大陆未列入。`whisper-1` 和 `gpt-4o(-mini)-transcribe` 等旧模型计划于 2027-02-26 下线。`tts-1` 和 `gpt-4o-mini-tts` 系列计划于 2027-01-06 下线，官方建议通过 Realtime API 迁移到 `gpt-realtime-2.1-mini`。若首版需要固定文本朗读，优先选独立 TTS 接口。 [文件转写](https://developers.openai.com/api/docs/guides/speech-to-text) · [模型与单价](https://developers.openai.com/api/docs/models/gpt-transcribe) · [实时转写](https://developers.openai.com/api/docs/guides/realtime-transcription) · [支持地区](https://developers.openai.com/api/docs/supported-countries) · [弃用计划](https://developers.openai.com/api/docs/deprecations) |
| 阿里云百炼 | 短录音可用 `qwen-audio-3.1-asr-flash`，HTTP 支持 Base64 Data URI 和 MP4/M4A/WebM，无需为每段音频建立公网 URL。中文覆盖按模型核对，3.1 默认将方言转写为普通话文本。北京可配 `cosyvoice-v3-flash` 系统音色和非实时 HTTP 接口。新加坡的非实时合成可选 `qwen3-tts-flash`，按目标音色核对普通话或方言。 | 北京与新加坡分地域凭据和模型清单。3.1 ASR 按输入、输出 Token 收费，`qwen-audio-3.0-asr-flash` 按输入音频时长计费。CosyVoice 按字符，官方计费中一个汉字按两个字符计。新加坡的服务部署范围按具体模型查官方表。 [非实时识别](https://help.aliyun.com/zh/model-studio/non-realtime-speech-recognition-user-guide) · [识别 HTTP API](https://help.aliyun.com/zh/model-studio/qwen-audio-asr-http-api) · [合成接口与地区](https://help.aliyun.com/zh/model-studio/non-realtime-tts-user-guide) · [中文音色](https://help.aliyun.com/zh/model-studio/tts-model) · [官方报价](https://help.aliyun.com/zh/model-studio/model-pricing) |
| Azure Speech | Fast Transcription 支持同步文件转写，另有实时识别。语言表列普通话 `zh-CN` 和香港粤语 `zh-HK`，可用功能按语言、模式和地区核对。独立 TTS REST 接口提供标准中文 Neural 音色，可用 SSML 控制读法。 | 适合已有 Azure 资源或需要固定中文音色、读法控制的部署。STT 按音频时长、标准 Neural TTS 按字符计费，额度、价格和区域以对应资源为准。微软文档写明实时识别和 Fast Transcription 不保留这两类处理的客户输入。批量转写采用另外的存储规则。 [语言和音色](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/language-support) · [Fast Transcription](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/fast-transcription-create) · [TTS REST](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/rest-text-to-speech) · [价格](https://azure.microsoft.com/en-us/pricing/details/speech/) · [识别数据说明](https://learn.microsoft.com/en-us/legal/cognitive-services/speech-service/speech-to-text/data-privacy-security) |

云端识别会发送录音，云端朗读会发送待朗读文本。上线前按选定模型、地区、API 和账户类型核对留存及训练政策。Windrose 的语音服务密钥放在工作机。建议只在用户触发时上传相应内容，并让服务商和处理位置可见。 [OpenAI 数据控制](https://developers.openai.com/api/docs/guides/your-data) · [阿里云百炼隐私说明](https://help.aliyun.com/zh/model-studio/privacy-notice) · [Azure TTS 数据说明](https://learn.microsoft.com/en-us/legal/cognitive-services/speech-service/text-to-speech/data-privacy-security)

## 本地推理

| 方案 | 适用场景 | 运维代价 |
| --- | --- | --- |
| whisper.cpp | 多语言 Whisper 权重支持中文转写，运行时支持 CPU，Apple Silicon 也可用 Metal/Core ML。适合先在工作机做短录音转写，另配朗读。 | 需要分发模型及处理录音格式。模型大小、启动时间、实时倍率和术语准确率依赖模型与硬件。 [whisper.cpp](https://github.com/ggml-org/whisper.cpp) · [Whisper 模型](https://github.com/openai/whisper) |
| sherpa-onnx | 同一运行时支持离线 STT/TTS。转写可试中文或中英 Zipformer，合成可试中英 Kokoro 或中文 VITS。 | 适合在工作机处理录音和朗读文本。需分发模型，验证所选权重的许可证及目标硬件下的音色和延迟。 [运行时与示例](https://github.com/k2-fsa/sherpa-onnx) · [模型清单](https://k2-fsa.github.io/sherpa/onnx/pretrained_models/index.html) · [中英 Kokoro](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/kokoro.html) |
| FunASR | 中文转写、标点恢复、语音活动检测和流式识别的候选。有需要时选支持热词的模型。可为自托管中文输入做对照。 | 需部署模型和服务运行时，朗读另配。模型能力和授权按具体权重核查。 [FunASR](https://github.com/modelscope/FunASR) |
| 浏览器本地模型 | Transformers.js 可在 Web Worker 中运行 Whisper 转写，浏览器支持时用 WebGPU，也可评估 WASM。音频可留在用户设备。 | 模型需下载。上线前测手机首载、缓存、内存、耗电和推理时间。优先作为隐私需求明确时的原型。 [Transformers.js](https://huggingface.co/docs/transformers.js/index) · [Whisper Web 模型](https://huggingface.co/onnx-community/whisper-base) |

离线推理的成本来自设备算力、存储和运维。手机远程访问工作机时，工作机推理仍需要手机把录音传到工作机。要求音频留在手机时，选择已验证为设备端的系统听写、浏览器设备识别或浏览器本地模型。

## 实时能力何时值得接入

- **边说边显示文字**可用流式 STT。部分结果单独显示，最终结果回填草稿。可选 OpenAI Realtime transcription、Azure 实时识别或百炼实时 Paraformer。它可独立于朗读上线。 [OpenAI 实时转写](https://developers.openai.com/api/docs/guides/realtime-transcription) · [Azure 识别模式](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/speech-to-text) · [Paraformer 实时识别](https://help.aliyun.com/zh/model-studio/paraformer-realtime-v2)
- **等待回复时先听到开头**可评估分段朗读或流式 TTS。若当前产品只朗读正式交付，先等待最终文本即可，预览中的重复段落也不会进入朗读队列。 [百炼非实时合成及流式输出](https://help.aliyun.com/zh/model-studio/non-realtime-tts-user-guide)
- **免手持连续对话、用户打断播报**才需要评估双工。OpenAI Realtime 浏览器连接可用 WebRTC，服务端可用 WebSocket，临时客户端凭据由服务端签发。Windrose 还要定义轮次、语音活动检测、回声、重连和暂停语义。停止播放与停止工作机派发是独立动作，语音回合也要沿用现有授权和发送流程。 [Realtime API](https://developers.openai.com/api/docs/guides/realtime) · [WebRTC 接入](https://developers.openai.com/api/docs/guides/voice-webrtc) · [百炼实时多模态交互](https://help.aliyun.com/zh/model-studio/multimodal-interaction-protocol)

## 业界前沿方案补充（2025–2026）

在前述基础能力之外，2025–2026 年业界面向 **Coding Agent / 异步工作台** 的语音交互实践已演进到以下 5 个关键方向：

1. **上下文感知的「Speech-to-Prompt」取代原始字面转写。** Wispr Flow、Superwhisper、Claude Code `/voice` 等标杆产品不再只做语音转文字，而是将项目文件名、Git 分支、选中代码与技术词典注入识别或后处理环节，并由轻量 LLM 实时去除口癖、处理口语自我纠错，直接产出干净可执行指令。
2. **「双脑异步架构」（实时语音前台 + 异步重型后台）。** 面向动辄耗时数分钟的 Coding Agent（参考 Happy / Happy Coder 遥控本地 Claude Code/Codex、Pipecat `BackendLLMWorker`、Gemini Live `NON_BLOCKING` 异步函数调用与 OpenAI Realtime 异步工具），实时语音层追求 `< 500 ms` 响应与自然打断，派发后立即返回并保持对话畅通；后台任务完成后通过异步事件回注语音上下文，避免阻塞或上下文乱序。
3. **语义轮次检测与防旁人干扰成为全双工分水岭。** 传统静音超时 VAD 在技术口述停顿时极易误抢话，业界转向 **LiveKit Turn Detector**、**Pipecat Smart Turn v3**（原生音频端到端检测，支持多语种）、**Deepgram Flux**（STT 内置 ~260 ms 轮次检测）以及 OpenAI `semantic_vad` / Gemini **Proactive Audio**（智能判断对话是否面向自己）。声学前端从普通降噪升级为目标人声隔离：云端常用 **Krisp BVC / VIVA**，自托管与个人工作机则可用 **DeepFilterNet 3 + `sherpa-onnx` WeSpeaker / 3D-Speaker 机主声纹门控** 拦截地铁报站与旁人对话。
4. **输出层的双路径：原文分段可打断朗读 vs 口语简报。** 工程交付物包含大量代码块与路径，业界一类做法是引入轻量 Summarizer 生成 15–30 秒口语简报；若像 Windrose 一样保留**「原文朗读」**为基线，则需配齐**分段可寻址队列、代码块占位跳过与按需展开、毫秒级打断与断点续播**。
5. **新一代云端与 Apple Silicon 端侧模型底座。**
   - **原生全双工（Native S2S / Omni）**：OpenAI Realtime API、Google Gemini Live API（原生音频、情绪感知 Affective Dialog、Proactive Audio）、火山引擎豆包 **SeedRealtime 1.0**、阿里 **Qwen3.5-Omni**、阶跃星辰 **StepAudio 3 Realtime**（后三者在中文与中英混说场景优势突出）。
   - **超低延迟级联组件**：STT 可选 Deepgram Nova-3 / Flux；TTS 可选 **Cartesia Sonic**（SSM 架构，推理 <90 ms，真实管线 P50 ~190–280 ms）、ElevenLabs Flash v2.5 / v4 Turbo、**MiniMax Speech 2.8**（原生语气词与极高自然度中英混说）。
   - **端侧 / Mac 本地新标准**：Apple **SpeechAnalyzer**（iOS 26 / macOS 26 系统级端侧 STT）、**`mlx-audio`**（Apple Silicon 原生 MLX 统一推理，支持 4/8-bit 量化）、开源 STT **SenseVoice**（非自回归高速多语种）/ **Qwen3-ASR** / **FireRedASR** / **Moonshine**，开源 TTS **Kokoro-82M**（Apache 2.0，纯 CPU 可跑）/ **Qwen3-TTS**（0.6B/1.7B，Apache 2.0）/ **Fun-CosyVoice 3.0**（0.5B，Apache 2.0）/ **IndexTTS2** / **Chatterbox** / **Fish Speech**。

## Windrose 接入建议

按现有 React/PWA 和工作机架构评估，优先覆盖「说完一段，修改后派发」与「点一下，朗读交付」。任务由工作机排队并交给 ACP 工具执行，完成时间取决于队列和任务内容。语音输入和朗读可以独立使用，分别按设备能力提供。 [工作机架构](architecture.md) · [项目部署](../README.md#安装为应用)

1. **先用系统听写建立输入基线。** iPhone 和 Mac 的系统听写、Windows 语音输入、Android 的 Gboard可在可编辑区域录入文字。可用语言和数据路径取决于系统和输入法设置。Windrose 的指令区是 Lexical `ContentEditable`，应在目标设备上确认听写、组合输入、撤销和发送键。若系统听写已满足需求，第一步只需新增结果朗读。 [iPhone 听写](https://support.apple.com/en-gb/guide/iphone/iph2c0651d2/27/ios/27) · [Mac 听写](https://support.apple.com/en-gb/guide/mac-help/-mh40584/mac) · [Windows 语音输入](https://support.microsoft.com/en-us/accessibility/windows/use-voice-typing-to-talk-instead-of-type-on-your-pc) · [Gboard 语音输入](https://support.google.com/gboard/answer/2781851?hl=zh-Hans) · [指令编辑器](../web/src/instruction-editor.jsx)
2. **需要独立麦克风按钮时，再接录音转写。** 在派发栏点击开始和停止，停止后把完整音频送到所选工作机，返回的文字先预览，再插入当前草稿。复用编辑器的纯文本替换和撤销记录，保留已有文件引用和附件。录音开始时记住草稿和工作机，切换目标或取消时释放麦克风并丢弃迟到响应。录音期间如果文字、选区或草稿恢复版本变化，由用户在当前光标处确认插入。发送继续由用户按现有按钮确认。 [派发栏](../web/src/dispatch-form.jsx) · [草稿与输入操作](../web/src/composer-input.jsx) · [编辑器替换接口](../web/src/instruction-editor.jsx)
3. **朗读入口放在已交付结果的操作栏。** 取 `item.result.text`，按段生成适合朗读的文本，保留正文和行内技术词，跳过独立代码块和 URL 地址。只播放用户点选的一条，提供停止动作。长回复分段以便停止和定位，实时预览与工具活动继续按原显示方式处理。若要求朗读文本不离开设备，只选 `localService === true` 的语音。 [结果操作栏](../web/src/conversation-assignment.jsx) · [交付与预览](../web/src/dispatch-messages.jsx) · [设备语音属性](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesisVoice/localService)
4. **服务端转写按工作机选择提供商。** 借鉴截图的有界二进制上传，在工作机和本机中继登记音频路由，复用同源校验、目标绑定和工作机 UUID 校验。录音探测实际支持的 MIME 类型，按 WebM/Opus、MP4 等实际容器选择上送或工作机转码。当前 POST 默认要求 JSON，截图使用专用解析器。托管入口也须核对路由允许列表、体积和超时。本机中继和浏览器当前请求超时为 15 秒，先量测上传和转写耗时，再决定是否为音频请求设置独立时限。转写返回 JSON，音频不进入草稿持久化、任务库或应用日志。云凭据由工作机服务读取，确保配置的凭据环境变量名也进入 ACP 子进程过滤范围。 [工作机请求校验与截图上传](../src/server/main.ts) · [本机中继与设备路由](../src/server/remote-workstations.ts) · [路由导出](../scripts/export-device-workstation-routes.ts) · [浏览器请求](../web/src/workspace-client.js) · [工具凭据隔离](../src/tools/tool-environment.ts) · [录音 MIME 探测](https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder/isTypeSupported_static)

本机推理时，手机录音仍经过 Windrose 入口到目标工作机，音频处理可不依赖外部供应商。设备端推理才可以让音频留在录音设备。把云端上传对象写清楚，输入是录音，云端朗读输入是本次选中的正式结果文字。云朗读如进入开发，当前浏览器和中继都需要显式支持音频响应。浏览器朗读可先验证输出体验。 [工作机请求客户端](../web/src/workspace-client.js) · [中继响应类型](../src/server/remote-workstations.ts)

## 原型验收

- **设备与入口。** 验证桌面回环、正式 HTTPS 入口、iOS Safari 与主屏幕应用、Android Chrome 与已安装 PWA。记录浏览器实际录音容器、麦克风拒绝、录音中断或切后台、中文语音可用性、长文停止与切换。云朗读原型额外验证合成延迟后是否仍能播放，必要时保留显式播放按钮。 [安全上下文](https://w3c.github.io/webappsec-secure-contexts/#is-origin-trustworthy) · [媒体自动播放规则](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Autoplay)
- **工作流。** 验证新任务、续聊及工作机切换。拒绝授权、断网、取消或迟到响应时，原草稿仍可编辑，其他草稿不受影响。确认录音结束、退出页面和切换目标都会释放麦克风。
- **识别与朗读。** 用同一组普通话、中英混说、命令参数、路径和专有名词样本比较候选。记录中文字符错误率、关键术语正确率、人工修改量、停止录音到可编辑文本的时间，以及点朗读到出声的时间。测试环境须记录设备、模型、网络和入口。
- **处理路径。** 用受控请求验证本机直连、认证远端和本机代理的正确工作机路由、超限和拒绝行为。确认默认处理路径符合数据范围，音频未进入任务记录和日志。本次完成源码与文档核对。麦克风、外部服务、具体模型费用和设备表现仍需按实际部署验证。

## 手机熄屏双工语音

> **正式落地方案已独立沉淀为 RFC：[通勤熄屏全双工语音方案（本地算力优先）](commute-voice-plan.md)。** 已收敛的技术路径为：iOS（Swift）与 Android（Kotlin）分别原生实现极简壳并通过 `WKWebView` / `WebView` + `window.WindroseNativeVoice` JS Bridge 复用现有 PWA 工作台；现有 ECS 自托管 LiveKit（单端口 UDP 7882，TURN/TLS 备用端口为模式 A 的 5349 或模式 B 的 443）；Mac 工作机（M4 Max 128 GB）在现有 Node.js/TS 仓库内以独立 Node Worker 模块（`@livekit/agents` + `sherpa-onnx-node` + `onnxruntime-node`）承载全部语音编排、机主声纹门控、语义断句与原文分段可打断朗读，推理层通过可插拔 Provider 对接本机 `mlx-audio`（复用已有 `Qwen3-ASR` / `Qwen3-TTS`）与 LM Studio（亦支持零外部进程的纯 `sherpa-onnx-node` 档）。

**按手机在前台主动开始，熄屏后继续对话设计。** Windrose 建议新增轻量原生语音客户端，用 WebRTC 同时传麦克风和播报音频。用户在播报期间说话时，系统应停掉当前播报并接收这句话。首版在可见页面开始会话。用户挂断后，长任务继续在工作机执行。已启用 Windrose PWA 通知的设备可继续收取交付提醒。 [工作机架构](architecture.md) · [交付通知](workstation-follow-up-plan.md#手机通知)

### 手机端选型

| 路径 | 适用条件 |
| --- | --- |
| **Swift / Kotlin 双端原生壳 + 复用 PWA WebView（已收敛方案）** | 90% 工作台业务页面直接复用现有 PWA（跟随服务端即时更新），原生层仅负责 `LiveKit` 原生 SDK、iOS `CallKit` / `AVAudioSession`、Android `microphone` + `mediaPlayback` 前台服务与蓝牙 HFP 路由，通过受信任 Origin 注入 JS Bridge 联动，详见[通勤熄屏全双工语音方案](commute-voice-plan.md)。 [LiveKit 原生 SDK](https://docs.livekit.io/transport/sdk-platforms/) · [CallKit](https://developer.apple.com/documentation/callkit) · [Android Core-Telecom](https://developer.android.com/develop/connectivity/telecom/voip-app/telecom) |
| **React Native + LiveKit（跨平台备选）** | 希望单套 UI 代码同时维护原生页面时可选。需在 Expo 原生构建中处理 CallKit 与 WebRTC 的音频会话握手时序。 [React Native 后台音频](https://docs.livekit.io/reference/client-sdk-react-native/) · [Expo 原生构建](https://docs.livekit.io/transport/sdk-platforms/expo/) |
| **Capacitor + 原生语音模块** | 借助插件框架封装现有 Web 应用，底层仍需编写 Swift / Kotlin 插件接管 WebRTC 与锁屏音频生命周期。 [Capacitor 插件](https://capacitorjs.com/docs/plugins) · [WebKit 后台采集记录](https://bugs.webkit.org/show_bug.cgi?id=241480) |
| **手机拨号 + SIP** | 无法安装 App 时，可用真实号码接入同一个语音服务，锁屏交互由系统电话承接。增加号码和话费、号码地区可用性以及帐号绑定工作。 [LiveKit 电话接入](https://docs.livekit.io/telephony/) |

**现有 PWA 适合前台语音和交付通知。** WebRTC 可在网页建立双向音频，锁屏后能否继续采集、播放和恢复取决于浏览器与设备。Chromium 有特定 Android 设备熄屏后连接断开的上游报告，WebKit 也有主屏幕网页的后台录音与 Safari 标签页表现不同的反馈。Wake Lock 面向亮屏活跃页面。即使某个设备测试通过，也按对应设备和入口记录结果。 [Chrome 页面生命周期](https://developer.chrome.com/docs/web-platform/page-lifecycle-api) · [Chromium 设备问题](https://issues.chromium.org/issues/41452188) · [WebKit 后台采集记录](https://bugs.webkit.org/show_bug.cgi?id=226620) · [Wake Lock 规范入口](https://developer.mozilla.org/en-US/docs/Web/API/Screen_Wake_Lock_API)

- **iOS。** 声明 `NSMicrophoneUsageDescription`，在用户授权并点开始后启用原生 `AVAudioSession` 的 `.playAndRecord`、`.voiceChat` 与 `UIBackgroundModes = audio`，由原生媒体模块维持双向音轨。回声消除使用 SDK 的原生语音处理能力，需实测扬声器和耳机路径。接收系统音频中断和路由变化，切换蓝牙、来电或系统收回音频后重新核对双向轨道，挂断时停轨并释放音频会话。需要真正的系统 VoIP 来电时，再按 PushKit 与 CallKit 的规则单独设计。 [Apple 双向音频类别](https://developer.apple.com/documentation/avfaudio/avaudiosession/category-swift.struct/playandrecord?changes=_8_8_7&language=objc) · [语音模式](https://developer.apple.com/documentation/avfaudio/avaudiosession/mode-swift.struct/voicechat) · [音频中断](https://developer.apple.com/documentation/avfaudio/handling-audio-interruptions) · [PushKit 来电](https://developer.apple.com/documentation/pushkit/responding-to-voip-notifications-from-pushkit)
- **Android。** 在可见 Activity 获取 `RECORD_AUDIO` 后启动 `microphone` 前台服务，由服务持有会话并提供持续通知和挂断动作。以目标 SDK 34+ 核对 `FOREGROUND_SERVICE_MICROPHONE` 和 while-in-use 启动限制，锁屏时需要持续播报的路径配置 `mediaPlayback`，并核对 Android 17 的后台音频和音频焦点要求。若采用 Core-Telecom，则按通话路径接入 `phoneCall` 类型和音频路由。 [服务类型](https://developer.android.com/develop/background-work/services/fgs/service-types) · [后台启动限制](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start) · [Android 17 后台音频](https://developer.android.com/about/versions/17/changes/bg-audio) · [Core-Telecom](https://developer.android.com/develop/connectivity/telecom/voip-app/telecom)
- **上架。** 用真实的用户发起语音会话申请后台音频。iOS 提供明确录音指示。Android 面向 Google Play 发布时，申报实际使用的前台服务类型，演示开始、保持和停止。 [App Store 审核 2.5.4、2.5.14](https://developer.apple.com/app-store/review/guidelines/#software-requirements) · [Google Play 前台服务要求](https://support.google.com/googleplay/android-developer/answer/13392821)

### Windrose 媒体和派发链路

```mermaid
flowchart LR
  Mobile["手机原生语音端"] <-->|"双向 WebRTC 音频"| RTC["LiveKit 房间"]
  RTC <-->|"上行音频与播放音轨"| Agent["语音服务 · 流式转写、断句、合成"]
  Agent <-->|"认证请求、派发回执、正式结果"| Worker["目标 Windrose 工作机"]
  Worker <-->|"现有派发与续聊"| ACP["ACP 工具"]
```

1. **会话绑定。** 手机通过已认证入口选定工作机、项目与会话，再领取仅用于该语音房间的令牌。语音服务按服务端绑定读取目标，通过现有授权提交和查结果。房间令牌授权媒体，任务派发仍在工作机校验。挂断时停止采集并关闭会话。服务端停止签发该会话的新令牌，并停止受理其派发请求。自托管 LiveKit 时验证外网 UDP 和 TURN/TLS，在 Wi-Fi 与蜂窝网络间切换。 [LiveKit 授权与令牌生命周期](https://docs.livekit.io/frontends/reference/tokens-grants/) · [自托管网络](https://docs.livekit.io/transport/self-hosting/ports-firewall/) · [Windrose 派发与恢复](architecture.md#派发与恢复)
2. **边听边说。** 发布麦克风轨道并播放服务端 TTS 回传轨道，在语音通信音频路径启用回声消除。语音服务把用户开口作为打断信号，取消本段合成和待播放音频，继续接收新一句。先用流式 STT 和流式 TTS，把转写、确认、播放和延时分别测清。更重视自然语音回合时，也可用原生 WebRTC 直连 OpenAI Realtime，服务端通过 sideband 控制会话与工具调用。直接语音模型适合交互层，正式结果仍从工作机获取。 [LiveKit 打断](https://docs.livekit.io/agents/logic/turns/) · [OpenAI Realtime 服务端控制](https://developers.openai.com/api/docs/guides/voice-server-controls?api=realtime)
3. **异步派发。** 一句确认后的文字沿用工作机命令与幂等键，断线按原键查回执。锁屏试点先验证「复述指令、口头确认、提交、播报受理」，提示受理后继续监听当前语音会话。交付后可按正式文本播报，或先提示完成，等用户说「读结果」。打断播报仅停止这一段音频，停止派发走现有停止操作。审批通过现有页面处理。 [派发 API 与回执](workstation-service.md) · [结果状态与监听](../src/server/main.ts) · [停止与审批](in-session-tool-approval.md)

### 真机验证顺序

1. **先验证媒体。** 用目标系统版本的 iPhone、Pixel 和目标 Android 品牌真机连测试房间，分别手动锁屏和自动熄屏。原型建议连续锁屏 10 分钟，其中至少静默 30 秒再开口。播放中主动打断，验证上行确实收到新话、下行确实停播，并能继续下一轮。扬声器和蓝牙耳机各跑一轮。记录系统版本、设备、实际双向音频和打断时间。
2. **再接一条 Windrose 指令。** 锁屏状态说出测试指令，确认后只生成一次派发。确认只适用于刚复述的草稿，录音里其他内容和重连前的旧确认不得触发派发。验证能听到受理及正式交付，打断播放后任务状态正确。用同一组用例覆盖断网重连、Wi-Fi / 蜂窝切换、来电、蓝牙断开、省电模式、通知权限拒绝和会话结束。服务端收到文字、系统显示通话、手机实际出声是三项独立证据。
3. **检查退出。** 挂断、系统中断后无法恢复或用户结束后台会话时，应能核对音轨终止、麦克风释放和任务状态。会话结束后，核对已订阅的现有交付通知。原型再用实测的停播延迟、重新出声时间和音频断口决定发布门槛。

本节完成平台文档和 Windrose 源码核对。尚未构建手机客户端、拨测媒体线路或在真机验证锁屏行为。
