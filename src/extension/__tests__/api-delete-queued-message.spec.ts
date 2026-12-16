import * as vscode from "vscode"

import { TaskCommandErrorCode } from "@roo-code/types"

import { API } from "../api"
import { ClineProvider } from "../../core/webview/ClineProvider"

vi.mock("vscode")
vi.mock("../../core/webview/ClineProvider")

describe("API.deleteQueuedMessage", () => {
	function setup() {
		const sidebarRemove = vi.fn().mockReturnValue(true)
		const tabRemove = vi.fn().mockReturnValue(true)
		const provider = (taskId: string, removeMessage: ReturnType<typeof vi.fn>) =>
			({
				context: {},
				isDisposed: false,
				on: vi.fn(),
				getCurrentTask: () => ({
					taskId,
					abort: false,
					abandoned: false,
					messageQueueService: { removeMessage },
				}),
			}) as unknown as ClineProvider
		const providers = [provider("sidebar", sidebarRemove), provider("tab", tabRemove)]

		vi.mocked(ClineProvider.getActiveInstances).mockReturnValue(providers)
		vi.mocked(ClineProvider.onProviderCreated).mockReturnValue(() => {})

		const api = new API({ appendLine: vi.fn() } as unknown as vscode.OutputChannel, providers[0])
		return { api, sidebarRemove, tabRemove }
	}

	it("removes the message only from the named task", async () => {
		const { api, sidebarRemove, tabRemove } = setup()

		expect(await api.deleteQueuedMessage("tab", "msg-1")).toEqual({ taskId: "tab", ok: true })
		expect(tabRemove).toHaveBeenCalledWith("msg-1")
		expect(sidebarRemove).not.toHaveBeenCalled()
	})

	it("reports an unknown message id as InvalidInput", async () => {
		const { api, tabRemove } = setup()
		tabRemove.mockReturnValue(false)

		expect(await api.deleteQueuedMessage("tab", "nope")).toMatchObject({
			ok: false,
			error: { code: TaskCommandErrorCode.InvalidInput },
		})
	})

	it("requires a task id", async () => {
		const { api, sidebarRemove, tabRemove } = setup()

		expect(await api.deleteQueuedMessage("", "msg-1")).toMatchObject({
			ok: false,
			error: { code: TaskCommandErrorCode.TaskIdRequired },
		})
		expect(sidebarRemove).not.toHaveBeenCalled()
		expect(tabRemove).not.toHaveBeenCalled()
	})
})
