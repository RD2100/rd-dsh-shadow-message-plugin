import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { pathToFileURL } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const patch = await readFile(path.join(root, 'cordis.patch.yml'), 'utf8')
const readme = await readFile(path.join(root, 'README.md'), 'utf8')

assert.equal(pkg.name, 'dsh-plugin-shadow-bridge')
assert.equal(pkg.type, 'module')
assert.equal(pkg.main, 'lib/index.js')
assert.deepEqual(pkg.exports, {
  '.': './lib/index.js',
  './cordis.patch.yml': './cordis.patch.yml',
})
assert.deepEqual(pkg.dsh.bundle.patch, ['./cordis.patch.yml'])
assert.equal(pkg.engines.node, '>=22.19')
assert.equal(pkg.scripts.test, 'node --import ./tests/loader-hook.mjs tests/run.mjs')
assert.equal(pkg.dependencies, undefined, 'the plugin must not add runtime dependencies')

assert.match(patch, /- insert:\s+- id: shadow-message-bridge\s+name: 'dsh-plugin-shadow-bridge'/)
assert.match(patch, /shadowSessionId:\s*''(?:\s|$)/, 'the shipped target must remain unconfigured')
assert.match(patch, /shadowDir:\s*!!js process\.getBuiltinModule\('node:path'\)\.join\(process\.getBuiltinModule\('node:os'\)\.homedir\(\), 'dsh-shadow'\)/)
assert.doesNotMatch(patch, /session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  'the bundle must not guess a shadow Session ID')

for (const text of [
  'shadow_message_to_shadow',
  'approval.request',
  '每次工具 invocation',
  '每次仍审批',
  'durable',
  '没有进行真实宿主验收',
  'pending inbox',
  'busy session',
  '回执仅证明 relay 被目标接受',
  '不等于人类授权',
]) assert.ok(readme.includes(text), `README is missing the contract: ${text}`)

const { apply, name } = await import(pathToFileURL(path.join(root, 'lib', 'index.js')))
const { TOOL_NAME } = await import(pathToFileURL(path.join(root, 'lib', 'dispatch-core.js')))
const testDir = await mkdtemp(path.join(os.tmpdir(), 'shadow-message-plugin-'))
const shadowPath = path.join(testDir, 'shadow')
const projectPath = path.join(testDir, 'project')
const nestedShadowPath = path.join(shadowPath, 'nested')
await mkdir(nestedShadowPath, { recursive: true })
await mkdir(projectPath)
const SHADOW = { shadowSessionId: 'shadow-root', shadowDir: shadowPath }
const CONTENT = 'exact approved payload'
const callerEvents = [
  { type: 'turn/start', data: { turn: 1 } },
  { type: 'step/start', data: { turn: 1, step: 1 } },
].map((item, seq) => ({ ...item, seq }))
let activeTurn = 1
let activeStep = 1
function appendCallerEvent(type, data) {
  callerEvents.push({ type, data, seq: callerEvents.length })
}
function ensureCallerInvocation(callId, content) {
  const active = callerEvents.some(item => item.type === 'tool/call' && item.data.callId === callId
    && item.data.turn === activeTurn && item.data.step === activeStep)
  if (!active) appendCallerEvent('tool/call', {
    turn: activeTurn, step: activeStep, callId, name: 'shadow_message_to_shadow', arguments: JSON.stringify({ content }),
  })
}
function startIndependentInvocation(callId, content) {
  appendCallerEvent('step/end', { turn: activeTurn, step: activeStep })
  activeStep++
  appendCallerEvent('step/start', { turn: activeTurn, step: activeStep })
  appendCallerEvent('tool/call', {
    turn: activeTurn, step: activeStep, callId, name: 'shadow_message_to_shadow', arguments: JSON.stringify({ content }),
  })
}
const CALLER = {
  id: 'caller-root',
  session: {
    header: { id: 'caller-root', cwd: projectPath },
    get seq() { return callerEvents.length },
    snapshotEvents() { return callerEvents },
  },
}

function event(type, data) { return { type, data } }

function callerWithEvents(id, records, cwd = projectPath) {
  const history = records.map((item, seq) => ({ ...item, seq }))
  return {
    caller: {
      id,
      session: {
        header: { id, cwd },
        get seq() { return history.length },
        snapshotEvents() { return history },
      },
    },
    history,
  }
}

function fakeHost(options = {}) {
  const sent = []
  const approvals = []
  const caller = options.caller ?? CALLER
  let definition
  let observations = 0
  let events = structuredClone(options.events ?? [])
  let header = options.header ?? { id: SHADOW.shadowSessionId, cwd: options.headerAlias ? path.join(testDir, 'shadow-alias') : SHADOW.shadowDir }
  const archivedIds = options.archived ? [SHADOW.shadowSessionId] : []
  const target = options.target ?? {
    id: SHADOW.shadowSessionId,
    status: options.status ?? 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    session: { header, seq: events.length + 1 },
    whenIdle() { return options.whenIdle ? options.whenIdle() : Promise.resolve() },
    send(message, queue, immediate) {
      sent.push({ message, queue, immediate })
      if (options.sendThrows) throw new Error('send failed')
      if (!options.missingEvidence) {
        if (options.evidenceType === 'inbox-spliced') {
          events.push(event('agent/inbox/spliced', {
            target: 'next-turn', start: 0, removedCount: 0,
            inserted: [message],
          }))
          if (options.consumeInboxEvidence) events.push(event('agent/inbox/spliced', {
            target: 'next-turn', start: 0, removedCount: 1, inserted: [],
          }))
        } else {
          events.push(event('user/message', {
            id: message.id,
            content: message.content,
            source: message.source,
          }))
        }
        this.session.seq++
      }
    },
  }
  const agents = new Map([[caller.id, caller]])
  if (options.liveTarget !== false) agents.set(SHADOW.shadowSessionId, target)
  const approval = options.approval === 'missing' ? null : {
    request: async request => {
      approvals.push(request)
      if (options.approval === 'throw') throw new Error('approval unavailable')
      if (options.approvalGate) return options.approvalGate(request, approvals.length)
      return options.approval ?? 'allowed-once'
    },
  }
  const ctx = {
    logger: { warn() {} },
    inject(tokens, callback) {
      assert.deepEqual(tokens, ['tools', 'approval', 'sessionController', 'sessionQuery', 'agents', 'workspaceRegistry'])
      callback(ctx)
    },
    get(key) { return key === 'approval' ? approval : undefined },
    tools: {
      register(def) {
        definition = def
        return () => { definition = undefined }
      },
    },
    agents: { get(id) { return agents.get(id) } },
    workspaceRegistry: { get archivedSessionIds() { return archivedIds } },
    sessionController: {
      async resolveAgent(id) {
        assert.equal(id, SHADOW.shadowSessionId)
        if (options.resolveFails) return { error: new Error('resolve failed') }
        agents.set(id, target)
        target.status = options.resolvedStatus ?? 'idle'
        target.inbox = options.resolvedInbox ?? { nextTurn: [], nextStep: [] }
        target.session.header = header
        target.session.seq = events.length + 1
        return { agent: target }
      },
    },
    sessionQuery: {
      async observeSession(id) {
        assert.equal(id, SHADOW.shadowSessionId)
        observations++
        if (options.observeFailsAt?.includes(observations)) throw new Error('observe failed')
        if (options.changeAtObservation === observations) {
          header = { ...header, cwd: 'D:\\changed' }
          target.session.header = header
        }
        if (options.changeCursorAtObservation === observations) {
          events.push(event('session/title', { title: 'race' }))
          target.session.seq++
        }
        if (options.changeStatusAtObservation === observations) target.status = 'busy'
        if (options.archiveAtObservation === observations) archivedIds.push(SHADOW.shadowSessionId)
        if (options.injectInboxAtObservation === observations) {
          events.push(event('agent/inbox/spliced', {
            target: 'next-step', start: 0, removedCount: 0, inserted: [{ id: 'racing-message' }],
          }))
          target.session.seq++
        }
        return {
          header: { ...header },
          events: structuredClone(events),
          cursor: events.length,
          [Symbol.dispose]() {},
        }
      },
    },
  }
  apply(ctx, options.config ?? SHADOW)
  return {
    ctx,
    sent,
    approvals,
    agents,
    target,
    get definition() { return definition },
    get observations() { return observations },
    get events() { return events },
    set events(value) { events = value },
  }
}

function exec(callId = 'call-1', caller = CALLER) {
  const agent = typeof caller === 'string'
    ? { id: caller, session: { header: { id: caller, cwd: projectPath }, seq: 4 } }
    : caller
  return { callId, agent, signal: new AbortController().signal }
}

function relay(host, args = { content: CONTENT }, execution = exec()) {
  assert.ok(host.definition, 'valid config registers the relay tool')
  if (execution.agent === CALLER) ensureCallerInvocation(execution.callId, args.content)
  return host.definition.execute(args, execution)
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const missingConfigCtx = {
  logger: { warn() {} },
  inject() { assert.fail('missing config must not inject or register tools') },
}
apply(missingConfigCtx, { shadowSessionId: '', shadowDir: SHADOW.shadowDir })
const badDirCtx = { logger: { warn() {} }, inject() { assert.fail('relative shadowDir must not register') } }
apply(badDirCtx, { shadowSessionId: 'shadow-root', shadowDir: 'relative' })
const missingPathCtx = { logger: { warn() {} }, inject() { assert.fail('unresolvable shadowDir must not register') } }
apply(missingPathCtx, { shadowSessionId: 'shadow-root', shadowDir: path.join(testDir, 'missing') })
await symlink(shadowPath, path.join(testDir, 'shadow-alias'), process.platform === 'win32' ? 'junction' : 'dir')
const { canonicalizeDirectory } = await import(pathToFileURL(path.join(root, 'lib', 'dispatch-core.js')))
assert.equal(canonicalizeDirectory(path.join(projectPath, '..', 'shadow')), canonicalizeDirectory(shadowPath))
assert.equal(canonicalizeDirectory(path.join(testDir, 'shadow-alias')), canonicalizeDirectory(shadowPath))

const aliasTarget = fakeHost({ headerAlias: true })
assert.equal(JSON.parse(await relay(aliasTarget)).status, 'accepted', 'target directory symlink aliases canonicalize to the configured root')
assert.equal(aliasTarget.sent.length, 1)

const host = fakeHost()
assert.equal(host.definition.name, TOOL_NAME)
assert.deepEqual(host.definition.parameters, {
  type: 'object',
  properties: { content: { type: 'string', description: 'Complete message to relay.' } },
  required: ['content'],
  additionalProperties: false,
}, 'defineTool must compile the DSL to a strict JSON Schema')
assert.deepEqual(host.definition.output.schema, { type: 'string' })
assert.equal(host.definition.parameters.properties.target, undefined)
assert.equal(host.definition.parameters.properties.sessionId, undefined)

const nestedCaller = {
  id: 'nested-caller',
  session: { header: { id: 'nested-caller', cwd: nestedShadowPath } },
}
const nestedCallerHost = fakeHost({ caller: nestedCaller })
await assert.rejects(relay(nestedCallerHost, { content: CONTENT }, exec('nested-call', nestedCaller)), /caller-in-shadow-directory/)
assert.equal(nestedCallerHost.approvals.length, 0, 'nested shadow-directory caller is rejected before prompting')
const aliasCaller = { id: 'alias-caller', session: { header: { id: 'alias-caller', cwd: path.join(testDir, 'shadow-alias') } } }
const aliasCallerHost = fakeHost({ caller: aliasCaller })
await assert.rejects(relay(aliasCallerHost, { content: CONTENT }, exec('alias-call', aliasCaller)), /caller-in-shadow-directory/)
assert.equal(aliasCallerHost.approvals.length, 0, 'a symlink alias of shadowDir is rejected as a caller cwd')

for (const approvalOutcome of ['missing', 'throw', 'rejected', 'cancelled']) {
  const rejectedHost = fakeHost({ approval: approvalOutcome === 'missing' ? 'missing'
    : approvalOutcome === 'throw' ? 'throw' : approvalOutcome === 'cancelled' ? 'cancelled' : 'denied' })
  await assert.rejects(relay(rejectedHost), /approval-/)
  assert.equal(rejectedHost.sent.length, 0, `${approvalOutcome} approval must not send`)
}

const approvedHost = fakeHost()
const approvedResult = JSON.parse(await relay(approvedHost))
assert.equal(approvedResult.status, 'accepted')
assert.equal(approvedHost.sent.length, 1)
assert.deepEqual(approvedHost.sent[0].message.content, [{ type: 'text', text: CONTENT }])
assert.equal(approvedHost.sent[0].queue, 'next-turn')
assert.equal(approvedHost.sent[0].immediate, true)
assert.equal(approvedHost.approvals[0].reason, `Relay to target Session ${SHADOW.shadowSessionId}:\n${CONTENT}`)
assert.equal(approvedHost.approvals[0].agent, CALLER)
assert.equal(approvedHost.approvals[0].toolName, TOOL_NAME)
assert.equal(approvedHost.approvals[0].callId, 'call-1')
assert.deepEqual(approvedHost.approvals[0].displayReason, { en: approvedHost.approvals[0].reason })

const sequentialReplay = fakeHost()
await relay(sequentialReplay)
await relay(sequentialReplay)
assert.equal(sequentialReplay.approvals.length, 2, 'each same-invocation execute requests a fresh approval')
assert.equal(sequentialReplay.sent.length, 1, 'same invocation replay never sends twice')

const concurrentGate = deferred()
const concurrent = fakeHost({ approvalGate: async (_request, count) => {
  if (count === 2) concurrentGate.resolve()
  await concurrentGate.promise
  return 'allowed-once'
} })
const concurrentFirst = relay(concurrent)
const concurrentSecond = relay(concurrent)
await concurrentGate.promise
await Promise.all([concurrentFirst, concurrentSecond])
assert.equal(concurrent.approvals.length, 2, 'concurrent replay requests two approvals')
assert.equal(concurrent.sent.length, 1, 'concurrent replay makes one send attempt')

const conflictGate = deferred()
const conflicting = fakeHost({ approvalGate: async (_request, count) => {
  if (count === 2) conflictGate.resolve()
  await conflictGate.promise
  return 'allowed-once'
} })
const original = relay(conflicting)
const conflict = relay(conflicting, { content: 'different approved payload' })
await conflictGate.promise
await original
await assert.rejects(conflict, /call-id-conflict/)
assert.equal(conflicting.approvals.length, 2, 'conflicting content is shown in its own approval')
assert.equal(conflicting.sent.length, 1, 'content conflict never sends')
assert.equal(conflicting.approvals[1].reason, `Relay to target Session ${SHADOW.shadowSessionId}:\ndifferent approved payload`)

const sameLocalCallId = fakeHost()
await relay(sameLocalCallId)
startIndependentInvocation('call-1', CONTENT)
await relay(sameLocalCallId)
assert.equal(sameLocalCallId.approvals.length, 2)
assert.equal(sameLocalCallId.sent.length, 2, 'a later turn/step may reuse call-1 as a new execution')
assert.notEqual(sameLocalCallId.sent[0].message.id, sameLocalCallId.sent[1].message.id)

const duplicateDirect = callerWithEvents('duplicate-direct-caller', [
  { type: 'turn/start', data: { turn: 7 } },
  { type: 'step/start', data: { turn: 7, step: 3 } },
  { type: 'tool/call', data: { turn: 7, step: 3, callId: 'duplicate-call', name: TOOL_NAME, arguments: JSON.stringify({ content: CONTENT }) } },
  { type: 'tool/call', data: { turn: 7, step: 3, callId: 'duplicate-call', name: TOOL_NAME, arguments: JSON.stringify({ content: CONTENT }) } },
])
const duplicateDirectHost = fakeHost({ caller: duplicateDirect.caller })
await assert.rejects(relay(duplicateDirectHost, { content: CONTENT }, exec('duplicate-call', duplicateDirect.caller)), /caller-invocation-ambiguous/)
assert.equal(duplicateDirectHost.approvals.length, 1, 'ambiguous active events are rejected after fresh approval')
assert.equal(duplicateDirectHost.sent.length, 0, 'duplicate active call identity never sends')

const crossToolCollision = callerWithEvents('cross-tool-caller', [
  { type: 'turn/start', data: { turn: 9 } },
  { type: 'step/start', data: { turn: 9, step: 1 } },
  { type: 'tool/call', data: { turn: 9, step: 1, callId: 'shared-call', name: TOOL_NAME, arguments: JSON.stringify({ content: CONTENT }) } },
  { type: 'tool/call', data: { turn: 9, step: 1, callId: 'shared-call', name: 'other_tool', arguments: '{}' } },
])
const crossToolHost = fakeHost({ caller: crossToolCollision.caller })
await assert.rejects(relay(crossToolHost, { content: CONTENT }, exec('shared-call', crossToolCollision.caller)), /caller-invocation-ambiguous/)
assert.equal(crossToolHost.sent.length, 0, 'a call ID shared with another tool is ambiguous')

const ptcCaller = callerWithEvents('ptc-caller', [
  { type: 'turn/start', data: { turn: 8 } },
  { type: 'step/start', data: { turn: 8, step: 2 } },
  { type: 'tool/call', data: { turn: 8, step: 2, callId: 'root-tool-call', name: 'parent_tool', arguments: '{}' } },
  { type: 'tool/ptc-dispatch-start', data: {
    turn: 8, step: 2, rootCallId: 'root-tool-call', parentCallId: 'root-tool-call',
    subCallId: 'ptc-relay-call', name: TOOL_NAME, arguments: { content: CONTENT },
  } },
])
const ptcHost = fakeHost({ caller: ptcCaller.caller })
assert.equal(JSON.parse(await relay(ptcHost, { content: CONTENT }, exec('ptc-relay-call', ptcCaller.caller))).status, 'accepted',
  'nested PTC invocation binds the relay to its root call and start event')
assert.equal(ptcHost.approvals.length, 1)
assert.equal(ptcHost.sent.length, 1)

const mismatchedParentCaller = callerWithEvents('mismatched-parent-caller', [
  { type: 'turn/start', data: { turn: 15 } },
  { type: 'step/start', data: { turn: 15, step: 1 } },
  { type: 'tool/call', data: { turn: 15, step: 1, callId: 'mismatch-root', name: 'parent_tool', arguments: '{}' } },
  { type: 'tool/ptc-dispatch-start', data: {
    turn: 15, step: 1, rootCallId: 'mismatch-root', parentCallId: 'not-in-root-chain',
    subCallId: 'mismatch-root:ptc:1', name: TOOL_NAME, arguments: { content: CONTENT },
  } },
])
const mismatchedParentHost = fakeHost({ caller: mismatchedParentCaller.caller })
await assert.rejects(relay(mismatchedParentHost, { content: CONTENT },
  exec('mismatch-root:ptc:1', mismatchedParentCaller.caller)), /caller-invocation-ambiguous/)
assert.equal(mismatchedParentHost.sent.length, 0, 'a PTC start whose parent is outside its root chain fails closed')

const settleRoot = 'settle-root'
const settleSubCall = `${settleRoot}:ptc:1`
const validSettleData = {
  turn: 16, step: 1, rootCallId: settleRoot, parentCallId: settleRoot,
  subCallId: settleSubCall, name: TOOL_NAME, arguments: { content: CONTENT },
  isError: false, content: [{ type: 'text', text: 'sent' }],
}
for (const [label, patch] of [
  ['root', { rootCallId: 'wrong-root' }],
  ['parent', { parentCallId: 'wrong-parent' }],
  ['name', { name: 'other_tool' }],
  ['arguments', { arguments: { content: 'different payload' } }],
]) {
  const mismatchedSettleCaller = callerWithEvents(`mismatched-settle-${label}-caller`, [
    { type: 'turn/start', data: { turn: 16 } },
    { type: 'step/start', data: { turn: 16, step: 1 } },
    { type: 'tool/call', data: { turn: 16, step: 1, callId: settleRoot, name: 'parent_tool', arguments: '{}' } },
    { type: 'tool/ptc-dispatch-start', data: {
      turn: 16, step: 1, rootCallId: settleRoot, parentCallId: settleRoot,
      subCallId: settleSubCall, name: TOOL_NAME, arguments: { content: CONTENT },
    } },
    { type: 'tool/ptc-dispatch', data: { ...validSettleData, ...patch } },
  ])
  const mismatchedSettleHost = fakeHost({ caller: mismatchedSettleCaller.caller })
  await assert.rejects(relay(mismatchedSettleHost, { content: CONTENT },
    exec(settleSubCall, mismatchedSettleCaller.caller)), /caller-history-invalid/)
  assert.equal(mismatchedSettleHost.sent.length, 0, `a PTC settle with a different ${label} invalidates history`)
}

const duplicateSettleCaller = callerWithEvents('duplicate-settle-caller', [
  { type: 'turn/start', data: { turn: 16 } },
  { type: 'step/start', data: { turn: 16, step: 1 } },
  { type: 'tool/call', data: { turn: 16, step: 1, callId: settleRoot, name: 'parent_tool', arguments: '{}' } },
  { type: 'tool/ptc-dispatch-start', data: {
    turn: 16, step: 1, rootCallId: settleRoot, parentCallId: settleRoot,
    subCallId: settleSubCall, name: TOOL_NAME, arguments: { content: CONTENT },
  } },
  { type: 'tool/ptc-dispatch', data: { ...validSettleData } },
  { type: 'tool/ptc-dispatch', data: { ...validSettleData } },
])
const duplicateSettleHost = fakeHost({ caller: duplicateSettleCaller.caller })
await assert.rejects(relay(duplicateSettleHost, { content: CONTENT },
  exec(settleSubCall, duplicateSettleCaller.caller)), /caller-invocation-ambiguous/)
assert.equal(duplicateSettleHost.sent.length, 0, 'duplicate PTC settlements fail closed')

const nestedPtcId = 'deep-root:ptc:1'
const nestedRelayId = 'deep-root:ptc:1:ptc:1'
const deepNestedPtcCaller = callerWithEvents('deep-nested-ptc-caller', [
  { type: 'turn/start', data: { turn: 17 } },
  { type: 'step/start', data: { turn: 17, step: 1 } },
  { type: 'tool/call', data: { turn: 17, step: 1, callId: 'deep-root', name: 'parent_tool', arguments: '{}' } },
  { type: 'tool/ptc-dispatch-start', data: {
    turn: 17, step: 1, rootCallId: 'deep-root', parentCallId: 'deep-root',
    subCallId: nestedPtcId, name: 'nested_parent_tool', arguments: {},
  } },
  { type: 'tool/ptc-dispatch-start', data: {
    turn: 17, step: 1, rootCallId: 'deep-root', parentCallId: nestedPtcId,
    subCallId: nestedRelayId, name: TOOL_NAME, arguments: { content: CONTENT },
  } },
])
const deepNestedPtcHost = fakeHost({ caller: deepNestedPtcCaller.caller })
assert.equal(JSON.parse(await relay(deepNestedPtcHost, { content: CONTENT },
  exec(nestedRelayId, deepNestedPtcCaller.caller))).status, 'accepted',
  'a PTC invocation nested two levels below its root is accepted')
assert.equal(deepNestedPtcHost.sent.length, 1)

function ptcLifecycleCaller(id, finalSettle) {
  const root = 'reused-root-call'
  const subCall = `${root}:ptc:1`
  const records = [
    { type: 'turn/start', data: { turn: 12 } },
    { type: 'step/start', data: { turn: 12, step: 1 } },
    { type: 'tool/call', data: { turn: 12, step: 1, callId: root, name: 'parent_tool', arguments: '{}' } },
    { type: 'tool/ptc-dispatch-start', data: {
      turn: 12, step: 1, rootCallId: root, parentCallId: root, subCallId: subCall,
      name: TOOL_NAME, arguments: { content: 'old payload' },
    } },
    ...(finalSettle ? [{ type: 'tool/ptc-dispatch', data: {
      turn: 12, step: 1, rootCallId: root, parentCallId: root, subCallId: subCall,
      name: TOOL_NAME, arguments: { content: 'old payload' }, isError: finalSettle === 'unknown',
      content: [{ type: 'text', text: finalSettle === 'unknown' ? 'unknown' : 'sent' }],
      ...(finalSettle === 'unknown' ? { error: { code: 'TOOL_OUTCOME_UNKNOWN' } } : {}),
    } }] : []),
    { type: 'tool/result', data: {
      turn: 12, step: 1, callId: root, error: { code: 'TOOL_OUTCOME_UNKNOWN' },
    } },
    { type: 'step/end', data: { turn: 12, step: 1 } },
    { type: 'step/start', data: { turn: 12, step: 2 } },
    { type: 'tool/call', data: { turn: 12, step: 2, callId: root, name: 'parent_tool', arguments: '{}' } },
    { type: 'tool/ptc-dispatch-start', data: {
      turn: 12, step: 2, rootCallId: root, parentCallId: root, subCallId: subCall,
      name: TOOL_NAME, arguments: { content: CONTENT },
    } },
  ]
  return { ...callerWithEvents(id, records), root, subCall }
}

for (const staleSettle of [undefined, 'normal', 'unknown']) {
  const reusedPtcCaller = ptcLifecycleCaller(`reused-ptc-${staleSettle ?? 'open'}`, staleSettle)
  const reusedPtcHost = fakeHost({ caller: reusedPtcCaller.caller })
  assert.equal(JSON.parse(await relay(reusedPtcHost, { content: CONTENT }, exec(reusedPtcCaller.subCall, reusedPtcCaller.caller))).status, 'accepted',
    `a current PTC start binds only to the new step after a prior ${staleSettle ?? 'unsettled'} subcall`)
  assert.equal(reusedPtcHost.sent.length, 1, 'stale prior-step PTC IDs cannot create ambiguity or duplicate sends')
}

for (const settleKind of ['normal', 'unknown']) {
  const root = `settled-${settleKind}-root`
  const subCall = `${root}:ptc:1`
  const settledPtcCaller = callerWithEvents(`settled-ptc-${settleKind}`, [
    { type: 'turn/start', data: { turn: 14 } },
    { type: 'step/start', data: { turn: 14, step: 1 } },
    { type: 'tool/call', data: { turn: 14, step: 1, callId: root, name: 'parent_tool', arguments: '{}' } },
    { type: 'tool/ptc-dispatch-start', data: {
      turn: 14, step: 1, rootCallId: root, parentCallId: root, subCallId: subCall,
      name: TOOL_NAME, arguments: { content: CONTENT },
    } },
    { type: 'tool/ptc-dispatch', data: {
      turn: 14, step: 1, rootCallId: root, parentCallId: root, subCallId: subCall,
      name: TOOL_NAME, arguments: { content: CONTENT }, isError: settleKind === 'unknown',
      content: [{ type: 'text', text: settleKind === 'unknown' ? 'unknown' : 'sent' }],
      ...(settleKind === 'unknown' ? { error: { code: 'TOOL_OUTCOME_UNKNOWN' } } : {}),
    } },
  ])
  const settledPtcHost = fakeHost({ caller: settledPtcCaller.caller })
  await assert.rejects(relay(settledPtcHost, { content: CONTENT }, exec(subCall, settledPtcCaller.caller)),
    /caller-invocation-ambiguous/)
  assert.equal(settledPtcHost.sent.length, 0, `${settleKind} settled PTC invocation is not replayable`)
}

const duplicatePtcCaller = callerWithEvents('duplicate-ptc-caller', [
  { type: 'turn/start', data: { turn: 13 } },
  { type: 'step/start', data: { turn: 13, step: 1 } },
  { type: 'tool/call', data: { turn: 13, step: 1, callId: 'duplicate-ptc-root', name: 'parent_tool', arguments: '{}' } },
  ...[1, 2].map(() => ({ type: 'tool/ptc-dispatch-start', data: {
    turn: 13, step: 1, rootCallId: 'duplicate-ptc-root', parentCallId: 'duplicate-ptc-root',
    subCallId: 'duplicate-ptc-root:ptc:1', name: TOOL_NAME, arguments: { content: CONTENT },
  } })),
])
const duplicatePtcHost = fakeHost({ caller: duplicatePtcCaller.caller })
await assert.rejects(relay(duplicatePtcHost, { content: CONTENT }, exec('duplicate-ptc-root:ptc:1', duplicatePtcCaller.caller)),
  /caller-invocation-ambiguous/)
assert.equal(duplicatePtcHost.sent.length, 0, 'duplicate starts under an active root fail closed')

for (const options of [
  { status: 'busy' },
  { liveTarget: false, resolvedStatus: 'busy' },
  { liveTarget: false, resolvedInbox: { nextTurn: [{ id: 'resolved-queued' }], nextStep: [] } },
  { events: [event('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'queued' }] })] },
  { archived: true },
  { events: [event('approval/asked', { id: 'approval-1' })] },
  { events: [event('tool/call', { name: 'ask_user_question', callId: 'question-1' })] },
  { events: [
    event('tool/ptc-dispatch-start', { rootCallId: 'root-1', parentCallId: 'root-1', subCallId: 'question-2', name: 'ask_user_question', arguments: { questions: [{ id: 'q', question: 'Continue?' }] } }),
  ] },
  { events: [event('tool/ptc-dispatch', { name: 'ask_user_question', subCallId: 'question-2', isError: false, content: [{ type: 'text', text: '{"pending":true}' }] })] },
  { events: [event('tool/ptc-dispatch', { name: 'ask_user_question', subCallId: 'question-2', isError: true, content: [{ type: 'text', text: 'unknown' }], error: { code: 'TOOL_OUTCOME_UNKNOWN' } })] },
  { events: [
    event('tool/ptc-dispatch-start', { rootCallId: 'root-settle', subCallId: 'question-settle', name: 'ask_user_question' }),
    event('tool/ptc-dispatch', { rootCallId: 'root-settle', subCallId: 'question-settle', name: 'ask_user_question', isError: false, content: [{ type: 'text', text: 'answered' }] }),
  ], assertAllowed: true },
  { events: [
    event('tool/ptc-dispatch-start', { rootCallId: 'root-unknown', subCallId: 'question-unknown', name: 'ask_user_question' }),
    event('tool/ptc-dispatch', { rootCallId: 'root-unknown', subCallId: 'question-unknown', name: 'ask_user_question', isError: true, content: [{ type: 'text', text: 'unknown' }], error: { code: 'TOOL_OUTCOME_UNKNOWN' } }),
  ] },
  { events: [
    event('tool/call', { name: 'ask_user_question', callId: 'question-3' }),
    event('tool/result', { message: { toolCallId: 'question-3', content: [{ type: 'text', text: 'unknown' }] }, error: { code: 'TOOL_OUTCOME_UNKNOWN' } }),
  ] },
]) {
  const rejectedHost = fakeHost(options)
  if (options.assertAllowed) {
    assert.equal(JSON.parse(await relay(rejectedHost)).status, 'accepted', 'settled question allows target admission')
    assert.equal(rejectedHost.sent.length, 1)
  } else {
    await assert.rejects(relay(rejectedHost), /target-/)
    assert.equal(rejectedHost.sent.length, 0)
  }
}

for (const [options, expectedCode] of [
  [{ header: { id: 'other', cwd: SHADOW.shadowDir } }, /target-header/],
  [{ header: { id: SHADOW.shadowSessionId, cwd: SHADOW.shadowDir, parentSession: 'parent' } }, /target-header/],
  [{ liveTarget: false, observeFailsAt: [2] }, /observation/],
  [{ liveTarget: false, resolveFails: true }, /resolution/],
  [{ changeCursorAtObservation: 2 }, /target-changed/],
  [{ changeStatusAtObservation: 2 }, /target-not-idle/],
  [{ header: { id: SHADOW.shadowSessionId, cwd: 'D:\\wrong-shadow' } }, /target-header/],
  [{ changeAtObservation: 2 }, /target-header/],
  [{ events: [{ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 2, inserted: [] } }] }, /target-inbox-history-invalid/],
]) {
  const rejectedHost = fakeHost(options)
  await assert.rejects(relay(rejectedHost), expectedCode)
  assert.equal(rejectedHost.sent.length, 0)
}

for (const [options, code] of [
  [{ archiveAtObservation: 2 }, /target-header/],
  [{ injectInboxAtObservation: 2 }, /target-inbox-pending/],
]) {
  const racedHost = fakeHost(options)
  await assert.rejects(relay(racedHost), code)
  assert.equal(racedHost.sent.length, 0, 'archive and inbox races fail closed')
}

const cancelledMaintenance = deferred()
const maintenanceEntered = deferred()
const maintenanceController = new AbortController()
const maintenanceHost = fakeHost({ whenIdle: () => {
  maintenanceEntered.resolve()
  return cancelledMaintenance.promise
} })
const waitingForMaintenance = relay(maintenanceHost, { content: CONTENT }, {
  ...exec('maintenance-cancelled'), signal: maintenanceController.signal,
})
await maintenanceEntered.promise
maintenanceController.abort(new Error('cancelled by caller'))
await assert.rejects(waitingForMaintenance, /cancelled by caller/)
assert.equal(maintenanceHost.sent.length, 0, 'cancellation while waiting for maintenance never sends')
cancelledMaintenance.resolve()

const cold = fakeHost({ liveTarget: false })
assert.equal(JSON.parse(await relay(cold)).status, 'accepted')
assert.equal(cold.sent.length, 1)
assert.equal(cold.observations, 3, 'cold target is observed before resolution, after resolution, and after send')

for (const [evidenceType, options] of [
  ['inbox-spliced', { evidenceType: 'inbox-spliced', consumeInboxEvidence: true }],
  ['user-message', { evidenceType: 'user-message' }],
]) {
  const durable = fakeHost(options)
  const first = JSON.parse(await relay(durable, { content: CONTENT }, exec(`durable-${evidenceType}`)))
  assert.equal(first.status, 'accepted')
  const recorded = structuredClone(durable.events)
  const restarted = fakeHost({ events: recorded })
  const replay = JSON.parse(await relay(restarted, { content: CONTENT }, exec(`durable-${evidenceType}`)))
  assert.equal(replay.status, 'accepted', `${evidenceType} evidence survives plugin instance replacement`)
  assert.equal(restarted.sent.length, 0, `${evidenceType} evidence prevents duplicate send`)
  assert.equal(restarted.approvals.length, 1, 'restart replay still requests a fresh approval')
}

for (const options of [{ missingEvidence: true }, { observeFailsAt: [3] }, { sendThrows: true }]) {
  const uncertain = fakeHost(options)
  const first = JSON.parse(await relay(uncertain, { content: CONTENT }, exec('uncertain-call')))
  assert.equal(first.status, 'unknown')
  const retry = JSON.parse(await relay(uncertain, { content: CONTENT }, exec('uncertain-call')))
  assert.equal(retry.status, 'unknown')
  assert.equal(uncertain.sent.length, 1, 'same call ID and content must never cause a second send')
  await assert.rejects(relay(uncertain, { content: 'conflicting content' }, exec('uncertain-call')), /call-id-conflict/)
  assert.equal(uncertain.sent.length, 1, 'conflicting content must not be confused with the original call')
}

const exactLimit = fakeHost()
assert.equal(JSON.parse(await relay(exactLimit, { content: 'x'.repeat(16000) }, exec('limit-call'))).status, 'accepted')
const overLimit = fakeHost()
await assert.rejects(relay(overLimit, { content: 'x'.repeat(16001) }, exec('over-limit')), /invalid-content/)
assert.equal(overLimit.sent.length, 0)

console.log('fake-host: registration, fresh approvals, invocation identity, durable replay, path safety, state gates, and size limits passed')
await rm(testDir, { recursive: true, force: true })
