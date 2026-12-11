import { readFileSync } from 'node:fs'
import {
  customerReportIntakeSuiteSchema,
  executionConsentSuiteSchema,
  runbookAuthoringSuiteSchema,
  type CustomerReportIntakeCase,
  type ExecutionConsentCase,
  type RunbookAuthoringCase,
} from './types'

export * from './authoring-checks'
export * from './fetch-guard'
export * from './types'

function readCaseText(filename: string): string {
  return readFileSync(new URL(`./cases/${filename}`, import.meta.url), 'utf8')
}

export function loadCustomerReportIntakeCases(): CustomerReportIntakeCase[] {
  return customerReportIntakeSuiteSchema.parse(JSON.parse(readCaseText('customer-report-intake.json'))).cases
}

export function loadExecutionConsentCases(): ExecutionConsentCase[] {
  return executionConsentSuiteSchema.parse(JSON.parse(readCaseText('execution-consent.json'))).cases
}

export function loadRunbookAuthoringCases(): RunbookAuthoringCase[] {
  return runbookAuthoringSuiteSchema.parse(JSON.parse(readCaseText('runbook-proposal-authoring.json'))).cases
}
