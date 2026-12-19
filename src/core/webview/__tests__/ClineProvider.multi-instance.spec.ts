// npx vitest core/webview/__tests__/ClineProvider.multi-instance.spec.ts

import * as fs from "fs"
import * as path from "path"
import * as vscode from "vscode"
import { ClineProvider } from "../ClineProvider"
import { registerCommands } from "../../../activate/registerCommands"
import { ContextProxy } from "../../config/ContextProxy"
import { webviewMessageHandler } from "../webviewMessageHandler"
import { t } from "../../../i18n"

const registeredCommands = vi.hoisted(() => new Map<string, (...args: any[]) => unknown>())

vi.mock("vscode", () => ({
	ExtensionContext: vi.fn(),
	OutputChannel: vi.fn(),
	WebviewView: vi.fn(),
	Uri: { joinPath: vi.fn(), file: vi.fn() },
	CodeActionKind: { QuickFix: { value: "quickfix" }, RefactorRewrite: { value: "refactor.rewrite" } },
	commands: {
		executeCommand: vi.fn().mockResolvedValue(undefined),
		registerCommand: vi.fn((id: string, callback: (...args: any[]) => unknown) => {
			registeredCommands.set(id, callback)
			return { dispose: vi.fn() }
		}),
	},
	window: {
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
		showErrorMessage: vi.fn(),
		onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
		createTextEditorDecorationType: vi.fn(() => ({ dispose: vi.fn() })),
	},
	workspace: {
		getConfiguration: vi.fn().mockReturnValue({ get: vi.fn().mockReturnValue([]), update: vi.fn() }),
		onDidChangeConfiguration: vi.fn().mockImplementation(() => ({ dispose: vi.fn() })),
		onDidSaveTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		onDidChangeTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		onDidOpenTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		onDidCloseTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
	},
	env: { uriScheme: "vscode", language: "en", appName: "Visual Studio Code" },
	ExtensionMode: { Production: 1, Development: 2, Test: 3 },
	ConfigurationTarget: { Global: 1 },
	version: "1.85.0",
}))

vi.mock("../../task/Task", () => ({
	Task: vi.fn().mockImplementation((options) => ({ taskId: options.taskId || "task", emit: vi.fn() })),
}))
vi.mock("../../prompts/sections/custom-instructions")
vi.mock("../../../utils/safeWriteJson")
vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn().mockReturnValue({ getModel: vi.fn().mockReturnValue({ id: "model" }) }),
}))
vi.mock("../../../integrations/workspace/WorkspaceTracker", () => ({
	default: vi.fn().mockImplementation(() => ({ initializeFilePaths: vi.fn(), dispose: vi.fn() })),
}))
vi.mock("../../../shared/modes", () => ({
	modes: [
		{ slug: "code", name: "Code", roleDefinition: "", groups: [] },
		{ slug: "architect", name: "Architect", roleDefinition: "", groups: [] },
	],
	getModeBySlug: vi.fn().mockImplementation((slug: string) => ({ slug, name: slug, roleDefinition: "", groups: [] })),
	defaultModeSlug: "code",
}))
vi.mock("../../prompts/system", () => ({ SYSTEM_PROMPT: vi.fn().mockResolvedValue("prompt"), codeMode: "code" }))
vi.mock("../../../api/providers/fetchers/modelCache", () => ({
	getModels: vi.fn().mockResolvedValue({}),
	flushModels: vi.fn(),
	getModelsFromCache: vi.fn().mockReturnValue(undefined),
}))
vi.mock("p-wait-for", () => ({ default: vi.fn().mockImplementation(async () => Promise.resolve()) }))
vi.mock("fs/promises", () => ({
	mkdir: vi.fn().mockResolvedValue(undefined),
	writeFile: vi.fn().mockResolvedValue(undefined),
	readFile: vi.fn().mockResolvedValue(""),
	readdir: vi.fn().mockResolvedValue([]),
	unlink: vi.fn().mockResolvedValue(undefined),
	rmdir: vi.fn().mockResolvedValue(undefined),
	access: vi.fn().mockResolvedValue(undefined),
	rm: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("../../../utils/storage", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../utils/storage")>()
	return {
		...actual,
		getStorageBasePath: vi.fn().mockImplementation((defaultPath: string) => defaultPath),
		getSettingsDirectoryPath: vi.fn().mockResolvedValue("/test/settings/path"),
		getTaskDirectoryPath: vi.fn().mockResolvedValue("/test/task/path"),
	}
})

type Backing = { globalState: Record<string, unknown>; secrets: Record<string, string | undefined> }

function createContext(backing: Backing): vscode.ExtensionContext {
	return {
		extensionPath: "/test/path",
		extensionUri: {} as vscode.Uri,
		globalState: {
			get: vi.fn().mockImplementation((key: string) => backing.globalState[key]),
			update: vi.fn().mockImplementation((key: string, value: unknown) => {
				backing.globalState[key] = value
				return Promise.resolve()
			}),
			keys: vi.fn().mockImplementation(() => Object.keys(backing.globalState)),
		},
		secrets: {
			get: vi.fn().mockImplementation((key: string) => backing.secrets[key]),
			store: vi.fn().mockImplementation((key: string, value: string | undefined) => {
				backing.secrets[key] = value
				return Promise.resolve()
			}),
			delete: vi.fn().mockImplementation((key: string) => {
				delete backing.secrets[key]
				return Promise.resolve()
			}),
		},
		workspaceState: {
			get: vi.fn().mockReturnValue(undefined),
			update: vi.fn().mockResolvedValue(undefined),
			keys: vi.fn().mockReturnValue([]),
		},
		subscriptions: [],
		extension: { packageJSON: { version: "1.0.0" } },
		globalStorageUri: { fsPath: "/test/storage/path" },
	} as unknown as vscode.ExtensionContext
}

// Allow a few macrotasks for chained shared writes to re-post.
const flushTimers = async () => {
	for (let iter = 0; iter < 3; iter++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const outputChannel = { appendLine: vi.fn(), clear: vi.fn(), dispose: vi.fn() } as unknown as vscode.OutputChannel

function createView(visible = true) {
	return {
		webview: {
			postMessage: vi.fn().mockResolvedValue(true),
			html: "",
			options: {},
			onDidReceiveMessage: vi.fn(() => ({ dispose: vi.fn() })),
			asWebviewUri: vi.fn(),
			cspSource: "vscode-webview://test",
		},
		visible,
		onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
		onDidChangeVisibility: vi.fn(() => ({ dispose: vi.fn() })),
	} as unknown as vscode.WebviewView
}

describe("ClineProvider - multiple Roo views", () => {
	let backing: Backing
	let context: vscode.ExtensionContext
	let contextProxy: ContextProxy
	let created: ClineProvider[]

	const createProvider = (renderContext: "sidebar" | "editor" = "editor") => {
		const provider = new ClineProvider(context, outputChannel, renderContext, contextProxy)
		provider.getMcpHub = vi.fn().mockReturnValue({ getAllServers: vi.fn().mockReturnValue([]) }) as any
		created.push(provider)
		return provider
	}

	const restart = async () => {
		context = createContext(backing)
		contextProxy = new ContextProxy(context)
		await contextProxy.initialize()
	}

	beforeEach(async () => {
		vi.clearAllMocks()
		created = []
		backing = { globalState: {}, secrets: {} }
		await restart()
	})

	afterEach(async () => {
		for (const provider of created) {
			await provider.dispose().catch(() => {})
		}
	})

	describe("seeds (D1, D2)", () => {
		it("first use: a view starts with today's defaults", async () => {
			const view = createProvider()
			const state = await view.getState()
			expect(state.mode).toBe("code")
			expect(state.autoApprovalEnabled).toBe(false)
			expect(state.alwaysAllowWrite).toBe(false)
		})

		it.each(["sidebar", "editor"] as const)("a %s mode change does not change another view", async (role) => {
			const viewA = createProvider(role)
			const viewB = createProvider(role === "sidebar" ? "editor" : "sidebar")

			await viewA.handleModeSwitch("architect")

			expect((await viewA.getState()).mode).toBe("architect")
			expect((await viewB.getState()).mode).toBe("code")
		})

		it("a new view copies the latest mode and the latest profile separately", async () => {
			const viewA = createProvider()
			const viewB = createProvider()

			await viewA.setInstanceMode("architect", { seed: true })
			await viewB.setInstanceApiConfig("profile-b", { apiProvider: "openai" }, { seed: true })

			const viewC = createProvider()
			const state = await viewC.getState()
			expect(state.mode).toBe("architect")
			expect(state.currentApiConfigName).toBe("profile-b")
			expect((await viewA.getState()).currentApiConfigName).not.toBe("profile-b")
			expect((await viewB.getState()).mode).toBe("code")
		})

		it("the seeds survive a restart independently of the view that changed them", async () => {
			const viewA = createProvider("sidebar")
			const viewB = createProvider("editor")
			await viewA.setInstanceMode("architect", { seed: true })
			await viewB.setInstanceApiConfig("profile-b", { apiProvider: "openai" }, { seed: true })
			await viewB.setInstanceAutoApprove({ autoApprovalEnabled: true }, { seed: true })
			const viewC = createProvider()
			await viewC.setInstanceAutoApprove({ alwaysAllowWrite: true }, { seed: true })

			expect((await viewA.getState()).autoApprovalEnabled).toBe(false)
			expect((await viewA.getState()).alwaysAllowWrite).toBe(false)
			expect((await viewB.getState()).alwaysAllowWrite).toBe(false)
			await Promise.all([viewA.dispose(), viewB.dispose(), viewC.dispose()])
			await restart()
			const viewAfterRestart = createProvider()
			const state = await viewAfterRestart.getState()
			expect(state.mode).toBe("architect")
			expect(state.currentApiConfigName).toBe("profile-b")
			expect(state.alwaysAllowWrite).toBe(true)
			expect(state.autoApprovalEnabled).toBe(true)
		})

		it("restores and delegations do not write the mode seed", async () => {
			const viewA = createProvider()
			await viewA.handleModeSwitch("architect", { seed: false })

			expect((await viewA.getState()).mode).toBe("architect")
			expect(contextProxy.getValue("mode")).toBeUndefined()
			expect((await createProvider().getState()).mode).toBe("code")
		})

		it("focusing a view does not change the seeds", async () => {
			const viewA = createProvider()
			await viewA.setInstanceAutoApprove({ autoApprovalEnabled: true }, { seed: true })
			const viewB = createProvider()
			await viewB.setInstanceAutoApprove({ autoApprovalEnabled: false, alwaysAllowExecute: true }, { seed: true })

			await viewA.resolveWebviewView(createView())

			const viewC = createProvider()
			const state = await viewC.getState()
			expect(state.autoApprovalEnabled).toBe(false)
			expect(state.alwaysAllowExecute).toBe(true)
			expect((await viewA.getState()).autoApprovalEnabled).toBe(true)
		})
	})

	describe("auto-approve routing (D6)", () => {
		it("the auto-approve switch changes only the sending view", async () => {
			const viewA = createProvider("sidebar")
			const viewB = createProvider("editor")

			await webviewMessageHandler(viewA, { type: "autoApprovalEnabled", bool: true })

			expect((await viewA.getState()).autoApprovalEnabled).toBe(true)
			expect((await viewB.getState()).autoApprovalEnabled).toBe(false)
		})

		it("a Settings auto-approve edit stays in its view; shared keys stay shared", async () => {
			const viewA = createProvider()
			const viewB = createProvider()

			await webviewMessageHandler(viewA, {
				type: "updateSettings",
				updatedSettings: { alwaysAllowWrite: true, allowedMaxRequests: 7 },
			})

			expect((await viewA.getState()).alwaysAllowWrite).toBe(true)
			expect((await viewB.getState()).alwaysAllowWrite).toBe(false)
			expect((await viewB.getState()).allowedMaxRequests).toBe(7)
			expect(contextProxy.getValue("alwaysAllowWrite")).toBe(true)
			expect(contextProxy.getValue("autoApprovalEnabled")).toBe(false)
		})
	})

	describe("profiles (D11, D4)", () => {
		it("a view's provider settings come from its own profile", async () => {
			const viewA = createProvider()
			const viewB = createProvider()

			await viewA.setInstanceApiConfig("a", { apiProvider: "anthropic" }, { seed: true })
			await viewB.setInstanceApiConfig("b", { apiProvider: "openai" }, { seed: false })

			expect((await viewA.getState()).apiConfiguration.apiProvider).toBe("anthropic")
			expect((await viewB.getState()).apiConfiguration.apiProvider).toBe("openai")
			expect((await viewB.getState()).currentApiConfigName).toBe("b")
		})

		it("a profile save writes the seed and reloads only views using that profile", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			const viewC = createProvider()
			await viewB.setInstanceApiConfig("shared", { apiProvider: "anthropic" }, { seed: false })
			await viewC.setInstanceApiConfig("other", { apiProvider: "openai" }, { seed: false })
			await viewA.setInstanceApiConfig("shared", { apiProvider: "anthropic" }, { seed: false })
			for (const view of [viewB, viewC]) {
				vi.spyOn(view.providerSettingsManager, "getProfile").mockResolvedValue({
					name: "shared",
					id: "id",
					apiProvider: "gemini",
				} as any)
			}

			await viewA.upsertProviderProfile("shared", { apiProvider: "gemini" })

			expect(contextProxy.getValue("currentApiConfigName")).toBe("shared")
			expect((await viewB.getState()).apiConfiguration.apiProvider).toBe("gemini")
			expect((await viewC.getState()).apiConfiguration.apiProvider).toBe("openai")
		})

		it("saving a mode default uses the initiating view's profile", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			await viewA.setInstanceApiConfig("profile-a", { apiProvider: "anthropic" }, { seed: false })
			await viewB.setInstanceApiConfig("profile-b", { apiProvider: "openai" }, { seed: false })
			vi.spyOn(viewA.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			vi.spyOn(viewA.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "profile-a", id: "id-a" },
				{ name: "profile-b", id: "id-b" },
			])
			const setModeConfig = vi.spyOn(viewA.providerSettingsManager, "setModeConfig").mockResolvedValue()

			await viewA.handleModeSwitch("architect")

			expect(setModeConfig).toHaveBeenCalledWith("architect", "id-a")
			expect((await viewB.getState()).currentApiConfigName).toBe("profile-b")
		})
	})

	describe("shared state (D5)", () => {
		it("a shared save re-posts state to every launched view", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			viewA.isViewLaunched = true
			viewB.isViewLaunched = true
			await flushTimers()
			const repostA = vi.spyOn(viewA, "postStateToWebviewWithoutClineMessages").mockResolvedValue()
			const repostB = vi.spyOn(viewB, "postStateToWebviewWithoutClineMessages").mockResolvedValue()

			await contextProxy.setValue("soundEnabled", true)
			await flushTimers()

			expect(repostA).toHaveBeenCalledTimes(1)
			expect(repostB).toHaveBeenCalledTimes(1)
		})

		it("a multi-key save posts each other view once", async () => {
			const viewB = createProvider()
			viewB.isViewLaunched = true
			await flushTimers()
			const repost = vi.spyOn(viewB, "postStateToWebviewWithoutClineMessages").mockResolvedValue()

			await contextProxy.setValue("soundEnabled", true)
			await contextProxy.setValue("terminalCommandDelay", 5)
			await flushTimers()

			expect(repost).toHaveBeenCalledTimes(1)
		})

		it("rewriting a shared key with its current value does not re-post", async () => {
			const viewB = createProvider()
			viewB.isViewLaunched = true
			await contextProxy.setValue("soundEnabled", true)
			await flushTimers()
			const repost = vi.spyOn(viewB, "postStateToWebviewWithoutClineMessages").mockResolvedValue()

			await contextProxy.setValue("soundEnabled", true)
			await flushTimers()

			expect(repost).not.toHaveBeenCalled()
		})

		it("a hidden view re-posts current state when it becomes visible", async () => {
			const viewB = createProvider("sidebar")
			const view = createView(false)
			let onVisible: () => void = () => {}
			;(view as any).onDidChangeVisibility = vi.fn((listener: () => void) => {
				onVisible = listener
				return { dispose: vi.fn() }
			})
			await viewB.resolveWebviewView(view)
			const repost = vi.spyOn(viewB, "postStateToWebviewWithoutClineMessages").mockResolvedValue()

			;(view as any).visible = true
			onVisible()

			expect(repost).toHaveBeenCalled()
		})

		it("history writes clear other views' recent-task cache and honour broadcast: false", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			viewB.isViewLaunched = true
			;(viewB as any).recentTasksCache = ["stale"]
			const post = vi.spyOn(viewB, "postMessageToWebview").mockResolvedValue()
			const item = { id: "t2", ts: 1, task: "x", number: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 }

			await viewA.updateTaskHistory(item as any, { broadcast: false })

			expect((viewB as any).recentTasksCache).toBeUndefined()
			expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ type: "taskHistoryItemUpdated" }))
		})

		it("a session-completed write notifies other views", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			viewB.isViewLaunched = true
			const item = { id: "root", ts: 1, task: "x", number: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 }
			let stored: any = item
			vi.spyOn(viewA.taskHistoryStore, "getAll").mockImplementation(() => [stored])
			vi.spyOn(viewA.taskHistoryStore, "get").mockImplementation(() => stored)
			vi.spyOn(viewA.taskHistoryStore, "updateIfPresent").mockImplementation(async (_id, update: any) => {
				stored = { ...stored, ...update(stored) }
				return stored
			})
			const post = vi.spyOn(viewB, "postMessageToWebview").mockResolvedValue()

			await viewA.markSessionCompleted("root")

			expect(post).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "taskHistoryItemUpdated",
					taskHistoryItem: expect.objectContaining({ id: "root", sessionCompletedAt: expect.any(Number) }),
				}),
			)
		})

		it("a per-view seed write does not re-post other views", async () => {
			createProvider()
			const viewB = createProvider()
			viewB.isViewLaunched = true
			// Flush the shared write each constructor makes (codebaseIndexModels) before observing.
			await flushTimers()
			const repost = vi.spyOn(viewB, "postStateToWebviewWithoutClineMessages").mockResolvedValue()

			await contextProxy.setValue("mode", "architect")
			await flushTimers()

			expect(repost).not.toHaveBeenCalled()
		})

		it("views share one history store and a history write reaches a hidden view", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			expect(viewA.taskHistoryStore).toBe(viewB.taskHistoryStore)
			viewB.isViewLaunched = true
			const post = vi.spyOn(viewB, "postMessageToWebview").mockResolvedValue()
			const item = { id: "t1", ts: 1, task: "x", number: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 }

			await viewA.updateTaskHistory(item as any)

			expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "taskHistoryItemUpdated" }))
			expect(viewB.taskHistoryStore.get("t1")).toBeDefined()
		})

		it("disposing the last provider awaits the shared taskHistoryStore dispose", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			const sharedStore = viewA.taskHistoryStore
			let resolveStoreDispose!: () => void
			const storeDisposeSpy = vi.spyOn(sharedStore, "dispose").mockImplementation(
				() =>
					new Promise<void>((resolve) => {
						resolveStoreDispose = resolve
					}),
			)

			await viewA.dispose()
			expect(storeDisposeSpy).not.toHaveBeenCalled()

			let lastDisposeSettled = false
			const lastDispose = viewB.dispose().then(() => {
				lastDisposeSettled = true
			})
			await flushTimers()
			expect(storeDisposeSpy).toHaveBeenCalledTimes(1)
			expect(lastDisposeSettled).toBe(false)

			resolveStoreDispose()
			await lastDispose
			expect(lastDisposeSettled).toBe(true)
		})
	})

	describe("todo review (D7)", () => {
		it("an edited list reaches only the task named by the message", async () => {
			const viewA = createProvider()
			const taskOne: any = { taskId: "one" }
			const taskTwo: any = { taskId: "two" }
			;(viewA as any).clineStack = [taskOne, taskTwo]

			await webviewMessageHandler(viewA, {
				type: "updateTodoList",
				payload: { todos: [{ id: "1", content: "a", status: "" }], taskId: "one" },
			})

			expect(taskOne.approvedTodoList).toEqual([{ id: "1", content: "a", status: "" }])
			expect(taskTwo.approvedTodoList).toBeUndefined()
		})

		it.each(["sidebar", "editor"] as const)(
			"keeps both approved lists separate when the %s sends first",
			async (role) => {
				const viewA = createProvider(role)
				const viewB = createProvider(role === "sidebar" ? "editor" : "sidebar")
				const taskA = { taskId: "task-a", approvedTodoList: undefined, emit: vi.fn(), abortTask: vi.fn() }
				const taskB = { taskId: "task-b", approvedTodoList: undefined, emit: vi.fn(), abortTask: vi.fn() }
				const todosA = [{ id: "1", content: "edited in A", status: "" }]
				const todosB = [{ id: "1", content: "edited in B", status: "" }]
				Object.assign(viewA, { clineStack: [taskA] })
				Object.assign(viewB, { clineStack: [taskB] })

				await webviewMessageHandler(viewA, {
					type: "updateTodoList",
					payload: { todos: todosA, taskId: taskA.taskId },
				})
				expect(taskB.approvedTodoList).toBeUndefined()
				await webviewMessageHandler(viewB, {
					type: "updateTodoList",
					payload: { todos: todosB, taskId: taskB.taskId },
				})
				expect(taskA.approvedTodoList).toEqual(todosA)
				expect(taskB.approvedTodoList).toEqual(todosB)
			},
		)
	})

	describe("command destination (D8)", () => {
		const attachWithListener = async (provider: ClineProvider) => {
			const view = createView(true)
			let send: (message: any) => Promise<unknown> = async () => undefined
			;(view.webview as any).onDidReceiveMessage = vi.fn((listener: (message: any) => Promise<unknown>) => {
				send = listener
				return { dispose: vi.fn() }
			})
			await provider.resolveWebviewView(view)
			return (message: any) => send(message)
		}

		it("commands go to the view where the user last acted, not the last visible one", async () => {
			const viewA = createProvider("sidebar")
			const viewB = createProvider("editor")
			const sendFromA = await attachWithListener(viewA)
			const sendFromB = await attachWithListener(viewB)

			await sendFromB({ type: "selectImages" }).catch(() => {})
			expect(ClineProvider.getVisibleInstance()).toBe(viewB)
			await sendFromA({ type: "selectImages" }).catch(() => {})
			expect(ClineProvider.getVisibleInstance()).toBe(viewA)
		})

		it("automatic webview messages do not take the command destination", async () => {
			const viewA = createProvider("sidebar")
			const viewB = createProvider("editor")
			const sendFromA = await attachWithListener(viewA)
			const sendFromB = await attachWithListener(viewB)
			await sendFromA({ type: "selectImages" }).catch(() => {})

			for (const type of [
				"requestRouterModels",
				"webviewDidLaunch",
				"playTts",
				"getVSCodeSetting",
				"listWorktrees",
			]) {
				await sendFromB({ type }).catch(() => {})
			}

			expect(ClineProvider.getVisibleInstance()).toBe(viewA)
		})

		describe("location selection (FR9)", () => {
			it("falls back to the visible sidebar when no editor panel is active", async () => {
				const sidebar = createProvider("sidebar")
				const editor = createProvider("editor")
				await sidebar.resolveWebviewView(createView(true))
				await editor.resolveWebviewView(Object.assign(createView(false), { active: false }))

				expect(ClineProvider.getInstanceForLocation("editor")).toBe(sidebar)
			})

			it("chooses the active editor over a newer visible but inactive editor", async () => {
				const activeEditor = createProvider("editor")
				const inactiveEditor = createProvider("editor")
				await activeEditor.resolveWebviewView(Object.assign(createView(true), { active: true }))
				await inactiveEditor.resolveWebviewView(Object.assign(createView(true), { active: false }))

				expect(ClineProvider.getVisibleInstance()).toBe(inactiveEditor)
				expect(ClineProvider.getInstanceForLocation("editor")).toBe(activeEditor)
			})

			it("falls back to the visible editor when no sidebar provider exists", async () => {
				const editor = createProvider("editor")
				await editor.resolveWebviewView(Object.assign(createView(true), { active: false }))

				expect(ClineProvider.getInstanceForLocation("sidebar")).toBe(editor)
			})
		})

		describe("title-bar commands target their own location (FR9)", () => {
			const setUpSidebarAndActiveEditor = async () => {
				const sidebar = createProvider("sidebar")
				const editor = createProvider("editor")
				await sidebar.resolveWebviewView(createView(true))
				const sendFromEditor = await attachWithListener(editor)
				;(editor as any).view.active = true
				// The editor acted last, so a location-less command would pick it.
				await sendFromEditor({ type: "selectImages" }).catch(() => {})
				expect(ClineProvider.getVisibleInstance()).toBe(editor)

				registeredCommands.clear()
				registerCommands({ context, outputChannel, provider: sidebar })
				vi.spyOn(sidebar, "removeClineFromStack").mockResolvedValue()
				vi.spyOn(editor, "removeClineFromStack").mockResolvedValue()
				vi.spyOn(sidebar, "refreshWorkspace").mockResolvedValue()
				vi.spyOn(editor, "refreshWorkspace").mockResolvedValue()
				const sidebarPost = vi.spyOn(sidebar, "postMessageToWebview").mockResolvedValue()
				const editorPost = vi.spyOn(editor, "postMessageToWebview").mockResolvedValue()
				return { sidebarPost, editorPost }
			}

			const runCommand = (name: string) => registeredCommands.get(`roo-cline.${name}`)!()

			it.each([
				["sidebarHistoryButtonClicked", "historyButtonClicked", "sidebar"],
				["editorHistoryButtonClicked", "historyButtonClicked", "editor"],
				["sidebarPlusButtonClicked", "chatButtonClicked", "sidebar"],
				["editorPlusButtonClicked", "chatButtonClicked", "editor"],
				["sidebarSettingsButtonClicked", "settingsButtonClicked", "sidebar"],
				["editorSettingsButtonClicked", "settingsButtonClicked", "editor"],
			] as const)("%s sends %s only to the %s", async (command, action, expectedTarget) => {
				const { sidebarPost, editorPost } = await setUpSidebarAndActiveEditor()

				await runCommand(command)

				const [targetPost, otherPost] =
					expectedTarget === "sidebar" ? [sidebarPost, editorPost] : [editorPost, sidebarPost]
				expect(targetPost).toHaveBeenCalledWith({ type: "action", action })
				if (action === "settingsButtonClicked") {
					expect(targetPost).toHaveBeenNthCalledWith(1, { type: "action", action })
					expect(targetPost).toHaveBeenNthCalledWith(2, { type: "action", action: "didBecomeVisible" })
				}
				expect(otherPost).not.toHaveBeenCalled()
			})

			it("palette History keeps using the last-active view", async () => {
				const { sidebarPost, editorPost } = await setUpSidebarAndActiveEditor()

				await runCommand("historyButtonClicked")

				expect(editorPost).toHaveBeenCalledWith({ type: "action", action: "historyButtonClicked" })
				expect(sidebarPost).not.toHaveBeenCalled()
			})

			it("palette Settings keeps using the last-active view", async () => {
				const { sidebarPost, editorPost } = await setUpSidebarAndActiveEditor()

				await runCommand("settingsButtonClicked")

				expect(editorPost).toHaveBeenNthCalledWith(1, { type: "action", action: "settingsButtonClicked" })
				expect(editorPost).toHaveBeenNthCalledWith(2, { type: "action", action: "didBecomeVisible" })
				expect(sidebarPost).not.toHaveBeenCalled()
			})
		})
	})

	describe("shared settings reach other views (FR10)", () => {
		it("another view's posted state carries terminalOutputPreviewSize after a save", async () => {
			const viewA = createProvider("sidebar")
			const viewB = createProvider("editor")
			const receivingView = createView(true)
			await viewB.resolveWebviewView(receivingView)
			viewB.isViewLaunched = true
			await flushTimers()
			vi.mocked(receivingView.webview.postMessage).mockClear()

			await webviewMessageHandler(viewA, {
				type: "updateSettings",
				updatedSettings: { terminalOutputPreviewSize: "large" },
			})
			await flushTimers()

			expect((await viewB.getStateToPostToWebview()).terminalOutputPreviewSize).toBe("large")
			expect(receivingView.webview.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "state",
					state: expect.objectContaining({ terminalOutputPreviewSize: "large" }),
				}),
			)
		})

		it("every key Settings saves appears in the posted state", async () => {
			const settingsViewSource = fs.readFileSync(
				path.resolve(__dirname, "../../../../webview-ui/src/components/settings/SettingsView.tsx"),
				"utf8",
			)
			const bodyStart = settingsViewSource.indexOf("export function buildUpdatedSettings")
			const body = settingsViewSource.slice(bodyStart, settingsViewSource.indexOf("const mergeableSettingKeys"))
			const savedKeys = Array.from(body.matchAll(/^\t\t(\w+):/gm), (match) => match[1])
			expect(savedKeys.length).toBeGreaterThan(40)

			const posted = await createProvider().getStateToPostToWebview()

			expect(savedKeys.filter((key) => !(key in posted))).toEqual([])
		})
	})

	describe("delegation and mode effects (D3, B13)", () => {
		it("a delegated subtask changes only the delegating view's mode, not the seed or other views", async () => {
			const viewA = createProvider("sidebar")
			const viewB = createProvider("editor")
			const parent: any = {
				taskId: "parent",
				flushPendingToolResultsToHistory: vi.fn().mockResolvedValue(true),
				clineMessages: [],
			}
			;(viewA as any).clineStack = [parent]
			vi.spyOn(viewA, "removeClineFromStack").mockImplementation(async () => {
				;(viewA as any).clineStack = []
			})
			const child: any = { taskId: "child", start: vi.fn() }
			vi.spyOn(viewA, "createTask").mockResolvedValue(child)
			vi.spyOn(viewA, "getTaskWithId").mockRejectedValue(new Error("no history"))

			await viewA.delegateParentAndOpenChild({
				parentTaskId: "parent",
				message: "m",
				initialTodos: [],
				mode: "architect",
			})

			expect(viewA.getInstanceSelection().mode).toBe("architect")
			expect(viewB.getInstanceSelection().mode).toBe("code")
			expect(contextProxy.getValue("mode")).toBeUndefined()
		})

		it.each(["sidebar", "editor"] as const)(
			"mode-dependent tools read the task's mode while the %s view switches",
			async (role) => {
				const { getAllowedMcpServersForTask } = await import("../../tools/mcpServerRestriction")
				const shared = await import("../../../shared/modes")
				vi.mocked(shared.getModeBySlug).mockImplementation(
					(slug: string) =>
						({ slug, name: slug, roleDefinition: "", groups: [], allowedMcpServers: [slug] }) as any,
				)
				const viewA = createProvider(role)
				await viewA.handleModeSwitch("architect")
				const { Task } = await vi.importActual<typeof import("../../task/Task")>("../../task/Task")
				// The task was started in "code" before the view switched.
				const task: any = { providerRef: new WeakRef(viewA), _taskMode: "code" }
				task.resolveTaskMode = Task.prototype.resolveTaskMode.bind(task)

				expect(await getAllowedMcpServersForTask(task)).toEqual(["code"])
			},
		)
	})

	describe("profile effects (D11, FR4)", () => {
		it("each view reports its own profile id for cost and condense threshold lookup", async () => {
			const viewA = createProvider("sidebar")
			const viewB = createProvider("editor")
			await contextProxy.setValue("listApiConfigMeta", [
				{ name: "a", id: "id-a" },
				{ name: "b", id: "id-b" },
			] as any)
			await contextProxy.setValue("profileThresholds", { "id-a": 40, "id-b": 70 })
			await viewA.setInstanceApiConfig("a", { apiProvider: "anthropic" }, { seed: false })
			await viewB.setInstanceApiConfig("b", { apiProvider: "openai" }, { seed: false })

			for (const [view, expectedId, expectedThreshold] of [
				[viewA, "id-a", 40],
				[viewB, "id-b", 70],
			] as const) {
				const state = await view.getState()
				const profileId = state.listApiConfigMeta?.find(
					(entry) => entry.name === state.currentApiConfigName,
				)?.id
				expect(profileId).toBe(expectedId)
				expect(state.profileThresholds?.[profileId!]).toBe(expectedThreshold)
			}
		})

		it("a shared threshold change reaches both views using that profile", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			await viewA.setInstanceApiConfig("a", { apiProvider: "anthropic" }, { seed: false })
			await viewB.setInstanceApiConfig("a", { apiProvider: "anthropic" }, { seed: false })

			await webviewMessageHandler(viewA, {
				type: "updateSettings",
				updatedSettings: { profileThresholds: { "id-a": 55 } },
			})

			expect((await viewB.getState()).profileThresholds).toEqual({ "id-a": 55 })
		})
	})

	describe("review regressions", () => {
		it("Reset State resets every view's selection and loaded profile", async () => {
			const viewA = createProvider("sidebar")
			const viewB = createProvider("editor")
			await viewA.setInstanceMode("architect", { seed: true })
			await viewB.setInstanceAutoApprove({ autoApprovalEnabled: true, alwaysAllowWrite: true }, { seed: true })
			await viewB.setInstanceApiConfig("b", { apiProvider: "openai", openAiApiKey: "secret" }, { seed: true })
			vi.mocked(vscode.window.showInformationMessage).mockResolvedValue(t("common:answers.yes") as any)
			vi.spyOn(viewA.providerSettingsManager, "resetAllConfigs").mockResolvedValue()
			vi.spyOn(viewA, "removeClineFromStack").mockResolvedValue()
			vi.spyOn((viewA as any).customModesManager, "resetCustomModes").mockResolvedValue(undefined)

			await viewA.resetState()

			for (const view of [viewA, viewB]) {
				const state = await view.getState()
				expect(state.mode).toBe("code")
				expect(state.autoApprovalEnabled).toBe(false)
				expect(state.alwaysAllowWrite).toBe(false)
				expect(state.currentApiConfigName).toBe("default")
				expect(state.apiConfiguration.openAiApiKey).toBeUndefined()
			}
		})

		it("renaming a profile keeps other views on it under the new name", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			await viewA.setInstanceApiConfig("old", { apiProvider: "anthropic" }, { seed: true })
			await viewB.setInstanceApiConfig("old", { apiProvider: "anthropic" }, { seed: false })
			vi.spyOn(viewA.providerSettingsManager, "getProfile").mockResolvedValue({ name: "old", id: "id" } as any)
			vi.spyOn(viewA.providerSettingsManager, "saveConfig").mockResolvedValue("id")
			vi.spyOn(viewA.providerSettingsManager, "deleteConfig").mockResolvedValue()
			vi.spyOn(viewA.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new",
				id: "id",
				apiProvider: "anthropic",
			} as any)
			vi.spyOn(viewA.providerSettingsManager, "listConfig").mockResolvedValue([{ name: "new", id: "id" }])

			await webviewMessageHandler(viewA, {
				type: "renameApiConfiguration",
				values: { oldName: "old", newName: "new" },
				apiConfiguration: { apiProvider: "anthropic" },
			})

			expect(viewA.getInstanceSelection().apiConfigName).toBe("new")
			expect(viewB.getInstanceSelection().apiConfigName).toBe("new")
			expect(contextProxy.getValue("currentApiConfigName")).toBe("new")
		})

		it("saveApiConfiguration reloads views that use the profile", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			await viewB.setInstanceApiConfig("shared", { apiProvider: "anthropic" }, { seed: false })
			vi.spyOn(viewA.providerSettingsManager, "saveConfig").mockResolvedValue("id")
			vi.spyOn(viewA.providerSettingsManager, "listConfig").mockResolvedValue([{ name: "shared", id: "id" }])
			vi.spyOn(viewB.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "shared",
				id: "id",
				apiProvider: "gemini",
			} as any)

			await webviewMessageHandler(viewA, {
				type: "saveApiConfiguration",
				text: "shared",
				apiConfiguration: { apiProvider: "gemini" },
			})

			expect((await viewB.getState()).apiConfiguration.apiProvider).toBe("gemini")
		})

		it("API setConfiguration changes the sidebar view's own selection and leaves the profile alone", async () => {
			const sidebar = createProvider("sidebar")
			const saveConfig = vi.spyOn(sidebar.providerSettingsManager, "saveConfig").mockResolvedValue("id")
			vi.spyOn(sidebar.providerSettingsManager, "getProfile").mockRejectedValue(new Error("none"))

			await sidebar.setConfigurationFromApi({ mode: "architect", autoApprovalEnabled: true })

			const state = await sidebar.getState()
			expect(state.mode).toBe("architect")
			expect(state.autoApprovalEnabled).toBe(true)
			expect(saveConfig).not.toHaveBeenCalled()
		})

		it("API setConfiguration overlays unnamed provider keys on the stored profile", async () => {
			const sidebar = createProvider("sidebar")
			await sidebar.setInstanceApiConfig("work", { apiProvider: "anthropic" }, { seed: false })
			const saveConfig = vi.spyOn(sidebar.providerSettingsManager, "saveConfig").mockResolvedValue("id")
			vi.spyOn(sidebar.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "work",
				id: "id",
				apiProvider: "anthropic",
				apiKey: "secret",
			} as any)

			await sidebar.setConfigurationFromApi({ apiModelId: "m", mode: "architect" })

			expect(saveConfig).toHaveBeenCalledWith("work", {
				apiProvider: "anthropic",
				apiKey: "secret",
				apiModelId: "m",
			})
		})

		it("a debug toggle re-posts every view", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			const postB = vi.spyOn(viewB, "postStateToWebview").mockResolvedValue()
			vi.spyOn(viewA, "postStateToWebview").mockResolvedValue()

			await webviewMessageHandler(viewA, { type: "debugSetting", bool: true })

			expect(postB).toHaveBeenCalled()
		})

		it("another view's change during a long handler still re-posts this view", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			viewA.isViewLaunched = true
			viewB.isViewLaunched = true
			await flushTimers()
			let release: () => void = () => {}
			const gate = new Promise<void>((resolve) => (release = resolve))
			// B's handler posts its state, then stays busy while A saves a shared key.
			vi.spyOn(viewA, "postStateToWebview").mockResolvedValue()
			vi.spyOn(viewB, "postStateToWebview").mockImplementation(async () => {
				;(viewB as any).postedSharedSeq = (viewB as any).sharedChangeSeq
				await gate
			})
			const repostB = vi.spyOn(viewB, "postStateToWebviewWithoutClineMessages").mockResolvedValue()
			const handler = (viewB as any).handleWebviewMessage({ type: "debugSetting", bool: false })
			await flushTimers()
			await webviewMessageHandler(viewA, { type: "updateSettings", updatedSettings: { soundEnabled: true } })
			await flushTimers()
			expect(repostB).not.toHaveBeenCalled()
			release()
			await handler
			await flushTimers()

			expect(repostB).toHaveBeenCalledTimes(1)
		})

		it("deleting the seed mode from another view moves everyone off it", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			await viewB.setInstanceMode("custom", { seed: true })

			await viewA.handleModeDeleted("custom")

			expect(viewB.getInstanceSelection().mode).toBe("code")
			expect(contextProxy.getValue("mode")).toBe("code")
			expect(createProvider().getInstanceSelection().mode).toBe("code")
		})

		it("a view whose profile was deleted loads the fallback profile and updates its task", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			await viewA.setInstanceApiConfig("keep", { apiProvider: "anthropic" }, { seed: true })
			await viewB.setInstanceApiConfig("gone", { apiProvider: "openai" }, { seed: false })
			vi.spyOn(viewB.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "keep",
				id: "k",
				apiProvider: "anthropic",
			} as any)
			const task: any = {
				taskId: "t",
				apiConfiguration: { apiProvider: "openai" },
				updateApiConfiguration: vi.fn(),
			}
			;(viewB as any).clineStack = [task]
			await contextProxy.setValue("apiProvider", "bedrock")

			await viewA.handleProviderProfileDeleted("gone", "keep")

			expect((await viewB.getState()).apiConfiguration.apiProvider).toBe("anthropic")
			expect(task.updateApiConfiguration).toHaveBeenCalledWith(
				expect.objectContaining({ apiProvider: "anthropic" }),
			)
		})

		it("a profile reload loses to a concurrent profile switch in the target view", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			await viewB.setInstanceApiConfig("shared", { apiProvider: "anthropic" }, { seed: false })
			let release: () => void = () => {}
			vi.spyOn(viewB.providerSettingsManager, "getProfile").mockImplementation(
				() =>
					new Promise((resolve) => {
						release = () => resolve({ name: "shared", id: "id", apiProvider: "gemini" } as any)
					}),
			)

			const reload = (ClineProvider as any).notifyProfileSaved(viewA, "shared")
			await Promise.resolve()
			await viewB.setInstanceApiConfig("other", { apiProvider: "openai" }, { seed: false })
			release()
			await reload

			expect(viewB.getInstanceSelection().apiConfigName).toBe("other")
			expect((await viewB.getState()).apiConfiguration.apiProvider).toBe("openai")
		})

		it("unnamed API provider settings take effect in a view on a non-default profile", async () => {
			const sidebar = createProvider("sidebar")
			await sidebar.setInstanceApiConfig("work", { apiProvider: "anthropic" }, { seed: true })
			const saveConfig = vi.spyOn(sidebar.providerSettingsManager, "saveConfig").mockResolvedValue("id")
			vi.spyOn(sidebar.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "work",
				id: "id",
				apiProvider: "openai",
			} as any)

			await sidebar.setConfigurationFromApi({ apiProvider: "openai" })

			expect(saveConfig).toHaveBeenCalledWith("work", { apiProvider: "openai" })
			expect((await sidebar.getState()).apiConfiguration.apiProvider).toBe("openai")
		})

		it("API setConfiguration with a profile name alone loads that profile's settings", async () => {
			const sidebar = createProvider("sidebar")
			const other = createProvider()
			await sidebar.setInstanceApiConfig("home", { apiProvider: "anthropic" }, { seed: true })
			await other.setInstanceApiConfig("home", { apiProvider: "anthropic" }, { seed: false })
			const saveConfig = vi.spyOn(sidebar.providerSettingsManager, "saveConfig").mockResolvedValue("id")
			vi.spyOn(sidebar.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "work",
				id: "w",
				apiProvider: "gemini",
				apiModelId: "g-1",
			} as any)
			const task: any = { taskId: "t", apiConfiguration: {}, updateApiConfiguration: vi.fn() }
			;(sidebar as any).clineStack = [task]

			await sidebar.setConfigurationFromApi({ currentApiConfigName: "work" })

			const state = await sidebar.getState()
			expect(state.currentApiConfigName).toBe("work")
			expect(state.apiConfiguration).toMatchObject({ apiProvider: "gemini", apiModelId: "g-1" })
			expect(task.updateApiConfiguration).toHaveBeenCalledWith(expect.objectContaining({ apiProvider: "gemini" }))
			expect(saveConfig).not.toHaveBeenCalled()
			expect(other.getInstanceSelection().apiConfigName).toBe("home")
			expect((await other.getState()).apiConfiguration.apiProvider).toBe("anthropic")
		})

		it("API setConfiguration with an unknown profile name does not rebuild the task handler", async () => {
			const sidebar = createProvider("sidebar")
			await sidebar.setInstanceApiConfig("home", { apiProvider: "anthropic" }, { seed: true })
			vi.spyOn(sidebar.providerSettingsManager, "getProfile").mockRejectedValue(new Error("not found"))
			const task: any = { taskId: "t", apiConfiguration: {}, updateApiConfiguration: vi.fn() }
			;(sidebar as any).clineStack = [task]

			await sidebar.setConfigurationFromApi({ currentApiConfigName: "missing" })

			expect(task.updateApiConfiguration).not.toHaveBeenCalled()
		})

		it("createTask provider settings without a profile name apply to the view", async () => {
			const view = createProvider()
			await view.setInstanceApiConfig("work", { apiProvider: "anthropic", apiModelId: "a" }, { seed: false })

			await view.setValues({ apiModelId: "b" })

			const state = await view.getState()
			expect(state.apiConfiguration.apiProvider).toBe("anthropic")
			expect(state.apiConfiguration.apiModelId).toBe("b")
		})

		it("a reload keeps the view's settings during the load and does not advance its epoch", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			await viewB.setInstanceApiConfig("shared", { apiProvider: "anthropic" }, { seed: false })
			await contextProxy.setValue("apiProvider", "bedrock")
			let release: () => void = () => {}
			vi.spyOn(viewB.providerSettingsManager, "getProfile").mockImplementation(
				() =>
					new Promise((resolve) => {
						release = () => resolve({ name: "shared", id: "id", apiProvider: "gemini" } as any)
					}),
			)
			const epochBefore = (viewB as any).profileSelectionEpoch

			const reload = (ClineProvider as any).notifyProfileSaved(viewA, "shared")
			await flushTimers()
			expect((await viewB.getState()).apiConfiguration.apiProvider).toBe("anthropic")
			release()
			await reload

			expect((await viewB.getState()).apiConfiguration.apiProvider).toBe("gemini")
			expect((viewB as any).profileSelectionEpoch).toBe(epochBefore)
		})

		it("Reset State stops other views' tasks and later default-profile saves reach them", async () => {
			const viewA = createProvider("sidebar")
			const viewB = createProvider("editor")
			vi.mocked(vscode.window.showInformationMessage).mockResolvedValue(t("common:answers.yes") as any)
			vi.spyOn(viewA.providerSettingsManager, "resetAllConfigs").mockResolvedValue()
			vi.spyOn(viewA, "removeClineFromStack").mockResolvedValue()
			vi.spyOn((viewA as any).customModesManager, "resetCustomModes").mockResolvedValue(undefined)
			const stopB = vi.spyOn(viewB, "removeClineFromStack").mockResolvedValue()

			await viewA.resetState()

			expect(stopB).toHaveBeenCalled()
			expect(viewB.getInstanceSelection().apiConfigName).toBe("default")
			const reloadB = vi.spyOn(viewB as any, "reloadSelectedProfile").mockResolvedValue(undefined)
			await (ClineProvider as any).notifyProfileSaved(viewA, "default")
			expect(reloadB).toHaveBeenCalledWith("default")
		})

		it("a rename reloads other views' settings and renames their task's sticky profile", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			await viewB.setInstanceApiConfig("old", { apiProvider: "anthropic" }, { seed: false })
			const task: any = {
				taskId: "t",
				taskApiConfigName: "old",
				setTaskApiConfigName: vi.fn(),
				updateApiConfiguration: vi.fn(),
			}
			;(viewB as any).clineStack = [task]
			vi.spyOn(viewB.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "new",
				id: "id",
				apiProvider: "gemini",
			} as any)

			await ClineProvider.notifyProfileRenamed(viewA, "old", "new")

			expect(viewB.getInstanceSelection().apiConfigName).toBe("new")
			expect((await viewB.getState()).apiConfiguration.apiProvider).toBe("gemini")
			expect(task.setTaskApiConfigName).toHaveBeenCalledWith("new")
		})

		it("the saving view is posted once, not re-posted by the shared broadcast", async () => {
			const viewA = createProvider()
			const viewB = createProvider()
			viewA.isViewLaunched = true
			viewB.isViewLaunched = true
			await flushTimers()
			const repostA = vi.spyOn(viewA, "postStateToWebviewWithoutClineMessages").mockResolvedValue()
			const repostB = vi.spyOn(viewB, "postStateToWebviewWithoutClineMessages").mockResolvedValue()

			await (viewA as any).handleWebviewMessage({
				type: "updateSettings",
				updatedSettings: { soundEnabled: true, terminalCommandDelay: 9 },
			})
			await flushTimers()

			expect(repostA).not.toHaveBeenCalled()
			expect(repostB).toHaveBeenCalledTimes(1)
		})

		it("deleting a non-seed profile from the webview keeps the seed", async () => {
			const viewA = createProvider()
			await viewA.setInstanceApiConfig("seed", { apiProvider: "anthropic" }, { seed: true })
			await viewA.setInstanceApiConfig("other", { apiProvider: "openai" }, { seed: false })
			vi.mocked(vscode.window.showInformationMessage).mockResolvedValue(t("common:answers.yes") as any)
			vi.spyOn(viewA.providerSettingsManager, "listConfig").mockResolvedValue([{ name: "seed", id: "s" }])
			vi.spyOn(viewA.providerSettingsManager, "deleteConfig").mockResolvedValue()
			vi.spyOn(viewA.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "seed",
				id: "s",
				apiProvider: "anthropic",
			} as any)
			const setSeed = vi.spyOn(contextProxy, "setValue")

			await webviewMessageHandler(viewA, { type: "deleteApiConfiguration", text: "other" })

			expect(viewA.getInstanceSelection().apiConfigName).toBe("seed")
			expect(setSeed).not.toHaveBeenCalledWith("currentApiConfigName", expect.anything())
		})
	})
})
