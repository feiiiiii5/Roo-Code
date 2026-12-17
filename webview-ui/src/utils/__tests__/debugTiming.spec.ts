import { vscode } from "../vscode"
import { setWebviewTimingEnabled, webviewDebugTiming, webviewDebugTimingAfterPaint } from "../debugTiming"

vi.mock("../vscode", () => ({ vscode: { postMessage: vi.fn() } }))

describe("webview debugTiming", () => {
	beforeEach(() => {
		vi.mocked(vscode.postMessage).mockClear()
		setWebviewTimingEnabled(false)
	})

	it("posts nothing and schedules no frame while off", () => {
		const rafSpy = vi.spyOn(window, "requestAnimationFrame")
		webviewDebugTiming("state received")
		webviewDebugTimingAfterPaint("state painted", Date.now())
		expect(vscode.postMessage).not.toHaveBeenCalled()
		expect(rafSpy).not.toHaveBeenCalled()
		rafSpy.mockRestore()
	})

	it("posts a debugTimingLog entry carrying the webview `at` while on", () => {
		setWebviewTimingEnabled(true)
		webviewDebugTiming("state merged", { mergeMs: 3 })
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "debugTimingLog",
			text: "state merged",
			values: { at: expect.any(Number), mergeMs: 3 },
		})
	})
})
