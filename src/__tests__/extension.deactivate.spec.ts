// cd src && npx vitest run __tests__/extension.deactivate.spec.ts

import type * as vscode from "vscode"

const mockDisposeAll = vi.hoisted(() => vi.fn())
const mockMcpCleanup = vi.hoisted(() => vi.fn())
const mockTerminalCleanup = vi.hoisted(() => vi.fn())

vi.mock("vscode", () => ({
	window: {
		createOutputChannel: vi.fn().mockReturnValue({
			appendLine: vi.fn(),
		}),
		registerWebviewViewProvider: vi.fn(),
		registerUriHandler: vi.fn(),
		tabGroups: {
			onDidChangeTabs: vi.fn(),
		},
		onDidChangeActiveTextEditor: vi.fn(),
	},
	workspace: {
		registerTextDocumentContentProvider: vi.fn(),
		getConfiguration: vi.fn().mockReturnValue({
			get: vi.fn().mockReturnValue([]),
		}),
		onDidChangeConfiguration: vi.fn().mockReturnValue({ dispose: vi.fn() }),
		createFileSystemWatcher: vi.fn().mockReturnValue({
			onDidCreate: vi.fn(),
			onDidChange: vi.fn(),
			onDidDelete: vi.fn(),
			dispose: vi.fn(),
		}),
		onDidChangeWorkspaceFolders: vi.fn(),
	},
	languages: {
		registerCodeActionsProvider: vi.fn(),
	},
	commands: {
		executeCommand: vi.fn(),
	},
	env: {
		language: "en",
	},
	ExtensionMode: {
		Production: 1,
	},
}))

vi.mock("@dotenvx/dotenvx", () => ({
	config: vi.fn(),
}))

vi.mock("fs", () => ({
	existsSync: vi.fn().mockReturnValue(false),
}))

vi.mock("../shared/package", () => ({
	Package: {
		name: "test-extension",
		outputChannel: "Test Output",
		version: "1.0.0",
	},
}))

vi.mock("../shared/language", () => ({
	formatLanguage: vi.fn().mockReturnValue("en"),
}))

vi.mock("../core/config/ContextProxy", () => ({
	ContextProxy: {
		getInstance: vi.fn().mockResolvedValue({
			getValue: vi.fn(),
			setValue: vi.fn(),
			getValues: vi.fn().mockReturnValue({}),
			getProviderSettings: vi.fn().mockReturnValue({}),
		}),
	},
}))

vi.mock("../integrations/editor/DiffViewProvider", () => ({
	DIFF_VIEW_URI_SCHEME: "test-diff-scheme",
}))

vi.mock("../integrations/terminal/TerminalRegistry", () => ({
	TerminalRegistry: {
		initialize: vi.fn(),
		cleanup: mockTerminalCleanup,
	},
}))

vi.mock("../services/mcp/McpServerManager", () => ({
	McpServerManager: {
		cleanup: mockMcpCleanup,
		getInstance: vi.fn().mockResolvedValue(null),
		unregisterProvider: vi.fn(),
	},
}))

vi.mock("../core/task-persistence/TaskHistoryStore", () => ({
	TaskHistoryStore: {
		disposeAll: mockDisposeAll,
	},
}))

vi.mock("../services/code-index/manager", () => ({
	CodeIndexManager: {
		getInstance: vi.fn().mockReturnValue(null),
	},
}))

vi.mock("../utils/migrateSettings", () => ({
	migrateSettings: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../utils/autoImportSettings", () => ({
	autoImportSettings: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../extension/api", () => ({
	API: vi.fn().mockImplementation(() => ({})),
}))

vi.mock("../activate", () => ({
	handleUri: vi.fn(),
	registerCommands: vi.fn(),
	registerCodeActions: vi.fn(),
	registerTerminalActions: vi.fn(),
	CodeActionProvider: vi.fn().mockImplementation(() => ({
		providedCodeActionKinds: [],
	})),
}))

vi.mock("../i18n", () => ({
	initializeI18n: vi.fn(),
	t: vi.fn((key) => key),
}))

vi.mock("../core/webview/ClineProvider", () => {
	const mockInstance = {
		resolveWebviewView: vi.fn(),
		postMessageToWebview: vi.fn(),
		postStateToWebview: vi.fn(),
		postStateToWebviewWithoutClineMessages: vi.fn(),
		getState: vi.fn().mockResolvedValue({}),
		providerSettingsManager: {},
		contextProxy: { getGlobalState: vi.fn() },
		customModesManager: {},
	}
	return {
		ClineProvider: Object.assign(
			vi.fn().mockImplementation(() => mockInstance),
			{
				getActiveInstances: vi.fn().mockReturnValue([]),
				getVisibleInstance: vi.fn().mockReturnValue(mockInstance),
				sideBarId: "roo-cline-sidebar",
			},
		),
	}
})

vi.mock("../api/providers/fetchers/modelCache", () => ({
	getModels: vi.fn().mockResolvedValue([]),
	initializeModelCacheRefresh: vi.fn(),
}))

describe("extension.ts deactivate()", () => {
	beforeEach(() => {
		mockDisposeAll.mockReset()
		mockMcpCleanup.mockReset()
		mockTerminalCleanup.mockReset()
	})

	it("starts TaskHistoryStore.disposeAll() first, overlaps other teardown, and awaits it before resolving", async () => {
		const callOrder: string[] = []
		let resolveDisposeAll!: () => void
		mockDisposeAll.mockImplementation(() => {
			callOrder.push("disposeAll:start")
			return new Promise<void>((resolve) => {
				resolveDisposeAll = () => {
					callOrder.push("disposeAll:resolve")
					resolve()
				}
			})
		})
		mockMcpCleanup.mockImplementation(async () => {
			callOrder.push("mcpCleanup")
		})
		mockTerminalCleanup.mockImplementation(() => {
			callOrder.push("terminalCleanup")
		})

		const mockContext = {
			extensionPath: "/test/path",
			globalState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn(),
			},
			subscriptions: [],
		} as unknown as vscode.ExtensionContext

		const { activate, deactivate } = await import("../extension")
		await activate(mockContext)

		let deactivated = false
		const deactivatePromise = deactivate().then(() => {
			deactivated = true
		})

		// Let MCP cleanup and TerminalRegistry cleanup run while disposeAll() is still pending.
		await new Promise((resolve) => setImmediate(resolve))
		expect(callOrder).toEqual(["disposeAll:start", "mcpCleanup", "terminalCleanup"])
		expect(deactivated).toBe(false)

		resolveDisposeAll()
		await deactivatePromise
		expect(deactivated).toBe(true)
		expect(callOrder).toEqual(["disposeAll:start", "mcpCleanup", "terminalCleanup", "disposeAll:resolve"])
	})

	it("still awaits task-history disposal before rejecting when MCP cleanup rejects", async () => {
		const callOrder: string[] = []
		let resolveDisposeAll!: () => void
		const mcpError = new Error("MCP cleanup failed")
		mockDisposeAll.mockImplementation(() => {
			callOrder.push("disposeAll:start")
			return new Promise<void>((resolve) => {
				resolveDisposeAll = () => {
					callOrder.push("disposeAll:resolve")
					resolve()
				}
			})
		})
		mockMcpCleanup.mockImplementation(async () => {
			callOrder.push("mcpCleanup")
			throw mcpError
		})
		mockTerminalCleanup.mockImplementation(() => {
			callOrder.push("terminalCleanup")
		})

		const mockContext = {
			extensionPath: "/test/path",
			globalState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn(),
			},
			subscriptions: [],
		} as unknown as vscode.ExtensionContext

		const { activate, deactivate } = await import("../extension")
		await activate(mockContext)

		let outcome: unknown
		let settled = false
		const deactivatePromise = deactivate().then(
			(value) => {
				settled = true
				outcome = value
			},
			(error) => {
				settled = true
				outcome = error
			},
		)

		await new Promise((resolve) => setImmediate(resolve))
		expect(callOrder).toEqual(["disposeAll:start", "mcpCleanup"])
		expect(settled).toBe(false)

		resolveDisposeAll()
		await deactivatePromise
		expect(settled).toBe(true)
		expect(outcome).toBe(mcpError)
		expect(callOrder).toEqual(["disposeAll:start", "mcpCleanup", "disposeAll:resolve"])
	})

	it("still awaits task-history disposal before rejecting when terminal cleanup throws", async () => {
		const callOrder: string[] = []
		let resolveDisposeAll!: () => void
		const terminalError = new Error("Terminal cleanup failed")
		mockDisposeAll.mockImplementation(() => {
			callOrder.push("disposeAll:start")
			return new Promise<void>((resolve) => {
				resolveDisposeAll = () => {
					callOrder.push("disposeAll:resolve")
					resolve()
				}
			})
		})
		mockMcpCleanup.mockImplementation(async () => {
			callOrder.push("mcpCleanup")
		})
		mockTerminalCleanup.mockImplementation(() => {
			callOrder.push("terminalCleanup")
			throw terminalError
		})

		const mockContext = {
			extensionPath: "/test/path",
			globalState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn(),
			},
			subscriptions: [],
		} as unknown as vscode.ExtensionContext

		const { activate, deactivate } = await import("../extension")
		await activate(mockContext)

		let outcome: unknown
		let settled = false
		const deactivatePromise = deactivate().then(
			(value) => {
				settled = true
				outcome = value
			},
			(error) => {
				settled = true
				outcome = error
			},
		)

		await new Promise((resolve) => setImmediate(resolve))
		expect(callOrder).toEqual(["disposeAll:start", "mcpCleanup", "terminalCleanup"])
		expect(settled).toBe(false)

		resolveDisposeAll()
		await deactivatePromise
		expect(settled).toBe(true)
		expect(outcome).toBe(terminalError)
		expect(callOrder).toEqual(["disposeAll:start", "mcpCleanup", "terminalCleanup", "disposeAll:resolve"])
	})
})
