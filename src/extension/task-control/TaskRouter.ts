import { type HistoryItem, type TaskCommandOutcome, TaskCommandErrorCode } from "@roo-code/types"

import type { ClineProvider } from "../../core/webview/ClineProvider"
import type { Task } from "../../core/task/Task"
import { resolveSessionRoot } from "../../core/task-persistence/sessionHistory"

import { accept, fail } from "./outcome"

export type RouteTarget = { task: Task; provider: ClineProvider }

export type RouteResult = { ok: true; target: RouteTarget } | { ok: false; outcome: TaskCommandOutcome }

export interface TaskRouterDeps {
	getProviders: () => readonly ClineProvider[]
	openTab: () => Promise<ClineProvider>
}

/**
 * Resolves a task id to the live task, and its provider, across every provider in the window.
 * Never consults focus, visibility, or the sidebar reference.
 */
export class TaskRouter {
	private readonly reopening = new Set<string>()

	constructor(private readonly deps: TaskRouterDeps) {}

	private liveProviders() {
		return this.deps.getProviders().filter((provider) => !provider.isDisposed)
	}

	public resolve(taskId: string): RouteResult {
		const matches: RouteTarget[] = []

		for (const provider of this.liveProviders()) {
			const task = provider.getCurrentTask()

			if (task?.taskId === taskId) {
				matches.push({ task, provider })
			}
		}

		if (matches.length === 0) {
			return { ok: false, outcome: fail(taskId, TaskCommandErrorCode.TaskNotFound, `No open task ${taskId}.`) }
		}

		if (matches.length > 1) {
			return {
				ok: false,
				outcome: fail(
					taskId,
					TaskCommandErrorCode.TaskUnavailable,
					`Task ${taskId} is open in ${matches.length} views; close all but one to control it.`,
				),
			}
		}

		const target = matches[0]

		if (target.task.abort || target.task.abandoned) {
			return {
				ok: false,
				outcome: fail(taskId, TaskCommandErrorCode.TaskUnavailable, `Task ${taskId} is stopping.`),
			}
		}

		return { ok: true, target }
	}

	private findHistoryEntry(
		taskId: string,
		preferred?: ClineProvider,
	): { item: HistoryItem; provider: ClineProvider } | undefined {
		const providers = preferred ? [preferred, ...this.liveProviders()] : this.liveProviders()

		for (const provider of providers) {
			const item = provider.getTaskHistoryItem(taskId)

			if (item) {
				return { item, provider }
			}
		}

		return undefined
	}

	public findHistoryItem(taskId: string, preferred?: ClineProvider): HistoryItem | undefined {
		return this.findHistoryEntry(taskId, preferred)?.item
	}

	/**
	 * History checks shared by every path that answers a `resume_task` ask.
	 * Returns a refusal, or undefined when resume may proceed.
	 */
	public checkResumable(taskId: string, preferred?: ClineProvider): TaskCommandOutcome | undefined {
		const entry = this.findHistoryEntry(taskId, preferred)

		if (!entry) {
			return undefined
		}

		const { item, provider } = entry

		if (item.status === "delegated") {
			return fail(
				taskId,
				TaskCommandErrorCode.ActionNotApplicable,
				`Task ${taskId} is waiting on a subtask; control the subtask instead.`,
			)
		}

		const historyById = new Map(provider.taskHistoryStore.getAll().map((history) => [history.id, history]))
		let root: HistoryItem | undefined

		try {
			root = historyById.get(resolveSessionRoot(taskId, historyById).taskId)
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			return fail(taskId, TaskCommandErrorCode.TaskUnavailable, `Cannot check session of ${taskId}: ${message}`)
		}

		if (root?.sessionCompletedAt !== undefined) {
			return fail(
				taskId,
				TaskCommandErrorCode.ActionNotApplicable,
				`The session of task ${taskId} is marked completed; reopen the session first.`,
			)
		}

		return undefined
	}

	public isReopening(taskId: string) {
		return this.reopening.has(taskId)
	}

	/** Opens a saved, not-open task in a new editor tab without touching any other provider. */
	public async reopen(taskId: string): Promise<TaskCommandOutcome> {
		if (this.reopening.has(taskId)) {
			return accept(taskId, { reopened: true })
		}

		const item = this.findHistoryItem(taskId)

		if (!item) {
			return fail(taskId, TaskCommandErrorCode.TaskNotFound, `Task ${taskId} is not open and not in history.`)
		}

		const refusal = this.checkResumable(taskId)

		if (refusal) {
			return refusal
		}

		this.reopening.add(taskId)

		try {
			const provider = await this.deps.openTab()
			await provider.createTaskWithHistoryItem(item)
			return accept(taskId, { reopened: true })
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			return fail(taskId, TaskCommandErrorCode.TaskUnavailable, `Failed to reopen task ${taskId}: ${message}`)
		} finally {
			this.reopening.delete(taskId)
		}
	}
}
