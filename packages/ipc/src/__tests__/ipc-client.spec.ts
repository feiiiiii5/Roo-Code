import ipc from "node-ipc"

import { IpcMessageType, IpcOrigin, TaskCommandName } from "@roo-code/types"

import { IpcClient } from "../ipc-client.js"

vi.mock("node-ipc", () => ({
	default: { config: {}, of: {}, connectTo: vi.fn(), disconnect: vi.fn() },
}))

const clients: IpcClient[] = []

afterEach(() => {
	for (const client of clients) {
		client.disconnect()
	}
	clients.length = 0
	vi.clearAllMocks()
})

function setup() {
	const handlers = new Map<string, (payload?: unknown) => void>()
	const send = vi.fn()
	const connectTo = (id: string, _socketPath?: string, connected?: () => void) => {
		ipc.of[id] = {
			on: (event: string, handler: (payload?: unknown) => void) => handlers.set(event, handler),
			emit: send,
		} as unknown as (typeof ipc.of)[string]
		connected!()
	}
	vi.mocked(ipc.connectTo).mockImplementation(connectTo as typeof ipc.connectTo)
	const client = new IpcClient("test-socket", () => {})
	clients.push(client)
	handlers.get("connect")!()
	handlers.get("message")!({
		type: IpcMessageType.Ack,
		origin: IpcOrigin.Server,
		data: { clientId: "client-1", pid: 123, ppid: 12 },
	})
	return { client, handlers, send }
}

describe("IpcClient task controls", () => {
	it("sends a task message with destination, content and correlation", () => {
		const { client, send } = setup()
		client.sendTaskMessage("tab", "hello", ["image"], "request-1")
		expect(send).toHaveBeenCalledWith("message", {
			type: IpcMessageType.TaskCommand,
			origin: IpcOrigin.Client,
			clientId: "client-1",
			data: {
				commandName: TaskCommandName.SendMessage,
				data: { taskId: "tab", text: "hello", images: ["image"], requestId: "request-1" },
			},
		})
	})

	it("sends the answer meaning and optional feedback to the named task", () => {
		const { client, send } = setup()
		client.answerAsk("tab", "deny", "reason", ["image"], "request-2")
		expect(send).toHaveBeenCalledWith(
			"message",
			expect.objectContaining({
				data: {
					commandName: TaskCommandName.AnswerAsk,
					data: { taskId: "tab", answer: "deny", text: "reason", images: ["image"], requestId: "request-2" },
				},
			}),
		)
	})

	it("deletes a queued message only in the named task", () => {
		const { client, send } = setup()
		client.deleteQueuedMessage("tab", "queued-1", "request-3")
		expect(send).toHaveBeenCalledWith(
			"message",
			expect.objectContaining({
				data: {
					commandName: TaskCommandName.DeleteQueuedMessage,
					data: { taskId: "tab", messageId: "queued-1", requestId: "request-3" },
				},
			}),
		)
	})

	it("allows omitted optional message and answer content", () => {
		const { client, send } = setup()
		client.sendTaskMessage("tab")
		client.answerAsk("tab", "approve")
		expect(send.mock.calls.map(([, message]) => message.data)).toEqual([
			{ commandName: TaskCommandName.SendMessage, data: { taskId: "tab" } },
			{ commandName: TaskCommandName.AnswerAsk, data: { taskId: "tab", answer: "approve" } },
		])
	})

	it.each([true, false])("emits correlated command results with ok=%s", (ok) => {
		const { client, handlers } = setup()
		const listener = vi.fn()
		client.on(IpcMessageType.TaskCommandResult, listener)
		const result = {
			commandName: TaskCommandName.SendMessage,
			taskId: "tab",
			requestId: "request-4",
			ok,
			...(ok ? {} : { error: { code: "TaskUnavailable", message: "Task is stopping." } }),
		}
		handlers.get("message")!({ type: IpcMessageType.TaskCommandResult, origin: IpcOrigin.Server, data: result })
		expect(listener).toHaveBeenCalledWith(result)
	})
})
