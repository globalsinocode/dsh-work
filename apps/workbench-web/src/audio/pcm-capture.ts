/**
 * 麦克风采集（语音输入方案 5.2）：按硬件采样率取单声道浮点样本，在主线程线性重采样为
 * 16kHz / 16-bit 小端 PCM，每 100ms 输出一帧 3200 字节。
 *
 * - AudioContext 与 getUserMedia 必须在按下手势的同步阶段调用（iOS 钉钉在计时器或 await 之后创建会停在暂停状态），
 *   所以 `startPcmCapture` 同步创建、`resume()` 并发起 getUserMedia，只把等待放进返回的 `started`。
 * - 用硬件默认采样率：以 16kHz 创建 AudioContext 再接麦克风，部分浏览器（Firefox）会报错。
 * - AudioWorklet 从内联 Blob 加载（构建后仍是可执行的 JS）；不支持时退回 ScriptProcessorNode。
 * - 经增益为 0 的 GainNode 接到 destination，保持音频图运行、不外放。
 */

export const PCM_SAMPLE_RATE = 16_000
export const PCM_FRAME_BYTES = 3_200

export interface PcmCapture {
  /** 麦克风与音频图就绪；权限被拒或没有设备时 reject（DOMException 的 name 区分）。 */
  started: Promise<void>
  stop(): void
}

/** 浮点样本 → 16kHz Int16 帧；跨批次保留插值位置与不足一帧的余量。 */
export class PcmFramer {
  private readonly step: number
  private position = 0
  private previous = 0
  private readonly frame = new Int16Array(PCM_FRAME_BYTES / 2)
  private filled = 0
  private readonly emit: (frame: Uint8Array) => void

  constructor(inputRate: number, emit: (frame: Uint8Array) => void) {
    this.step = inputRate / PCM_SAMPLE_RATE
    this.emit = emit
  }

  push(samples: Float32Array) {
    // position 是相对本批第一个样本的读位置；-1 表示上一批的最后一个样本。
    while (this.position < samples.length - 1) {
      const index = Math.floor(this.position)
      const fraction = this.position - index
      const left = index < 0 ? this.previous : samples[index]!
      const right = samples[index + 1]!
      this.write(left + (right - left) * fraction)
      this.position += this.step
    }
    if (samples.length) {
      this.previous = samples[samples.length - 1]!
      this.position -= samples.length
    }
  }

  private write(sample: number) {
    const clamped = Math.max(-1, Math.min(1, sample))
    this.frame[this.filled++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff
    if (this.filled === this.frame.length) {
      this.emit(new Uint8Array(this.frame.buffer.slice(0)))
      this.filled = 0
    }
  }
}

const WORKLET_SOURCE = `
class DshPcmCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buffer = new Float32Array(2048); this.size = 0 }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (channel) {
      for (let i = 0; i < channel.length; i++) {
        this.buffer[this.size++] = channel[i]
        if (this.size === this.buffer.length) { this.port.postMessage(this.buffer.slice(0)); this.size = 0 }
      }
    }
    return true
  }
}
registerProcessor('dsh-pcm-capture', DshPcmCapture)
`

type AudioContextConstructor = typeof AudioContext

function audioContextConstructor(): AudioContextConstructor | undefined {
  if (typeof window === 'undefined') return undefined
  return window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioContextConstructor }).webkitAudioContext
}

export function audioCaptureSupported(): boolean {
  return Boolean(audioContextConstructor())
}

/** 音频图没有运行（iOS 上手势外恢复失败等）：照常报错，不静默交出空结果。 */
export class AudioNotRunningError extends Error {
  constructor() {
    super('音频没有开始运行')
    this.name = 'AudioNotRunningError'
  }
}

/**
 * 同步部分抛出的错误（没有 AudioContext、创建失败）直接从这里抛出，由调用方复位；
 * 之后的失败（授权、设备、音频图）由 `started` reject。
 */
export function startPcmCapture(onFrame: (frame: Uint8Array) => void): PcmCapture {
  const Context = audioContextConstructor()
  if (!Context) throw new Error('浏览器不支持 AudioContext')
  const context = new Context()
  const resumed = context.resume().catch(() => undefined)
  let media: Promise<MediaStream>
  try {
    media = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
  } catch (error) {
    void context.close().catch(() => undefined)
    throw error
  }
  let stopped = false
  let stream: MediaStream | undefined
  const nodes: AudioNode[] = []

  const stop = () => {
    if (stopped) return
    stopped = true
    for (const node of nodes) node.disconnect()
    stream?.getTracks().forEach(track => track.stop())
    void context.close().catch(() => undefined)
  }

  const connectWorklet = async (source: MediaStreamAudioSourceNode, mute: GainNode, framer: PcmFramer) => {
    if (!context.audioWorklet || typeof AudioWorkletNode === 'undefined') return false
    const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'text/javascript' }))
    try {
      await context.audioWorklet.addModule(url)
      if (stopped) return true
      const worklet = new AudioWorkletNode(context, 'dsh-pcm-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 })
      worklet.port.onmessage = event => { if (!stopped) framer.push(event.data as Float32Array) }
      source.connect(worklet).connect(mute)
      nodes.push(worklet)
      return true
    } catch {
      // 加载不了 worklet（策略或内核限制）：退回 ScriptProcessorNode。
      return false
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  const started = (async () => {
    try {
      stream = await media
    } catch (error) {
      stop()
      throw error
    }
    if (stopped) {
      stream.getTracks().forEach(track => track.stop())
      return
    }
    try {
      const framer = new PcmFramer(context.sampleRate, onFrame)
      const source = context.createMediaStreamSource(stream)
      const mute = context.createGain()
      mute.gain.value = 0
      mute.connect(context.destination)
      nodes.push(source, mute)
      if (!await connectWorklet(source, mute, framer) && !stopped) {
        const processor = context.createScriptProcessor(4096, 1, 1)
        processor.onaudioprocess = event => { if (!stopped) framer.push(event.inputBuffer.getChannelData(0)) }
        source.connect(processor).connect(mute)
        nodes.push(processor)
      }
      await resumed
      if (!stopped && context.state !== 'running') throw new AudioNotRunningError()
    } catch (error) {
      stop()
      throw error
    }
  })()

  return { started, stop }
}
