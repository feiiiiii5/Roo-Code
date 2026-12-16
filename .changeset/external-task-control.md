---
"roo-cline": minor
---

Breaking for external clients: task-scoped IPC commands and `RooCodeAPI` methods require a task id
and target that task in any Roo view of the window. Missing ids return `TaskIdRequired`.
Every task-scoped command replies with `TaskCommandResult`, including the new `AnswerAsk`, `ClearTask`,
`GetTaskStatus`, `GetTaskStack` and `IsTaskReady`. `resumeTask` returns an outcome instead of throwing;
replace `try/catch` handling with result checks. Use `answerAsk` instead of the removed
`pressPrimaryButton`/`pressSecondaryButton`. `cancelTask`, `clearTask` and `getTaskStack` replace
`cancelCurrentTask`, `clearCurrentTask` and `getCurrentTaskStack`, respectively.
