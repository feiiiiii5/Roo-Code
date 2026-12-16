import {
	type ClineAsk,
	type TaskAnswer,
	type TaskCommandOutcome,
	TaskCommandErrorCode,
	TaskStatus,
	isIdleAsk,
	isInteractiveAsk,
	isResumableAsk,
} from "@roo-code/types"

import type { Task } from "../../core/task/Task"

import type { RouteTarget, TaskRouter } from "./TaskRouter"
import { accept, fail } from "./outcome"

export type ResolveImages = (
	target: RouteTarget,
	payload: { text?: string; images?: string[] },
) => Promise<{ text: string; images: string[] }>

const approvableAsks: readonly ClineAsk[] = ["tool", "command", "use_mcp_server", "auto_approval_max_req_reached"]
const deniableAsks: readonly ClineAsk[] = ["tool", "command", "use_mcp_server"]
const retryableAsks: readonly ClineAsk[] = ["api_req_failed", "mistake_limit_reached"]
const messageAsks: readonly ClineAsk[] = [
	"followup",
	"tool",
	"command",
	"use_mcp_server",
	"completion_result",
	"resume_completed_task",
	"mistake_limit_reached",
]

function notApplicable(task: Task, intent: string): TaskCommandOutcome {
	const pending = task.pendingAsk ? `pending question "${task.pendingAsk}"` : "no pending question"
	return fail(task.taskId, TaskCommandErrorCode.ActionNotApplicable, `${intent} does not apply: task has ${pending}.`)
}

// Refuse external resume and messages: ChatView.handlePrimaryButtonClick starts a new task here.
function isFinishedSubtaskAwaitingResume(task: Task): boolean {
	return (
		task.pendingAsk === "resume_task" &&
		!!task.parentTaskId &&
		task.clineMessages.some((message) => message.ask === "completion_result" || message.say === "completion_result")
	)
}

/** Applies messages, answer meanings, and controls directly to a routed task; never via the webview. */
export class AnswerDispatcher {
	constructor(
		private readonly router: TaskRouter,
		private readonly resolveImages: ResolveImages,
	) {}

	private async content(target: RouteTarget, text?: string, images?: string[]) {
		const resolved = await this.resolveImages(target, { text: (text ?? "").trim(), images })
		return { text: resolved.text.trim(), images: resolved.images ?? [] }
	}

	private respond(
		task: Task,
		response: "yesButtonClicked" | "noButtonClicked" | "messageResponse",
		text: string,
		images: string[],
	) {
		task.handleWebviewAskResponse(response, text || undefined, images.length ? images : undefined)
		return accept(task.taskId)
	}

	// Awaiting content resolution allows a manual answer or task stop.
	private changedSince(task: Task, pending: ClineAsk, intent: string): TaskCommandOutcome | undefined {
		if (task.abort || task.abandoned) {
			return fail(task.taskId, TaskCommandErrorCode.TaskUnavailable, `Task ${task.taskId} is stopping.`)
		}

		return task.pendingAsk === pending ? undefined : notApplicable(task, intent)
	}

	private resumeRefusal(target: RouteTarget, intent: string): TaskCommandOutcome | undefined {
		if (isFinishedSubtaskAwaitingResume(target.task)) {
			return notApplicable(target.task, `${intent} on a finished subtask`)
		}

		return this.router.checkResumable(target.task.taskId, target.provider)
	}

	public async sendMessage(target: RouteTarget, text?: string, images?: string[]): Promise<TaskCommandOutcome> {
		const { task } = target
		const content = await this.content(target, text, images)

		if (!content.text && content.images.length === 0) {
			return fail(task.taskId, TaskCommandErrorCode.InvalidInput, "SendMessage needs text or images.")
		}

		if (task.abort || task.abandoned) {
			return fail(task.taskId, TaskCommandErrorCode.TaskUnavailable, `Task ${task.taskId} is stopping.`)
		}

		if (isFinishedSubtaskAwaitingResume(task)) {
			return notApplicable(task, "SendMessage on a finished subtask")
		}

		const pending = task.pendingAsk

		if (!task.messageQueueService.isEmpty()) {
			return this.enqueue(task, content.text, content.images)
		}

		if (pending === "resume_task") {
			const refusal = this.router.checkResumable(task.taskId, target.provider)
			return refusal ?? this.respond(task, "messageResponse", content.text, content.images)
		}

		if (pending && messageAsks.includes(pending)) {
			return this.respond(task, "messageResponse", content.text, content.images)
		}

		return this.enqueue(task, content.text, content.images)
	}

	private enqueue(task: Task, text: string, images: string[]): TaskCommandOutcome {
		const queued = task.messageQueueService.addMessage(text, images.length ? images : undefined)

		return queued
			? accept(task.taskId)
			: fail(task.taskId, TaskCommandErrorCode.InvalidInput, "SendMessage content could not be queued.")
	}

	public async answer(
		target: RouteTarget,
		answer: TaskAnswer,
		text?: string,
		images?: string[],
	): Promise<TaskCommandOutcome> {
		const { task } = target
		const pending = task.pendingAsk
		const intent = `Answer "${answer}"`

		if (!pending) {
			return notApplicable(task, intent)
		}

		switch (answer) {
			case "approve":
			case "deny":
			case "retry": {
				const allowed = answer === "approve" ? approvableAsks : answer === "deny" ? deniableAsks : retryableAsks

				if (!allowed.includes(pending)) {
					return notApplicable(task, intent)
				}

				const content = await this.content(target, text, images)
				const response = answer === "deny" ? "noButtonClicked" : "yesButtonClicked"
				return (
					this.changedSince(task, pending, intent) ??
					this.respond(task, response, content.text, content.images)
				)
			}
			case "terminalContinue":
			case "terminalAbort":
				if (pending !== "command_output") {
					return notApplicable(task, intent)
				}

				await task.handleTerminalOperation(answer === "terminalContinue" ? "continue" : "abort")
				return accept(task.taskId)
			case "resume": {
				if (pending !== "resume_task") {
					return notApplicable(task, intent)
				}

				const refusal = this.resumeRefusal(target, intent)

				if (refusal) {
					return refusal
				}

				const content = await this.content(target, text, images)
				const changed = this.changedSince(task, pending, intent)

				if (changed) {
					return changed
				}

				const hasContent = content.text.length > 0 || content.images.length > 0
				return hasContent
					? this.respond(task, "messageResponse", content.text, content.images)
					: this.respond(task, "yesButtonClicked", "", [])
			}
			case "message": {
				if (!messageAsks.includes(pending)) {
					return notApplicable(task, intent)
				}

				const content = await this.content(target, text, images)

				if (!content.text && content.images.length === 0) {
					return fail(task.taskId, TaskCommandErrorCode.InvalidInput, `${intent} needs text or images.`)
				}

				return (
					this.changedSince(task, pending, intent) ??
					this.respond(task, "messageResponse", content.text, content.images)
				)
			}
		}
	}

	/** Resume of a live task: the `resume` answer, with no text. */
	public resumeLive(target: RouteTarget): Promise<TaskCommandOutcome> {
		return this.answer(target, "resume")
	}

	public async cancel(target: RouteTarget): Promise<TaskCommandOutcome> {
		await target.provider.cancelTask({ expectedSession: target.task })
		return accept(target.task.taskId)
	}

	public async clear(target: RouteTarget): Promise<TaskCommandOutcome> {
		await target.provider.clearTask()
		await target.provider.postStateToWebview()
		return accept(target.task.taskId)
	}

	public deleteQueuedMessage(target: RouteTarget, messageId: string): TaskCommandOutcome {
		return target.task.messageQueueService.removeMessage(messageId)
			? accept(target.task.taskId)
			: fail(target.task.taskId, TaskCommandErrorCode.InvalidInput, `No queued message ${messageId}.`)
	}

	public status(target: RouteTarget): TaskCommandOutcome {
		const pendingAsk = target.task.pendingAsk
		let status = TaskStatus.Running

		if (pendingAsk && isInteractiveAsk(pendingAsk)) {
			status = TaskStatus.Interactive
		} else if (pendingAsk && isResumableAsk(pendingAsk)) {
			status = TaskStatus.Resumable
		} else if (pendingAsk && isIdleAsk(pendingAsk)) {
			status = TaskStatus.Idle
		}

		return accept(target.task.taskId, pendingAsk ? { status, pendingAsk } : { status })
	}

	public stack(target: RouteTarget): TaskCommandOutcome {
		const { task } = target
		return accept(task.taskId, {
			rootTaskId: task.rootTaskId,
			parentTaskId: task.parentTaskId,
			taskId: task.taskId,
		})
	}

	public ready(target: RouteTarget): TaskCommandOutcome {
		return accept(target.task.taskId, { ready: target.task.isInitialized })
	}
}
