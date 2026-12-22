// These runner changes have no feature flags in the plugin API. Unknown
// development builds keep the older path until we can identify the release.
export function atLeast26(version: string, patch: number) {
  const release = /^v?2\.(\d+)\.(\d+)(?:\+.*)?$/.exec(version)
  return !!release && (+release[1] > 6 || (+release[1] === 6 && +release[2] >= patch))
}
