import { isAbsolute } from 'node:path'
import { canonicalizeConfig, installDispatch } from './dispatch-core.js'

export const name = 'dsh-plugin-shadow-bridge'
export const inject = ['tools', 'approval', 'sessionController', 'sessionQuery', 'agents', 'workspaceRegistry']

const SESSION_ID = /^[A-Za-z0-9._:-]{1,180}$/

function validConfig(config) {
  return config !== null && typeof config === 'object'
    && typeof config.shadowSessionId === 'string' && SESSION_ID.test(config.shadowSessionId)
    && typeof config.shadowDir === 'string' && config.shadowDir.length > 0 && isAbsolute(config.shadowDir)
}

export function apply(ctx, config) {
  if (!validConfig(config)) {
    ctx.logger?.warn?.(`${name}: shadowSessionId and shadowDir must be configured; relay tool was not registered`)
    return
  }
  let canonical
  try {
    canonical = canonicalizeConfig(config)
  } catch {
    ctx.logger?.warn?.(`${name}: shadowDir could not be resolved; relay tool was not registered`)
    return
  }
  ctx.inject(['tools', 'approval', 'sessionController', 'sessionQuery', 'agents', 'workspaceRegistry'], scope =>
    installDispatch(scope, canonical))
}
