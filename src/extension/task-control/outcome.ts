import { type TaskCommandOutcome, TaskCommandErrorCode } from "@roo-code/types"

export function fail(taskId: string | undefined, code: TaskCommandErrorCode, message: string): TaskCommandOutcome {
	return { taskId, ok: false, error: { code, message } }
}

export function accept(
	taskId: string,
	result?: Extract<TaskCommandOutcome, { ok: true }>["result"],
): TaskCommandOutcome {
	return result === undefined ? { taskId, ok: true } : { taskId, ok: true, result }
}

export function isValidTaskId(taskId: unknown): taskId is string {
	return typeof taskId === "string" && taskId.length > 0
}

export function taskIdRequired(intent: string): TaskCommandOutcome {
	return fail(undefined, TaskCommandErrorCode.TaskIdRequired, `${intent} requires a task id.`)
}
