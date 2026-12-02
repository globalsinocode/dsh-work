import assert from 'node:assert/strict'
import test from 'node:test'
import { LateBindings } from './late-bindings.ts'

test('late bindings resolve provided ports and report missing ones by label', () => {
  const ports = new LateBindings<{ mcp: { name: string }; memory: number }>({ mcp: 'MCP Connector 服务', memory: '经验迭代服务' })
  assert.throws(() => ports.require('mcp'), /MCP Connector 服务尚未就绪/)
  assert.equal(ports.optional('mcp'), undefined)
  assert.throws(() => ports.assertComplete(), /启动装配未完成：MCP Connector 服务、经验迭代服务/)

  const mcp = ports.provide('mcp', { name: 'connector' })
  assert.equal(ports.require('mcp'), mcp)
  assert.deepEqual(ports.missing(), ['经验迭代服务'])
  assert.throws(() => ports.provide('mcp', { name: 'again' }), /MCP Connector 服务重复装配/)

  ports.provide('memory', 0)
  assert.equal(ports.require('memory'), 0, 'falsy values count as provided')
  ports.assertComplete()
})
