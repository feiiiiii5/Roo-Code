import * as fs from "fs"
import * as vscode from "vscode"

import { debugTiming, initTimingDiagnostics, isTimingEnabled } from "../debugTiming"

vi.mock("fs", () => ({ appendFileSync: vi.fn() }))

let settingValue = false
let configListener: ((event: { affectsConfiguration: (key: string) => boolean }) => void) | undefined

vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: vi.fn(() => ({ get: vi.fn(() => settingValue) })),
		onDidChangeConfiguration: vi.fn((listener) => {
			configListener = listener
			return { dispose: vi.fn() }
		}),
	},
}))

function init(onChange = vi.fn()) {
	const context = { subscriptions: [] as unknown[] } as unknown as vscode.ExtensionContext
	initTimingDiagnostics(context, onChange)
	return { context, onChange }
}

describe("debugTiming", () => {
	beforeEach(() => {
		vi.mocked(fs.appendFileSync).mockClear()
		settingValue = false
	})

	it("writes nothing while off", () => {
		init()
		debugTiming("[FLOW] test", { ms: 1 })
		expect(isTimingEnabled()).toBe(false)
		expect(fs.appendFileSync).not.toHaveBeenCalled()
	})

	it("writes one formatted line to roo-timing-debug.log while on", () => {
		settingValue = true
		init()
		debugTiming("[FLOW] test", { ms: 1 })
		const [file, line] = vi.mocked(fs.appendFileSync).mock.calls[0]
		expect(String(file)).toMatch(/roo-timing-debug\.log$/)
		expect(line).toMatch(/^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] \[FLOW\] test \{"ms":1\}\n$/)
	})

	it("swallows write failures", () => {
		settingValue = true
		init()
		vi.mocked(fs.appendFileSync).mockImplementationOnce(() => {
			throw new Error("EACCES")
		})
		expect(() => debugTiming("[FLOW] test")).not.toThrow()
	})

	it("updates the flag and calls onChange when the setting changes", () => {
		const { context, onChange } = init()
		expect(context.subscriptions).toHaveLength(1)

		settingValue = true
		configListener!({ affectsConfiguration: (key) => key === "roo-cline.timingDiagnostics.enabled" })
		expect(isTimingEnabled()).toBe(true)
		expect(onChange).toHaveBeenCalledTimes(1)

		configListener!({ affectsConfiguration: () => false })
		expect(onChange).toHaveBeenCalledTimes(1)
	})
})
