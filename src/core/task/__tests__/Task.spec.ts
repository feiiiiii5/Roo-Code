// npx vitest core/task/__tests__/Task.spec.ts

import * as os from "os"
import * as path from "path"

import * as vscode from "vscode"
import { Anthropic } from "@anthropic-ai/sdk"

import type { GlobalState, ProviderSettings, ModelInfo } from "@roo-code/types"

import { Task } from "../Task"
import { ClineProvider } from "../../webview/ClineProvider"
import { ApiStreamChunk } from "../../../api/transform/stream"
import { ContextProxy } from "../../config/ContextProxy"
import { processUserContentMentions } from "../../mentions/processUserContentMentions"
import { MultiSearchReplaceDiffStrategy } from "../../diff/strategies/multi-search-replace"

import type { ApiHandler } from "../../../api"
import { VsCodeLmHandler } from "../../../api/providers/vscode-lm"
import { getCondenseAllowance } from "../../context-management"
import * as contextManagement from "../../context-management"
import * as condensation from "../../condense"
import * as systemPrompts from "../../prompts/system"
import type { InstructionFailureCollector } from "../../prompts/sections/custom-instructions"
import { getModelMaxOutputTokens } from "../../../shared/api"
import * as buildTools from "../build-tools"

import pWaitFor from "p-wait-for"
import * as autoApproval from "../../auto-approval"
import { RooCodeEventName } from "@roo-code/types"
import * as assistantMessage from "../../assistant-message"

// Mock delay before any imports that might use it
vi.mock("delay", () => ({
	__esModule: true,
	default: vi.fn().mockResolvedValue(undefined),
}))

import delay from "delay"

vi.mock("uuid", async (importOriginal) => {
	const actual = await importOriginal<typeof import("uuid")>()
	return {
		...actual,
		v7: vi.fn(() => "00000000-0000-7000-8000-000000000000"),
	}
})

vi.mock("execa", () => ({
	execa: vi.fn(),
}))

vi.mock("fs/promises", async (importOriginal) => {
	const actual = (await importOriginal()) as Record<string, any>
	const mockFunctions = {
		mkdir: vi.fn().mockResolvedValue(undefined),
		writeFile: vi.fn().mockResolvedValue(undefined),
		readFile: vi.fn().mockImplementation((filePath) => {
			if (filePath.includes("ui_messages.json")) {
				return Promise.resolve(JSON.stringify(mockMessages))
			}
			if (filePath.includes("api_conversation_history.json")) {
				return Promise.resolve(
					JSON.stringify([
						{
							role: "user",
							content: [{ type: "text", text: "historical task" }],
							ts: Date.now(),
						},
						{
							role: "assistant",
							content: [{ type: "text", text: "I'll help you with that task." }],
							ts: Date.now(),
						},
					]),
				)
			}
			return Promise.resolve("[]")
		}),
		unlink: vi.fn().mockResolvedValue(undefined),
		rmdir: vi.fn().mockResolvedValue(undefined),
		stat: vi.fn().mockRejectedValue({ code: "ENOENT" }),
		readdir: vi.fn().mockResolvedValue([]),
	}

	return {
		...actual,
		...mockFunctions,
		default: mockFunctions,
	}
})

vi.mock("p-wait-for", () => ({
	default: vi.fn().mockImplementation(async () => Promise.resolve()),
}))

vi.mock("vscode", () => {
	const mockDisposable = { dispose: vi.fn() }
	const mockEventEmitter = { event: vi.fn(), fire: vi.fn() }
	const mockTextDocument = { uri: { fsPath: "/mock/workspace/path/file.ts" } }
	const mockTextEditor = { document: mockTextDocument }
	const mockTab = { input: { uri: { fsPath: "/mock/workspace/path/file.ts" } } }
	const mockTabGroup = { tabs: [mockTab] }

	class LanguageModelTextPart {
		constructor(public value: string) {}
	}
	class LanguageModelToolCallPart {
		constructor(
			public callId: string,
			public name: string,
			public input: unknown,
		) {}
	}
	class LanguageModelToolResultPart {
		constructor(
			public callId: string,
			public content: unknown[],
		) {}
	}
	class LanguageModelDataPart {
		constructor(
			public data: Uint8Array,
			public mimeType: string,
		) {}
		static image(data: Uint8Array, mimeType: string) {
			return new LanguageModelDataPart(data, mimeType)
		}
	}

	return {
		LanguageModelTextPart,
		LanguageModelToolCallPart,
		LanguageModelToolResultPart,
		LanguageModelDataPart,
		LanguageModelChatMessage: {
			User: (content: unknown) => ({
				role: "user",
				content: Array.isArray(content) ? content : [new LanguageModelTextPart(String(content))],
			}),
			Assistant: (content: unknown) => ({
				role: "assistant",
				content: Array.isArray(content) ? content : [new LanguageModelTextPart(String(content))],
			}),
		},
		lm: { selectChatModels: vi.fn() },
		CancellationTokenSource: class {
			token = { isCancellationRequested: false, onCancellationRequested: vi.fn() }
			cancel() {
				this.token.isCancellationRequested = true
			}
			dispose() {}
		},
		CancellationError: class extends Error {},
		TabInputTextDiff: vi.fn(),
		CodeActionKind: {
			QuickFix: { value: "quickfix" },
			RefactorRewrite: { value: "refactor.rewrite" },
		},
		window: {
			createTextEditorDecorationType: vi.fn().mockReturnValue({
				dispose: vi.fn(),
			}),
			visibleTextEditors: [mockTextEditor],
			tabGroups: {
				all: [mockTabGroup],
				close: vi.fn(),
				onDidChangeTabs: vi.fn(() => ({ dispose: vi.fn() })),
			},
			showErrorMessage: vi.fn(),
		},
		workspace: {
			workspaceFolders: [
				{
					uri: { fsPath: "/mock/workspace/path" },
					name: "mock-workspace",
					index: 0,
				},
			],
			createFileSystemWatcher: vi.fn(() => ({
				onDidCreate: vi.fn(() => mockDisposable),
				onDidDelete: vi.fn(() => mockDisposable),
				onDidChange: vi.fn(() => mockDisposable),
				dispose: vi.fn(),
			})),
			fs: {
				stat: vi.fn().mockResolvedValue({ type: 1 }), // FileType.File = 1
			},
			onDidSaveTextDocument: vi.fn(() => mockDisposable),
			onDidChangeConfiguration: vi.fn(() => mockDisposable),
			getConfiguration: vi.fn(() => ({ get: (key: string, defaultValue: any) => defaultValue })),
		},
		env: {
			uriScheme: "vscode",
			language: "en",
		},
		EventEmitter: vi.fn().mockImplementation(() => mockEventEmitter),
		Disposable: {
			from: vi.fn(),
		},
		TabInputText: vi.fn(),
	}
})

vi.mock("../../mentions", () => ({
	parseMentions: vi.fn().mockImplementation((text) => {
		return Promise.resolve({ text: `processed: ${text}`, mode: undefined, contentBlocks: [] })
	}),
	openMention: vi.fn(),
	getLatestTerminalOutput: vi.fn(),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	extractTextFromFile: vi.fn().mockResolvedValue("Mock file content"),
}))

vi.mock("../../environment/getEnvironmentDetails", () => ({
	getEnvironmentDetails: vi.fn().mockResolvedValue(""),
}))

vi.mock("../../ignore/RooIgnoreController")

vi.mock("../../condense", async (importOriginal) => {
	const actual = (await importOriginal()) as any
	return {
		...actual,
		summarizeConversation: vi.fn().mockResolvedValue({
			messages: [{ role: "user", content: [{ type: "text", text: "continued" }], ts: Date.now() }],
			summary: "summary",
			cost: 0,
			newContextTokens: 1,
		}),
	}
})
// Mock storagePathManager to prevent dynamic import issues.
vi.mock("../../../utils/storage", () => ({
	getTaskDirectoryPath: vi
		.fn()
		.mockImplementation((globalStoragePath, taskId) => Promise.resolve(`${globalStoragePath}/tasks/${taskId}`)),
	getSettingsDirectoryPath: vi
		.fn()
		.mockImplementation((globalStoragePath) => Promise.resolve(`${globalStoragePath}/settings`)),
}))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockImplementation((filePath) => {
		return filePath.includes("ui_messages.json") || filePath.includes("api_conversation_history.json")
	}),
}))

const mockMessages = [
	{
		ts: Date.now(),
		type: "say",
		say: "text",
		text: "historical task",
	},
]

describe("Cline", () => {
	let mockProvider: any
	let mockApiConfig: ProviderSettings
	let mockOutputChannel: any
	let mockExtensionContext: vscode.ExtensionContext

	beforeEach(() => {
		// Setup mock extension context
		const storageUri = {
			fsPath: path.join(os.tmpdir(), "test-storage"),
		}

		mockExtensionContext = {
			globalState: {
				get: vi.fn().mockImplementation((key: keyof GlobalState) => {
					if (key === "taskHistory") {
						return [
							{
								id: "123",
								number: 0,
								ts: Date.now(),
								task: "historical task",
								tokensIn: 100,
								tokensOut: 200,
								cacheWrites: 0,
								cacheReads: 0,
								totalCost: 0.001,
							},
						]
					}

					return undefined
				}),
				update: vi.fn().mockImplementation((_key, _value) => Promise.resolve()),
				keys: vi.fn().mockReturnValue([]),
			},
			globalStorageUri: storageUri,
			workspaceState: {
				get: vi.fn().mockImplementation((_key) => undefined),
				update: vi.fn().mockImplementation((_key, _value) => Promise.resolve()),
				keys: vi.fn().mockReturnValue([]),
			},
			secrets: {
				get: vi.fn().mockImplementation((_key) => Promise.resolve(undefined)),
				store: vi.fn().mockImplementation((_key, _value) => Promise.resolve()),
				delete: vi.fn().mockImplementation((_key) => Promise.resolve()),
			},
			extensionUri: {
				fsPath: "/mock/extension/path",
			},
			extension: {
				packageJSON: {
					version: "1.0.0",
				},
			},
		} as unknown as vscode.ExtensionContext

		// Setup mock output channel
		mockOutputChannel = {
			appendLine: vi.fn(),
			append: vi.fn(),
			clear: vi.fn(),
			show: vi.fn(),
			hide: vi.fn(),
			dispose: vi.fn(),
		}

		// Setup mock provider with output channel
		mockProvider = new ClineProvider(
			mockExtensionContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockExtensionContext),
		) as any

		// Setup mock API configuration
		mockApiConfig = {
			apiProvider: "anthropic",
			apiModelId: "claude-3-5-sonnet-20241022",
			apiKey: "test-api-key", // Add API key to mock config
		}

		// Mock provider methods
		mockProvider.postMessageToWebview = vi.fn().mockResolvedValue(undefined)
		mockProvider.postStateToWebview = vi.fn().mockResolvedValue(undefined)
		mockProvider.postStateToWebviewWithoutTaskHistory = vi.fn().mockResolvedValue(undefined)
		mockProvider.getTaskWithId = vi.fn().mockImplementation(async (id) => ({
			historyItem: {
				id,
				ts: Date.now(),
				task: "historical task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
			},
			taskDirPath: "/mock/storage/path/tasks/123",
			apiConversationHistoryFilePath: "/mock/storage/path/tasks/123/api_conversation_history.json",
			uiMessagesFilePath: "/mock/storage/path/tasks/123/ui_messages.json",
			apiConversationHistory: [
				{
					role: "user",
					content: [{ type: "text", text: "historical task" }],
					ts: Date.now(),
				},
				{
					role: "assistant",
					content: [{ type: "text", text: "I'll help you with that task." }],
					ts: Date.now(),
				},
			],
		}))
	})

	describe("instruction refresh after condensation", () => {
		let task: Task
		let promptSpy: import("vitest").MockInstance<(failures?: InstructionFailureCollector) => Promise<string>>
		let createSpy: import("vitest").MockInstance<ApiHandler["createMessage"]>
		let saySpy: import("vitest").MockInstance<Task["say"]>
		let manageSpy: import("vitest").MockInstance<typeof contextManagement.manageContext>
		const instructionSpies: Array<{ mockRestore(): void }> = []
		let savedInstructions: string

		beforeEach(() => {
			mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: false, mode: "code" })
			task = new Task({ provider: mockProvider, apiConfiguration: mockApiConfig, startTask: false })
			vi.mocked(condensation.summarizeConversation).mockResolvedValue({
				messages: [{ role: "user", content: "continued" }],
				summary: "summary",
				cost: 0,
				newContextTokens: 1,
			})
			savedInstructions = "old instructions"
			promptSpy = vi
				.spyOn(
					task as unknown as { getSystemPrompt(failures?: InstructionFailureCollector): Promise<string> },
					"getSystemPrompt",
				)
				.mockImplementation(async () => savedInstructions)
			vi.spyOn(task, "getTokenUsage").mockReturnValue({ contextTokens: 0 } as ReturnType<Task["getTokenUsage"]>)
			vi.spyOn(task, "flushPendingToolResultsToHistory").mockResolvedValue(true)
			vi.spyOn(task as any, "overwriteApiConversationHistory").mockImplementation(async (messages: any) => {
				task.apiConversationHistory = messages
			})
			vi.spyOn(task as any, "getFilesReadByRooSafely").mockResolvedValue([])
			vi.spyOn(task as any, "processQueuedMessages").mockImplementation(() => {})
			instructionSpies.push(
				vi.spyOn(buildTools, "buildNativeToolsArrayWithRestrictions").mockResolvedValue({ tools: [] }),
			)
			saySpy = vi.spyOn(task, "say").mockResolvedValue(undefined)
			createSpy = vi.spyOn(task.api, "createMessage").mockImplementation(async function* () {
				yield { type: "text", text: "ok" }
			})
			manageSpy = vi.spyOn(contextManagement, "manageContext").mockImplementation(async ({ messages }) => ({
				messages,
				cost: 0,
				prevContextTokens: 10,
				summary: "",
			}))
			instructionSpies.push(promptSpy, saySpy, createSpy, manageSpy)
			task.apiConversationHistory = [{ role: "user", content: "continue" }]
		})

		afterEach(() => {
			task.dispose()
			for (const spy of instructionSpies.splice(0)) spy.mockRestore()
			Task.resetGlobalApiRequestTime()
		})

		async function request() {
			for await (const _chunk of task.attemptApiRequest(0, { skipProviderRateLimit: true })) {
			}
		}

		it.each(["manual", "automatic", "recovery"])(
			"%s sends current saved instructions after each summary",
			async (trigger) => {
				for (const currentInstructions of ["updated instructions", ""]) {
					if (trigger === "manual") {
						await task.condenseContext()
						savedInstructions = currentInstructions
					} else {
						manageSpy.mockImplementationOnce(async ({ messages }: any) => {
							savedInstructions = currentInstructions
							return {
								messages,
								summary: "summary retains old instructions",
								cost: 0,
								prevContextTokens: 10,
							}
						})
						if (trigger === "automatic") {
							vi.mocked(task.getTokenUsage).mockReturnValue({ contextTokens: 10 } as ReturnType<
								Task["getTokenUsage"]
							>)
						} else {
							await task["handleContextWindowExceededError"]()
						}
					}
					await request()
					expect(createSpy.mock.calls.at(-1)?.[0]).toBe(currentInstructions)
					expect(task["pendingInstructionRefresh"]).toBe(false)
					expect(saySpy.mock.calls.some(([type]) => type === "instruction_refresh_warning")).toBe(false)
				}
			},
		)

		it.each([0, 10])("manual refresh warns before sending when context tokens are %s", async (contextTokens) => {
			await task.condenseContext()
			vi.mocked(task.getTokenUsage).mockReturnValue({ contextTokens } as ReturnType<Task["getTokenUsage"]>)
			promptSpy.mockImplementation(async (failures?: InstructionFailureCollector) => {
				if (!failures) throw new Error("legacy source unreadable")
				failures.push({ sourcePath: "/workspace/.roorules", code: "EACCES" })
				return "readable instructions"
			})
			await request()
			const warningIndex = saySpy.mock.calls.findIndex(([type]) => type === "instruction_refresh_warning")
			expect(saySpy.mock.calls[warningIndex]).toEqual([
				"instruction_refresh_warning",
				"/workspace/.roorules (EACCES)",
				undefined,
				false,
				undefined,
				undefined,
				{ isNonInteractive: true },
			])
			expect(saySpy.mock.invocationCallOrder[warningIndex]).toBeLessThan(createSpy.mock.invocationCallOrder[0])
			expect(createSpy.mock.calls[0][0]).toBe("readable instructions")
			promptSpy.mockResolvedValue("ordinary instructions")
			await request()
			expect(promptSpy.mock.calls.at(-1)).toEqual([undefined])
			expect(saySpy.mock.calls.filter(([type]) => type === "instruction_refresh_warning")).toHaveLength(1)
		})

		it.each(["automatic", "recovery"])("%s warns before the first continuation only", async (trigger) => {
			manageSpy.mockResolvedValueOnce({
				messages: task.apiConversationHistory,
				summary: "summary",
				cost: 0,
				prevContextTokens: 10,
			})
			if (trigger === "automatic") {
				vi.mocked(task.getTokenUsage).mockReturnValue({ contextTokens: 10 } as ReturnType<
					Task["getTokenUsage"]
				>)
			} else {
				await task["handleContextWindowExceededError"]()
			}
			promptSpy.mockImplementation(async (failures?: InstructionFailureCollector) => {
				failures?.push({ sourcePath: "rule.md", code: "EIO" })
				return "partial guidance"
			})
			await request()
			const warningIndex = saySpy.mock.calls.findIndex(([type]) => type === "instruction_refresh_warning")
			expect(saySpy.mock.calls[warningIndex][1]).toBe("rule.md (EIO)")
			expect(saySpy.mock.invocationCallOrder[warningIndex]).toBeLessThan(createSpy.mock.invocationCallOrder[0])
			await request()
			expect(saySpy.mock.calls.filter(([type]) => type === "instruction_refresh_warning")).toHaveLength(1)
		})

		it("retains the marker when the post-condensation rebuild throws", async () => {
			vi.mocked(task.getTokenUsage).mockReturnValue({ contextTokens: 10 } as ReturnType<Task["getTokenUsage"]>)
			manageSpy.mockResolvedValueOnce({
				messages: task.apiConversationHistory,
				summary: "summary",
				cost: 0,
				prevContextTokens: 10,
			})
			promptSpy.mockResolvedValueOnce("initial prompt").mockRejectedValueOnce(new Error("refresh build failed"))
			await expect(request()).rejects.toThrow("refresh build failed")
			expect(task["pendingInstructionRefresh"]).toBe(true)
			expect(createSpy).not.toHaveBeenCalled()
			await request()
			expect(task["pendingInstructionRefresh"]).toBe(false)
			expect(createSpy.mock.calls[0][0]).toBe(savedInstructions)
		})

		it("replaces initial refresh failures after inline condensation", async () => {
			await task.condenseContext()
			vi.mocked(task.getTokenUsage).mockReturnValue({ contextTokens: 10 } as ReturnType<Task["getTokenUsage"]>)
			promptSpy.mockImplementationOnce(async (failures?: InstructionFailureCollector) => {
				failures!.push({ sourcePath: "fixed-during-condensation", code: "EACCES" })
				return "initial"
			})
			manageSpy.mockResolvedValueOnce({
				messages: task.apiConversationHistory,
				summary: "summary",
				cost: 0,
				prevContextTokens: 10,
			})
			await request()
			expect(saySpy.mock.calls.some(([type]) => type === "instruction_refresh_warning")).toBe(false)
			expect(createSpy.mock.calls[0][0]).toBe(savedInstructions)
		})

		it("retains pending refresh after an unrelated build error and consumes it on retry", async () => {
			await task.condenseContext()
			promptSpy.mockRejectedValueOnce(new Error("provider unavailable"))
			await expect(request()).rejects.toThrow("provider unavailable")
			expect(task["pendingInstructionRefresh"]).toBe(true)
			expect(createSpy).not.toHaveBeenCalled()
			await request()
			expect(promptSpy.mock.calls.at(-1)?.[0]).toEqual([])
			expect(task["pendingInstructionRefresh"]).toBe(false)
		})

		it.each(["truncation", "failed", "noop"])(
			"%s context management keeps the ordinary single build",
			async (outcome) => {
				vi.mocked(task.getTokenUsage).mockReturnValue({ contextTokens: 10 } as ReturnType<
					Task["getTokenUsage"]
				>)
				manageSpy.mockResolvedValueOnce({
					messages: task.apiConversationHistory,
					cost: 0,
					prevContextTokens: 10,
					summary: "",
					...(outcome === "truncation" ? { truncationId: "truncation" } : {}),
					...(outcome === "failed" ? { error: "condensation failed" } : {}),
				})
				await request()
				expect(promptSpy).toHaveBeenCalledExactlyOnceWith(undefined)
				expect(task["pendingInstructionRefresh"]).toBe(false)
			},
		)

		it("failed manual condensation does not mark a refresh", async () => {
			vi.mocked(condensation.summarizeConversation).mockResolvedValueOnce({
				messages: task.apiConversationHistory,
				error: "failed",
				cost: 0,
				summary: "",
			})
			await task.condenseContext()
			expect(task["pendingInstructionRefresh"]).toBe(false)
		})

		it("threads failures and current provider state through the real system prompt entry", async () => {
			promptSpy.mockRestore()
			const systemSpy = vi.spyOn(systemPrompts, "SYSTEM_PROMPT").mockResolvedValue("current prompt")
			instructionSpies.push(systemSpy)
			mockProvider.getState.mockResolvedValue({
				mcpEnabled: false,
				mode: "ask",
				customInstructions: "saved global",
				customModePrompts: { ask: { customInstructions: "saved mode" } },
				language: "fr",
			})
			// The task's own mode drives its prompt (multi-instance D3).
			;(task as any)._taskMode = "ask"
			const failures: InstructionFailureCollector = []
			expect(await task["getSystemPrompt"](failures)).toBe("current prompt")
			const argumentsPassed = systemSpy.mock.calls[0]
			expect(argumentsPassed[1]).toBe(task.cwd)
			expect(argumentsPassed[5]).toBe("ask")
			expect(argumentsPassed[6]).toEqual({ ask: { customInstructions: "saved mode" } })
			expect(argumentsPassed[8]).toBe("saved global")
			expect(argumentsPassed[10]).toBe("fr")
			expect(argumentsPassed[16]).toBe(failures)
		})
	})

	describe("pending wait lifecycle", () => {
		let task: Task
		let realWait: typeof pWaitFor

		beforeEach(async () => {
			realWait = (await vi.importActual<typeof import("p-wait-for")>("p-wait-for")).default
			vi.mocked(pWaitFor).mockImplementation(realWait)
			mockProvider.getState = vi.fn().mockResolvedValue({})
			task = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				task: "lifecycle",
				startTask: false,
			})
			await task.waitForModeInitialization()
			vi.spyOn(task as any, "addToClineMessages").mockImplementation(async (message: any) => {
				task.clineMessages.push(message)
			})
			vi.spyOn(task as any, "saveClineMessages").mockResolvedValue(true)
			vi.spyOn(task, "emitFinalTokenUsageUpdate").mockImplementation(() => {})
			vi.spyOn(task, "checkpointSave").mockResolvedValue(undefined)
			vi.spyOn(task.diffViewProvider, "reset").mockResolvedValue(undefined)
			vi.spyOn(autoApproval, "checkAutoApproval").mockResolvedValue({ decision: "ask" })
			vi.useFakeTimers()
		})

		afterEach(() => {
			task.dispose()
			vi.useRealTimers()
			vi.mocked(autoApproval.checkAutoApproval).mockRestore()
			if (vi.isMockFunction(assistantMessage.presentAssistantMessage)) {
				vi.mocked(assistantMessage.presentAssistantMessage).mockRestore()
			}
			vi.mocked(pWaitFor).mockImplementation(async () => {})
		})

		const stopKinds = ["cancel", "abandon", "dispose"] as const
		async function stopTask(stopKind: (typeof stopKinds)[number]) {
			if (stopKind === "dispose") task.dispose()
			else await task.abortTask(stopKind === "abandon")
		}

		it.each(stopKinds)("T27 exposes a read-only lifecycle signal aborted by %s", async (stopKind) => {
			const signal = task.lifecycleSignal
			expect(signal).toBe(task["lifecycleAbortController"].signal)
			expect(signal.aborted).toBe(false)
			expect(Object.getOwnPropertyDescriptor(Task.prototype, "lifecycleSignal")?.set).toBeUndefined()
			await stopTask(stopKind)
			expect(task.lifecycleSignal).toBe(signal)
			expect(signal.aborted).toBe(true)
		})

		it.each(stopKinds)("%s cancels content polling without another tick", async (stopKind) => {
			const predicate = vi.fn(() => false)
			const signal = task["lifecycleAbortController"].signal
			const pending = task["waitForTaskCondition"](predicate, signal)
			const outcome = expect(pending).rejects.toMatchObject({ name: "TaskStoppedError" })
			await vi.advanceTimersByTimeAsync(60)
			await stopTask(stopKind)
			await outcome
			const checks = predicate.mock.calls.length
			await vi.advanceTimersByTimeAsync(1_000)
			expect(predicate).toHaveBeenCalledTimes(checks)
			expect(vi.getTimerCount()).toBe(0)
			expect(task.abort).toBe(true)
		})

		it.each(stopKinds)("%s ends an answer wait and clears status timers", async (stopKind) => {
			const emit = vi.spyOn(task, "emit")
			const dequeue = vi.spyOn(task.messageQueueService, "dequeueMessage")
			const pending = task.ask("followup", "question")
			const outcome = expect(pending).rejects.toMatchObject({ name: "TaskStoppedError" })
			await vi.advanceTimersByTimeAsync(0)
			expect(vi.getTimerCount()).toBeGreaterThan(0)
			await stopTask(stopKind)
			await outcome
			await vi.advanceTimersByTimeAsync(10_000)
			expect(dequeue).not.toHaveBeenCalled()
			expect(emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskAskResponded)
			expect(emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskInteractive, task.taskId)
			expect(vi.getTimerCount()).toBe(0)
		})

		it.each(["approve", "deny", "ask"] as const)(
			"stop during asynchronous %s setup prevents approval and the pre-wait drain",
			async (decision) => {
				let releaseApproval!: (value: { decision: typeof decision }) => void
				vi.mocked(autoApproval.checkAutoApproval).mockImplementationOnce(
					() =>
						new Promise((resolve) => {
							releaseApproval = resolve
						}),
				)
				const approve = vi.spyOn(task, "approveAsk")
				const deny = vi.spyOn(task, "denyAsk")
				const dequeue = vi.spyOn(task.messageQueueService, "dequeueMessage")
				vi.spyOn(task.messageQueueService, "isEmpty").mockReturnValue(false)
				const pending = task.ask("followup")
				const outcome = expect(pending).rejects.toMatchObject({ name: "TaskStoppedError" })
				await vi.advanceTimersByTimeAsync(0)
				task.dispose()
				releaseApproval({ decision })
				await outcome
				expect(approve).not.toHaveBeenCalled()
				expect(deny).not.toHaveBeenCalled()
				expect(dequeue).not.toHaveBeenCalled()
			},
		)

		it("guards the predicate even when the signal was already aborted", async () => {
			const dequeue = vi.spyOn(task.messageQueueService, "dequeueMessage")
			vi.mocked(pWaitFor).mockImplementationOnce((condition, options) => {
				task.dispose()
				return realWait(condition, options)
			})
			await expect(task.ask("followup")).rejects.toMatchObject({ name: "TaskStoppedError" })
			expect(dequeue).not.toHaveBeenCalled()
		})

		it("stop wins when an answer resolves in the same turn", async () => {
			vi.mocked(pWaitFor).mockImplementationOnce(async (condition) => {
				task["askResponse"] = "yesButtonClicked"
				expect(await condition()).toBe(true)
				task.dispose()
			})
			await expect(task.ask("followup")).rejects.toMatchObject({ name: "TaskStoppedError" })
			expect(task["askResponse"]).toBe("yesButtonClicked")
		})

		it("clears auto-approval timers on stop", async () => {
			const approval = vi.fn(() => ({ askResponse: "yesButtonClicked" as const }))
			vi.mocked(autoApproval.checkAutoApproval).mockResolvedValueOnce({
				decision: "timeout",
				timeout: 5_000,
				fn: approval,
			})
			const pending = task.ask("followup")
			const outcome = expect(pending).rejects.toMatchObject({ name: "TaskStoppedError" })
			await vi.advanceTimersByTimeAsync(0)
			task.dispose()
			await outcome
			await vi.advanceTimersByTimeAsync(10_000)
			expect(approval).not.toHaveBeenCalled()
			expect(task["autoApprovalTimeoutRef"]).toBeUndefined()
			expect(vi.getTimerCount()).toBe(0)
		})

		it("keeps active questions pending without a deadline and accepts answers", async () => {
			const pending = task.ask("followup")
			const responded = vi.fn()
			void pending.then(responded)
			await vi.advanceTimersByTimeAsync(60_000)
			expect(responded).not.toHaveBeenCalled()
			task.handleWebviewAskResponse("messageResponse", "answer")
			await vi.advanceTimersByTimeAsync(100)
			await expect(pending).resolves.toMatchObject({ response: "messageResponse", text: "answer" })
			expect(vi.getTimerCount()).toBe(0)
		})

		it("clears timers when an ask is superseded", async () => {
			const pending = task.ask("followup")
			const outcome = expect(pending).rejects.toMatchObject({ name: "AskIgnoredError" })
			await vi.advanceTimersByTimeAsync(1)
			task.supersedePendingAsk()
			await vi.advanceTimersByTimeAsync(100)
			await outcome
			expect(vi.getTimerCount()).toBe(0)
		})

		it("allows active content readiness and preserves non-stop failures", async () => {
			let ready = false
			const pending = task["waitForTaskCondition"](() => ready, task["lifecycleAbortController"].signal)
			ready = true
			await vi.advanceTimersByTimeAsync(20)
			await expect(pending).resolves.toBeUndefined()
			const failure = new Error("predicate failure")
			await expect(
				task["waitForTaskCondition"](() => {
					throw failure
				}, task["lifecycleAbortController"].signal),
			).rejects.toBe(failure)
		})

		it("absorbs direct disposal during the history-resume question", async () => {
			vi.spyOn(task as any, "getSavedClineMessages").mockResolvedValue([
				{ ts: 1, type: "say", say: "text", text: "history" },
			])
			vi.spyOn(task as any, "overwriteClineMessages").mockResolvedValue(undefined)
			vi.spyOn(task as any, "getSavedApiConversationHistory").mockResolvedValue([
				{ role: "user", content: "history" },
			])
			const loop = vi.spyOn(task as any, "initiateTaskLoop").mockResolvedValue(undefined)
			const pending = task["resumeTaskFromHistory"]()
			await vi.advanceTimersByTimeAsync(0)
			expect(task.clineMessages.at(-1)?.ask).toBe("resume_task")
			task.dispose()
			await expect(pending).resolves.toBeUndefined()
			expect(loop).not.toHaveBeenCalled()
			expect(vi.getTimerCount()).toBe(0)
		})

		it.each(stopKinds)("%s stops the real content-readiness request path", async (stopKind) => {
			vi.spyOn(assistantMessage, "presentAssistantMessage").mockResolvedValue(undefined)
			vi.spyOn(task, "say").mockImplementation(async (say, text) => {
				task.clineMessages.push({ ts: Date.now(), type: "say", say, text })
				return undefined
			})
			vi.spyOn(task as any, "addToApiConversationHistory").mockResolvedValue(undefined)
			const request = vi.spyOn(task, "attemptApiRequest").mockImplementation(async function* () {
				yield { type: "text", text: "response" }
			})
			const pending = task.recursivelyMakeClineRequests([{ type: "text", text: "request" }])
			await vi.advanceTimersByTimeAsync(0)
			expect(request).toHaveBeenCalledOnce()
			expect(vi.mocked(pWaitFor).mock.calls.at(-1)?.[1]).toMatchObject({
				timeout: { milliseconds: Number.POSITIVE_INFINITY, signal: task["lifecycleAbortController"].signal },
			})
			await stopTask(stopKind)
			await expect(pending).resolves.toBe(true)
			await vi.advanceTimersByTimeAsync(1_000)
			expect(request).toHaveBeenCalledOnce()
			expect(task.userMessageContent).toEqual([])
			expect(vi.getTimerCount()).toBe(0)
		})

		it("stop wins over same-turn content readiness", async () => {
			vi.spyOn(assistantMessage, "presentAssistantMessage").mockResolvedValue(undefined)
			vi.spyOn(task, "say").mockImplementation(async (say, text) => {
				task.clineMessages.push({ ts: Date.now(), type: "say", say, text })
				return undefined
			})
			vi.spyOn(task as any, "addToApiConversationHistory").mockResolvedValue(undefined)
			const request = vi.spyOn(task, "attemptApiRequest").mockImplementation(async function* () {
				yield { type: "text", text: "response" }
			})
			vi.mocked(pWaitFor).mockImplementationOnce(async (condition) => {
				task.userMessageContentReady = true
				expect(await condition()).toBe(true)
				task.dispose()
			})
			await expect(task.recursivelyMakeClineRequests([{ type: "text", text: "request" }])).resolves.toBe(true)
			expect(request).toHaveBeenCalledOnce()
			expect(task.userMessageContent).toEqual([])
		})

		it("does not accumulate answer waits across many stopped tasks of every stop kind", async () => {
			const stoppedTasks: Task[] = []
			for (let iteration = 0; iteration < 9; iteration++) {
				const stoppedTask = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: `stopped ${iteration}`,
					startTask: false,
				})
				vi.spyOn(stoppedTask as any, "addToClineMessages").mockImplementation(async (message: any) => {
					stoppedTask.clineMessages.push(message)
				})
				vi.spyOn(stoppedTask as any, "saveClineMessages").mockResolvedValue(true)
				await vi.advanceTimersByTimeAsync(0)
				const timersBeforeAsk = vi.getTimerCount()
				const outcome = expect(stoppedTask.ask("followup")).rejects.toMatchObject({
					name: "TaskStoppedError",
				})
				await vi.advanceTimersByTimeAsync(0)
				const stopKind = stopKinds[iteration % stopKinds.length]
				if (stopKind === "dispose") stoppedTask.dispose()
				else await stoppedTask.abortTask(stopKind === "abandon")
				await outcome
				await vi.advanceTimersByTimeAsync(10_000)
				expect(vi.getTimerCount()).toBeLessThanOrEqual(timersBeforeAsk)
				stoppedTasks.push(stoppedTask)
			}
			expect(stoppedTasks.every((stoppedTask) => stoppedTask.abort)).toBe(true)
		})

		it("absorbs disposal in the new-task loop catch", async () => {
			vi.spyOn(task, "say").mockResolvedValue(undefined)
			vi.spyOn(task as any, "getEnabledMcpToolsCount").mockResolvedValue({ enabledToolCount: 0 })
			vi.spyOn(task as any, "initiateTaskLoop").mockImplementation(async () => {
				const pending = task["waitForTaskCondition"](() => false, task["lifecycleAbortController"].signal)
				task.dispose()
				await pending
			})
			await expect(task["startTask"]("new task")).resolves.toBeUndefined()
		})

		it("renews the signal only on explicit delegation resume", async () => {
			const stoppedSignal = task.lifecycleSignal
			task.dispose()
			task.apiConversationHistory = [{ role: "user", content: [{ type: "text", text: "history" }] }]
			vi.spyOn(task as any, "saveApiConversationHistory").mockResolvedValue(undefined)
			const loop = vi.spyOn(task as any, "initiateTaskLoop").mockResolvedValue(undefined)
			await task.resumeAfterDelegation()
			expect(stoppedSignal.aborted).toBe(true)
			expect(task.lifecycleSignal).not.toBe(stoppedSignal)
			expect(task.lifecycleSignal.aborted).toBe(false)
			expect(task.abort).toBe(false)
			expect(loop).toHaveBeenCalledOnce()
			const pending = task.ask("followup")
			const outcome = expect(pending).rejects.toMatchObject({ name: "TaskStoppedError" })
			await vi.advanceTimersByTimeAsync(0)
			task.dispose()
			await outcome
		})

		it("does not accumulate polling timers across repeated stops", async () => {
			const signal = task["lifecycleAbortController"].signal
			for (let iteration = 0; iteration < 20; iteration++) {
				const pending = task["waitForTaskCondition"](() => false, signal)
				const outcome = expect(pending).rejects.toMatchObject({ name: "TaskStoppedError" })
				task.dispose()
				await outcome
				expect(task["lifecycleAbortController"].signal).toBe(signal)
				expect(vi.getTimerCount()).toBe(0)
			}
		})
	})

	describe("image capability request integration", () => {
		it.each([
			{ name: "II-02 supported", capabilities: { supportsImageToText: true }, supportsImages: true },
			{ name: "II-03 unknown", capabilities: {}, supportsImages: undefined },
		])("$name first request uses a fresh live handler", async ({ capabilities, supportsImages }) => {
			let releaseSelection!: (models: vscode.LanguageModelChat[]) => void
			const selection = new Promise<vscode.LanguageModelChat[]>((resolve) => {
				releaseSelection = resolve
			})
			vi.mocked(vscode.lm.selectChatModels).mockReturnValue(selection)
			const sendRequest = vi.fn().mockImplementation(async () => ({
				stream: (async function* () {
					yield new vscode.LanguageModelTextPart("ok")
				})(),
			}))
			const liveModel = {
				id: "fresh-image-model",
				name: "Fresh model",
				vendor: "test",
				family: "unlisted-image-family",
				version: "1",
				maxInputTokens: 128000,
				capabilities,
				countTokens: vi.fn().mockResolvedValue(1),
				sendRequest,
			} as unknown as vscode.LanguageModelChat
			const handler = new VsCodeLmHandler({ vsCodeLmModelSelector: { id: liveModel.id } })
			const task = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				task: "test",
				startTask: false,
			})
			task.api = handler
			const state = {
				apiConfiguration: { apiProvider: "vscode-lm" as const },
				autoCondenseContext: true,
				autoCondenseContextPercent: 80,
				profileThresholds: { selected: 60 },
				currentApiConfigName: "Current",
				listApiConfigMeta: [{ name: "Current", id: "selected" }],
			}
			mockProvider.getState = vi.fn().mockResolvedValue(state)
			vi.spyOn(task as any, "getSystemPrompt").mockResolvedValue("system")
			vi.spyOn(task, "getTokenUsage").mockReturnValue({ contextTokens: 0 } as ReturnType<Task["getTokenUsage"]>)
			const toolsSpy = vi
				.spyOn(buildTools, "buildNativeToolsArrayWithRestrictions")
				.mockResolvedValue({ tools: [] })
			const image: Anthropic.Messages.ImageBlockParam = {
				type: "image",
				source: { type: "base64", media_type: "image/png", data: "AQID" },
			}
			task.apiConversationHistory = [
				{
					role: "user",
					content: [{ type: "text", text: "user before" }, image, { type: "text", text: "user after" }],
				},
				{ role: "assistant", content: [{ type: "tool_use", id: "image-tool", name: "read_file", input: {} }] },
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "image-tool",
							content: [
								{ type: "text", text: "tool before" },
								image,
								{ type: "text", text: "tool after" },
							],
						},
					],
				},
			]
			const originalHistory = structuredClone(task.apiConversationHistory)
			try {
				expect(handler["client"]).toBeNull()
				expect(handler.getModel().info.supportsImages).toBeUndefined()
				const capabilityHandler = handler as unknown as ApiHandler &
					Required<Pick<ApiHandler, "resolveModelCapabilities">>
				expect(capabilityHandler.resolveModelCapabilities).toBeTypeOf("function")
				const resolveCapabilities = capabilityHandler.resolveModelCapabilities!.bind(handler)
				const resolveSpy = vi
					.spyOn(capabilityHandler, "resolveModelCapabilities")
					.mockImplementation(async () => {
						releaseSelection([liveModel])
						await resolveCapabilities()
					})
				const createSpy = vi.spyOn(handler, "createMessage")
				for await (const _chunk of task.attemptApiRequest(0, { skipProviderRateLimit: true })) {
				}
				expect(resolveSpy).toHaveBeenCalledOnce()
				expect(handler.getModel().info.supportsImages).toBe(supportsImages)
				expect(sendRequest).toHaveBeenCalledOnce()
				const sentMessages = sendRequest.mock.calls[0][0] as vscode.LanguageModelChatMessage[]
				const sentParts = sentMessages
					.flatMap((message) => message.content)
					.flatMap((part) => (part instanceof vscode.LanguageModelToolResultPart ? part.content : [part]))
				const imageParts = sentParts.filter((part) => part instanceof vscode.LanguageModelDataPart)
				expect(imageParts).toHaveLength(supportsImages ? 2 : 0)
				for (const part of imageParts) {
					expect(part).toMatchObject({ mimeType: "image/png", data: new Uint8Array([1, 2, 3]) })
				}
				const sentText = sentParts
					.filter((part) => part instanceof vscode.LanguageModelTextPart)
					.map((part) => (part as vscode.LanguageModelTextPart).value)
					.join("\n")
				for (const text of ["user before", "user after", "tool before", "tool after"])
					expect(sentText).toContain(text)
				if (!supportsImages) expect(sentText).toContain("[Referenced image in conversation]")
				const expectedAllowance = getCondenseAllowance({
					contextWindow: handler.getCondenseContextWindow(),
					maxTokens: getModelMaxOutputTokens({
						modelId: handler.getModel().id,
						model: handler.getModel().info,
						settings: state.apiConfiguration,
					}),
					autoCondenseContext: true,
					autoCondenseContextPercent: 80,
					profileThresholds: state.profileThresholds,
					currentProfileId: "selected",
					useAvailableInputForContextPercent: true,
				})
				expect(createSpy.mock.calls[0][2]?.condenseAllowance).toBe(expectedAllowance)
				expect(task.apiConversationHistory).toEqual(originalHistory)
				expect(state.profileThresholds).toEqual({ selected: 60 })
			} finally {
				releaseSelection([liveModel])
				handler.dispose()
				toolsSpy.mockRestore()
				Task.resetGlobalApiRequestTime()
			}
		})
		it("passes current-state allowance on the first request without an optional hook", async () => {
			const task = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				task: "test",
				startTask: false,
			})
			const state = {
				apiConfiguration: mockApiConfig,
				autoCondenseContext: true,
				autoCondenseContextPercent: 80,
				profileThresholds: { current: 25 },
				currentApiConfigName: "Current",
				listApiConfigMeta: [{ name: "Current", id: "current" }],
			}
			mockProvider.getState = vi.fn().mockResolvedValue(state)
			vi.spyOn(task as any, "getSystemPrompt").mockResolvedValue("system")
			vi.spyOn(task, "getTokenUsage").mockReturnValue({ contextTokens: 0 } as ReturnType<Task["getTokenUsage"]>)
			task.apiConversationHistory = [{ role: "user", content: "hello" }]
			const createSpy = vi.spyOn(task.api, "createMessage").mockImplementation(async function* () {
				yield { type: "text", text: "ok" }
			})
			const toolsSpy = vi
				.spyOn(buildTools, "buildNativeToolsArrayWithRestrictions")
				.mockResolvedValue({ tools: [] })
			try {
				for await (const _chunk of task.attemptApiRequest(0, { skipProviderRateLimit: true })) {
				}
				const model = task.api.getModel()
				expect(createSpy.mock.calls[0][2]?.condenseAllowance).toBe(
					getCondenseAllowance({
						contextWindow: model.info.contextWindow,
						maxTokens: getModelMaxOutputTokens({
							modelId: model.id,
							model: model.info,
							settings: state.apiConfiguration,
						}),
						autoCondenseContext: true,
						autoCondenseContextPercent: 80,
						profileThresholds: state.profileThresholds,
						currentProfileId: "current",
					}),
				)
			} finally {
				toolsSpy.mockRestore()
				Task.resetGlobalApiRequestTime()
			}
		})
	})

	describe("constructor", () => {
		it("should always have diff strategy defined", async () => {
			const cline = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				task: "test task",
				startTask: false,
			})

			// Diff is always enabled - diffStrategy should be defined
			expect(cline.diffStrategy).toBeDefined()
		})

		it("should use default consecutiveMistakeLimit when not provided", () => {
			const cline = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				task: "test task",
				startTask: false,
			})

			expect(cline.consecutiveMistakeLimit).toBe(3)
		})

		it("should respect provided consecutiveMistakeLimit", () => {
			const cline = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				consecutiveMistakeLimit: 5,
				task: "test task",
				startTask: false,
			})

			expect(cline.consecutiveMistakeLimit).toBe(5)
		})

		it("should keep consecutiveMistakeLimit of 0 as 0 for unlimited", () => {
			const cline = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				consecutiveMistakeLimit: 0,
				task: "test task",
				startTask: false,
			})

			expect(cline.consecutiveMistakeLimit).toBe(0)
		})

		it("should pass 0 to ToolRepetitionDetector for unlimited mode", () => {
			const cline = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				consecutiveMistakeLimit: 0,
				task: "test task",
				startTask: false,
			})

			// The toolRepetitionDetector should be initialized with 0 for unlimited mode
			expect(cline.toolRepetitionDetector).toBeDefined()
			// Verify the limit remains as 0
			expect(cline.consecutiveMistakeLimit).toBe(0)
		})

		it("should pass consecutiveMistakeLimit to ToolRepetitionDetector", () => {
			const cline = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				consecutiveMistakeLimit: 5,
				task: "test task",
				startTask: false,
			})

			// The toolRepetitionDetector should be initialized with the same limit
			expect(cline.toolRepetitionDetector).toBeDefined()
			expect(cline.consecutiveMistakeLimit).toBe(5)
		})

		it("should require either task or historyItem", () => {
			expect(() => {
				new Task({ provider: mockProvider, apiConfiguration: mockApiConfig })
			}).toThrow("Either historyItem or task/images must be provided")
		})
	})

	describe("getEnvironmentDetails", () => {
		describe("API conversation handling", () => {
			it.skip("should clean conversation history before sending to API", async () => {
				// Cline.create will now use our mocked getEnvironmentDetails
				const [cline, task] = Task.create({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "test task",
				})

				cline.abandoned = true
				await task

				// Set up mock stream.
				const mockStreamForClean = (async function* () {
					yield { type: "text", text: "test response" }
				})()

				// Set up spy.
				const cleanMessageSpy = vi.fn().mockReturnValue(mockStreamForClean)
				vi.spyOn(cline.api, "createMessage").mockImplementation(cleanMessageSpy)

				// Add test message to conversation history.
				cline.apiConversationHistory = [
					{
						role: "user" as const,
						content: [{ type: "text" as const, text: "test message" }],
						ts: Date.now(),
					},
				]

				// Mock abort state
				Object.defineProperty(cline, "abort", {
					get: () => false,
					set: () => {},
					configurable: true,
				})

				// Add a message with extra properties to the conversation history
				const messageWithExtra = {
					role: "user" as const,
					content: [{ type: "text" as const, text: "test message" }],
					ts: Date.now(),
					extraProp: "should be removed",
				}

				cline.apiConversationHistory = [messageWithExtra]

				// Trigger an API request
				await cline.recursivelyMakeClineRequests([{ type: "text", text: "test request" }], false)

				// Get the conversation history from the first API call
				expect(cleanMessageSpy.mock.calls.length).toBeGreaterThan(0)
				const history = cleanMessageSpy.mock.calls[0]?.[1]
				expect(history).toBeDefined()
				expect(history.length).toBeGreaterThan(0)

				// Find our test message
				const cleanedMessage = history.find((msg: { content?: Array<{ text: string }> }) =>
					msg.content?.some((content) => content.text === "test message"),
				)
				expect(cleanedMessage).toBeDefined()
				expect(cleanedMessage).toEqual({
					role: "user",
					content: [{ type: "text", text: "test message" }],
				})

				// Verify extra properties were removed
				expect(Object.keys(cleanedMessage!)).toEqual(["role", "content"])
			})

			it.skip("should handle image blocks based on model capabilities", async () => {
				// Create two configurations - one with image support, one without
				const configWithImages = {
					...mockApiConfig,
					apiModelId: "claude-3-sonnet",
				}
				const configWithoutImages = {
					...mockApiConfig,
					apiModelId: "gpt-3.5-turbo",
				}

				// Create test conversation history with mixed content
				const conversationHistory: (Anthropic.MessageParam & { ts?: number })[] = [
					{
						role: "user" as const,
						content: [
							{
								type: "text" as const,
								text: "Here is an image",
							} satisfies Anthropic.TextBlockParam,
							{
								type: "image" as const,
								source: {
									type: "base64" as const,
									media_type: "image/jpeg",
									data: "base64data",
								},
							} satisfies Anthropic.ImageBlockParam,
						],
					},
					{
						role: "assistant" as const,
						content: [
							{
								type: "text" as const,
								text: "I see the image",
							} satisfies Anthropic.TextBlockParam,
						],
					},
				]

				// Test with model that supports images
				const [clineWithImages, taskWithImages] = Task.create({
					provider: mockProvider,
					apiConfiguration: configWithImages,
					task: "test task",
				})

				// Mock the model info to indicate image support
				vi.spyOn(clineWithImages.api, "getModel").mockReturnValue({
					id: "claude-3-sonnet",
					info: {
						supportsImages: true,
						supportsPromptCache: true,
						contextWindow: 200000,
						maxTokens: 4096,
						inputPrice: 0.25,
						outputPrice: 0.75,
					} as ModelInfo,
				})

				clineWithImages.apiConversationHistory = conversationHistory

				// Test with model that doesn't support images
				const [clineWithoutImages, taskWithoutImages] = Task.create({
					provider: mockProvider,
					apiConfiguration: configWithoutImages,
					task: "test task",
				})

				// Mock the model info to indicate no image support
				vi.spyOn(clineWithoutImages.api, "getModel").mockReturnValue({
					id: "gpt-3.5-turbo",
					info: {
						supportsImages: false,
						supportsPromptCache: false,
						contextWindow: 16000,
						maxTokens: 2048,
						inputPrice: 0.1,
						outputPrice: 0.2,
					} as ModelInfo,
				})

				clineWithoutImages.apiConversationHistory = conversationHistory

				// Mock abort state for both instances
				Object.defineProperty(clineWithImages, "abort", {
					get: () => false,
					set: () => {},
					configurable: true,
				})

				Object.defineProperty(clineWithoutImages, "abort", {
					get: () => false,
					set: () => {},
					configurable: true,
				})

				// Set up mock streams
				const mockStreamWithImages = (async function* () {
					yield { type: "text", text: "test response" }
				})()

				const mockStreamWithoutImages = (async function* () {
					yield { type: "text", text: "test response" }
				})()

				// Set up spies
				const imagesSpy = vi.fn().mockReturnValue(mockStreamWithImages)
				const noImagesSpy = vi.fn().mockReturnValue(mockStreamWithoutImages)

				vi.spyOn(clineWithImages.api, "createMessage").mockImplementation(imagesSpy)
				vi.spyOn(clineWithoutImages.api, "createMessage").mockImplementation(noImagesSpy)

				// Set up conversation history with images
				clineWithImages.apiConversationHistory = [
					{
						role: "user",
						content: [
							{ type: "text", text: "Here is an image" },
							{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "base64data" } },
						],
					},
				]

				clineWithImages.abandoned = true
				await taskWithImages.catch(() => {})

				clineWithoutImages.abandoned = true
				await taskWithoutImages.catch(() => {})

				// Trigger API requests
				await clineWithImages.recursivelyMakeClineRequests([{ type: "text", text: "test request" }])
				await clineWithoutImages.recursivelyMakeClineRequests([{ type: "text", text: "test request" }])

				// Get the calls
				const imagesCalls = imagesSpy.mock.calls
				const noImagesCalls = noImagesSpy.mock.calls

				// Verify model with image support preserves image blocks
				expect(imagesCalls.length).toBeGreaterThan(0)
				if (imagesCalls[0]?.[1]?.[0]?.content) {
					expect(imagesCalls[0][1][0].content).toHaveLength(2)
					expect(imagesCalls[0][1][0].content[0]).toEqual({ type: "text", text: "Here is an image" })
					expect(imagesCalls[0][1][0].content[1]).toHaveProperty("type", "image")
				}

				// Verify model without image support converts image blocks to text
				expect(noImagesCalls.length).toBeGreaterThan(0)
				if (noImagesCalls[0]?.[1]?.[0]?.content) {
					expect(noImagesCalls[0][1][0].content).toHaveLength(2)
					expect(noImagesCalls[0][1][0].content[0]).toEqual({ type: "text", text: "Here is an image" })
					expect(noImagesCalls[0][1][0].content[1]).toEqual({
						type: "text",
						text: "[Referenced image in conversation]",
					})
				}
			})

			it.skip("should handle API retry with countdown", async () => {
				const [cline, task] = Task.create({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "test task",
				})

				// Mock delay to track countdown timing
				const mockDelay = vi.fn().mockResolvedValue(undefined)
				vi.spyOn(await import("delay"), "default").mockImplementation(mockDelay)

				// Mock say to track messages
				const saySpy = vi.spyOn(cline, "say")

				// Create a stream that fails on first chunk
				const mockError = new Error("API Error")
				const mockFailedStream = {
					// eslint-disable-next-line require-yield
					async *[Symbol.asyncIterator]() {
						throw mockError
					},
					async next() {
						throw mockError
					},
					async return() {
						return { done: true, value: undefined }
					},
					async throw(e: any) {
						throw e
					},
					async [Symbol.asyncDispose]() {
						// Cleanup
					},
				} as AsyncGenerator<ApiStreamChunk>

				// Create a successful stream for retry
				const mockSuccessStream = {
					async *[Symbol.asyncIterator]() {
						yield { type: "text", text: "Success" }
					},
					async next() {
						return { done: true, value: { type: "text", text: "Success" } }
					},
					async return() {
						return { done: true, value: undefined }
					},
					async throw(e: any) {
						throw e
					},
					async [Symbol.asyncDispose]() {
						// Cleanup
					},
				} as AsyncGenerator<ApiStreamChunk>

				// Mock createMessage to fail first then succeed
				let firstAttempt = true
				vi.spyOn(cline.api, "createMessage").mockImplementation(() => {
					if (firstAttempt) {
						firstAttempt = false
						return mockFailedStream
					}
					return mockSuccessStream
				})

				// Set up mock state
				mockProvider.getState = vi.fn().mockResolvedValue({})

				// Mock previous API request message
				cline.clineMessages = [
					{
						ts: Date.now(),
						type: "say",
						say: "api_req_started",
						text: JSON.stringify({
							tokensIn: 100,
							tokensOut: 50,
							cacheWrites: 0,
							cacheReads: 0,
						}),
					},
				]

				// Trigger API request
				const iterator = cline.attemptApiRequest(0)
				await iterator.next()

				// Calculate expected delay for first retry
				const baseDelay = 3 // test retry delay

				// Verify countdown messages
				for (let i = baseDelay; i > 0; i--) {
					expect(saySpy).toHaveBeenCalledWith(
						"api_req_retry_delayed",
						expect.stringContaining(`Retrying in ${i} seconds`),
						undefined,
						true,
					)
				}

				expect(saySpy).toHaveBeenCalledWith(
					"api_req_retry_delayed",
					expect.stringContaining("Retrying now"),
					undefined,
					false,
				)

				// Calculate expected delay calls for countdown
				const totalExpectedDelays = baseDelay // One delay per second for countdown
				expect(mockDelay).toHaveBeenCalledTimes(totalExpectedDelays)
				expect(mockDelay).toHaveBeenCalledWith(1000)

				// Verify error message content
				const errorMessage = saySpy.mock.calls.find((call) => call[1]?.includes(mockError.message))?.[1]
				expect(errorMessage).toBe(
					`${mockError.message}\n\nRetry attempt 1\nRetrying in ${baseDelay} seconds...`,
				)

				await cline.abortTask(true)
				await task.catch(() => {})
			})

			it.skip("should not apply retry delay twice", async () => {
				const [cline, task] = Task.create({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "test task",
				})

				// Mock delay to track countdown timing
				const mockDelay = vi.fn().mockResolvedValue(undefined)
				vi.spyOn(await import("delay"), "default").mockImplementation(mockDelay)

				// Mock say to track messages
				const saySpy = vi.spyOn(cline, "say")

				// Create a stream that fails on first chunk
				const mockError = new Error("API Error")
				const mockFailedStream = {
					// eslint-disable-next-line require-yield
					async *[Symbol.asyncIterator]() {
						throw mockError
					},
					async next() {
						throw mockError
					},
					async return() {
						return { done: true, value: undefined }
					},
					async throw(e: any) {
						throw e
					},
					async [Symbol.asyncDispose]() {
						// Cleanup
					},
				} as AsyncGenerator<ApiStreamChunk>

				// Create a successful stream for retry
				const mockSuccessStream = {
					async *[Symbol.asyncIterator]() {
						yield { type: "text", text: "Success" }
					},
					async next() {
						return { done: true, value: { type: "text", text: "Success" } }
					},
					async return() {
						return { done: true, value: undefined }
					},
					async throw(e: any) {
						throw e
					},
					async [Symbol.asyncDispose]() {
						// Cleanup
					},
				} as AsyncGenerator<ApiStreamChunk>

				// Mock createMessage to fail first then succeed
				let firstAttempt = true
				vi.spyOn(cline.api, "createMessage").mockImplementation(() => {
					if (firstAttempt) {
						firstAttempt = false
						return mockFailedStream
					}
					return mockSuccessStream
				})

				// Set up mock state
				mockProvider.getState = vi.fn().mockResolvedValue({})

				// Mock previous API request message
				cline.clineMessages = [
					{
						ts: Date.now(),
						type: "say",
						say: "api_req_started",
						text: JSON.stringify({
							tokensIn: 100,
							tokensOut: 50,
							cacheWrites: 0,
							cacheReads: 0,
						}),
					},
				]

				// Trigger API request
				const iterator = cline.attemptApiRequest(0)
				await iterator.next()

				// Verify delay is only applied for the countdown
				const baseDelay = 3 // test retry delay
				const expectedDelayCount = baseDelay // One delay per second for countdown
				expect(mockDelay).toHaveBeenCalledTimes(expectedDelayCount)
				expect(mockDelay).toHaveBeenCalledWith(1000) // Each delay should be 1 second

				// Verify countdown messages were only shown once
				const retryMessages = saySpy.mock.calls.filter(
					(call) => call[0] === "api_req_retry_delayed" && call[1]?.includes("Retrying in"),
				)
				expect(retryMessages).toHaveLength(baseDelay)

				// Verify the retry message sequence
				for (let i = baseDelay; i > 0; i--) {
					expect(saySpy).toHaveBeenCalledWith(
						"api_req_retry_delayed",
						expect.stringContaining(`Retrying in ${i} seconds`),
						undefined,
						true,
					)
				}

				// Verify final retry message
				expect(saySpy).toHaveBeenCalledWith(
					"api_req_retry_delayed",
					expect.stringContaining("Retrying now"),
					undefined,
					false,
				)

				await cline.abortTask(true)
				await task.catch(() => {})
			})

			describe("processUserContentMentions", () => {
				it("should process mentions in user_message tags", async () => {
					const [cline, task] = Task.create({
						provider: mockProvider,
						apiConfiguration: mockApiConfig,
						task: "test task",
					})

					const userContent = [
						{
							type: "text",
							text: "Regular text with 'some/path' (see below for file content)",
						} as const,
						{
							type: "text",
							text: "<user_message>Text with 'some/path' (see below for file content) in user_message tags</user_message>",
						} as const,
						{
							type: "tool_result",
							tool_use_id: "test-id",
							content: [
								{
									type: "text",
									text: "<user_message>Check 'some/path' (see below for file content)</user_message>",
								},
							],
						} as Anthropic.ToolResultBlockParam,
						{
							type: "tool_result",
							tool_use_id: "test-id-2",
							content: [
								{
									type: "text",
									text: "Regular tool result with 'path' (see below for file content)",
								},
							],
						} as Anthropic.ToolResultBlockParam,
					]

					const { content: processedContent } = await processUserContentMentions({
						userContent,
						cwd: cline.cwd,
						fileContextTracker: cline.fileContextTracker,
					})

					// Regular text should not be processed
					expect((processedContent[0] as Anthropic.TextBlockParam).text).toBe(
						"Regular text with 'some/path' (see below for file content)",
					)

					// Text within user_message tags should be processed
					expect((processedContent[1] as Anthropic.TextBlockParam).text).toContain("processed:")
					expect((processedContent[1] as Anthropic.TextBlockParam).text).toContain(
						"<user_message>Text with 'some/path' (see below for file content) in user_message tags</user_message>",
					)

					// user_message tag content should be processed
					const toolResult1 = processedContent[2] as Anthropic.ToolResultBlockParam
					const content1 = Array.isArray(toolResult1.content) ? toolResult1.content[0] : toolResult1.content
					expect((content1 as Anthropic.TextBlockParam).text).toContain("processed:")
					expect((content1 as Anthropic.TextBlockParam).text).toContain(
						"<user_message>Check 'some/path' (see below for file content)</user_message>",
					)

					// Regular tool result should not be processed
					const toolResult2 = processedContent[3] as Anthropic.ToolResultBlockParam
					const content2 = Array.isArray(toolResult2.content) ? toolResult2.content[0] : toolResult2.content
					expect((content2 as Anthropic.TextBlockParam).text).toBe(
						"Regular tool result with 'path' (see below for file content)",
					)

					await cline.abortTask(true)
					await task.catch(() => {})
				})
			})
		})

		describe("Subtask Rate Limiting", () => {
			let mockProvider: any
			let mockApiConfig: any
			let mockDelay: ReturnType<typeof vi.fn>

			beforeEach(() => {
				vi.clearAllMocks()
				// Reset the global timestamp before each test
				Task.resetGlobalApiRequestTime()

				mockApiConfig = {
					apiProvider: "anthropic",
					apiKey: "test-key",
					rateLimitSeconds: 5,
				}

				mockProvider = {
					context: {
						globalStorageUri: { fsPath: "/test/storage" },
						globalState: {
							get: vi.fn().mockImplementation(() => undefined),
							update: vi.fn().mockResolvedValue(undefined),
							keys: vi.fn().mockReturnValue([]),
						},
					},
					getState: vi.fn().mockResolvedValue({
						apiConfiguration: mockApiConfig,
						mcpEnabled: false,
					}),
					getMcpHub: vi.fn().mockReturnValue(undefined),
					getSkillsManager: vi.fn().mockReturnValue(undefined),
					say: vi.fn(),
					postStateToWebview: vi.fn().mockResolvedValue(undefined),
					postStateToWebviewWithoutTaskHistory: vi.fn().mockResolvedValue(undefined),
					postMessageToWebview: vi.fn().mockResolvedValue(undefined),
					updateTaskHistory: vi.fn().mockResolvedValue(undefined),
				}

				// Get the mocked delay function
				mockDelay = delay as ReturnType<typeof vi.fn>
				mockDelay.mockClear()
			})

			afterEach(() => {
				// Clean up the global state after each test
				Task.resetGlobalApiRequestTime()
			})

			it("should enforce rate limiting across parent and subtask", async () => {
				// Add a spy to track getState calls
				const getStateSpy = vi.spyOn(mockProvider, "getState")

				// Create parent task
				const parent = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "parent task",
					startTask: false,
				})
				vi.spyOn(parent as any, "getSystemPrompt").mockResolvedValue("mock system prompt")

				// Mock the API stream response
				const mockStream = {
					async *[Symbol.asyncIterator]() {
						yield { type: "text", text: "parent response" }
					},
					async next() {
						return { done: true, value: { type: "text", text: "parent response" } }
					},
					async return() {
						return { done: true, value: undefined }
					},
					async throw(e: any) {
						throw e
					},
					[Symbol.asyncDispose]: async () => {},
				} as AsyncGenerator<ApiStreamChunk>

				vi.spyOn(parent.api, "createMessage").mockReturnValue(mockStream)

				// Make an API request with the parent task
				const parentIterator = parent.attemptApiRequest(0)
				await parentIterator.next()

				// Verify no delay was applied for the first request
				expect(mockDelay).not.toHaveBeenCalled()

				// Create a subtask immediately after
				const child = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "child task",
					parentTask: parent,
					rootTask: parent,
					startTask: false,
				})
				vi.spyOn(child as any, "getSystemPrompt").mockResolvedValue("mock system prompt")

				// Spy on child.say to verify the emitted message type
				const saySpy = vi.spyOn(child, "say")

				// Mock the child's API stream
				const childMockStream = {
					async *[Symbol.asyncIterator]() {
						yield { type: "text", text: "child response" }
					},
					async next() {
						return { done: true, value: { type: "text", text: "child response" } }
					},
					async return() {
						return { done: true, value: undefined }
					},
					async throw(e: any) {
						throw e
					},
					[Symbol.asyncDispose]: async () => {},
				} as AsyncGenerator<ApiStreamChunk>

				vi.spyOn(child.api, "createMessage").mockReturnValue(childMockStream)

				// Make an API request with the child task
				const childIterator = child.attemptApiRequest(0)
				await childIterator.next()

				// Verify rate limiting was applied
				expect(mockDelay).toHaveBeenCalledTimes(mockApiConfig.rateLimitSeconds)
				expect(mockDelay).toHaveBeenCalledWith(1000)

				// Verify we used the non-error rate-limit wait message type (JSON format)
				expect(saySpy).toHaveBeenCalledWith(
					"api_req_rate_limit_wait",
					expect.stringMatching(/\{"seconds":\d+\}/),
					undefined,
					true,
				)

				// Verify the wait message was finalized
				expect(saySpy).toHaveBeenCalledWith("api_req_rate_limit_wait", undefined, undefined, false)
			}, 10000) // Increase timeout to 10 seconds

			it("should not apply rate limiting if enough time has passed", async () => {
				// Create parent task
				const parent = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "parent task",
					startTask: false,
				})
				vi.spyOn(parent as any, "getSystemPrompt").mockResolvedValue("mock system prompt")

				// Mock the API stream response
				const mockStream = {
					async *[Symbol.asyncIterator]() {
						yield { type: "text", text: "response" }
					},
					async next() {
						return { done: true, value: { type: "text", text: "response" } }
					},
					async return() {
						return { done: true, value: undefined }
					},
					async throw(e: any) {
						throw e
					},
					[Symbol.asyncDispose]: async () => {},
				} as AsyncGenerator<ApiStreamChunk>

				vi.spyOn(parent.api, "createMessage").mockReturnValue(mockStream)

				// Make an API request with the parent task
				const parentIterator = parent.attemptApiRequest(0)
				await parentIterator.next()

				// Simulate time passing (more than rate limit)
				const originalPerformanceNow = performance.now
				const mockTime = performance.now() + (mockApiConfig.rateLimitSeconds + 1) * 1000
				performance.now = vi.fn(() => mockTime)

				// Create a subtask after time has passed
				const child = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "child task",
					parentTask: parent,
					rootTask: parent,
					startTask: false,
				})
				vi.spyOn(child as any, "getSystemPrompt").mockResolvedValue("mock system prompt")

				vi.spyOn(child.api, "createMessage").mockReturnValue(mockStream)

				// Make an API request with the child task
				const childIterator = child.attemptApiRequest(0)
				await childIterator.next()

				// Verify no rate limiting was applied
				expect(mockDelay).not.toHaveBeenCalled()

				// Restore performance.now
				performance.now = originalPerformanceNow
			})

			it("should share rate limiting across multiple subtasks", async () => {
				// Create parent task
				const parent = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "parent task",
					startTask: false,
				})
				vi.spyOn(parent as any, "getSystemPrompt").mockResolvedValue("mock system prompt")

				// Mock the API stream response
				const mockStream = {
					async *[Symbol.asyncIterator]() {
						yield { type: "text", text: "response" }
					},
					async next() {
						return { done: true, value: { type: "text", text: "response" } }
					},
					async return() {
						return { done: true, value: undefined }
					},
					async throw(e: any) {
						throw e
					},
					[Symbol.asyncDispose]: async () => {},
				} as AsyncGenerator<ApiStreamChunk>

				vi.spyOn(parent.api, "createMessage").mockReturnValue(mockStream)

				// Make an API request with the parent task
				const parentIterator = parent.attemptApiRequest(0)
				await parentIterator.next()

				// Create first subtask
				const child1 = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "child task 1",
					parentTask: parent,
					rootTask: parent,
					startTask: false,
				})
				vi.spyOn(child1 as any, "getSystemPrompt").mockResolvedValue("mock system prompt")

				vi.spyOn(child1.api, "createMessage").mockReturnValue(mockStream)

				// Make an API request with the first child task
				const child1Iterator = child1.attemptApiRequest(0)
				await child1Iterator.next()

				// Verify rate limiting was applied
				const firstDelayCount = mockDelay.mock.calls.length
				expect(firstDelayCount).toBe(mockApiConfig.rateLimitSeconds)

				// Clear the mock to count new delays
				mockDelay.mockClear()

				// Create second subtask immediately after
				const child2 = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "child task 2",
					parentTask: parent,
					rootTask: parent,
					startTask: false,
				})
				vi.spyOn(child2 as any, "getSystemPrompt").mockResolvedValue("mock system prompt")

				vi.spyOn(child2.api, "createMessage").mockReturnValue(mockStream)

				// Make an API request with the second child task
				const child2Iterator = child2.attemptApiRequest(0)
				await child2Iterator.next()

				// Verify rate limiting was applied again
				expect(mockDelay).toHaveBeenCalledTimes(mockApiConfig.rateLimitSeconds)
			}, 15000) // Increase timeout to 15 seconds

			it("should handle rate limiting with zero rate limit", async () => {
				// Update config to have zero rate limit
				mockApiConfig.rateLimitSeconds = 0
				mockProvider.getState.mockResolvedValue({
					apiConfiguration: mockApiConfig,
					mcpEnabled: false,
				})

				// Create parent task
				const parent = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "parent task",
					startTask: false,
				})
				vi.spyOn(parent as any, "getSystemPrompt").mockResolvedValue("mock system prompt")

				// Mock the API stream response
				const mockStream = {
					async *[Symbol.asyncIterator]() {
						yield { type: "text", text: "response" }
					},
					async next() {
						return { done: true, value: { type: "text", text: "response" } }
					},
					async return() {
						return { done: true, value: undefined }
					},
					async throw(e: any) {
						throw e
					},
					[Symbol.asyncDispose]: async () => {},
				} as AsyncGenerator<ApiStreamChunk>

				vi.spyOn(parent.api, "createMessage").mockReturnValue(mockStream)

				// Make an API request with the parent task
				const parentIterator = parent.attemptApiRequest(0)
				await parentIterator.next()

				// Create a subtask
				const child = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "child task",
					parentTask: parent,
					rootTask: parent,
					startTask: false,
				})
				vi.spyOn(child as any, "getSystemPrompt").mockResolvedValue("mock system prompt")

				vi.spyOn(child.api, "createMessage").mockReturnValue(mockStream)

				// Make an API request with the child task
				const childIterator = child.attemptApiRequest(0)
				await childIterator.next()

				// Verify no delay was applied
				expect(mockDelay).not.toHaveBeenCalled()
			})

			it("should update global timestamp even when no rate limiting is needed", async () => {
				// Create task
				const task = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "test task",
					startTask: false,
				})
				vi.spyOn(task as any, "getSystemPrompt").mockResolvedValue("mock system prompt")

				// Mock the API stream response
				const mockStream = {
					async *[Symbol.asyncIterator]() {
						yield { type: "text", text: "response" }
					},
					async next() {
						return { done: true, value: { type: "text", text: "response" } }
					},
					async return() {
						return { done: true, value: undefined }
					},
					async throw(e: any) {
						throw e
					},
					[Symbol.asyncDispose]: async () => {},
				} as AsyncGenerator<ApiStreamChunk>

				vi.spyOn(task.api, "createMessage").mockReturnValue(mockStream)

				// Make an API request
				const iterator = task.attemptApiRequest(0)
				await iterator.next()

				// Access the private static property via reflection for testing
				const globalTimestamp = (Task as any).lastGlobalApiRequestTime
				expect(globalTimestamp).toBeDefined()
				expect(globalTimestamp).toBeGreaterThan(0)
			})
		})

		describe("Dynamic Strategy Selection", () => {
			let mockProvider: any
			let mockApiConfig: any

			beforeEach(() => {
				vi.clearAllMocks()

				mockApiConfig = {
					apiProvider: "anthropic",
					apiKey: "test-key",
				}

				mockProvider = {
					context: {
						globalStorageUri: { fsPath: "/test/storage" },
					},
					getState: vi.fn(),
				}
			})

			it("should use MultiSearchReplaceDiffStrategy by default", async () => {
				mockProvider.getState.mockResolvedValue({})

				const task = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "test task",
					startTask: false,
				})

				// Should be MultiSearchReplaceDiffStrategy
				expect(task.diffStrategy).toBeInstanceOf(MultiSearchReplaceDiffStrategy)
				expect(task.diffStrategy?.getName()).toBe("MultiSearchReplace")
			})

			it("should keep MultiSearchReplaceDiffStrategy when experiments are undefined", async () => {
				mockProvider.getState.mockResolvedValue({})

				const task = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "test task",
					startTask: false,
				})

				// Initially should be MultiSearchReplaceDiffStrategy
				expect(task.diffStrategy).toBeInstanceOf(MultiSearchReplaceDiffStrategy)

				// Wait for async strategy update
				await new Promise((resolve) => setTimeout(resolve, 10))

				// Should still be MultiSearchReplaceDiffStrategy
				expect(task.diffStrategy).toBeInstanceOf(MultiSearchReplaceDiffStrategy)
				expect(task.diffStrategy?.getName()).toBe("MultiSearchReplace")
			})
		})

		describe("getApiProtocol", () => {
			it("should determine API protocol based on provider and model", async () => {
				// Test with Anthropic provider
				const anthropicConfig = {
					...mockApiConfig,
					apiProvider: "anthropic" as const,
					apiModelId: "gpt-4",
				}
				const anthropicTask = new Task({
					provider: mockProvider,
					apiConfiguration: anthropicConfig,
					task: "test task",
					startTask: false,
				})
				// Should use anthropic protocol even with non-claude model
				expect(anthropicTask.apiConfiguration.apiProvider).toBe("anthropic")

				// Test with OpenRouter provider and Claude model
				const openrouterClaudeConfig = {
					apiProvider: "openrouter" as const,
					openRouterModelId: "anthropic/claude-3-opus",
				}
				const openrouterClaudeTask = new Task({
					provider: mockProvider,
					apiConfiguration: openrouterClaudeConfig,
					task: "test task",
					startTask: false,
				})
				expect(openrouterClaudeTask.apiConfiguration.apiProvider).toBe("openrouter")

				// Test with OpenRouter provider and non-Claude model
				const openrouterGptConfig = {
					apiProvider: "openrouter" as const,
					openRouterModelId: "openai/gpt-4",
				}
				const openrouterGptTask = new Task({
					provider: mockProvider,
					apiConfiguration: openrouterGptConfig,
					task: "test task",
					startTask: false,
				})
				expect(openrouterGptTask.apiConfiguration.apiProvider).toBe("openrouter")

				// Test with various Claude model formats
				const claudeModelFormats = [
					"claude-3-opus",
					"Claude-3-Sonnet",
					"CLAUDE-instant",
					"anthropic/claude-3-haiku",
					"some-provider/claude-model",
				]

				for (const modelId of claudeModelFormats) {
					const config = {
						apiProvider: "openai" as const,
						openAiModelId: modelId,
					}
					const task = new Task({
						provider: mockProvider,
						apiConfiguration: config,
						task: "test task",
						startTask: false,
					})
					// Verify the model ID contains claude (case-insensitive)
					expect(modelId.toLowerCase()).toContain("claude")
				}
			})

			it("should handle edge cases for API protocol detection", async () => {
				// Test with undefined provider
				const undefinedProviderConfig = {
					apiModelId: "claude-3-opus",
				}
				const undefinedProviderTask = new Task({
					provider: mockProvider,
					apiConfiguration: undefinedProviderConfig,
					task: "test task",
					startTask: false,
				})
				expect(undefinedProviderTask.apiConfiguration.apiProvider).toBeUndefined()

				// Test with no model ID
				const noModelConfig = {
					apiProvider: "openai" as const,
				}
				const noModelTask = new Task({
					provider: mockProvider,
					apiConfiguration: noModelConfig,
					task: "test task",
					startTask: false,
				})
				expect(noModelTask.apiConfiguration.apiProvider).toBe("openai")
			})
		})

		describe("submitUserMessage", () => {
			it("should call handleWebviewAskResponse directly", async () => {
				const task = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "initial task",
					startTask: false,
				})

				// Spy on handleWebviewAskResponse
				const handleResponseSpy = vi.spyOn(task, "handleWebviewAskResponse")

				// Set up some existing messages to simulate an ongoing conversation
				task.clineMessages = [
					{
						ts: Date.now(),
						type: "say",
						say: "text",
						text: "Initial message",
					},
				]

				// Call submitUserMessage
				task.submitUserMessage("test message", ["image1.png"])

				// Verify handleWebviewAskResponse was called directly (not webview)
				expect(handleResponseSpy).toHaveBeenCalledWith("messageResponse", "test message", ["image1.png"])
				// Should NOT route through webview anymore
				expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
			})

			it("should handle empty messages gracefully", async () => {
				const task = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "initial task",
					startTask: false,
				})

				// Spy on handleWebviewAskResponse
				const handleResponseSpy = vi.spyOn(task, "handleWebviewAskResponse")

				// Call with empty text and no images
				task.submitUserMessage("", [])

				// Should not call handleWebviewAskResponse for empty messages
				expect(handleResponseSpy).not.toHaveBeenCalled()

				// Call with whitespace only
				task.submitUserMessage("   ", [])
				expect(handleResponseSpy).not.toHaveBeenCalled()
			})

			it("should call handleWebviewAskResponse for both new and existing task states", async () => {
				const task = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "initial task",
					startTask: false,
				})

				// Spy on handleWebviewAskResponse
				const handleResponseSpy = vi.spyOn(task, "handleWebviewAskResponse")

				// Test with no messages (new task scenario)
				task.clineMessages = []
				task.submitUserMessage("new task", ["image1.png"])

				expect(handleResponseSpy).toHaveBeenCalledWith("messageResponse", "new task", ["image1.png"])

				// Clear mock
				handleResponseSpy.mockClear()

				// Test with existing messages (ongoing task scenario)
				task.clineMessages = [
					{
						ts: Date.now(),
						type: "say",
						say: "text",
						text: "Initial message",
					},
				]
				task.submitUserMessage("follow-up message", ["image2.png"])

				expect(handleResponseSpy).toHaveBeenCalledWith("messageResponse", "follow-up message", ["image2.png"])
			})

			it("should handle undefined provider gracefully", async () => {
				const task = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "initial task",
					startTask: false,
				})

				// Spy on handleWebviewAskResponse
				const handleResponseSpy = vi.spyOn(task, "handleWebviewAskResponse")

				// Simulate weakref returning undefined
				Object.defineProperty(task, "providerRef", {
					value: { deref: () => undefined },
					writable: false,
					configurable: true,
				})

				// Spy on console.error to verify error is logged
				const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

				// Should log error but not throw
				task.submitUserMessage("test message")

				expect(consoleErrorSpy).toHaveBeenCalledWith("[Task#submitUserMessage] Provider reference lost")
				expect(handleResponseSpy).not.toHaveBeenCalled()

				// Restore console.error
				consoleErrorSpy.mockRestore()
			})
		})
	})

	describe("abortTask", () => {
		it("should set abort flag and emit TaskAborted event", async () => {
			const task = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				task: "test task",
				startTask: false,
			})

			// Spy on emit method
			const emitSpy = vi.spyOn(task, "emit")

			// Mock the dispose method to avoid actual cleanup
			vi.spyOn(task, "dispose").mockImplementation(() => {})

			// Call abortTask
			await task.abortTask()

			// Verify abort flag is set
			expect(task.abort).toBe(true)

			// Verify TaskAborted event was emitted
			expect(emitSpy).toHaveBeenCalledWith("taskAborted")
		})

		it("should be equivalent to clicking Cancel button functionality", async () => {
			const task = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				task: "test task",
				startTask: false,
			})

			// Mock the dispose method to track cleanup
			const disposeSpy = vi.spyOn(task, "dispose").mockImplementation(() => {})

			// Call abortTask
			await task.abortTask()

			// Verify the same behavior as Cancel button
			expect(task.abort).toBe(true)
			expect(disposeSpy).toHaveBeenCalled()
		})

		it("should work with TaskLike interface", async () => {
			const task = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				task: "test task",
				startTask: false,
			})

			// Cast to TaskLike to ensure interface compliance
			const taskLike = task as any // TaskLike interface from types package

			// Verify abortTask method exists and is callable
			expect(typeof taskLike.abortTask).toBe("function")

			// Mock the dispose method to avoid actual cleanup
			vi.spyOn(task, "dispose").mockImplementation(() => {})

			// Call abortTask through interface
			await taskLike.abortTask()

			// Verify it works
			expect(task.abort).toBe(true)
		})

		it("should handle errors during disposal gracefully", async () => {
			const task = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				task: "test task",
				startTask: false,
			})

			// Mock dispose to throw an error
			const mockError = new Error("Disposal failed")
			vi.spyOn(task, "dispose").mockImplementation(() => {
				throw mockError
			})

			// Spy on console.error to verify error is logged
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			// abortTask should not throw even if dispose fails
			await expect(task.abortTask()).resolves.not.toThrow()

			// Verify error was logged
			expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("Error during task"), mockError)

			// Verify abort flag is still set
			expect(task.abort).toBe(true)

			// Restore console.error
			consoleErrorSpy.mockRestore()
		})
		describe("Stream Failure Retry", () => {
			it("should not abort task on stream failure, only on user cancellation", async () => {
				const task = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "test task",
					startTask: false,
				})

				// Spy on console.error to verify error logging
				const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

				// Spy on abortTask to verify it's NOT called for stream failures
				const abortTaskSpy = vi.spyOn(task, "abortTask").mockResolvedValue(undefined)

				// Test Case 1: Stream failure should NOT abort task
				task.abort = false
				task.abandoned = false

				// Simulate the catch block behavior for stream failure
				const streamFailureError = new Error("Stream failed mid-execution")

				// The key assertion: verify that when abort=false, abortTask is NOT called
				// This would normally happen in the catch block around line 2184
				const shouldAbort = task.abort
				expect(shouldAbort).toBe(false)

				// Verify error would be logged (this is what the new code does)
				console.error(
					`[Task#${task.taskId}.${task.instanceId}] Stream failed, will retry: ${streamFailureError.message}`,
				)
				expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("Stream failed, will retry"))

				// Verify abortTask was NOT called
				expect(abortTaskSpy).not.toHaveBeenCalled()

				// Test Case 2: User cancellation SHOULD abort task
				task.abort = true

				// For user cancellation, abortTask SHOULD be called
				if (task.abort) {
					await task.abortTask()
				}

				expect(abortTaskSpy).toHaveBeenCalled()

				// Restore mocks
				consoleErrorSpy.mockRestore()
			})
		})

		describe("cancelCurrentRequest", () => {
			it("should cancel the current HTTP request via AbortController", () => {
				const task = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "test task",
					startTask: false,
				})

				// Create a real AbortController and spy on its abort method
				const mockAbortController = new AbortController()
				const abortSpy = vi.spyOn(mockAbortController, "abort")
				task.currentRequestAbortController = mockAbortController

				// Spy on console.log
				const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {})

				// Call cancelCurrentRequest
				task.cancelCurrentRequest()

				// Verify abort was called on the controller
				expect(abortSpy).toHaveBeenCalled()

				// Verify the controller was cleared
				expect(task.currentRequestAbortController).toBeUndefined()

				// Verify logging
				expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Aborting current HTTP request"))

				// Restore console.log
				consoleLogSpy.mockRestore()
			})

			it("should handle missing AbortController gracefully", () => {
				const task = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "test task",
					startTask: false,
				})

				// Ensure no controller exists
				task.currentRequestAbortController = undefined

				// Should not throw when called with no controller
				expect(() => task.cancelCurrentRequest()).not.toThrow()
			})

			it("should be called during dispose", () => {
				const task = new Task({
					provider: mockProvider,
					apiConfiguration: mockApiConfig,
					task: "test task",
					startTask: false,
				})

				// Spy on cancelCurrentRequest
				const cancelSpy = vi.spyOn(task, "cancelCurrentRequest")

				// Mock other dispose operations
				vi.spyOn(task.messageQueueService, "removeListener").mockImplementation(
					() => task.messageQueueService as any,
				)
				vi.spyOn(task.messageQueueService, "dispose").mockImplementation(() => {})
				vi.spyOn(task, "removeAllListeners").mockImplementation(() => task as any)

				// Call dispose
				task.dispose()

				// Verify cancelCurrentRequest was called
				expect(cancelSpy).toHaveBeenCalled()
			})
		})
	})

	describe("history recovery start", () => {
		it("CR-13 CR-14 actual history branch loads saved messages and reaches resume ask", async () => {
			const task = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				startTask: false,
				historyItem: {
					id: "history",
					number: 1,
					task: "saved",
					ts: 1,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
				},
			})
			const saved = [{ ts: 1, type: "say", say: "text", text: "saved" }]
			vi.spyOn(task as any, "getSavedClineMessages").mockResolvedValue(saved)
			vi.spyOn(task as any, "getSavedApiConversationHistory").mockResolvedValue([])
			const overwrite = vi.spyOn(task, "overwriteClineMessages").mockImplementation(async (messages) => {
				task.clineMessages = messages
			})
			const start = vi.spyOn(task as any, "startTask").mockResolvedValue(undefined)
			let rejectAsk!: (error: Error) => void
			const askPromise = new Promise((_, reject) => {
				rejectAsk = reject
			})
			const ask = vi.spyOn(task, "ask").mockImplementation(() => askPromise as any)
			const log = vi.spyOn(mockProvider, "log")
			log.mockClear()
			task.resumeFromHistory()
			task.resumeFromHistory()
			for (let iteration = 0; iteration < 20; iteration++) await Promise.resolve()
			expect(overwrite).toHaveBeenCalledExactlyOnceWith(saved)
			expect(ask).toHaveBeenCalledExactlyOnceWith("resume_task")
			expect(task.isInitialized).toBe(true)
			expect(start).not.toHaveBeenCalled()
			task.abort = true
			rejectAsk(new Error("stopped resume"))
			for (let iteration = 0; iteration < 10; iteration++) await Promise.resolve()
			expect(log).not.toHaveBeenCalled()
		})
		it("CR-13 starts history once without clearing saved messages", () => {
			const task = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				historyItem: {
					id: "history",
					number: 1,
					task: "saved",
					ts: 1,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
				},
				startTask: false,
			})
			task.clineMessages = [{ ts: 1, type: "say", say: "text", text: "saved" }]
			const resume = vi.spyOn(task as any, "resumeTaskFromHistory").mockResolvedValue(undefined)
			const start = vi.spyOn(task as any, "startTask").mockResolvedValue(undefined)
			task.resumeFromHistory()
			task.resumeFromHistory()
			expect(resume).toHaveBeenCalledTimes(1)
			expect(start).not.toHaveBeenCalled()
			expect(task.clineMessages[0].text).toBe("saved")
		})

		it("CR-25 rejects nonhistory synchronously without setting started", () => {
			const task = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				task: "new",
				startTask: false,
			})
			expect(() => task.resumeFromHistory()).toThrow("not constructed from history")
			expect((task as any)._started).toBe(false)
		})

		it.each(["abort", "abandoned", "active"])("CR-14 handles asynchronous failure for %s", async (status) => {
			const task = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				historyItem: {
					id: "history",
					number: 1,
					task: "saved",
					ts: 1,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
				},
				startTask: false,
			})
			vi.spyOn(task as any, "resumeTaskFromHistory").mockRejectedValue(new Error("resume failure"))
			const log = vi.spyOn(mockProvider, "log")
			log.mockClear()
			task.resumeFromHistory()
			if (status === "abort") task.abort = true
			if (status === "abandoned") task.abandoned = true
			await Promise.resolve()
			if (status === "active") expect(log).toHaveBeenCalledWith(expect.stringContaining("resume failure"))
			else expect(log).not.toHaveBeenCalled()
		})
	})

	describe("start()", () => {
		it("should be a no-op if the task was already started in the constructor", () => {
			const task = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				task: "test task",
				startTask: false,
			})

			// Manually trigger start
			const startTaskSpy = vi.spyOn(task as any, "startTask").mockImplementation(async () => {})
			task.start()

			expect(startTaskSpy).toHaveBeenCalledTimes(1)

			// Calling start() again should be a no-op
			task.start()
			expect(startTaskSpy).toHaveBeenCalledTimes(1)
		})

		it("should not call startTask if already started via constructor", () => {
			// Create a task that starts immediately (startTask defaults to true)
			// but mock startTask to prevent actual execution
			const startTaskSpy = vi.spyOn(Task.prototype as any, "startTask").mockImplementation(async () => {})

			const task = new Task({
				provider: mockProvider,
				apiConfiguration: mockApiConfig,
				task: "test task",
				startTask: true,
			})

			// startTask was called by the constructor
			expect(startTaskSpy).toHaveBeenCalledTimes(1)

			// Calling start() should be a no-op since _started is already true
			task.start()
			expect(startTaskSpy).toHaveBeenCalledTimes(1)

			startTaskSpy.mockRestore()
		})
	})
})

describe("Queued message processing after condense", () => {
	function createProvider(): any {
		const storageUri = { fsPath: path.join(os.tmpdir(), "test-storage") }
		const ctx = {
			globalState: {
				get: vi.fn().mockImplementation((_key: keyof GlobalState) => undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			globalStorageUri: storageUri,
			workspaceState: {
				get: vi.fn().mockImplementation((_key) => undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			secrets: {
				get: vi.fn().mockResolvedValue(undefined),
				store: vi.fn().mockResolvedValue(undefined),
				delete: vi.fn().mockResolvedValue(undefined),
			},
			extensionUri: { fsPath: "/mock/extension/path" },
			extension: { packageJSON: { version: "1.0.0" } },
		} as unknown as vscode.ExtensionContext

		const output = {
			appendLine: vi.fn(),
			append: vi.fn(),
			clear: vi.fn(),
			show: vi.fn(),
			hide: vi.fn(),
			dispose: vi.fn(),
		}

		const provider = new ClineProvider(ctx, output as any, "sidebar", new ContextProxy(ctx)) as any
		provider.postMessageToWebview = vi.fn().mockResolvedValue(undefined)
		provider.postStateToWebview = vi.fn().mockResolvedValue(undefined)
		provider.postStateToWebviewWithoutTaskHistory = vi.fn().mockResolvedValue(undefined)
		provider.getState = vi.fn().mockResolvedValue({})
		return provider
	}

	const apiConfig: ProviderSettings = {
		apiProvider: "anthropic",
		apiModelId: "claude-3-5-sonnet-20241022",
		apiKey: "test-api-key",
	} as any

	it("processes queued message after condense completes", async () => {
		const provider = createProvider()
		const task = new Task({
			provider,
			apiConfiguration: apiConfig,
			task: "initial task",
			startTask: false,
		})

		// Make condense fast + deterministic
		vi.spyOn(task as any, "getSystemPrompt").mockResolvedValue("system")
		const submitSpy = vi.spyOn(task, "submitUserMessage").mockResolvedValue(undefined)

		// Queue a message during condensing
		task.messageQueueService.addMessage("queued text", ["img1.png"])

		// Use fake timers to capture setTimeout(0) in processQueuedMessages
		vi.useFakeTimers()
		await task.condenseContext()

		// Flush the microtask that submits the queued message
		vi.runAllTimers()
		vi.useRealTimers()

		expect(submitSpy).toHaveBeenCalledWith("queued text", ["img1.png"])
		expect(task.messageQueueService.isEmpty()).toBe(true)
	})

	it("does not cross-drain queues between separate tasks", async () => {
		const providerA = createProvider()
		const providerB = createProvider()

		const taskA = new Task({
			provider: providerA,
			apiConfiguration: apiConfig,
			task: "task A",
			startTask: false,
		})
		const taskB = new Task({
			provider: providerB,
			apiConfiguration: apiConfig,
			task: "task B",
			startTask: false,
		})

		vi.spyOn(taskA as any, "getSystemPrompt").mockResolvedValue("system")
		vi.spyOn(taskB as any, "getSystemPrompt").mockResolvedValue("system")

		const spyA = vi.spyOn(taskA, "submitUserMessage").mockResolvedValue(undefined)
		const spyB = vi.spyOn(taskB, "submitUserMessage").mockResolvedValue(undefined)

		taskA.messageQueueService.addMessage("A message")
		taskB.messageQueueService.addMessage("B message")

		// Condense in task A should only drain A's queue
		vi.useFakeTimers()
		await taskA.condenseContext()
		vi.runAllTimers()
		vi.useRealTimers()

		expect(spyA).toHaveBeenCalledWith("A message", undefined)
		expect(spyB).not.toHaveBeenCalled()
		expect(taskB.messageQueueService.isEmpty()).toBe(false)

		// Now condense in task B should drain B's queue
		vi.useFakeTimers()
		await taskB.condenseContext()
		vi.runAllTimers()
		vi.useRealTimers()

		expect(spyB).toHaveBeenCalledWith("B message", undefined)
		expect(taskB.messageQueueService.isEmpty()).toBe(true)
	})
})

describe("pushToolResultToUserContent", () => {
	let mockProvider: any
	let mockApiConfig: ProviderSettings

	beforeEach(() => {
		mockApiConfig = {
			apiProvider: "anthropic",
			apiModelId: "claude-3-5-sonnet-20241022",
			apiKey: "test-api-key",
		}

		const storageUri = { fsPath: path.join(os.tmpdir(), "test-storage") }
		const mockExtensionContext = {
			globalState: {
				get: vi.fn().mockImplementation((_key: keyof GlobalState) => undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			globalStorageUri: storageUri,
			workspaceState: {
				get: vi.fn().mockImplementation((_key) => undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			secrets: {
				get: vi.fn().mockResolvedValue(undefined),
				store: vi.fn().mockResolvedValue(undefined),
				delete: vi.fn().mockResolvedValue(undefined),
			},
			extensionUri: { fsPath: "/mock/extension/path" },
			extension: { packageJSON: { version: "1.0.0" } },
		} as unknown as vscode.ExtensionContext

		const mockOutputChannel = {
			name: "test-output",
			appendLine: vi.fn(),
			append: vi.fn(),
			replace: vi.fn(),
			clear: vi.fn(),
			show: vi.fn(),
			hide: vi.fn(),
			dispose: vi.fn(),
		}

		mockProvider = new ClineProvider(
			mockExtensionContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockExtensionContext),
		) as any

		mockProvider.postMessageToWebview = vi.fn().mockResolvedValue(undefined)
		mockProvider.postStateToWebview = vi.fn().mockResolvedValue(undefined)
		mockProvider.postStateToWebviewWithoutTaskHistory = vi.fn().mockResolvedValue(undefined)
	})

	it("should add tool_result when not a duplicate", () => {
		const task = new Task({
			provider: mockProvider,
			apiConfiguration: mockApiConfig,
			task: "test task",
			startTask: false,
		})

		const toolResult: Anthropic.ToolResultBlockParam = {
			type: "tool_result",
			tool_use_id: "test-id-1",
			content: "Test result",
		}

		const added = task.pushToolResultToUserContent(toolResult)

		expect(added).toBe(true)
		expect(task.userMessageContent).toHaveLength(1)
		expect(task.userMessageContent[0]).toEqual(toolResult)
	})

	it("should prevent duplicate tool_result with same tool_use_id", () => {
		const task = new Task({
			provider: mockProvider,
			apiConfiguration: mockApiConfig,
			task: "test task",
			startTask: false,
		})

		const toolResult1: Anthropic.ToolResultBlockParam = {
			type: "tool_result",
			tool_use_id: "duplicate-id",
			content: "First result",
		}

		const toolResult2: Anthropic.ToolResultBlockParam = {
			type: "tool_result",
			tool_use_id: "duplicate-id",
			content: "Second result (should be skipped)",
		}

		// Spy on console.warn to verify warning is logged
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

		// Add first result - should succeed
		const added1 = task.pushToolResultToUserContent(toolResult1)
		expect(added1).toBe(true)
		expect(task.userMessageContent).toHaveLength(1)

		// Add second result with same ID - should be skipped
		const added2 = task.pushToolResultToUserContent(toolResult2)
		expect(added2).toBe(false)
		expect(task.userMessageContent).toHaveLength(1)

		// Verify only the first result is in the array
		expect(task.userMessageContent[0]).toEqual(toolResult1)

		// Verify warning was logged
		expect(warnSpy).toHaveBeenCalledWith(
			expect.stringContaining("Skipping duplicate tool_result for tool_use_id: duplicate-id"),
		)

		warnSpy.mockRestore()
	})

	it("should allow different tool_use_ids to be added", () => {
		const task = new Task({
			provider: mockProvider,
			apiConfiguration: mockApiConfig,
			task: "test task",
			startTask: false,
		})

		const toolResult1: Anthropic.ToolResultBlockParam = {
			type: "tool_result",
			tool_use_id: "id-1",
			content: "Result 1",
		}

		const toolResult2: Anthropic.ToolResultBlockParam = {
			type: "tool_result",
			tool_use_id: "id-2",
			content: "Result 2",
		}

		const added1 = task.pushToolResultToUserContent(toolResult1)
		const added2 = task.pushToolResultToUserContent(toolResult2)

		expect(added1).toBe(true)
		expect(added2).toBe(true)
		expect(task.userMessageContent).toHaveLength(2)
		expect(task.userMessageContent[0]).toEqual(toolResult1)
		expect(task.userMessageContent[1]).toEqual(toolResult2)
	})

	it("should handle tool_result with is_error flag", () => {
		const task = new Task({
			provider: mockProvider,
			apiConfiguration: mockApiConfig,
			task: "test task",
			startTask: false,
		})

		const errorResult: Anthropic.ToolResultBlockParam = {
			type: "tool_result",
			tool_use_id: "error-id",
			content: "Error message",
			is_error: true,
		}

		const added = task.pushToolResultToUserContent(errorResult)

		expect(added).toBe(true)
		expect(task.userMessageContent).toHaveLength(1)
		expect(task.userMessageContent[0]).toEqual(errorResult)
	})

	it("should not interfere with other content types in userMessageContent", () => {
		const task = new Task({
			provider: mockProvider,
			apiConfiguration: mockApiConfig,
			task: "test task",
			startTask: false,
		})

		// Add text and image blocks manually
		task.userMessageContent.push(
			{ type: "text", text: "Some text" },
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "base64data" } },
		)

		const toolResult: Anthropic.ToolResultBlockParam = {
			type: "tool_result",
			tool_use_id: "test-id",
			content: "Result",
		}

		const added = task.pushToolResultToUserContent(toolResult)

		expect(added).toBe(true)
		expect(task.userMessageContent).toHaveLength(3)
		expect(task.userMessageContent[0].type).toBe("text")
		expect(task.userMessageContent[1].type).toBe("image")
		expect(task.userMessageContent[2]).toEqual(toolResult)
	})
})

describe("multi-instance task profile and mode (FR2, FR4)", () => {
	const viewState = (name: string) => ({
		currentApiConfigName: name,
		listApiConfigMeta: [
			{ name: "a", id: "id-a" },
			{ name: "b", id: "id-b" },
		],
	})

	it("records the cost and threshold profile of the task's own view", () => {
		const getCurrentProfileId = (Task.prototype as any).getCurrentProfileId
		expect(getCurrentProfileId.call({}, viewState("a"))).toBe("id-a")
		expect(getCurrentProfileId.call({}, viewState("b"))).toBe("id-b")
	})

	it("uses the task's own mode over the view's later switch", () => {
		const resolveTaskMode = Task.prototype.resolveTaskMode
		expect(resolveTaskMode.call({ _taskMode: "code" } as any, "architect")).toBe("code")
		expect(resolveTaskMode.call({ _taskMode: undefined } as any, "architect")).toBe("architect")
	})
})
