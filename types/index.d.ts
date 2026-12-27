export type Light = {
  stage: 'ok' | 'save' | 'stop'
  color: 'success' | 'warning' | 'error' | 'inactive'
  text: string
  isOn: boolean
  isHidden: boolean
  isContinued: boolean
  saveAt: number
  stopAt: number
  autoResume: boolean
  credits: number | null
  weeklyStopAt: number | null
  fiveHourStopAt: number | null
  hasAllowance: boolean
  hasOwnLimits: boolean
}

declare module 'claude-code' {
  interface PluginState {
    softlanding: { light: Light | null; continued: boolean }
  }
}
