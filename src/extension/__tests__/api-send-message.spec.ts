import * as vscode from "vscode"

import { TaskCommandErrorCode } from "@roo-code/types"

import { API } from "../api"
import { ClineProvider } from "../../core/webview/ClineProvider"

vi.mock("vscode")
vi.mock("../../core/webview/ClineProvider")
vi.mock("../../core/webview/resolveIncomingImages", () => ({
	resolveIncomingImages: vi.fn(async (_provider: unknown, payload: { text?: string; images?: string[] }) => ({
		text: payload.text ?? "",
		images: payload.images ?? [],
	})),
}))

function makeTask(taskId: string, pendingAsk?: string) {
	return {
		taskId,
		pendingAsk,
		abort: false,
		abandoned: false,
		clineMessages: [],
		handleWebviewAskResponse: vi.fn(),
		messageQueueService: {
			isEmpty: vi.fn().mockReturnValue(true),
			addMessage: vi.fn().mockReturnValue({ id: "q1" }),
		},
	}
}

function makeProvider(task?: ReturnType<typeof makeTask>) {
	return {
		context: {} as vscode.ExtensionContext,
		isDisposed: false,
		on: vi.fn(),
		postMessageToWebview: vi.fn(),
		getCurrentTask: vi.fn().mockReturnValue(task),
		getTaskHistoryItem: vi.fn().mockReturnValue(undefined),
		taskHistoryStore: { getAll: () => [] },
		viewLaunched: true,
	} as unknown as ClineProvider
}

describe("API.sendMessage", () => {
	const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel

	function setup(providers: ClineProvider[]) {
		vi.mocked(ClineProvider.getActiveInstances).mockReturnValue(providers)
		vi.mocked(ClineProvider.onProviderCreated).mockReturnValue(() => {})
		return new API(outputChannel, providers[0])
	}

	it("delivers to the named editor-tab task, not the sidebar task", async () => {
		const sidebarTask = makeTask("sidebar", "followup")
		const tabTask = makeTask("tab", "followup")
		const api = setup([makeProvider(sidebarTask), makeProvider(tabTask)])

		const outcome = await api.sendMessage("tab", "  hello  ")

		expect(outcome).toEqual({ taskId: "tab", ok: true })
		expect(tabTask.handleWebviewAskResponse).toHaveBeenCalledWith("messageResponse", "hello", undefined)
		expect(sidebarTask.handleWebviewAskResponse).not.toHaveBeenCalled()
	})

	it("never posts to a webview", async () => {
		const sidebar = makeProvider(makeTask("t1", "followup"))
		const api = setup([sidebar])

		await api.sendMessage("t1", "hi")

		expect(sidebar.postMessageToWebview).not.toHaveBeenCalled()
	})

	it.each([undefined, ""])("rejects a missing task id (%s) without touching any task", async (taskId) => {
		const task = makeTask("only", "followup")
		const api = setup([makeProvider(task)])

		const outcome = await api.sendMessage(taskId as unknown as string, "hi")

		expect(outcome).toMatchObject({ ok: false, error: { code: TaskCommandErrorCode.TaskIdRequired } })
		expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
		expect(task.messageQueueService.addMessage).not.toHaveBeenCalled()
	})

	it("reports TaskNotFound for an unknown id and leaves the sidebar task unchanged", async () => {
		const task = makeTask("sidebar", "followup")
		const api = setup([makeProvider(task)])

		const outcome = await api.sendMessage("missing", "hi")

		expect(outcome).toMatchObject({
			ok: false,
			taskId: "missing",
			error: { code: TaskCommandErrorCode.TaskNotFound },
		})
		expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
	})

	it("rejects empty content as InvalidInput", async () => {
		const api = setup([makeProvider(makeTask("t1", "followup"))])

		expect(await api.sendMessage("t1", "   ")).toMatchObject({
			ok: false,
			error: { code: TaskCommandErrorCode.InvalidInput },
		})
	})

	it("queues while the task is running", async () => {
		const task = makeTask("t1")
		const api = setup([makeProvider(task)])

		expect(await api.sendMessage("t1", "later")).toEqual({ taskId: "t1", ok: true })
		expect(task.messageQueueService.addMessage).toHaveBeenCalledWith("later", undefined)
		expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
	})
})
