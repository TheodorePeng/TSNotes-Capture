export const commandEvent = 'TSNotesCapture.ExternalCommand.v1'
export const resultEvent = 'TSNotesCapture.ExternalCommandResult.v1'

export const externalActions = [
  'status', 'insertTimestamp', 'captureScreenshot', 'newBulletWithTimestamp',
  'newBulletWithScreenshot', 'togglePlayback'
]

export const replyCodes = new Set([
  'ready', 'saved', 'completed', 'unsupported_action', 'invalid_request',
  'target_changed', 'inactive_tab', 'unfocused_window', 'not_enabled',
  'duplicate_request', 'rate_limited', 'draft_busy', 'video_not_ready',
  'protected_video', 'frame_unavailable', 'extension_unavailable', 'command_failed'
])

export class CommandError extends Error {
  constructor(code,message) {
    super(message)
    this.code=code
  }
}

export function externalRequest(detail,href) {
  if (!detail || typeof detail.requestId!=='string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(detail.requestId)) return null
  const {action,requestId}=detail
  if (!externalActions.includes(action)) return {requestId,code:'unsupported_action'}
  const payload=detail.payload ?? {}
  if (typeof payload!=='object' || Array.isArray(payload)) return {requestId,code:'invalid_request'}
  if (payload.expectedUrl!==undefined && payload.expectedUrl!==href) return {requestId,code:'target_changed'}
  if (payload.pause!==undefined && !['auto','always','never'].includes(payload.pause)) return {requestId,code:'invalid_request'}
  return {requestId,message:{type:'external',action,id:requestId,pause:payload.pause,expectedUrl:href}}
}
