import { Task } from "../Task"

function makeTask() {
	const task = Object.create(Task.prototype) as Task
	Object.assign(task as any, {
		abort: false,
		lifecycleAbortController: new AbortController(),
		clineMessages: [],
		lastMessageTs: undefined,
		addToClineMessages: vi.fn(async () => {}),
		saveClineMessages: vi.fn(async () => {}),
		updateClineMessage: vi.fn(async () => {}),
		cancelAutoApprovalTimeout: vi.fn(),
		checkpointSave: vi.fn(async () => {}),
		emit: vi.fn(),
		providerRef: { deref: () => undefined },
	})
	return task
}

describe("Task.pendingAsk", () => {
	it("is set as soon as ask() blocks and cleared when it is answered", async () => {
		const { MessageQueueService } = await import("../../message-queue/MessageQueueService")
		const task = makeTask()
		;(task as any).messageQueueService = new MessageQueueService()

		expect(task.pendingAsk).toBeUndefined()
		const pending = task.ask("followup", "Q?", false)
		await vi.waitFor(() => expect(task.pendingAsk).toBe("followup"))

		task.handleWebviewAskResponse("messageResponse", "A")
		await pending

		expect(task.pendingAsk).toBeUndefined()
	})

	it("is not cleared by a superseded ask once a newer ask owns it", async () => {
		const { MessageQueueService } = await import("../../message-queue/MessageQueueService")
		const task = makeTask()
		;(task as any).messageQueueService = new MessageQueueService()

		const first = task.ask("followup", "first", false)
		await vi.waitFor(() => expect(task.pendingAsk).toBe("followup"))
		const firstOutcome = expect(first).rejects.toMatchObject({ name: "AskIgnoredError" })

		await new Promise((resolve) => setTimeout(resolve, 2))
		const second = task.ask("followup", "second", false)
		await firstOutcome
		expect(task.pendingAsk).toBe("followup")

		task.handleWebviewAskResponse("messageResponse", "A")
		await second
		expect(task.pendingAsk).toBeUndefined()
	})
})
