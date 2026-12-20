export {
  createConnectionTrafficMeter,
  createIpRateLimiter,
  issueHubChallenge,
  negotiateHubAdmission,
  parseAndCheckFrameSize,
  verifyHubAdmission,
  type ConnectionTrafficMeter,
  type HubAdmissionPolicy,
  type HubChallengePayload,
  type HubNegotiatedConnection,
  type HubNegotiationOptions,
  type IpRateLimitOptions,
  type IpRateLimiter,
  type TrafficQuotaOptions,
  type VerifiedHubAdmission
} from './internal/auth-gate.js'
