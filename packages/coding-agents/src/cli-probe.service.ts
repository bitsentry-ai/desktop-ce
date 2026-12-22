import './logger.js'
export { setCodingAgentsLoggerForTesting } from './logger.js'
export {
  BinaryProbeCache,
  checkCliCompatibility,
  detectBinary,
  doctor,
  getOpenCodeMajorVersion,
  parseAntigravityAuthStatus,
  parseOpenCodeModelIds,
  parseVersion,
  probeAntigravity,
  probeClaudeCode,
  probeCodex,
  probeOpenCode,
  resetOpenCodeMajorVersionCacheForTesting,
  resolveAndProbeProvider,
  resolveProviderBinaryWithVersion,
  type DoctorResult,
  type ResolvedProbeResult,
  type ProbeProvider,
  type ResolvedProviderBinary,
} from '@bitsentry-ce/agent-providers/probe'
