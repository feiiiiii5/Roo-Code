import { TaskCommandName, isTaskScopedCommandName, taskCommandResultSchema, taskCommandSchema } from "../ipc.js"

describe("IPC Types", () => {
	describe("TaskCommandName", () => {
		it("lists task-scoped commands and keeps window-scoped ones without a task id", () => {
			const scoped = [
				"CancelTask",
				"ResumeTask",
				"SendMessage",
				"DeleteQueuedMessage",
				"AnswerAsk",
				"ClearTask",
				"GetTaskStatus",
				"GetTaskStack",
				"IsTaskReady",
			]
			const windowScoped = ["StartNewTask", "CloseTask", "GetCommands", "GetModes", "GetModels"]

			scoped.forEach((name) => expect(isTaskScopedCommandName(name)).toBe(true))
			windowScoped.forEach((name) => expect(isTaskScopedCommandName(name)).toBe(false))
		})
	})

	describe("taskCommandSchema", () => {
		it("accepts ResumeTask with an object payload", () => {
			const result = taskCommandSchema.safeParse({
				commandName: TaskCommandName.ResumeTask,
				data: { taskId: "task-123", requestId: "r1" },
			})

			expect(result.success).toBe(true)
		})

		it.each([
			[TaskCommandName.ResumeTask, "task-123"],
			[TaskCommandName.CancelTask, undefined],
			[TaskCommandName.SendMessage, { text: "hi" }],
			[TaskCommandName.DeleteQueuedMessage, "msg-abc-123"],
			[TaskCommandName.ClearTask, { taskId: "" }],
		])("rejects the legacy or id-less %s shape", (commandName, data) => {
			expect(taskCommandSchema.safeParse({ commandName, data }).success).toBe(false)
		})

		it("validates DeleteQueuedMessage with taskId and messageId", () => {
			expect(
				taskCommandSchema.safeParse({
					commandName: TaskCommandName.DeleteQueuedMessage,
					data: { taskId: "t", messageId: "m" },
				}).success,
			).toBe(true)
		})

		it("validates AnswerAsk meanings", () => {
			const parse = (answer: string) =>
				taskCommandSchema.safeParse({ commandName: TaskCommandName.AnswerAsk, data: { taskId: "t", answer } })

			expect(parse("approve").success).toBe(true)
			expect(parse("terminalAbort").success).toBe(true)
			expect(parse("declineRetry").success).toBe(false)
			expect(parse("newTask").success).toBe(false)
		})
	})

	describe("taskCommandResultSchema", () => {
		it("accepts success and failure replies", () => {
			expect(
				taskCommandResultSchema.safeParse({
					commandName: "GetTaskStatus",
					taskId: "t",
					ok: true,
					result: { status: "idle" },
				}).success,
			).toBe(true)
			expect(
				taskCommandResultSchema.safeParse({
					commandName: "SendMessage",
					ok: false,
					error: { code: "TaskIdRequired", message: "required" },
				}).success,
			).toBe(true)
		})
	})
})
