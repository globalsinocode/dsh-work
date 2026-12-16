import { afterEach, describe, expect, it, vi } from 'vitest'

import { AudioNotRunningError, startPcmCapture } from '@/audio/pcm-capture'

function fakeAudio(options: { workletFails?: boolean; state?: string } = {}) {
  const used: string[] = []
  const node = () => ({ connect: vi.fn((next: unknown) => next), disconnect: vi.fn() })
  const track = { stop: vi.fn() }
  class FakeContext {
    sampleRate = 48_000
    state = options.state ?? 'running'
    destination = {}
    audioWorklet = { addModule: vi.fn(() => (options.workletFails ? Promise.reject(new Error('blocked')) : Promise.resolve())) }
    resume = vi.fn(() => Promise.resolve())
    close = vi.fn(() => Promise.resolve())
    createMediaStreamSource = vi.fn(() => node())
    createGain = vi.fn(() => ({ ...node(), gain: { value: 1 } }))
    createScriptProcessor = vi.fn(() => { used.push('script-processor'); return node() })
  }
  class FakeWorkletNode {
    port = { onmessage: null }
    connect = vi.fn((next: unknown) => next)
    disconnect = vi.fn()
    constructor() { used.push('worklet') }
  }
  vi.stubGlobal('AudioContext', FakeContext)
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(() => Promise.resolve({ getTracks: () => [track] })) } })
  URL.createObjectURL = vi.fn(() => 'blob:worklet')
  URL.revokeObjectURL = vi.fn()
  return { used, track }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('startPcmCapture', () => {
  it('uses the AudioWorklet when it loads', async () => {
    const audio = fakeAudio()
    await startPcmCapture(() => undefined).started
    expect(audio.used).toEqual(['worklet'])
  })

  it('falls back to ScriptProcessorNode when the worklet module cannot load', async () => {
    const audio = fakeAudio({ workletFails: true })
    await startPcmCapture(() => undefined).started
    expect(audio.used).toEqual(['script-processor'])
  })

  it('an audio graph that is not running rejects (no silent empty result) and releases the microphone', async () => {
    const audio = fakeAudio({ state: 'suspended' })
    await expect(startPcmCapture(() => undefined).started).rejects.toBeInstanceOf(AudioNotRunningError)
    expect(audio.track.stop).toHaveBeenCalled()
  })

  it('throws synchronously without an AudioContext', () => {
    vi.stubGlobal('AudioContext', undefined)
    vi.stubGlobal('webkitAudioContext', undefined)
    expect(() => startPcmCapture(() => undefined)).toThrow()
  })
})
