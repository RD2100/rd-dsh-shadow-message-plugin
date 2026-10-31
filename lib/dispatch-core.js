import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { isAbsolute, relative, resolve, sep } from 'node:path'

const TOOL_NAME = 'shadow_message_to_shadow'
const MAX_CONTENT_LENGTH = 16000
const SAFE_ID = /^[A-Za-z0-9._:-]{1,180}$/
const MAX_ATTEMPT_RECORDS = 16384
const MAX_ACCEPTED_RECORDS = 1024
const CANONICAL_CONFIG = Symbol('canonical shadow relay config')

export class RelayRejected extends Error {
  constructor(code) {
    super(code)
    this.name = 'RelayRejected'
    this.code = code
  }
}

function reject(code) {
  throw new RelayRejected(code)
}

function validConfig(config) {
  return config !== null && typeof config === 'object'
    && typeof config.shadowSessionId === 'string' && config.shadowSessionId.length > 0
    && SAFE_ID.test(config.shadowSessionId)
    && typeof config.shadowDir === 'string' && config.shadowDir.length > 0 && isAbsolute(config.shadowDir)
}

export function canonicalizeDirectory(directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw new TypeError('invalid absolute directory')
  const canonical = realpathSync.native(resolve(directory))
  if (!statSync(canonical).isDirectory()) throw new TypeError('path is not a directory')
  return canonical
}

export function canonicalizeConfig(config) {
  if (!validConfig(config)) throw new TypeError('invalid shadow relay configuration')
  const canonical = { shadowSessionId: config.shadowSessionId, shadowDir: canonicalizeDirectory(config.shadowDir) }
  Object.defineProperty(canonical, CANONICAL_CONFIG, { value: true })
  return Object.freeze(canonical)
}

function canonicalIdentity(directory) {
  const value = resolve(directory)
  return process.platform === 'win32' ? value.replaceAll('/', '\\\\').toLowerCase() : value
}

function relativeCanonical(root, directory) {
  const pathRoot = process.platform === 'win32' ? root.toLowerCase() : root
  const pathDirectory = process.platform === 'win32' ? directory.toLowerCase() : directory
  return relative(pathRoot, pathDirectory)
}

function isSameOrInside(directory, root) {
  const relativePath = relativeCanonical(root, directory)
  return relativePath === '' || (!isAbsolute(relativePath)
    && relativePath !== '..' && relativePath !== `..${sep}` && !relativePath.startsWith(`..${sep}`))
}

function eventData(event) {
  if (!event || typeof event !== 'object' || typeof event.type !== 'string'
    || !event.data || typeof event.data !== 'object') reject('target-history-invalid')
  return event.data
}

function pendingApproval(events) {
  const pending = new Set()
  for (const event of events) {
    const data = eventData(event)
    if (event.type === 'approval/asked' || event.type === 'approval/decided') {
      if (typeof data.id !== 'string' || data.id.length === 0) reject('target-history-invalid')
      if (event.type === 'approval/asked') pending.add(data.id)
      else pending.delete(data.id)
    }
  }
  return pending.size !== 0
}

function toolCallId(data) {
  return data.callId ?? data.toolCallId ?? data.subCallId ?? data.message?.toolCallId ?? data.message?.source?.callId
}

function isQuestionTool(data) {
  return data.name === 'ask_user_question' || data.toolName === 'ask_user_question'
    || data.tool?.name === 'ask_user_question'
}

function isOutcomeUnknown(data) {
  return data.error?.code === 'TOOL_OUTCOME_UNKNOWN'
}

function pendingQuestion(events) {
  const active = new Map()
  const directKey = id => JSON.stringify(['direct', id])
  const ptcKey = (rootCallId, id) => JSON.stringify(['ptc', rootCallId ?? null, id])
  const matchingPtc = id => [...active].filter(([, item]) => item.kind === 'ptc' && item.id === id)
  const start = (key, item) => {
    if ([...active.values()].some(existing => existing.id === item.id)) reject('target-history-invalid')
    active.set(key, item)
  }

  for (const event of events) {
    const data = eventData(event)
    if (event.type === 'tool/call') {
      const id = toolCallId(data)
      if (typeof id !== 'string' || id.length === 0) {
        if (isQuestionTool(data)) reject('target-history-invalid')
        continue
      }
      start(directKey(id), { kind: 'direct', id, question: isQuestionTool(data) })
    } else if (event.type === 'tool/ptc-dispatch-start') {
      const id = toolCallId(data)
      if (typeof id !== 'string' || id.length === 0) {
        if (isQuestionTool(data)) reject('target-history-invalid')
        continue
      }
      const rootCallId = data.rootCallId ?? data.parentCallId
      if (rootCallId !== undefined && (typeof rootCallId !== 'string' || rootCallId.length === 0)) {
        reject('target-history-invalid')
      }
      start(ptcKey(rootCallId, id), { kind: 'ptc', id, rootCallId, question: isQuestionTool(data) })
    } else if (event.type === 'tool/ptc-dispatch') {
      const id = toolCallId(data)
      if (typeof id !== 'string' || id.length === 0) {
        if (isQuestionTool(data)) reject('target-history-invalid')
        continue
      }
      const rootCallId = data.rootCallId ?? data.parentCallId
      if (rootCallId !== undefined && (typeof rootCallId !== 'string' || rootCallId.length === 0)) {
        reject('target-history-invalid')
      }
      const matches = matchingPtc(id).filter(([, item]) => rootCallId === undefined
        || item.rootCallId === rootCallId)
      if (matches.length > 1) reject('target-history-invalid')
      if (matches.length === 0) {
        if (isQuestionTool(data) && (isPendingResult(data.content) || isOutcomeUnknown(data))) {
          start(ptcKey(rootCallId, id), { kind: 'ptc', id, rootCallId, question: true })
        }
      } else if ((isPendingResult(data.content) || isOutcomeUnknown(data)) && matches[0][1].question) {
        continue
      } else {
        active.delete(matches[0][0])
      }
    } else if (event.type === 'tool/result') {
      const id = toolCallId(data)
      const key = directKey(id)
      if (active.has(key)) {
        const content = data.message?.content ?? data.content
        if ((isPendingResult(content) || isOutcomeUnknown(data)) && active.get(key).question) continue
        active.delete(key)
      }
    } else if (event.type === 'user/message' && data.source?.kind === 'user-question-reply') {
      const id = data.source.callId
      const matches = [...active].filter(([, item]) => item.id === id && item.question).map(([key]) => key)
      if (matches.length > 1) reject('target-history-invalid')
      if (matches.length === 1) active.delete(matches[0])
    }
  }
  return [...active.values()].some(item => item.question)
}

function isPendingResult(content) {
  if (!Array.isArray(content)) return false
  const text = content.find(block => block?.type === 'text')?.text
  if (typeof text !== 'string') return false
  try {
    return JSON.parse(text)?.pending === true
  } catch {
    return false
  }
}

function inboxFromEvents(events) {
  const inbox = { 'next-turn': [], 'next-step': [] }
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced') continue
    const { target, start, removedCount = 0, inserted } = event.data
    const list = inbox[target]
    if (!list || !Number.isSafeInteger(start) || start < 0 || start > list.length
      || !Number.isSafeInteger(removedCount) || removedCount < 0 || start + removedCount > list.length
      || !Array.isArray(inserted)) reject('target-inbox-history-invalid')
    list.splice(start, removedCount, ...inserted)
    const ids = new Set()
    for (const message of [...inbox['next-turn'], ...inbox['next-step']]) {
      if (typeof message?.id !== 'string' || ids.has(message.id)) reject('target-inbox-history-invalid')
      ids.add(message.id)
    }
  }
  return inbox
}

function assertNoPendingEvents(events) {
  if (!Array.isArray(events)) reject('target-history-unavailable')
  if (pendingApproval(events)) reject('target-waiting-approval')
  if (pendingQuestion(events)) reject('target-waiting-user')
  const inbox = inboxFromEvents(events)
  if (inbox['next-turn'].length || inbox['next-step'].length) reject('target-inbox-pending')
}

function headerEligible(header, targetId, shadowDirIdentity, archivedIds) {
  if (header?.id !== targetId || header.parentSession !== undefined || archivedIds.includes(targetId)) return false
  try {
    return canonicalIdentity(canonicalizeDirectory(header.cwd)) === shadowDirIdentity
  } catch {
    return false
  }
}

function liveCaller(ctx, agent, shadowDirIdentity, targetId) {
  if (!agent || !agent.id || ctx.agents.get(agent.id) !== agent) reject('caller-not-live')
  const header = agent.session?.header
  if (!header || header.id !== agent.id || header.parentSession !== undefined) reject('caller-not-root')
  if (agent.id === targetId) reject('caller-is-target')
  let callerDirectory
  try {
    callerDirectory = canonicalIdentity(canonicalizeDirectory(header.cwd))
  } catch {
    reject('caller-directory-unavailable')
  }
  if (isSameOrInside(callerDirectory, shadowDirIdentity)) reject('caller-in-shadow-directory')
  return header
}

function digestFields(fields) {
  const hash = createHash('sha256')
  for (const field of fields) {
    hash.update(String(Buffer.byteLength(String(field), 'utf8')), 'utf8')
      .update(':', 'utf8')
      .update(String(field), 'utf8')
      .update(';', 'utf8')
  }
  return hash.digest('hex')
}

function messageIdentity(callerId, callId, targetId, invocation, content) {
  const callKey = digestFields([callerId, String(callId), targetId, invocation])
  const contentKey = digestFields([content])
  return { prefix: `shadow-relay-${callKey}-`, id: `shadow-relay-${callKey}-${contentKey}` }
}

function openInvocation(agent, callId) {
  const events = agent.session?.snapshotEvents?.()
  if (!Array.isArray(events)) reject('caller-history-unavailable')
  let turn
  let step
  let stepStartSeq
  let previousSeq = -1
  for (const event of events) {
    if (!event || !Number.isSafeInteger(event.seq) || event.seq <= previousSeq
      || !event.data || typeof event.data !== 'object') reject('caller-history-invalid')
    previousSeq = event.seq
    if (event.type === 'turn/start') { turn = event.data.turn; step = undefined; stepStartSeq = undefined }
    else if (event.type === 'turn/end') { turn = undefined; step = undefined; stepStartSeq = undefined }
    else if (event.type === 'step/start') { step = event.data.step; stepStartSeq = event.seq }
    else if (event.type === 'step/end') { step = undefined; stepStartSeq = undefined }
  }
  if (turn === undefined || step === undefined || stepStartSeq === undefined) reject('caller-invocation-not-active')

  const candidates = []
  const sameIdCalls = events.filter(event => event.type === 'tool/call' && event.data.callId === callId
    && event.data.turn === turn && event.data.step === step && event.seq > stepStartSeq)
  if (sameIdCalls.length > 1 || sameIdCalls.some(event => event.data.name !== TOOL_NAME)) {
    reject('caller-invocation-ambiguous')
  }
  const direct = sameIdCalls[0]
  if (direct) {
    const results = events.filter(result => result.type === 'tool/result' && toolCallId(result.data) === callId
      && result.data.turn === turn && result.data.step === step && result.seq > direct.seq)
    if (results.length > 1) reject('caller-invocation-ambiguous')
    const result = results[0]
    if (!result || isOutcomeUnknown(result.data)) {
      let args
      try { args = typeof direct.data.arguments === 'string' ? JSON.parse(direct.data.arguments) : direct.data.arguments }
      catch { reject('caller-history-invalid') }
      candidates.push({ identity: `${turn}:${step}:${direct.seq}`, content: args?.content })
    }
  }

  const activeRoots = events.filter(event => event.type === 'tool/call'
    && event.data.turn === turn && event.data.step === step && event.seq > stepStartSeq)
  const rootsForId = rootCallId => activeRoots.filter(root => root.data.callId === rootCallId)
  const ptcStarts = events.filter(event => event.type === 'tool/ptc-dispatch-start'
    && event.data.subCallId === callId && event.seq > stepStartSeq)
  const ptcCandidates = []
  for (const start of ptcStarts) {
    const { rootCallId, parentCallId, name, arguments: args } = start.data
    if (typeof rootCallId !== 'string' || rootCallId.length === 0
      || typeof parentCallId !== 'string' || parentCallId.length === 0) reject('caller-history-invalid')
    const roots = rootsForId(rootCallId)
    if (roots.length > 1) reject('caller-invocation-ambiguous')
    const root = roots[0]
    if (!root || start.seq <= root.seq) continue

    const matchingStarts = events.filter(candidate => candidate.type === 'tool/ptc-dispatch-start'
      && candidate.data.rootCallId === rootCallId && candidate.data.subCallId === callId
      && candidate.seq > stepStartSeq && candidate.seq > root.seq)
    if (matchingStarts.length > 1) reject('caller-invocation-ambiguous')
    if (name !== TOOL_NAME) reject('caller-invocation-ambiguous')

    const hasRootParentChain = (parentId, beforeSeq, seen = new Set()) => {
      if (parentId === rootCallId) return true
      if (seen.has(parentId)) return false
      seen.add(parentId)
      const matches = events.filter(candidate => candidate.type === 'tool/ptc-dispatch-start'
        && candidate.data.rootCallId === rootCallId && candidate.data.subCallId === parentId
        && candidate.seq > stepStartSeq && candidate.seq > root.seq && candidate.seq < beforeSeq)
      if (matches.length !== 1) return false
      const parent = matches[0]
      return hasRootParentChain(parent.data.parentCallId, parent.seq, seen)
    }
    if (!hasRootParentChain(parentCallId, start.seq)) reject('caller-invocation-ambiguous')

    const settles = events.filter(settle => settle.type === 'tool/ptc-dispatch'
      && settle.data.subCallId === callId && settle.seq > start.seq)
    if (settles.length > 1) reject('caller-invocation-ambiguous')
    const settle = settles[0]
    if (settle) {
      if (settle.data.rootCallId !== rootCallId || settle.data.parentCallId !== parentCallId
        || settle.data.subCallId !== callId || settle.data.name !== name
        || !isDeepStrictEqual(settle.data.arguments, args)) reject('caller-history-invalid')
      continue
    }

    let parsed
    try { parsed = typeof args === 'string' ? JSON.parse(args) : args }
    catch { reject('caller-history-invalid') }
    ptcCandidates.push({
      identity: `${turn}:${step}:${root.seq}:${start.seq}`,
      content: parsed?.content,
    })
  }
  if (ptcCandidates.length > 1) reject('caller-invocation-ambiguous')
  candidates.push(...ptcCandidates)
  if (candidates.length !== 1 || typeof candidates[0].content !== 'string') {
    reject('caller-invocation-ambiguous')
  }
  return candidates[0]
}

function waitForSignal(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, rejectPromise) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      cleanup()
      rejectPromise(signal.reason ?? new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      value => { cleanup(); resolve(value) },
      error => { cleanup(); rejectPromise(error) },
    )
  })
}

function relayMessage(id, content, senderSessionId) {
  return Object.freeze({
    id,
    role: 'user',
    content: Object.freeze([{ type: 'text', text: content }]),
    source: Object.freeze({ kind: 'agent-message', form: 'relay', senderSessionId }),
  })
}

function isMatchingMessage(candidate, message) {
  return candidate?.id === message.id
    && candidate.source?.kind === 'agent-message' && candidate.source.form === 'relay'
    && candidate.source.senderSessionId === message.source.senderSessionId
    && candidate.content?.length === 1 && candidate.content[0]?.type === 'text'
    && candidate.content[0].text === message.content[0].text
}

function matchingEvidence(events, message) {
  if (!Array.isArray(events)) reject('target-history-unavailable')
  const inbox = inboxFromEvents(events)
  let found = false
  const inspect = candidate => {
    if (candidate?.id !== message.id) return
    if (!isMatchingMessage(candidate, message)) reject('target-message-conflict')
    found = true
  }
  for (const event of events) {
    const data = eventData(event)
    if (event.type === 'user/message') inspect(data)
    else if (event.type === 'agent/inbox/spliced') {
      if (!Array.isArray(data.inserted)) reject('target-inbox-history-invalid')
      for (const candidate of data.inserted) inspect(candidate)
    }
  }
  for (const candidate of [...inbox['next-turn'], ...inbox['next-step']]) inspect(candidate)
  return found
}

async function observe(ctx, targetId, signal) {
  const observation = await ctx.sessionQuery.observeSession(targetId, { signal, projectionMode: 'none' })
  try {
    return {
      header: observation.header,
      events: observation.events,
      cursor: observation.cursor,
    }
  } finally {
    observation[Symbol.dispose]?.()
  }
}

function isConfigurableSessionId(value) {
  return typeof value === 'string' && value.length > 0 && SAFE_ID.test(value)
}

/**
 * Install one globally available relay tool. Calls for a target are serialized
 * per plugin instance; uncertain post-send results are never retried.
 * @param {object} ctx - Host Cordis context.
 * @param {{shadowSessionId:string,shadowDir:string}} config - Exact target binding.
 * @returns {() => void} Tool disposer.
 */
export function installDispatch(ctx, config) {
  const canonicalConfig = config?.[CANONICAL_CONFIG] ? config : canonicalizeConfig(config)
  const { shadowSessionId, shadowDir } = canonicalConfig
  const shadowDirIdentity = canonicalIdentity(shadowDir)
  const queues = new Map()
  const callRecords = new Map()

  function serial(targetId, operation) {
    const previous = queues.get(targetId) ?? Promise.resolve()
    const current = previous.catch(() => {}).then(operation)
    queues.set(targetId, current)
    void current.finally(() => {
      if (queues.get(targetId) === current) queues.delete(targetId)
    }).catch(() => {})
    return current
  }

  async function executeApproved(args, exec, callerHeader, identity) {
    const caller = exec.agent
    const targetId = shadowSessionId
    const identityData = messageIdentity(caller.id, exec.callId, targetId, identity.identity, args.content)
    const message = relayMessage(identityData.id, args.content, caller.id)

    return serial(targetId, async () => {
      exec.signal.throwIfAborted()
      if (liveCaller(ctx, caller, shadowDirIdentity, targetId) !== callerHeader) reject('caller-changed')
      const currentIdentity = openInvocation(caller, exec.callId)
      if (currentIdentity.identity !== identity.identity || currentIdentity.content !== args.content) reject('caller-invocation-changed')

      let before
      try { before = await observe(ctx, targetId, exec.signal) }
      catch { reject('target-observation-unavailable') }
      const archived = ctx.workspaceRegistry?.archivedSessionIds
      if (!Array.isArray(archived) || !headerEligible(before.header, targetId, shadowDirIdentity, archived)) {
        reject('target-header-ineligible')
      }
      if (matchingEvidence(before.events, message)) return { status: 'accepted', messageId: message.id }
      assertNoPendingEvents(before.events)

      const beforeLive = ctx.agents.get(targetId)
      if (beforeLive && (beforeLive.status !== 'idle'
        || beforeLive.inbox.nextTurn.length !== 0 || beforeLive.inbox.nextStep.length !== 0)) reject('target-not-idle')
      let target = beforeLive
      if (!target) {
        let resolved
        try { resolved = await ctx.sessionController.resolveAgent(targetId) }
        catch { reject('target-resolution-failed') }
        if (!resolved || 'error' in resolved || !resolved.agent) reject('target-resolution-failed')
        target = resolved.agent
      }
      if (target.status !== 'idle' || target.inbox.nextTurn.length !== 0 || target.inbox.nextStep.length !== 0) {
        reject('target-not-idle')
      }

      try { await waitForSignal(target.whenIdle?.() ?? Promise.resolve(), exec.signal) }
      catch {
        exec.signal.throwIfAborted()
        reject('target-not-idle')
      }
      exec.signal.throwIfAborted()

      let after
      try { after = await observe(ctx, targetId, exec.signal) }
      catch { reject('target-observation-unavailable') }
      const archivedNow = ctx.workspaceRegistry?.archivedSessionIds
      if (!Array.isArray(archivedNow) || !headerEligible(after.header, targetId, shadowDirIdentity, archivedNow)) {
        reject('target-header-ineligible')
      }
      if (matchingEvidence(after.events, message)) return { status: 'accepted', messageId: message.id }
      assertNoPendingEvents(after.events)
      if (after.cursor !== before.cursor) reject('target-changed')
      if (ctx.agents.get(targetId) !== target || target.status !== 'idle'
        || target.inbox.nextTurn.length !== 0 || target.inbox.nextStep.length !== 0) reject('target-not-idle')

      // send() is synchronous; keeping the final admission checks adjacent to it prevents same-process interleaving.
      exec.signal.throwIfAborted()
      const callerHeaderNow = liveCaller(ctx, caller, shadowDirIdentity, targetId)
      const latestInvocation = openInvocation(caller, exec.callId)
      if (callerHeaderNow !== callerHeader || latestInvocation.identity !== identity.identity
        || latestInvocation.content !== args.content) reject('caller-changed')
      if (ctx.agents.get(targetId) !== target || target.id !== targetId || target.status !== 'idle'
        || target.inbox.nextTurn.length !== 0 || target.inbox.nextStep.length !== 0
        || target.session.header.id !== targetId || target.session.header.parentSession !== undefined
        || canonicalIdentity(canonicalizeDirectory(target.session.header.cwd)) !== shadowDirIdentity
        || target.session.seq - 1 !== after.cursor) reject('target-changed')
      try { target.send(message, 'next-turn', true) }
      catch { return { status: 'unknown', messageId: message.id } }

      try {
        const evidence = await observe(ctx, targetId, exec.signal)
        return matchingEvidence(evidence.events, message)
          ? { status: 'accepted', messageId: message.id }
          : { status: 'unknown', messageId: message.id }
      } catch { return { status: 'unknown', messageId: message.id } }
    })
  }

  async function execute(args, exec) {
    if (!args || typeof args.content !== 'string' || !exec?.signal
      || typeof exec.callId !== 'string' || !exec.callId) reject('invalid-call')
    if (args.content.length === 0 || args.content.length > MAX_CONTENT_LENGTH) reject('invalid-content')
    const caller = exec.agent
    if (!caller || typeof caller.id !== 'string') reject('invalid-call')
    liveCaller(ctx, caller, shadowDirIdentity, shadowSessionId)
    const approval = ctx.get('approval')
    if (!approval || typeof approval.request !== 'function') reject('approval-unavailable')
    const reason = `Relay to target Session ${shadowSessionId}:\n${args.content}`
    let outcome
    try {
      outcome = await approval.request({
        agent: caller, toolName: TOOL_NAME, callId: exec.callId,
        reason, displayReason: { en: reason }, signal: exec.signal,
      })
    } catch { reject('approval-unavailable') }
    if (outcome !== 'allowed-once') reject(outcome === 'cancelled' ? 'approval-cancelled' : 'approval-rejected')

    exec.signal.throwIfAborted()
    const callerHeader = liveCaller(ctx, caller, shadowDirIdentity, shadowSessionId)
    const invocation = openInvocation(caller, exec.callId)
    if (invocation.content !== args.content) reject('call-id-conflict')
    const id = messageIdentity(caller.id, exec.callId, shadowSessionId, invocation.identity, args.content)
    const key = JSON.stringify([caller.id, exec.callId, invocation.identity])
    const fingerprint = createHash('sha256').update(args.content).digest('hex')
    const existing = callRecords.get(key)
    if (existing) {
      if (existing.fingerprint !== fingerprint) reject('call-id-conflict')
      exec.signal.throwIfAborted()
      if (liveCaller(ctx, caller, shadowDirIdentity, shadowSessionId) !== callerHeader) reject('caller-changed')
      return existing.state === 'sending' ? existing.promise : existing.result
    }
    if (callRecords.size >= MAX_ATTEMPT_RECORDS) reject('attempt-ledger-full')

    const record = { fingerprint, idPrefix: id.prefix, state: 'sending', promise: null, result: null }
    callRecords.set(key, record)
    record.promise = executeApproved(args, exec, callerHeader, invocation).then(result => {
      record.state = result.status
      record.result = result
      record.promise = null
      if (result.status === 'accepted') {
        const accepted = [...callRecords].filter(([, item]) => item.state === 'accepted')
        while (accepted.length > MAX_ACCEPTED_RECORDS) {
          const [oldestKey] = accepted.shift()
          callRecords.delete(oldestKey)
        }
      }
      return result
    }, error => {
      callRecords.delete(key)
      throw error
    })
    return record.promise
  }

  const definition = defineTool({
    name: TOOL_NAME,
    description: 'Send one message to the configured shadow Session. The exact content will be shown in a one-time approval request. The target is fixed by plugin configuration.',
    parameters: {
      content: { type: 'string', required: true, description: 'Complete message to relay.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      return JSON.stringify(await execute(args, exec))
    },
  })
  return ctx.tools.register(definition)
}

export { TOOL_NAME }
