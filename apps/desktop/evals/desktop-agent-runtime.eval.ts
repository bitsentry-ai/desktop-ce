import { defineDesktopEvalSuite } from './harness'
import { gradeDesktopEvalCase, loadUnifiedDesktopCases, runDesktopEvalCase } from './suite'

defineDesktopEvalSuite({
  name: 'desktop-agent-runtime',
  cases: loadUnifiedDesktopCases(),
  runCase: runDesktopEvalCase,
  grade: gradeDesktopEvalCase,
})
