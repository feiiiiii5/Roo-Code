import * as fs from "fs"
import * as path from "path"
import type { Mock } from "vitest"
import * as vscode from "vscode"
import { ClineProvider } from "../../core/webview/ClineProvider"

import { getVisibleProviderOrLog, registerCommands } from "../registerCommands"

vi.mock("execa", () => ({
	execa: vi.fn(),
}))

vi.mock("vscode", () => ({
	CodeActionKind: {
		QuickFix: { value: "quickfix" },
		RefactorRewrite: { value: "refactor.rewrite" },
	},
	commands: {
		registerCommand: vi.fn(() => ({ dispose: vi.fn() })),
	},
	window: {
		createTextEditorDecorationType: vi.fn().mockReturnValue({ dispose: vi.fn() }),
	},
	workspace: {
		workspaceFolders: [
			{
				uri: {
					fsPath: "/mock/workspace",
				},
			},
		],
	},
}))

vi.mock("../../core/webview/ClineProvider")

describe("getVisibleProviderOrLog", () => {
	let mockOutputChannel: vscode.OutputChannel

	beforeEach(() => {
		mockOutputChannel = {
			appendLine: vi.fn(),
			append: vi.fn(),
			clear: vi.fn(),
			hide: vi.fn(),
			name: "mock",
			replace: vi.fn(),
			show: vi.fn(),
			dispose: vi.fn(),
		}
		vi.clearAllMocks()
	})

	it("returns the visible provider if found", () => {
		const mockProvider = {} as ClineProvider
		;(ClineProvider.getVisibleInstance as Mock).mockReturnValue(mockProvider)

		const result = getVisibleProviderOrLog(mockOutputChannel)

		expect(result).toBe(mockProvider)
		expect(mockOutputChannel.appendLine).not.toHaveBeenCalled()
	})

	it("logs and returns undefined if no provider found", () => {
		;(ClineProvider.getVisibleInstance as Mock).mockReturnValue(undefined)

		const result = getVisibleProviderOrLog(mockOutputChannel)

		expect(result).toBeUndefined()
		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith("Cannot find any visible Roo Code instances.")
	})
})

describe("plus-button commands (SH-06)", () => {
	it.each([
		["roo-cline.plusButtonClicked", () => ClineProvider.getVisibleInstance as Mock],
		["roo-cline.sidebarPlusButtonClicked", () => ClineProvider.getInstanceForLocation as Mock],
		["roo-cline.editorPlusButtonClicked", () => ClineProvider.getInstanceForLocation as Mock],
	])("%s pops with releaseAwaitingParent: true", async (commandId, getMock) => {
		vi.clearAllMocks()
		const registered = new Map<string, (...args: unknown[]) => unknown>()
		;(vscode.commands.registerCommand as Mock).mockImplementation(
			(id: string, cb: (...args: unknown[]) => unknown) => {
				registered.set(id, cb)
				return { dispose: vi.fn() }
			},
		)
		const target = {
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			refreshWorkspace: vi.fn().mockResolvedValue(undefined),
			postMessageToWebview: vi.fn().mockResolvedValue(undefined),
		} as unknown as ClineProvider
		getMock().mockReturnValue(target)
		const context = { subscriptions: [] } as unknown as vscode.ExtensionContext
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel

		registerCommands({ context, outputChannel, provider: target })
		await registered.get(commandId)!()

		expect(target.removeClineFromStack).toHaveBeenCalledExactlyOnceWith({ releaseAwaitingParent: true })
	})
})

describe("title-bar command contributions (FR9)", () => {
	const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"))
	const menuItems = (menu: string) => manifest.contributes.menus[menu] as Array<{ command: string; when?: string }>

	it.each([
		["view/title", "sidebar"],
		["editor/title", "editor"],
	])("%s uses the %s-specific New Task, History and Settings commands", (menu, location) => {
		const commands = menuItems(menu).map((item) => item.command)
		expect(commands).toContain(`roo-cline.${location}PlusButtonClicked`)
		expect(commands).toContain(`roo-cline.${location}HistoryButtonClicked`)
		expect(commands).toContain(`roo-cline.${location}SettingsButtonClicked`)
		expect(commands).not.toContain("roo-cline.plusButtonClicked")
		expect(commands).not.toContain("roo-cline.historyButtonClicked")
		expect(commands).not.toContain("roo-cline.settingsButtonClicked")
	})

	it("location-specific commands are declared and hidden from the palette", () => {
		const declared = manifest.contributes.commands.map((command: { command: string }) => command.command)
		const hidden = menuItems("commandPalette")
		for (const location of ["sidebar", "editor"]) {
			for (const action of ["Plus", "History", "Settings"]) {
				const id = `roo-cline.${location}${action}ButtonClicked`
				expect(declared).toContain(id)
				expect(hidden).toContainEqual({ command: id, when: "false" })
			}
		}
		expect(declared).toContain("roo-cline.plusButtonClicked")
		expect(declared).toContain("roo-cline.historyButtonClicked")
		expect(declared).toContain("roo-cline.settingsButtonClicked")
	})
})
