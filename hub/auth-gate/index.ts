export {
  createConnectionTrafficMeter,
  createIpRateLimiter,
  issueHubChallenge,
  parseAndCheckFrameSize,
  verifyHubAdmission,
  type ConnectionTrafficMeter,
  type HubAdmissionPolicy,
  type IpRateLimitOptions,
  type IpRateLimiter,
  type TrafficQuotaOptions,
  type VerifiedHubAdmission
} from './internal/auth-gate.js'
