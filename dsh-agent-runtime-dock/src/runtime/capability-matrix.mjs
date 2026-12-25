/**
 * F6: generate the tri-state Driver Capability Matrix from manifests and
 * verified conformance evidence. Empty implementations never claim support.
 */

import { capabilityState, deriveCompatLevel } from '../protocol.mjs'

export function buildCapabilityMatrix(drivers, evidence = {}) {
  const matrix = {}
  for (const driver of Array.isArray(drivers) ? drivers : []) {
    const id = driver?.manifest?.id ?? driver?.id
    if (!id) continue
    const capabilities = driver?.manifest?.capabilities ?? driver?.capabilities
    matrix[id] = {
      compatLevel: driver?.manifest?.compatLevel ?? deriveCompatLevel(capabilities),
      ...capabilityState(capabilities, evidence[id]),
    }
  }
  return matrix
}

export function summarizeCapabilityMatrix(matrix) {
  const summary = { supported: [], partial: [], unsupported: [] }
  for (const [driverId, state] of Object.entries(matrix ?? {})) {
    for (const bucket of Object.keys(summary)) {
      for (const capability of state[bucket] ?? []) {
        summary[bucket].push(`${driverId}.${capability}`)
      }
    }
  }
  return summary
}
