import { dirname, resolve } from 'node:path'
import { observeAttachmentUse } from './attachments.js'

export function apply(ctx) {
  const root = ctx.get('attachments')?.root
  const home = typeof root === 'string' ? resolve(dirname(dirname(root))) : ''
  const guard = observeAttachmentUse(ctx, home, { webPending: true })
  if (guard.early === false) {
    ctx.logger?.warn?.('session-backup: attachment observer started after the Web listener; collection stays deferred for this attachment backend')
  }
  ctx.provide('sessionBackupAttachmentObserverReady', true)
}
