import { type ClineAsk, type TaskAnswer, TaskCommandErrorCode, TaskStatus } from "@roo-code/types"

import type { ClineProvider } from "../../../core/webview/ClineProvider"
import type { Task } from "../../../core/task/Task"
import { AnswerDispatcher } from "../AnswerDispatcher"
import type { TaskRouter } from "../TaskRouter"

function fakeTarget(pendingAsk?: ClineAsk, extra: Record<string, unknown> = {}) {
	const task = {
		taskId: "t1",
		pendingAsk,
		abort: false,
		abandoned: false,
		clineMessages: [],
		isInitialized: true,
		rootTaskId: "root",
		parentTaskId: undefined,
		handleWebviewAskResponse: vi.fn(),
		handleTerminalOperation: vi.fn().mockResolvedValue(undefined),
		messageQueueService: {
			isEmpty: vi.fn().mockReturnValue(true),
			addMessage: vi.fn().mockReturnValue({ id: "q" }),
			removeMessage: vi.fn().mockReturnValue(true),
		},
		...extra,
	}
	const provider = {
		cancelTask: vi.fn().mockResolvedValue(undefined),
		clearTask: vi.fn().mockResolvedValue(undefined),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
		getCurrentTask: () => task,
	}
	return { task, provider, target: { task: task as unknown as Task, provider: provider as unknown as ClineProvider } }
}

function makeDispatcher(refusal?: unknown) {
	const router = { checkResumable: vi.fn().mockReturnValue(refusal) } as unknown as TaskRouter
	const resolveImages = vi.fn(async (_target: unknown, payload: { text?: string; images?: string[] }) => ({
		text: payload.text ?? "",
		images: payload.images ?? [],
	}))
	return { dispatcher: new AnswerDispatcher(router, resolveImages), router, resolveImages }
}

describe("AnswerDispatcher.answer — answer-to-ask mapping", () => {
	const applicable: [TaskAnswer, ClineAsk, string][] = [
		["approve", "tool", "yesButtonClicked"],
		["approve", "command", "yesButtonClicked"],
		["approve", "use_mcp_server", "yesButtonClicked"],
		["approve", "auto_approval_max_req_reached", "yesButtonClicked"],
		["deny", "tool", "noButtonClicked"],
		["deny", "command", "noButtonClicked"],
		["message", "tool", "messageResponse"],
		["message", "command", "messageResponse"],
		["message", "use_mcp_server", "messageResponse"],
		["message", "mistake_limit_reached", "messageResponse"],
		["deny", "use_mcp_server", "noButtonClicked"],
		["retry", "api_req_failed", "yesButtonClicked"],
		["retry", "mistake_limit_reached", "yesButtonClicked"],
		["message", "followup", "messageResponse"],
		["message", "completion_result", "messageResponse"],
		["message", "resume_completed_task", "messageResponse"],
	]

	it.each(applicable)("%s on %s calls %s", async (answer, ask, response) => {
		const { dispatcher } = makeDispatcher()
		const { task, target } = fakeTarget(ask)

		expect(await dispatcher.answer(target, answer, "note")).toEqual({ taskId: "t1", ok: true })
		expect(task.handleWebviewAskResponse).toHaveBeenCalledWith(response, "note", undefined)
	})

	const notApplicable: [TaskAnswer, ClineAsk | undefined][] = [
		["approve", undefined],
		["approve", "followup"],
		["deny", "auto_approval_max_req_reached"],
		["deny", "completion_result"],
		["retry", "tool"],
		["terminalContinue", "followup"],
		["terminalAbort", "tool"],
		["resume", "resume_completed_task"],
		["resume", "followup"],
		["message", "api_req_failed"],
		["message", "command_output"],
	]

	it.each(notApplicable)("%s on %s is ActionNotApplicable and takes no action", async (answer, ask) => {
		const { dispatcher } = makeDispatcher()
		const { task, provider, target } = fakeTarget(ask)

		expect(await dispatcher.answer(target, answer, "x")).toMatchObject({
			ok: false,
			error: { code: TaskCommandErrorCode.ActionNotApplicable },
		})
		expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
		expect(task.handleTerminalOperation).not.toHaveBeenCalled()
		expect(provider.cancelTask).not.toHaveBeenCalled()
		expect(provider.clearTask).not.toHaveBeenCalled()
	})

	it.each([
		["terminalContinue", "continue"],
		["terminalAbort", "abort"],
	] as const)("%s maps to handleTerminalOperation(%s)", async (answer, operation) => {
		const { dispatcher } = makeDispatcher()
		const { task, target } = fakeTarget("command_output")

		expect(await dispatcher.answer(target, answer)).toMatchObject({ ok: true })
		expect(task.handleTerminalOperation).toHaveBeenCalledWith(operation)
	})

	it("resume without text clicks yes; with text sends a message response", async () => {
		const { dispatcher } = makeDispatcher()
		const plain = fakeTarget("resume_task")
		const withText = fakeTarget("resume_task")

		await dispatcher.answer(plain.target, "resume")
		await dispatcher.answer(withText.target, "resume", "go on")

		expect(plain.task.handleWebviewAskResponse).toHaveBeenCalledWith("yesButtonClicked", undefined, undefined)
		expect(withText.task.handleWebviewAskResponse).toHaveBeenCalledWith("messageResponse", "go on", undefined)
	})

	it("resume applies the routing history checks", async () => {
		const refusal = { ok: false, error: { code: TaskCommandErrorCode.ActionNotApplicable, message: "delegated" } }
		const { dispatcher } = makeDispatcher(refusal)
		const { task, target } = fakeTarget("resume_task")

		expect(await dispatcher.answer(target, "resume")).toBe(refusal)
		expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
	})

	it("refuses resume of a finished subtask", async () => {
		const { dispatcher } = makeDispatcher()
		const { task, target } = fakeTarget("resume_task", {
			parentTaskId: "parent",
			clineMessages: [{ type: "say", say: "completion_result" }],
		})

		expect(await dispatcher.answer(target, "resume")).toMatchObject({
			error: { code: TaskCommandErrorCode.ActionNotApplicable },
		})
		expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
	})

	it("empty message is InvalidInput", async () => {
		const { dispatcher } = makeDispatcher()
		const { task, target } = fakeTarget("followup")

		expect(await dispatcher.answer(target, "message", "   ")).toMatchObject({
			error: { code: TaskCommandErrorCode.InvalidInput },
		})
		expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
	})

	it.each([
		["approve", "tool"],
		["message", "followup"],
		["resume", "resume_task"],
	] as const)("%s refuses when the ask is answered while content resolves", async (answer, ask) => {
		const { dispatcher, resolveImages } = makeDispatcher()
		const { task, target } = fakeTarget(ask)
		resolveImages.mockImplementationOnce(async () => {
			task.pendingAsk = "completion_result"
			return { text: "x", images: [] }
		})

		expect(await dispatcher.answer(target, answer, "x")).toMatchObject({
			error: { code: TaskCommandErrorCode.ActionNotApplicable },
		})
		expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
	})

	it("is TaskUnavailable when the task aborts while content resolves", async () => {
		const { dispatcher, resolveImages } = makeDispatcher()
		const { task, target } = fakeTarget("tool")
		resolveImages.mockImplementationOnce(async () => {
			task.abort = true
			return { text: "", images: [] }
		})

		expect(await dispatcher.answer(target, "approve")).toMatchObject({
			error: { code: TaskCommandErrorCode.TaskUnavailable },
		})
		expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
	})

	it("passes images through the shared resolver", async () => {
		const { dispatcher, resolveImages } = makeDispatcher()
		const { task, target } = fakeTarget("followup")

		await dispatcher.answer(target, "message", "see", ["data:image/png;base64,AA"])

		expect(resolveImages).toHaveBeenCalledWith(target, { text: "see", images: ["data:image/png;base64,AA"] })
		expect(task.handleWebviewAskResponse).toHaveBeenCalledWith("messageResponse", "see", [
			"data:image/png;base64,AA",
		])
	})
})

describe("AnswerDispatcher.sendMessage — delivery order", () => {
	it.each([
		["abort", undefined],
		["abandoned", undefined],
		["abort", "followup"],
		["abandoned", "followup"],
	] as const)("rejects when %s becomes true while resolving content with pending %s", async (state, pendingAsk) => {
		const { dispatcher, resolveImages } = makeDispatcher()
		const { task, target } = fakeTarget(pendingAsk)
		resolveImages.mockImplementationOnce(async () => {
			task[state] = true
			return { text: "late message", images: [] }
		})

		const outcome = await dispatcher.sendMessage(target, "late message")

		expect({
			outcome,
			queued: task.messageQueueService.addMessage.mock.calls,
			answered: task.handleWebviewAskResponse.mock.calls,
		}).toMatchObject({
			outcome: { ok: false, error: { code: TaskCommandErrorCode.TaskUnavailable } },
			queued: [],
			answered: [],
		})
	})

	it("queues when the queue already has items, even with a pending followup", async () => {
		const { dispatcher } = makeDispatcher()
		const { task, target } = fakeTarget("followup")
		task.messageQueueService.isEmpty.mockReturnValue(false)

		await dispatcher.sendMessage(target, "x")

		expect(task.messageQueueService.addMessage).toHaveBeenCalledWith("x", undefined)
		expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
	})

	it("resumes a resume_task ask with the message after history checks", async () => {
		const { dispatcher, router } = makeDispatcher()
		const { task, target } = fakeTarget("resume_task")

		await dispatcher.sendMessage(target, "continue")

		expect(router.checkResumable).toHaveBeenCalledWith("t1", target.provider)
		expect(task.handleWebviewAskResponse).toHaveBeenCalledWith("messageResponse", "continue", undefined)
	})

	it("does not queue on a finished subtask", async () => {
		const { dispatcher } = makeDispatcher()
		const { task, target } = fakeTarget("resume_task", {
			parentTaskId: "parent",
			clineMessages: [{ type: "ask", ask: "completion_result" }],
		})

		expect(await dispatcher.sendMessage(target, "x")).toMatchObject({
			error: { code: TaskCommandErrorCode.ActionNotApplicable },
		})
		expect(task.messageQueueService.addMessage).not.toHaveBeenCalled()
	})

	it.each(["command_output", undefined] as const)("queues on %s", async (ask) => {
		const { dispatcher } = makeDispatcher()
		const { task, target } = fakeTarget(ask)

		await dispatcher.sendMessage(target, "x")

		expect(task.messageQueueService.addMessage).toHaveBeenCalled()
		expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
	})
})

describe("AnswerDispatcher controls and queries", () => {
	it("cancels with the target as expectedSession", async () => {
		const { dispatcher } = makeDispatcher()
		const { provider, target } = fakeTarget()

		await dispatcher.cancel(target)

		expect(provider.cancelTask).toHaveBeenCalledWith({ expectedSession: target.task })
	})

	it("clears the owning provider's task without releasing an awaiting parent", async () => {
		const { dispatcher } = makeDispatcher()
		const { provider, target } = fakeTarget("api_req_failed")

		expect(await dispatcher.clear(target)).toMatchObject({ ok: true })
		expect(provider.clearTask).toHaveBeenCalledExactlyOnceWith()
	})

	it.each([
		["followup", TaskStatus.Interactive],
		["resume_task", TaskStatus.Resumable],
		["completion_result", TaskStatus.Idle],
		["command_output", TaskStatus.Running],
		[undefined, TaskStatus.Running],
	] as const)("status for pending %s is %s", (ask, status) => {
		const { dispatcher } = makeDispatcher()
		const { target } = fakeTarget(ask)

		expect(dispatcher.status(target)).toEqual({
			taskId: "t1",
			ok: true,
			result: ask ? { status, pendingAsk: ask } : { status },
		})
	})

	it("reports the task's own stack fields and readiness", () => {
		const { dispatcher } = makeDispatcher()
		const { target } = fakeTarget()

		expect(dispatcher.stack(target)).toMatchObject({ result: { rootTaskId: "root", taskId: "t1" } })
		expect(dispatcher.ready(target)).toMatchObject({ result: { ready: true } })
	})
})
