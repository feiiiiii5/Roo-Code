import { IpcMessageType, IpcOrigin, TaskCommandErrorCode, TaskCommandName } from "@roo-code/types"

import { IpcServer } from "../ipc-server.js"

vi.mock("node-ipc", () => ({ default: { config: {}, serve: vi.fn(), server: { start: vi.fn(), emit: vi.fn() } } }))

function setup() {
	const server = new IpcServer("/tmp/test.sock", () => {})
	const results: unknown[] = []
	const commands: unknown[] = []
	vi.spyOn(server, "sendCommandResult").mockImplementation((_clientId, result) => void results.push(result))
	server.on(IpcMessageType.TaskCommand, (_clientId, command) => commands.push(command))
	const deliver = (data: unknown) =>
		(server as unknown as { onMessage: (data: unknown) => void }).onMessage({
			type: IpcMessageType.TaskCommand,
			origin: IpcOrigin.Client,
			clientId: "c1",
			data,
		})
	return { deliver, results, commands }
}

describe("IpcServer task command validation", () => {
	it.each([
		[{ commandName: TaskCommandName.ResumeTask, data: "legacy-id" }],
		[{ commandName: TaskCommandName.CancelTask }],
		[{ commandName: TaskCommandName.SendMessage, data: { text: "hi", requestId: "r9" } }],
		[{ commandName: TaskCommandName.AnswerAsk, data: { answer: "bogus" } }],
	])("replies TaskIdRequired before other payload checks: %o", (command) => {
		const { deliver, results, commands } = setup()

		deliver(command)

		expect(commands).toHaveLength(0)
		expect(results).toEqual([
			expect.objectContaining({
				commandName: command.commandName,
				ok: false,
				error: expect.objectContaining({ code: TaskCommandErrorCode.TaskIdRequired }),
			}),
		])
	})

	it("echoes a readable requestId on rejection", () => {
		const { deliver, results } = setup()

		deliver({ commandName: TaskCommandName.SendMessage, data: { requestId: "r9" } })

		expect(results[0]).toMatchObject({ requestId: "r9" })
	})

	it("replies InvalidInput with the requestId when the rest of the payload is invalid", () => {
		const { deliver, results, commands } = setup()

		deliver({ commandName: TaskCommandName.AnswerAsk, data: { taskId: "t", requestId: "r1", answer: "bogus" } })

		expect(commands).toHaveLength(0)
		expect(results[0]).toMatchObject({
			requestId: "r1",
			taskId: "t",
			ok: false,
			error: { code: TaskCommandErrorCode.InvalidInput },
		})
	})

	it("forwards valid commands without replying itself", () => {
		const { deliver, results, commands } = setup()

		deliver({ commandName: TaskCommandName.GetTaskStatus, data: { taskId: "t" } })
		deliver({ commandName: TaskCommandName.GetModes })

		expect(commands).toHaveLength(2)
		expect(results).toHaveLength(0)
	})

	it("drops a command whose name is unreadable", () => {
		const { deliver, results, commands } = setup()

		deliver({ data: { taskId: "t" } })

		expect(commands).toHaveLength(0)
		expect(results).toHaveLength(0)
	})
})
