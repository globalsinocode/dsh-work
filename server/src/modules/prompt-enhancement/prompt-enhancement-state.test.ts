import assert from 'node:assert/strict'
import test from 'node:test'

import {
  PROMPT_ENHANCEMENT_TERMINAL,
  assertPromptEnhancementTransition,
  canTransitionPromptEnhancement,
  isPromptEnhancementTerminal,
} from './prompt-enhancement-state.ts'

test('提示词增强状态：pending 可进入 running 或终态，running 只能进入终态', () => {
  assert.equal(canTransitionPromptEnhancement('pending', 'running'), true)
  for (const terminal of PROMPT_ENHANCEMENT_TERMINAL) {
    assert.equal(canTransitionPromptEnhancement('pending', terminal), true)
    assert.equal(canTransitionPromptEnhancement('running', terminal), true)
    assert.equal(canTransitionPromptEnhancement(terminal, 'running'), false)
    assert.equal(canTransitionPromptEnhancement(terminal, terminal), false)
    assert.equal(canTransitionPromptEnhancement(terminal, 'pending'), false)
  }
  assert.equal(canTransitionPromptEnhancement('pending', 'pending'), false)
  assert.equal(canTransitionPromptEnhancement('running', 'pending'), false)
  assert.equal(isPromptEnhancementTerminal('succeeded'), true)
  assert.equal(isPromptEnhancementTerminal('running'), false)
  assert.throws(() => assertPromptEnhancementTransition('succeeded', 'failed'))
})
