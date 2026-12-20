import * as vscode from "vscode"

import { IpcMessageType, RooCodeEventName, TaskCommandErrorCode, TaskCommandName } from "@roo-code/types"

import { API } from "../api"
import { ClineProvider } from "../../core/webview/ClineProvider"
import { openClineInNewTab } from "../../activate/registerCommands"
import { resolveIncomingImages } from "../../core/webview/resolveIncomingImages"

const ipcHandlers = new Map<string, (...args: unknown[]) => Promise<void>>()
const sendCommandResult = vi.fn()

vi.mock("vscode")
vi.mock("../../core/webview/ClineProvider")
vi.mock("../../activate/registerCommands", () => ({ openClineInNewTab: vi.fn() }))
vi.mock("../../core/webview/resolveIncomingImages", () => ({
	resolveIncomingImages: vi.fn(async (_provider: unknown, payload: { text?: string; images?: string[] }) => ({
		text: payload.text ?? "",
		images: payload.images ?? [],
	})),
}))
vi.mock("@roo-code/ipc", () => ({
	IpcServer: vi.fn().mockImplementation(() => ({
		listen: vi.fn(),
		broadcast: vi.fn(),
		send: vi.fn(),
		sendCommandResult,
		on: (type: string, handler: (...args: unknown[]) => Promise<void>) => ipcHandlers.set(type, handler),
	})),
}))

function makeTask(taskId: string, pendingAsk?: string) {
	return {
		taskId,
		pendingAsk,
		abort: false,
		abandoned: false,
		isInitialized: true,
		rootTaskId: taskId,
		parentTaskId: undefined,
		clineMessages: [],
		handleWebviewAskResponse: vi.fn(),
		messageQueueService: { isEmpty: vi.fn().mockReturnValue(true), addMessage: vi.fn() },
	}
}

function makeProvider(task?: ReturnType<typeof makeTask>, history: Record<string, unknown>[] = []) {
	return {
		context: {} as vscode.ExtensionContext,
		isDisposed: false,
		on: vi.fn(),
		postMessageToWebview: vi.fn(),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
		cancelTask: vi.fn().mockResolvedValue(undefined),
		clearTask: vi.fn().mockResolvedValue(undefined),
		removeClineFromStack: vi.fn().mockResolvedValue(undefined),
		createTask: vi.fn().mockResolvedValue(makeTask("created")),
		createTaskWithHistoryItem: vi.fn().mockResolvedValue(undefined),
		getCurrentTask: vi.fn().mockReturnValue(task),
		getTaskHistoryItem: (id: string) => history.find((item) => item.id === id),
		taskHistoryStore: { getAll: () => history },
		viewLaunched: true,
	}
}

type FakeProvider = ReturnType<typeof makeProvider>
const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel

function setup(providers: FakeProvider[], socketPath?: string) {
	vi.mocked(ClineProvider.getActiveInstances).mockReturnValue(providers as unknown as ClineProvider[])
	vi.mocked(ClineProvider.onProviderCreated).mockReturnValue(() => {})
	return new API(outputChannel, providers[0] as unknown as ClineProvider, socketPath)
}

beforeEach(() => {
	vi.clearAllMocks()
	ipcHandlers.clear()
})

describe("API.resumeTask", () => {
	it("answers a live resume_task ask", async () => {
		const task = makeTask("t1", "resume_task")
		const api = setup([makeProvider(task)])

		expect(await api.resumeTask("t1")).toEqual({ taskId: "t1", ok: true })
		expect(task.handleWebviewAskResponse).toHaveBeenCalledWith("yesButtonClicked", undefined, undefined)
	})

	it("reopens a saved task that is not open", async () => {
		const newTab = makeProvider()
		vi.mocked(openClineInNewTab).mockResolvedValue(newTab as unknown as ClineProvider)
		const api = setup([makeProvider(undefined, [{ id: "saved" }])])

		expect(await api.resumeTask("saved")).toEqual({ taskId: "saved", ok: true, result: { reopened: true } })
		expect(newTab.createTaskWithHistoryItem).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ id: "saved" }),
		)
	})

	it("does not open a second tab while a reopen is in progress", async () => {
		let finish!: (provider: ClineProvider) => void
		vi.mocked(openClineInNewTab).mockImplementation(() => new Promise((resolve) => (finish = resolve)))
		const api = setup([makeProvider(undefined, [{ id: "saved" }])])

		const first = api.resumeTask("saved")
		expect(await api.resumeTask("saved")).toMatchObject({ ok: true, result: { reopened: true } })
		finish(makeProvider() as unknown as ClineProvider)
		await first

		expect(openClineInNewTab).toHaveBeenCalledOnce()
	})

	it("passes TaskUnavailable through without reopening", async () => {
		const stopping = { ...makeTask("t1", "resume_task"), abort: true }
		const api = setup([makeProvider(stopping, [{ id: "t1" }])])

		expect(await api.resumeTask("t1")).toMatchObject({ error: { code: TaskCommandErrorCode.TaskUnavailable } })
		expect(openClineInNewTab).not.toHaveBeenCalled()
	})
})

describe("API task controls", () => {
	it("routes answerAsk, cancelTask, clearTask and getTaskStatus to the named tab", async () => {
		const sidebar = makeProvider(makeTask("side", "tool"))
		const tabTask = makeTask("tab", "tool")
		const tab = makeProvider(tabTask)
		const api = setup([sidebar, tab])

		expect(await api.answerAsk("tab", "approve")).toEqual({ taskId: "tab", ok: true })
		expect(tabTask.handleWebviewAskResponse).toHaveBeenCalledWith("yesButtonClicked", undefined, undefined)
		expect(await api.getTaskStatus("tab")).toMatchObject({ ok: true, result: { pendingAsk: "tool" } })
		expect(await api.cancelTask("tab")).toMatchObject({ ok: true })
		expect(tab.cancelTask).toHaveBeenCalledWith({ expectedSession: tabTask })
		expect(await api.clearTask("tab")).toMatchObject({ ok: true })
		expect(tab.clearTask).toHaveBeenCalledExactlyOnceWith()
		expect(sidebar.cancelTask).not.toHaveBeenCalled()
		expect(sidebar.clearTask).not.toHaveBeenCalled()
	})

	it("startNewTask pops without releaseAwaitingParent (SH-06)", async () => {
		const sidebar = makeProvider(makeTask("child"))
		const api = setup([sidebar])

		expect(await api.startNewTask({ configuration: {}, text: "programmatic" })).toBe("created")
		expect(sidebar.removeClineFromStack).toHaveBeenCalledExactlyOnceWith()
	})

	it.each([
		["answerAsk", (api: API) => api.answerAsk("", "approve")],
		["cancelTask", (api: API) => api.cancelTask("")],
		["clearTask", (api: API) => api.clearTask("")],
		["resumeTask", (api: API) => api.resumeTask("")],
		["getTaskStatus", (api: API) => api.getTaskStatus("")],
		["getTaskStack", (api: API) => api.getTaskStack("")],
		["isTaskReady", (api: API) => api.isTaskReady("")],
	])("%s without a task id is TaskIdRequired and touches nothing", async (_name, call) => {
		const task = makeTask("only", "tool")
		const provider = makeProvider(task)
		const api = setup([provider])

		expect(await call(api)).toMatchObject({ ok: false, error: { code: TaskCommandErrorCode.TaskIdRequired } })
		expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
		expect(provider.cancelTask).not.toHaveBeenCalled()
		expect(provider.clearTask).not.toHaveBeenCalled()
	})

	it("registers task listeners once per provider", () => {
		const provider = makeProvider()
		setup([provider, provider])

		const created = provider.on.mock.calls.filter(([event]) => event === RooCodeEventName.TaskCreated)
		expect(created).toHaveLength(1)
	})
})

describe("API IPC task commands", () => {
	it("replies to the sender only, with requestId and commandName", async () => {
		const task = makeTask("t1")
		setup([makeProvider(task)], "/tmp/sock")

		await ipcHandlers.get(IpcMessageType.TaskCommand)!("client-1", {
			commandName: TaskCommandName.GetTaskStatus,
			data: { taskId: "t1", requestId: "r1" },
		})

		expect(sendCommandResult).toHaveBeenCalledWith("client-1", {
			requestId: "r1",
			commandName: TaskCommandName.GetTaskStatus,
			taskId: "t1",
			ok: true,
			result: { status: "running" },
		})
	})

	it("correlates an unexpected handler rejection through the IPC catch", async () => {
		const api = setup([makeProvider(makeTask("tab"))], "/tmp/sock")
		vi.spyOn(api, "getTaskStatus").mockRejectedValueOnce(new Error("unexpected status failure"))

		await ipcHandlers.get(IpcMessageType.TaskCommand)!("client-2", {
			commandName: TaskCommandName.GetTaskStatus,
			data: { taskId: "tab", requestId: "catch-request" },
		})

		expect(sendCommandResult).toHaveBeenCalledExactlyOnceWith("client-2", {
			commandName: TaskCommandName.GetTaskStatus,
			requestId: "catch-request",
			taskId: "tab",
			ok: false,
			error: {
				code: TaskCommandErrorCode.TaskUnavailable,
				message: "GetTaskStatus failed: unexpected status failure",
			},
		})
	})

	it.each(["abort", "abandoned"] as const)("rejects a message when the routed tab becomes %s", async (state) => {
		const sidebarTask = makeTask("sidebar", "followup")
		const tabTask = makeTask("tab")
		tabTask.messageQueueService.addMessage.mockReturnValue({ id: "queued" })
		setup([makeProvider(sidebarTask), makeProvider(tabTask)], "/tmp/sock")
		vi.mocked(resolveIncomingImages).mockImplementationOnce(async () => {
			tabTask[state] = true
			return { text: "late message", images: [] }
		})

		await ipcHandlers.get(IpcMessageType.TaskCommand)!("client-1", {
			commandName: TaskCommandName.SendMessage,
			data: { taskId: "tab", requestId: "race-request", text: "late message" },
		})

		expect(sidebarTask.handleWebviewAskResponse).not.toHaveBeenCalled()
		expect(sidebarTask.messageQueueService.addMessage).not.toHaveBeenCalled()
		expect({
			results: sendCommandResult.mock.calls,
			queued: tabTask.messageQueueService.addMessage.mock.calls,
		}).toMatchObject({
			results: [
				[
					"client-1",
					{
						commandName: TaskCommandName.SendMessage,
						requestId: "race-request",
						taskId: "tab",
						ok: false,
						error: { code: TaskCommandErrorCode.TaskUnavailable },
					},
				],
			],
			queued: [],
		})
	})

	it("replies with a failure when the history lookup throws", async () => {
		vi.mocked(openClineInNewTab).mockResolvedValue(makeProvider() as unknown as ClineProvider)
		const provider = makeProvider()
		provider.getTaskHistoryItem = () => {
			throw new Error("store broken")
		}
		setup([provider], "/tmp/sock")

		await ipcHandlers.get(IpcMessageType.TaskCommand)!("client-1", {
			commandName: TaskCommandName.ResumeTask,
			data: { taskId: "t1", requestId: "r2" },
		})

		expect(sendCommandResult).toHaveBeenCalledWith(
			"client-1",
			expect.objectContaining({
				requestId: "r2",
				ok: false,
				error: expect.objectContaining({ code: "TaskUnavailable" }),
			}),
		)
	})
})
