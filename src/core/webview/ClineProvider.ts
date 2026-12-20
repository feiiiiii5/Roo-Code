import os from "os"
import * as path from "path"
import fs from "fs/promises"
import EventEmitter from "events"

import { Anthropic } from "@anthropic-ai/sdk"
import delay from "delay"
import axios from "axios"
import pWaitFor from "p-wait-for"
import * as vscode from "vscode"

import {
	type TaskProviderLike,
	type TaskProviderEvents,
	type GlobalState,
	type ProviderName,
	type ProviderSettings,
	type RooCodeSettings,
	type ProviderSettingsEntry,
	type CodeActionId,
	type CodeActionName,
	type TerminalActionId,
	type TerminalActionPromptType,
	type HistoryItem,
	type CreateTaskOptions,
	type TokenUsage,
	type ToolUsage,
	type ExtensionMessage,
	type ExtensionState,
	RooCodeEventName,
	PROVIDER_SETTINGS_KEYS,
	requestyDefaultModelId,
	openRouterDefaultModelId,
	DEFAULT_WRITE_DELAY_MS,
	ORGANIZATION_ALLOW_ALL,
	DEFAULT_MODES,
	DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
	getModelId,
	isRetiredProvider,
} from "@roo-code/types"
import { aggregateTaskCostsRecursive, type AggregatedCosts } from "./aggregateTaskCosts"
import {
	type InstanceAutoApprove,
	type InstanceSelection,
	INSTANCE_AUTO_APPROVE_KEYS,
	readInstanceSelectionSeeds,
	isUserInitiatedMessage,
} from "./instanceSelection"

import { Package } from "../../shared/package"
import { findLast } from "../../shared/array"
import { delegationText } from "../../shared/delegationText"
import { supportPrompt } from "../../shared/support-prompt"
import { GlobalFileNames } from "../../shared/globalFileNames"
import { Mode, defaultModeSlug, getModeBySlug } from "../../shared/modes"
import { experimentDefault } from "../../shared/experiments"
import { formatLanguage } from "../../shared/language"
import { WebviewMessage } from "../../shared/WebviewMessage"
import { EMBEDDING_MODEL_PROFILES } from "../../shared/embeddingModels"
import { ProfileValidator } from "../../shared/ProfileValidator"
import { checkExistKey } from "../../shared/checkExistApiConfig"

import { Terminal } from "../../integrations/terminal/Terminal"
import { downloadTask, getTaskFileName } from "../../integrations/misc/export-markdown"
import { resolveDefaultSaveUri, saveLastExportPath } from "../../utils/export"
import { getTheme } from "../../integrations/theme/getTheme"
import WorkspaceTracker from "../../integrations/workspace/WorkspaceTracker"

import { McpHub } from "../../services/mcp/McpHub"
import { McpServerManager } from "../../services/mcp/McpServerManager"
import { ShadowCheckpointService } from "../../services/checkpoints/ShadowCheckpointService"
import { CodeIndexManager } from "../../services/code-index/manager"
import { SkillsManager } from "../../services/skills/SkillsManager"

import { fileExistsAtPath } from "../../utils/fs"
import { setTtsEnabled, setTtsSpeed } from "../../utils/tts"
import { getWorkspaceGitInfo } from "../../utils/git"
import { getWorkspacePath } from "../../utils/path"
import { debugTiming, isTimingEnabled } from "../../utils/debugTiming"
import { OrganizationAllowListViolationError } from "../../utils/errors"

import { setPanel } from "../../activate/registerCommands"

import { t } from "../../i18n"

import { buildApiHandler } from "../../api"
import { forceFullModelDetailsLoad, hasLoadedFullDetails } from "../../api/providers/fetchers/lmstudio"

import { ContextProxy } from "../config/ContextProxy"
import { ProviderSettingsManager } from "../config/ProviderSettingsManager"
import { CustomModesManager } from "../config/CustomModesManager"
import { Task } from "../task/Task"
import { parseImportFile, importCustomModes, applyImportedProfiles, type ImportResult } from "../config/importExport"

import { webviewMessageHandler } from "./webviewMessageHandler"
import type { ClineMessage, TodoItem } from "@roo-code/types"
import { readApiMessages, saveApiMessages, saveTaskMessages, TaskHistoryStore } from "../task-persistence"
import { readTaskMessages } from "../task-persistence/taskMessages"
import { resolveSessionRoot, resolveResumeTarget } from "../task-persistence/sessionHistory"
import { getNonce } from "./getNonce"
import { getUri } from "./getUri"
import { REQUESTY_BASE_URL } from "../../shared/utils/requesty"
import { validateAndFixToolResultIds } from "../task/validateToolResultIds"

/**
 * https://github.com/microsoft/vscode-webview-ui-toolkit-samples/blob/main/default/weather-webview/src/providers/WeatherViewProvider.ts
 * https://github.com/KumarVariable/vscode-extension-sidebar-html/blob/master/src/customSidebarViewProvider.ts
 */

export type ClineProviderEvents = {
	clineCreated: [cline: Task]
}

export interface PendingEditOperation {
	ready: boolean
	messageTs: number
	editedContent: string
	images?: string[]
	messageIndex: number
	apiConversationHistoryIndex: number
	timeoutId: NodeJS.Timeout
	createdAt: number
}

export class ClineProvider
	extends EventEmitter<TaskProviderEvents>
	implements vscode.WebviewViewProvider, TaskProviderLike
{
	// Used in package.json as the view's id. This value cannot be changed due
	// to how VSCode caches views based on their id, and updating the id would
	// break existing instances of the extension.
	public static readonly sideBarId = `${Package.name}.SidebarProvider`
	public static readonly tabPanelId = `${Package.name}.TabPanelProvider`
	private static activeInstances: Set<ClineProvider> = new Set()
	private static providerCreatedListeners: Set<(provider: ClineProvider) => void> = new Set()
	private static lastActiveInstance?: ClineProvider
	// One history store per ContextProxy (one per extension host in production), shared by every view.
	private static sharedHistoryStores: WeakMap<
		object,
		{ store: TaskHistoryStore; initialization?: Promise<boolean>; references: number }
	> = new WeakMap()
	private instanceSelection: InstanceSelection
	private instanceProviderSettings?: ProviderSettings
	private sharedChangeSubscription?: { dispose(): void }
	private sharedRepostTimer?: ReturnType<typeof setTimeout>
	private handlingMessages = 0
	private sharedChangeWhileHandling = false
	private sharedChangeSeq = 0
	private postedSharedSeq = 0
	private disposables: vscode.Disposable[] = []
	private webviewDisposables: vscode.Disposable[] = []
	private view?: vscode.WebviewView | vscode.WebviewPanel
	private clineStack: Task[] = []
	private codeIndexStatusSubscription?: vscode.Disposable
	private codeIndexManager?: CodeIndexManager
	private _workspaceTracker?: WorkspaceTracker // workSpaceTracker read-only for access outside this class
	protected mcpHub?: McpHub // Change from private to protected
	protected skillsManager?: SkillsManager
	private taskCreationCallback: (task: Task) => void
	private taskEventListeners: WeakMap<Task, Array<() => void>> = new WeakMap()
	private currentWorkspacePath: string | undefined
	private _disposed = false

	private recentTasksCache?: string[]
	public readonly taskHistoryStore: TaskHistoryStore
	private taskHistoryStoreInitialized = false
	private pendingOperations: Map<string, PendingEditOperation> = new Map()
	private ownedResume?: { session: Task; attempt: PendingEditOperation }
	private profileCommitChain: Promise<void> = Promise.resolve()
	private profileSelectionEpoch = 0
	private static readonly PENDING_OPERATION_TIMEOUT_MS = 30000 // 30 seconds

	/**
	 * Monotonically increasing sequence number for clineMessages state pushes.
	 * Used by the frontend to reject stale state that arrives out-of-order.
	 */
	private clineMessagesSeq = 0

	public isViewLaunched = false
	public settingsImportedAt?: number
	public readonly latestAnnouncementId = "may-2026-final-roo-code-release" // Final Roo Code release announcement.
	public readonly providerSettingsManager: ProviderSettingsManager
	public readonly customModesManager: CustomModesManager

	constructor(
		readonly context: vscode.ExtensionContext,
		private readonly outputChannel: vscode.OutputChannel,
		private readonly renderContext: "sidebar" | "editor" = "sidebar",
		public readonly contextProxy: ContextProxy,
	) {
		super()
		this.currentWorkspacePath = getWorkspacePath()

		ClineProvider.activeInstances.add(this)

		this.instanceSelection = readInstanceSelectionSeeds(this.contextProxy)

		this.updateGlobalState("codebaseIndexModels", EMBEDDING_MODEL_PROFILES)

		let sharedHistory = ClineProvider.sharedHistoryStores.get(this.contextProxy)
		if (!sharedHistory) {
			sharedHistory = { store: new TaskHistoryStore(this.contextProxy.globalStorageUri.fsPath), references: 0 }
			ClineProvider.sharedHistoryStores.set(this.contextProxy, sharedHistory)
		}
		sharedHistory.references++
		this.taskHistoryStore = sharedHistory.store
		this.initializeTaskHistoryStore().catch((error) => {
			this.log(`Failed to initialize TaskHistoryStore: ${error}`)
		})

		this.sharedChangeSubscription = this.contextProxy.onDidChangeShared(() => {
			this.sharedChangeSeq++
			this.scheduleSharedRepost()
		})

		this._workspaceTracker = new WorkspaceTracker(this)

		this.providerSettingsManager = new ProviderSettingsManager(this.context)

		this.customModesManager = new CustomModesManager(this.context, async () => {
			await this.postStateToWebviewWithoutClineMessages()
		})

		// Initialize MCP Hub through the singleton manager
		McpServerManager.getInstance(this.context, this)
			.then((hub) => {
				this.mcpHub = hub
				this.mcpHub.registerClient()
			})
			.catch((error) => {
				this.log(`Failed to initialize MCP Hub: ${error}`)
			})

		// Initialize Skills Manager for skill discovery
		this.skillsManager = new SkillsManager(this)
		this.skillsManager.initialize().catch((error) => {
			this.log(`Failed to initialize Skills Manager: ${error}`)
		})

		// Forward <most> task events to the provider.
		// We do something fairly similar for the IPC-based API.
		this.taskCreationCallback = (instance: Task) => {
			this.emit(RooCodeEventName.TaskCreated, instance)

			// Create named listener functions so we can remove them later.
			const onTaskStarted = () => this.emit(RooCodeEventName.TaskStarted, instance.taskId)
			const onTaskCompleted = (taskId: string, tokenUsage: TokenUsage, toolUsage: ToolUsage) =>
				this.emit(RooCodeEventName.TaskCompleted, taskId, tokenUsage, toolUsage)
			const onTaskAborted = async () => {
				this.emit(RooCodeEventName.TaskAborted, instance.taskId)

				try {
					// Only rehydrate on genuine streaming failures.
					// User-initiated cancels are handled by cancelTask().
					if (instance.abortReason === "streaming_failed") {
						if (this.ownedResume?.session === instance || this.getCurrentTask() !== instance) return
						const { historyItem } = await this.getTaskWithId(instance.taskId)
						const rootTask = instance.rootTask
						const parentTask = instance.parentTask
						if (this.ownedResume?.session === instance || this.getCurrentTask() !== instance) return
						await this.createTaskWithHistoryItem(
							{ ...historyItem, rootTask, parentTask },
							{ expectedSession: instance },
						)
					}
				} catch (error) {
					this.log(
						`[onTaskAborted] Failed to rehydrate after streaming failure: ${
							error instanceof Error ? error.message : String(error)
						}`,
					)
				}
			}
			const onTaskFocused = () => this.emit(RooCodeEventName.TaskFocused, instance.taskId)
			const onTaskUnfocused = () => this.emit(RooCodeEventName.TaskUnfocused, instance.taskId)
			const onTaskActive = (taskId: string) => this.emit(RooCodeEventName.TaskActive, taskId)
			const onTaskInteractive = (taskId: string) => this.emit(RooCodeEventName.TaskInteractive, taskId)
			const onTaskResumable = (taskId: string) => this.emit(RooCodeEventName.TaskResumable, taskId)
			const onTaskIdle = (taskId: string) => this.emit(RooCodeEventName.TaskIdle, taskId)
			const onTaskPaused = (taskId: string) => this.emit(RooCodeEventName.TaskPaused, taskId)
			const onTaskUnpaused = (taskId: string) => this.emit(RooCodeEventName.TaskUnpaused, taskId)
			const onTaskSpawned = (taskId: string) => this.emit(RooCodeEventName.TaskSpawned, taskId)
			const onTaskUserMessage = (taskId: string) => this.emit(RooCodeEventName.TaskUserMessage, taskId)
			const onTaskTokenUsageUpdated = (taskId: string, tokenUsage: TokenUsage, toolUsage: ToolUsage) =>
				this.emit(RooCodeEventName.TaskTokenUsageUpdated, taskId, tokenUsage, toolUsage)

			// Attach the listeners.
			instance.on(RooCodeEventName.TaskStarted, onTaskStarted)
			instance.on(RooCodeEventName.TaskCompleted, onTaskCompleted)
			instance.on(RooCodeEventName.TaskAborted, onTaskAborted)
			instance.on(RooCodeEventName.TaskFocused, onTaskFocused)
			instance.on(RooCodeEventName.TaskUnfocused, onTaskUnfocused)
			instance.on(RooCodeEventName.TaskActive, onTaskActive)
			instance.on(RooCodeEventName.TaskInteractive, onTaskInteractive)
			instance.on(RooCodeEventName.TaskResumable, onTaskResumable)
			instance.on(RooCodeEventName.TaskIdle, onTaskIdle)
			instance.on(RooCodeEventName.TaskPaused, onTaskPaused)
			instance.on(RooCodeEventName.TaskUnpaused, onTaskUnpaused)
			instance.on(RooCodeEventName.TaskSpawned, onTaskSpawned)
			instance.on(RooCodeEventName.TaskUserMessage, onTaskUserMessage)
			instance.on(RooCodeEventName.TaskTokenUsageUpdated, onTaskTokenUsageUpdated)

			// Store the cleanup functions for later removal.
			this.taskEventListeners.set(instance, [
				() => instance.off(RooCodeEventName.TaskStarted, onTaskStarted),
				() => instance.off(RooCodeEventName.TaskCompleted, onTaskCompleted),
				() => instance.off(RooCodeEventName.TaskAborted, onTaskAborted),
				() => instance.off(RooCodeEventName.TaskFocused, onTaskFocused),
				() => instance.off(RooCodeEventName.TaskUnfocused, onTaskUnfocused),
				() => instance.off(RooCodeEventName.TaskActive, onTaskActive),
				() => instance.off(RooCodeEventName.TaskInteractive, onTaskInteractive),
				() => instance.off(RooCodeEventName.TaskResumable, onTaskResumable),
				() => instance.off(RooCodeEventName.TaskIdle, onTaskIdle),
				() => instance.off(RooCodeEventName.TaskUserMessage, onTaskUserMessage),
				() => instance.off(RooCodeEventName.TaskPaused, onTaskPaused),
				() => instance.off(RooCodeEventName.TaskUnpaused, onTaskUnpaused),
				() => instance.off(RooCodeEventName.TaskSpawned, onTaskSpawned),
				() => instance.off(RooCodeEventName.TaskTokenUsageUpdated, onTaskTokenUsageUpdated),
			])
		}

		// Last, so listeners see a fully constructed provider.
		for (const listener of ClineProvider.providerCreatedListeners) {
			try {
				listener(this)
			} catch (error) {
				this.log(`[ClineProvider] provider-created listener failed: ${error}`)
			}
		}
	}

	public static getActiveInstances(): readonly ClineProvider[] {
		return Array.from(this.activeInstances)
	}

	/** Returns an unsubscribe function. */
	public static onProviderCreated(listener: (provider: ClineProvider) => void): () => void {
		this.providerCreatedListeners.add(listener)
		return () => this.providerCreatedListeners.delete(listener)
	}

	public get isDisposed(): boolean {
		return this._disposed
	}

	/**
	 * Initialize the TaskHistoryStore and migrate from globalState if needed.
	 */
	private async initializeTaskHistoryStore(): Promise<void> {
		const sharedHistory = ClineProvider.sharedHistoryStores.get(this.contextProxy)!
		sharedHistory.initialization ??= this.initializeSharedTaskHistoryStore()
		const succeeded = await sharedHistory.initialization
		// Legacy global history stays the fallback while the file store failed to start.
		this.taskHistoryStoreInitialized = succeeded
	}

	private async initializeSharedTaskHistoryStore(): Promise<boolean> {
		try {
			await this.taskHistoryStore.initialize()

			// Migration: backfill per-task files from globalState on first run
			const migrationKey = "taskHistoryMigratedToFiles"
			const alreadyMigrated = this.context.globalState.get<boolean>(migrationKey)

			if (!alreadyMigrated) {
				const legacyHistory = this.context.globalState.get<HistoryItem[]>("taskHistory") ?? []

				if (legacyHistory.length > 0) {
					this.log(`[initializeTaskHistoryStore] Migrating ${legacyHistory.length} entries from globalState`)
					await this.taskHistoryStore.migrateFromGlobalState(legacyHistory)
				}

				await this.context.globalState.update(migrationKey, true)
				this.log("[initializeTaskHistoryStore] Migration complete")
			}
			return true
		} catch (error) {
			this.log(`[initializeTaskHistoryStore] Error: ${error instanceof Error ? error.message : String(error)}`)
			return false
		}
	}

	// `seed` marks a user or tool change (D1/D2).

	public getInstanceSelection(): Readonly<InstanceSelection> {
		return this.instanceSelection
	}

	public async setInstanceMode(mode: string, options: { seed: boolean }): Promise<void> {
		this.instanceSelection = { ...this.instanceSelection, mode }
		if (options.seed) {
			await this.contextProxy.setValue("mode", mode)
		}
	}

	public async setInstanceApiConfig(
		name: string,
		providerSettings: ProviderSettings | undefined,
		options: { seed: boolean },
	): Promise<void> {
		this.instanceSelection = { ...this.instanceSelection, apiConfigName: name }
		this.instanceProviderSettings = providerSettings
		if (options.seed) {
			await this.contextProxy.setValue("currentApiConfigName", name)
			if (providerSettings) {
				await this.contextProxy.setProviderSettings(providerSettings)
			}
		}
	}

	public async setInstanceAutoApprove(values: InstanceAutoApprove, options: { seed: boolean }): Promise<void> {
		this.instanceSelection = {
			...this.instanceSelection,
			autoApprove: { ...this.instanceSelection.autoApprove, ...values },
		}
		if (options.seed) {
			// Write all auto-approve keys so new views copy the full set (FR7).
			const autoApprove = this.instanceSelection.autoApprove as Record<string, unknown>
			await this.contextProxy.setValues(
				Object.fromEntries(INSTANCE_AUTO_APPROVE_KEYS.map((key) => [key, autoApprove[key] ?? false])),
			)
		}
	}

	/** The view's effective provider settings: its own profile, else the flat global seed (D11). */
	private getInstanceProviderSettings(): ProviderSettings {
		return this.instanceProviderSettings
			? { ...this.instanceProviderSettings }
			: this.contextProxy.getProviderSettings()
	}

	private resetInstanceSelectionToSeeds(): void {
		const seeds = readInstanceSelectionSeeds(this.contextProxy)
		// Reset clears the seed; name the default profile so its later saves reach this view.
		this.instanceSelection = { ...seeds, apiConfigName: seeds.apiConfigName ?? "default" }
		this.instanceProviderSettings = undefined
	}

	private scheduleSharedRepost(): void {
		if (this.handlingMessages > 0) {
			// The sending view posts its own state after the handler.
			this.sharedChangeWhileHandling = true
			return
		}
		if (this.sharedRepostTimer || this._disposed) return
		// A macrotask, so a multi-key save whose writes flush separately still posts once.
		this.sharedRepostTimer = setTimeout(() => {
			this.sharedRepostTimer = undefined
			if (this.isViewLaunched && !this._disposed) {
				this.postStateToWebviewWithoutClineMessages().catch(() => {})
			}
		}, 0)
	}

	private async handleWebviewMessage(message: WebviewMessage): Promise<void> {
		this.handlingMessages++
		try {
			await webviewMessageHandler(this, message)
		} finally {
			this.handlingMessages--
			if (this.handlingMessages === 0 && this.sharedChangeWhileHandling) {
				this.sharedChangeWhileHandling = false
				// A post that started before the latest shared change may lack it.
				if (this.postedSharedSeq < this.sharedChangeSeq) this.scheduleSharedRepost()
			}
		}
	}

	/** For shared values the shared-change broadcast cannot see, such as VS Code configuration. */
	public async postStateToEveryView(): Promise<void> {
		await this.postStateToWebview()
		for (const instance of ClineProvider.otherInstances(this)) await instance.postStateToWebview()
	}

	private static otherInstances(source: ClineProvider): ClineProvider[] {
		return Array.from(this.activeInstances).filter((instance) => instance !== source && !instance.isDisposed)
	}

	/**
	 * Reloads this view's provider settings from `name` and applies them to its running task (D11).
	 * Runs in the view's profile unit and re-checks the selection, so a concurrent switch wins.
	 */
	private async reloadSelectedProfile(name: string): Promise<void> {
		// Keep the epoch so a concurrent history restore still runs.
		await this.runProfileUnit(async () => {
			if (this.instanceSelection.apiConfigName !== name) return
			await this.loadInstanceProviderSettings(name)
			if (this.instanceSelection.apiConfigName !== name) return
			this.updateTaskApiHandlerIfNeeded(this.getInstanceProviderSettings(), { forceRebuild: true })
		}, false)
		await this.postStateToWebview()
	}

	/** A saved profile changes every view that has it selected (D11). */
	private static async notifyProfileSaved(source: ClineProvider, name: string): Promise<void> {
		for (const instance of this.otherInstances(source)) {
			if (instance.instanceSelection.apiConfigName !== name) continue
			await instance.reloadSelectedProfile(name)
		}
	}

	/** A rename is also a save, so other views on it switch to the new name and reload (D2, D11). */
	public static async notifyProfileRenamed(source: ClineProvider, oldName: string, newName: string): Promise<void> {
		for (const instance of this.otherInstances(source)) {
			if (instance.instanceSelection.apiConfigName !== oldName) continue
			await instance.runProfileUnit(async () => instance.renameSelectedProfile(oldName, newName), false)
			await instance.reloadSelectedProfile(newName)
		}
	}

	private async renameSelectedProfile(oldName: string, newName: string): Promise<void> {
		if (this.instanceSelection.apiConfigName !== oldName) return
		this.instanceSelection = { ...this.instanceSelection, apiConfigName: newName }
		if (this.getCurrentTask()?.taskApiConfigName === oldName) {
			await this.persistStickyProviderProfileToCurrentTask(newName)
		}
	}

	/** Views that selected a deleted profile or mode fall back to the seed (D2). */
	private static async notifySelectionDeleted(
		source: ClineProvider,
		deleted: { apiConfigName?: string; mode?: string },
	): Promise<void> {
		for (const instance of this.otherInstances(source)) {
			const seeds = readInstanceSelectionSeeds(instance.contextProxy)
			let modeChanged = false
			if (deleted.mode && instance.instanceSelection.mode === deleted.mode) {
				const fallbackMode = seeds.mode === deleted.mode ? defaultModeSlug : seeds.mode
				instance.instanceSelection = { ...instance.instanceSelection, mode: fallbackMode }
				modeChanged = true
			}
			if (deleted.apiConfigName && instance.instanceSelection.apiConfigName === deleted.apiConfigName) {
				instance.instanceSelection = { ...instance.instanceSelection, apiConfigName: seeds.apiConfigName }
				if (seeds.apiConfigName) {
					await instance.reloadSelectedProfile(seeds.apiConfigName)
					continue
				}
				instance.instanceProviderSettings = undefined
				modeChanged = true
			}
			if (modeChanged) await instance.postStateToWebview()
		}
	}

	private static notifyHistoryItemUpdated(source: ClineProvider, item: HistoryItem, broadcast: boolean): void {
		for (const instance of this.otherInstances(source)) {
			instance.recentTasksCache = undefined
			if (broadcast && instance.isViewLaunched) {
				instance.postMessageToWebview({ type: "taskHistoryItemUpdated", taskHistoryItem: item })
			}
		}
	}

	private static notifyHistoryChanged(source: ClineProvider): void {
		for (const instance of this.otherInstances(source)) {
			instance.recentTasksCache = undefined
			instance.broadcastTaskHistoryUpdate().catch(() => {})
		}
	}

	private notifyHistoryEntryWritten(id: string): void {
		const item = this.taskHistoryStore.get(id)
		if (item) ClineProvider.notifyHistoryItemUpdated(this, item, true)
	}

	private markActive(): void {
		ClineProvider.lastActiveInstance = this
	}

	/** Resolves a task of this view by id; without an id, the current task (legacy webview messages). */
	public findTaskInStack(taskId?: string): Task | undefined {
		if (!taskId) return this.getCurrentTask()
		return this.clineStack.find((task) => task.taskId === taskId)
	}

	/**
	 * Override EventEmitter's on method to match TaskProviderLike interface
	 */
	override on<K extends keyof TaskProviderEvents>(
		event: K,
		listener: (...args: TaskProviderEvents[K]) => void | Promise<void>,
	): this {
		return super.on(event, listener as any)
	}

	/**
	 * Override EventEmitter's off method to match TaskProviderLike interface
	 */
	override off<K extends keyof TaskProviderEvents>(
		event: K,
		listener: (...args: TaskProviderEvents[K]) => void | Promise<void>,
	): this {
		return super.off(event, listener as any)
	}

	// Adds a new Task instance to clineStack, marking the start of a new task.
	// The instance is pushed to the top of the stack (LIFO order).
	// When the task is completed, the top instance is removed, reactivating the
	// previous task.
	async addClineToStack(task: Task) {
		// Add this cline instance into the stack that represents the order of
		// all the called tasks.
		this.clineStack.push(task)
		task.emit(RooCodeEventName.TaskFocused)

		// Perform special setup provider specific tasks.
		await this.performPreparationTasks(task)

		// Ensure getState() resolves correctly.
		const state = await this.getState()

		if (!state || typeof state.mode !== "string") {
			throw new Error(t("common:errors.retrieve_current_mode"))
		}
	}

	async performPreparationTasks(cline: Task) {
		// LMStudio: We need to force model loading in order to read its context
		// size; we do it now since we're starting a task with that model selected.
		if (cline.apiConfiguration && cline.apiConfiguration.apiProvider === "lmstudio") {
			try {
				if (!hasLoadedFullDetails(cline.apiConfiguration.lmStudioModelId!)) {
					await forceFullModelDetailsLoad(
						cline.apiConfiguration.lmStudioBaseUrl ?? "http://localhost:1234",
						cline.apiConfiguration.lmStudioModelId!,
					)
				}
			} catch (error) {
				this.log(`Failed to load full model details for LM Studio: ${error}`)
				vscode.window.showErrorMessage(error.message)
			}
		}
	}

	async removeClineFromStack(options?: { releaseAwaitingParent?: boolean }) {
		if (this.clineStack.length === 0) {
			return
		}

		// Pop the top Cline instance from the stack.
		let task = this.clineStack.pop()

		if (task) {
			const poppedId = task.taskId
			const parentId = task.parentTaskId
			// Rule B: a stored `delegated` task is not an active child, so leaving it releases nothing.
			const releaseParent =
				options?.releaseAwaitingParent &&
				parentId &&
				this.taskHistoryStore?.get(poppedId)?.status !== "delegated"
			task.emit(RooCodeEventName.TaskUnfocused)

			try {
				// Abort the running task and set isAbandoned to true so
				// all running promises will exit as well.
				await task.abortTask(true)
			} catch (e) {
				this.log(
					`[ClineProvider#removeClineFromStack] abortTask() failed ${task.taskId}.${task.instanceId}: ${e.message}`,
				)
			}

			// Remove event listeners before clearing the reference.
			const cleanupFunctions = this.taskEventListeners.get(task)

			if (cleanupFunctions) {
				cleanupFunctions.forEach((cleanup) => cleanup())
				this.taskEventListeners.delete(task)
			}

			// Make sure no reference kept, once promises end it will be
			// garbage collected.
			task = undefined

			// After the abort: the child's closing save must not overwrite the release.
			if (releaseParent) {
				await this.releaseAwaitingParent(parentId, poppedId)
			}
		}
	}

	private async releaseAwaitingParent(parentId: string, childId: string) {
		try {
			const released = await this.taskHistoryStore.updateIfPresent(parentId, (parent) =>
				parent.status === "delegated" && parent.awaitingChildId === childId
					? { status: "active", awaitingChildId: undefined }
					: undefined,
			)
			if (released) {
				this.log(`[removeClineFromStack] released parent ${parentId} from awaiting left child ${childId}`)
				this.recentTasksCache = undefined
				this.notifyHistoryEntryWritten(parentId)
			}
		} catch (error) {
			this.log(
				`[removeClineFromStack] failed to release parent ${parentId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
		}
	}

	// The opened task saves with the status it is built with, so build it from the post-release record.
	private async popForHistoryOpen<T extends HistoryItem>(
		historyItem: T,
		options?: { releaseAwaitingParent?: boolean },
	): Promise<T> {
		await this.removeClineFromStack(options)
		if (!options?.releaseAwaitingParent) return historyItem
		const stored = this.taskHistoryStore.get(historyItem.id)
		return stored ? { ...historyItem, status: stored.status, awaitingChildId: stored.awaitingChildId } : historyItem
	}

	getTaskStackSize(): number {
		return this.clineStack.length
	}

	public getCurrentTaskStack(): string[] {
		return this.clineStack.map((cline) => cline.taskId)
	}

	// Pending Edit Operations Management

	/**
	 * Sets a pending edit operation with automatic timeout cleanup
	 */
	public setPendingEditOperation(
		operationId: string,
		editData: {
			messageTs: number
			editedContent: string
			images?: string[]
			messageIndex: number
			apiConversationHistoryIndex: number
		},
	): PendingEditOperation {
		const previous = this.pendingOperations.get(operationId)
		if (previous) this.clearPendingEditOperation(operationId, previous)
		const owner: PendingEditOperation = {
			...editData,
			ready: false,
			createdAt: Date.now(),
			timeoutId: setTimeout(() => {
				this.clearPendingEditOperation(operationId, owner)
			}, ClineProvider.PENDING_OPERATION_TIMEOUT_MS),
		}
		this.pendingOperations.set(operationId, owner)
		return owner
	}

	public markPendingEditReady(operationId: string, owner: PendingEditOperation): boolean {
		if (this.pendingOperations.get(operationId) !== owner) return false
		owner.ready = true
		return true
	}

	public beginOwnedResume(session: Task, owner: PendingEditOperation): void {
		if (this.pendingOperations.get(`task-${session.taskId}`) === owner && owner.ready) {
			this.ownedResume = { session, attempt: owner }
		}
	}

	private releaseOwnedResume(owner: PendingEditOperation): void {
		if (this.ownedResume?.attempt === owner) this.ownedResume = undefined
	}

	/**
	 * Gets a pending edit operation by ID
	 */
	private getPendingEditOperation(operationId: string): PendingEditOperation | undefined {
		return this.pendingOperations.get(operationId)
	}

	/**
	 * Clears a specific pending edit operation
	 */
	public clearPendingEditOperation(operationId: string, owner: PendingEditOperation): boolean {
		const operation = this.pendingOperations.get(operationId)
		if (operation && operation === owner) {
			this.releaseOwnedResume(owner)
			clearTimeout(operation.timeoutId)
			this.pendingOperations.delete(operationId)
			this.log(`[clearPendingEditOperation] Cleared pending operation: ${operationId}`)
			return true
		}
		return false
	}

	/**
	 * Clears all pending edit operations
	 */
	private clearAllPendingEditOperations(): void {
		for (const [operationId, operation] of this.pendingOperations) {
			this.releaseOwnedResume(operation)
			clearTimeout(operation.timeoutId)
		}
		this.pendingOperations.clear()
		this.log(`[clearAllPendingEditOperations] Cleared all pending operations`)
	}

	/*
	VSCode extensions use the disposable pattern to clean up resources when the sidebar/editor tab is closed by the user or system. This applies to event listening, commands, interacting with the UI, etc.
	- https://vscode-docs.readthedocs.io/en/stable/extensions/patterns-and-principles/
	- https://github.com/microsoft/vscode-extension-samples/blob/main/webview-sample/src/extension.ts
	*/
	private clearWebviewResources() {
		while (this.webviewDisposables.length) {
			const x = this.webviewDisposables.pop()
			if (x) {
				x.dispose()
			}
		}
	}

	async dispose() {
		if (this._disposed) {
			return
		}

		this._disposed = true
		this.log("Disposing ClineProvider...")

		// Clear all tasks from the stack.
		while (this.clineStack.length > 0) {
			await this.removeClineFromStack()
		}

		this.log("Cleared all tasks")

		// Clear all pending edit operations to prevent memory leaks
		this.clearAllPendingEditOperations()
		this.log("Cleared pending operations")

		if (this.view && "dispose" in this.view) {
			this.view.dispose()
			this.log("Disposed webview")
		}

		this.clearWebviewResources()

		while (this.disposables.length) {
			const x = this.disposables.pop()

			if (x) {
				x.dispose()
			}
		}

		this._workspaceTracker?.dispose()
		this._workspaceTracker = undefined
		await this.mcpHub?.unregisterClient()
		this.mcpHub = undefined
		await this.skillsManager?.dispose()
		this.skillsManager = undefined
		this.customModesManager?.dispose()
		this.sharedChangeSubscription?.dispose()
		if (this.sharedRepostTimer) clearTimeout(this.sharedRepostTimer)
		const sharedHistory = ClineProvider.sharedHistoryStores.get(this.contextProxy)
		if (sharedHistory?.store === this.taskHistoryStore) {
			sharedHistory.references--
			if (sharedHistory.references <= 0) {
				ClineProvider.sharedHistoryStores.delete(this.contextProxy)
				await this.taskHistoryStore.dispose()
			}
		}
		this.log("Disposed all disposables")
		ClineProvider.activeInstances.delete(this)
		if (ClineProvider.lastActiveInstance === this) ClineProvider.lastActiveInstance = undefined

		// Clean up any event listeners attached to this provider
		this.removeAllListeners()

		McpServerManager.unregisterProvider(this)
	}

	/** Commands go to the last-active visible view, else the last visible one (D8). */
	public static getVisibleInstance(): ClineProvider | undefined {
		const lastActive = this.lastActiveInstance
		if (lastActive && this.activeInstances.has(lastActive) && lastActive.view?.visible === true) {
			return lastActive
		}
		return findLast(Array.from(this.activeInstances), (instance) => instance.view?.visible === true)
	}

	/** Title-bar commands name their location; palette and keybindings use getVisibleInstance (FR9). */
	public static getInstanceForLocation(location: "sidebar" | "editor"): ClineProvider | undefined {
		const instances = Array.from(this.activeInstances).filter((instance) => !instance.isDisposed)
		const target =
			location === "sidebar"
				? findLast(instances, (instance) => instance.renderContext === "sidebar")
				: findLast(
						instances,
						(instance) =>
							instance.renderContext === "editor" &&
							(instance.view as vscode.WebviewPanel | undefined)?.active === true,
					)
		return target ?? this.getVisibleInstance()
	}

	public static async getInstance(): Promise<ClineProvider | undefined> {
		let visibleProvider = ClineProvider.getVisibleInstance()

		// If no visible provider, try to show the sidebar view
		if (!visibleProvider) {
			await vscode.commands.executeCommand(`${Package.name}.SidebarProvider.focus`)
			// Wait briefly for the view to become visible
			await delay(100)
			visibleProvider = ClineProvider.getVisibleInstance()
		}

		// If still no visible provider, return
		if (!visibleProvider) {
			return
		}

		return visibleProvider
	}

	public static async isActiveTask(): Promise<boolean> {
		const visibleProvider = await ClineProvider.getInstance()

		if (!visibleProvider) {
			return false
		}

		// Check if there is a cline instance in the stack (if this provider has an active task)
		if (visibleProvider.getCurrentTask()) {
			return true
		}

		return false
	}

	public static async handleCodeAction(
		command: CodeActionId,
		promptType: CodeActionName,
		params: Record<string, string | any[]>,
	): Promise<void> {
		const visibleProvider = await ClineProvider.getInstance()

		if (!visibleProvider) {
			return
		}

		const { customSupportPrompts } = await visibleProvider.getState()

		// TODO: Improve type safety for promptType.
		const prompt = supportPrompt.create(promptType, params, customSupportPrompts)

		if (command === "addToContext") {
			await visibleProvider.postMessageToWebview({
				type: "invoke",
				invoke: "setChatBoxMessage",
				text: `${prompt}\n\n`,
			})
			await visibleProvider.postMessageToWebview({ type: "action", action: "focusInput" })
			return
		}

		await visibleProvider.createTask(prompt)
	}

	public static async handleTerminalAction(
		command: TerminalActionId,
		promptType: TerminalActionPromptType,
		params: Record<string, string | any[]>,
	): Promise<void> {
		const visibleProvider = await ClineProvider.getInstance()

		if (!visibleProvider) {
			return
		}

		const { customSupportPrompts } = await visibleProvider.getState()
		const prompt = supportPrompt.create(promptType, params, customSupportPrompts)

		if (command === "terminalAddToContext") {
			await visibleProvider.postMessageToWebview({
				type: "invoke",
				invoke: "setChatBoxMessage",
				text: `${prompt}\n\n`,
			})
			await visibleProvider.postMessageToWebview({ type: "action", action: "focusInput" })
			return
		}

		try {
			await visibleProvider.createTask(prompt)
		} catch (error) {
			if (error instanceof OrganizationAllowListViolationError) {
				// Errors from terminal commands seem to get swallowed / ignored.
				vscode.window.showErrorMessage(error.message)
			}

			throw error
		}
	}

	async resolveWebviewView(webviewView: vscode.WebviewView | vscode.WebviewPanel) {
		this.view = webviewView
		const inTabMode = "onDidChangeViewState" in webviewView

		if (inTabMode) {
			setPanel(webviewView, "tab")
		} else if ("onDidChangeVisibility" in webviewView) {
			setPanel(webviewView, "sidebar")
		}

		// Initialize out-of-scope variables that need to receive persistent
		// global state values.
		this.getState().then(
			({
				terminalShellIntegrationTimeout = Terminal.defaultShellIntegrationTimeout,
				terminalShellIntegrationDisabled = false,
				terminalCommandDelay = 0,
				terminalZshClearEolMark = true,
				terminalZshOhMy = false,
				terminalZshP10k = false,
				terminalPowershellCounter = false,
				terminalZdotdir = false,
				ttsEnabled,
				ttsSpeed,
			}) => {
				Terminal.setShellIntegrationTimeout(terminalShellIntegrationTimeout)
				Terminal.setShellIntegrationDisabled(terminalShellIntegrationDisabled)
				Terminal.setCommandDelay(terminalCommandDelay)
				Terminal.setTerminalZshClearEolMark(terminalZshClearEolMark)
				Terminal.setTerminalZshOhMy(terminalZshOhMy)
				Terminal.setTerminalZshP10k(terminalZshP10k)
				Terminal.setPowershellCounter(terminalPowershellCounter)
				Terminal.setTerminalZdotdir(terminalZdotdir)
				setTtsEnabled(ttsEnabled ?? false)
				setTtsSpeed(ttsSpeed ?? 1)
			},
		)

		// Set up webview options with proper resource roots
		const resourceRoots = [this.contextProxy.extensionUri]

		// Add workspace folders to allow access to workspace files
		if (vscode.workspace.workspaceFolders) {
			resourceRoots.push(...vscode.workspace.workspaceFolders.map((folder) => folder.uri))
		}

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: resourceRoots,
		}

		webviewView.webview.html =
			this.contextProxy.extensionMode === vscode.ExtensionMode.Development
				? await this.getHMRHtmlContent(webviewView.webview)
				: await this.getHtmlContent(webviewView.webview)

		// Sets up an event listener to listen for messages passed from the webview view context
		// and executes code based on the message that is received.
		this.setWebviewMessageListener(webviewView.webview)

		// Initialize code index status subscription for the current workspace.
		this.updateCodeIndexStatusSubscription()

		// Listen for active editor changes to update code index status for the
		// current workspace.
		const activeEditorSubscription = vscode.window.onDidChangeActiveTextEditor(() => {
			// Update subscription when workspace might have changed.
			this.updateCodeIndexStatusSubscription()
		})
		this.webviewDisposables.push(activeEditorSubscription)

		// Listen for when the panel becomes visible.
		// https://github.com/microsoft/vscode-discussions/discussions/840
		if ("onDidChangeViewState" in webviewView) {
			// WebviewView and WebviewPanel have all the same properties except
			// for this visibility listener panel.
			const viewStateDisposable = webviewView.onDidChangeViewState((event) => {
				if (this.view?.visible) {
					if ((event as vscode.WebviewPanelOnDidChangeViewStateEvent | undefined)?.webviewPanel?.active) {
						this.markActive()
					}
					this.postMessageToWebview({ type: "action", action: "didBecomeVisible" })
					this.postStateToWebviewWithoutClineMessages().catch(() => {})
				}
			})

			this.webviewDisposables.push(viewStateDisposable)
		} else if ("onDidChangeVisibility" in webviewView) {
			// sidebar
			const visibilityDisposable = webviewView.onDidChangeVisibility(() => {
				if (this.view?.visible) {
					this.markActive()
					this.postMessageToWebview({ type: "action", action: "didBecomeVisible" })
					this.postStateToWebviewWithoutClineMessages().catch(() => {})
				}
			})

			this.webviewDisposables.push(visibilityDisposable)
		}

		// Listen for when the view is disposed
		// This happens when the user closes the view or when the view is closed programmatically
		webviewView.onDidDispose(
			async () => {
				if (inTabMode) {
					this.log("Disposing ClineProvider instance for tab view")
					await this.dispose()
				} else {
					this.log("Clearing webview resources for sidebar view")
					this.clearWebviewResources()
					// Reset current workspace manager reference when view is disposed
					this.codeIndexManager = undefined
				}
			},
			null,
			this.disposables,
		)

		// Listen for when color changes
		const configDisposable = vscode.workspace.onDidChangeConfiguration(async (e) => {
			if (e && e.affectsConfiguration("workbench.colorTheme")) {
				// Sends latest theme name to webview
				await this.postMessageToWebview({ type: "theme", text: JSON.stringify(await getTheme()) })
			}
		})
		this.webviewDisposables.push(configDisposable)

		// If the extension is starting a new session, clear previous task state.
		// But don't clear if there's already an active task (e.g., resumed via IPC/bridge).
		const currentTask = this.getCurrentTask()
		if (!currentTask || currentTask.abandoned || currentTask.abort) {
			await this.removeClineFromStack()
		}
	}

	public async restartTaskIfCurrent(session: Task): Promise<boolean> {
		if (this.getCurrentTask() !== session) return false
		const { historyItem } = await this.getTaskWithId(session.taskId)
		if (this.getCurrentTask() !== session) return false
		return !!(await this.createTaskWithHistoryItem(historyItem, { expectedSession: session }))
	}

	private async createGuardedHistoryTask(
		historyItem: HistoryItem & { rootTask?: Task; parentTask?: Task },
		expectedSession: Task,
		pendingEditOwner?: PendingEditOperation,
	): Promise<Task | undefined> {
		const isCurrent = () =>
			this.getCurrentTask() === expectedSession &&
			(!pendingEditOwner || this.pendingOperations.get(`task-${expectedSession.taskId}`) === pendingEditOwner) &&
			(pendingEditOwner || this.ownedResume?.session !== expectedSession)
		if (!isCurrent()) return undefined
		const epochAtPrepare = this.profileSelectionEpoch
		const preparedHistory = { ...historyItem }
		let preparedProfile: (ProviderSettings & { name: string; id?: string }) | undefined
		if (preparedHistory.mode) {
			const customModes = await this.customModesManager.getCustomModes()
			if (!isCurrent()) return undefined
			if (!getModeBySlug(preparedHistory.mode, customModes)) preparedHistory.mode = defaultModeSlug
		}
		if (process.env.ROO_CLI_RUNTIME !== "1") {
			try {
				let profileName = preparedHistory.apiConfigName
				if (
					!profileName &&
					preparedHistory.mode &&
					!this.context.workspaceState.get("lockApiConfigAcrossModes", false)
				) {
					const savedConfigId = await this.providerSettingsManager.getModeConfigId(preparedHistory.mode)
					if (!isCurrent()) return undefined
					if (savedConfigId) {
						const profiles = await this.providerSettingsManager.listConfig()
						if (!isCurrent()) return undefined
						profileName = profiles.find(({ id }) => id === savedConfigId)?.name
					}
				}
				if (profileName) {
					const profile = await this.providerSettingsManager.getProfile({ name: profileName })
					if (!isCurrent()) return undefined
					if (profile.apiProvider) preparedProfile = { ...profile, name: profileName }
				}
			} catch (error) {
				if (!isCurrent()) return undefined
				this.log(`Failed to prepare history profile: ${String(error)}`)
			}
		}
		const state = await this.getState()
		if (!isCurrent()) return undefined
		const apiConfiguration = preparedProfile ?? state.apiConfiguration
		const task = new Task({
			provider: this,
			apiConfiguration,
			enableCheckpoints: state.enableCheckpoints,
			checkpointTimeout: state.checkpointTimeout,
			consecutiveMistakeLimit: apiConfiguration.consecutiveMistakeLimit,
			historyItem: preparedHistory,
			experiments: state.experiments,
			rootTask: preparedHistory.rootTask,
			parentTask: preparedHistory.parentTask,
			taskNumber: preparedHistory.number,
			workspacePath: preparedHistory.workspace,
			initialStatus: preparedHistory.status,
			startTask: false,
		})
		try {
			await expectedSession.abortTask(true)
		} catch (error) {
			this.log(`Failed to abort history session: ${String(error)}`)
		}
		if (!isCurrent()) {
			task.dispose()
			return undefined
		}
		if (this.profileSelectionEpoch !== epochAtPrepare) {
			task.updateApiConfiguration(this.getInstanceProviderSettings())
			task.setTaskApiConfigName(this.instanceSelection.apiConfigName)
		}
		// Installation and start must share one synchronous identity boundary.
		this.clineStack[this.clineStack.length - 1] = task
		task.resumeFromHistory()
		const cleanupFunctions = this.taskEventListeners.get(expectedSession)
		cleanupFunctions?.forEach((cleanup) => cleanup())
		this.taskEventListeners.delete(expectedSession)
		this.taskCreationCallback(task)
		task.emit(RooCodeEventName.TaskFocused)
		const operationId = `task-${task.taskId}`
		if (pendingEditOwner?.ready && this.getPendingEditOperation(operationId) === pendingEditOwner) {
			this.clearPendingEditOperation(operationId, pendingEditOwner)
			await pWaitFor(() => task.isInitialized || this.getCurrentTask() !== task, { timeout: 3000 })
			if (this.getCurrentTask() !== task) return task
			await task.handleWebviewAskResponse(
				"messageResponse",
				pendingEditOwner.editedContent,
				pendingEditOwner.images,
			)
		}
		await this.runProfileUnit(async () => {
			if (this.profileSelectionEpoch !== epochAtPrepare || this.getCurrentTask() !== task) return
			if (preparedHistory.mode) await this.setInstanceMode(preparedHistory.mode, { seed: false })
			if (this.getCurrentTask() !== task) return
			if (preparedProfile) {
				await this.activateProviderProfileInner(
					{ name: preparedProfile.name },
					{ persistModeConfig: false, persistTaskHistory: false, task },
				)
			}
		}, false)
		if (this.getCurrentTask() !== task) return task
		await this.performPreparationTasks(task)
		if (this.getCurrentTask() === task) await this.postStateToWebview()
		return task
	}

	public async createTaskWithHistoryItem(
		historyItem: HistoryItem & { rootTask?: Task; parentTask?: Task },
		options?: {
			startTask?: boolean
			expectedSession?: Task
			pendingEditOwner?: PendingEditOperation
			releaseAwaitingParent?: boolean
		},
	) {
		if (options?.expectedSession) {
			try {
				return await this.createGuardedHistoryTask(
					historyItem,
					options.expectedSession,
					options.pendingEditOwner,
				)
			} finally {
				if (options.pendingEditOwner) this.releaseOwnedResume(options.pendingEditOwner)
			}
		}
		const isCliRuntime = process.env.ROO_CLI_RUNTIME === "1"
		// CLI injects runtime provider settings from command flags/env at startup.
		// Restoring provider profiles from task history can overwrite those
		// runtime settings with stale/incomplete persisted profiles.
		const skipProfileRestoreFromHistory = isCliRuntime

		// Check if we're rehydrating the current task to avoid flicker
		const currentTask = this.getCurrentTask()
		const isRehydratingCurrentTask = currentTask && currentTask.taskId === historyItem.id

		if (!isRehydratingCurrentTask) {
			historyItem = await this.popForHistoryOpen(historyItem, {
				releaseAwaitingParent: options?.releaseAwaitingParent,
			})
		}

		// If the history item has a saved mode, restore it and its associated API configuration.
		if (historyItem.mode) {
			// Validate that the mode still exists
			const customModes = await this.customModesManager.getCustomModes()
			const modeExists = getModeBySlug(historyItem.mode, customModes) !== undefined

			if (!modeExists) {
				// Mode no longer exists, fall back to default mode.
				this.log(
					`Mode '${historyItem.mode}' from history no longer exists. Falling back to default mode '${defaultModeSlug}'.`,
				)
				historyItem.mode = defaultModeSlug
			}

			await this.setInstanceMode(historyItem.mode, { seed: false })

			// Load the saved API config for the restored mode if it exists.
			// Skip mode-based profile activation if historyItem.apiConfigName exists,
			// since the task's specific provider profile will override it anyway.
			const lockApiConfigAcrossModes = this.context.workspaceState.get("lockApiConfigAcrossModes", false)

			if (!historyItem.apiConfigName && !lockApiConfigAcrossModes && !skipProfileRestoreFromHistory) {
				const savedConfigId = await this.providerSettingsManager.getModeConfigId(historyItem.mode)
				const listApiConfig = await this.providerSettingsManager.listConfig()

				// Update listApiConfigMeta first to ensure UI has latest data.
				await this.updateGlobalState("listApiConfigMeta", listApiConfig)

				// If this mode has a saved config, use it.
				if (savedConfigId) {
					const profile = listApiConfig.find(({ id }) => id === savedConfigId)

					if (profile?.name) {
						try {
							// Check if the profile has actual API configuration (not just an id).
							// In CLI mode, the ProviderSettingsManager may return empty default profiles
							// that only contain 'id' and 'name' fields. Activating such a profile would
							// overwrite the CLI's working API configuration with empty settings.
							const fullProfile = await this.providerSettingsManager.getProfile({ name: profile.name })
							const hasActualSettings = !!fullProfile.apiProvider

							if (hasActualSettings) {
								await this.activateProviderProfile({ name: profile.name }, { seed: false })
							} else {
								// The task will continue with the current/default configuration.
							}
						} catch (error) {
							// Log the error but continue with task restoration.
							this.log(
								`Failed to restore API configuration for mode '${historyItem.mode}': ${
									error instanceof Error ? error.message : String(error)
								}. Continuing with default configuration.`,
							)
							// The task will continue with the current/default configuration.
						}
					}
				}
			}
		}

		// If the history item has a saved API config name (provider profile), restore it.
		// This overrides any mode-based config restoration above, because the task's
		// specific provider profile takes precedence over mode defaults.
		if (historyItem.apiConfigName && !skipProfileRestoreFromHistory) {
			const listApiConfig = await this.providerSettingsManager.listConfig()
			// Keep global state/UI in sync with latest profiles for parity with mode restoration above.
			await this.updateGlobalState("listApiConfigMeta", listApiConfig)
			const profile = listApiConfig.find(({ name }) => name === historyItem.apiConfigName)

			if (profile?.name) {
				try {
					await this.activateProviderProfile(
						{ name: profile.name },
						{ persistModeConfig: false, persistTaskHistory: false },
					)
				} catch (error) {
					// Log the error but continue with task restoration.
					this.log(
						`Failed to restore API configuration '${historyItem.apiConfigName}' for task: ${
							error instanceof Error ? error.message : String(error)
						}. Continuing with current configuration.`,
					)
				}
			} else {
				// Profile no longer exists, log warning but continue
				this.log(
					`Provider profile '${historyItem.apiConfigName}' from history no longer exists. Using current configuration.`,
				)
			}
		} else if (historyItem.apiConfigName && skipProfileRestoreFromHistory) {
			this.log(
				`Skipping restore of provider profile '${historyItem.apiConfigName}' for task ${historyItem.id} in CLI runtime.`,
			)
		}

		const { apiConfiguration, enableCheckpoints, checkpointTimeout, experiments } = await this.getState()

		const task = new Task({
			provider: this,
			apiConfiguration,
			enableCheckpoints,
			checkpointTimeout,
			consecutiveMistakeLimit: apiConfiguration.consecutiveMistakeLimit,
			historyItem,
			experiments,
			rootTask: historyItem.rootTask,
			parentTask: historyItem.parentTask,
			taskNumber: historyItem.number,
			workspacePath: historyItem.workspace,
			onCreated: this.taskCreationCallback,
			startTask: options?.startTask ?? true,
			// Preserve the status from the history item to avoid overwriting it when the task saves messages
			initialStatus: historyItem.status,
		})

		if (isRehydratingCurrentTask) {
			// Replace the current task in-place to avoid UI flicker
			const stackIndex = this.clineStack.length - 1

			// Properly dispose of the old task to ensure garbage collection
			const oldTask = this.clineStack[stackIndex]

			// Abort the old task to stop running processes and mark as abandoned
			try {
				await oldTask.abortTask(true)
			} catch (e) {
				this.log(
					`[createTaskWithHistoryItem] abortTask() failed for old task ${oldTask.taskId}.${oldTask.instanceId}: ${e.message}`,
				)
			}

			// Remove event listeners from the old task
			const cleanupFunctions = this.taskEventListeners.get(oldTask)
			if (cleanupFunctions) {
				cleanupFunctions.forEach((cleanup) => cleanup())
				this.taskEventListeners.delete(oldTask)
			}

			// Replace the task in the stack
			this.clineStack[stackIndex] = task
			task.emit(RooCodeEventName.TaskFocused)

			// Perform preparation tasks and set up event listeners
			await this.performPreparationTasks(task)

			this.log(
				`[createTaskWithHistoryItem] rehydrated task ${task.taskId}.${task.instanceId} in-place (flicker-free)`,
			)
		} else {
			await this.addClineToStack(task)

			this.log(
				`[createTaskWithHistoryItem] ${task.parentTask ? "child" : "parent"} task ${task.taskId}.${task.instanceId} instantiated`,
			)
		}

		return task
	}

	public async postMessageToWebview(message: ExtensionMessage) {
		if (this._disposed) {
			return
		}

		try {
			await this.view?.webview.postMessage(message)
		} catch {
			// View disposed, drop message silently
		}
	}

	private async getHMRHtmlContent(webview: vscode.Webview): Promise<string> {
		let localPort = "5173"

		try {
			const fs = require("fs")
			const path = require("path")
			const portFilePath = path.resolve(__dirname, "../../.vite-port")

			if (fs.existsSync(portFilePath)) {
				localPort = fs.readFileSync(portFilePath, "utf8").trim()
				console.log(`[ClineProvider:Vite] Using Vite server port from ${portFilePath}: ${localPort}`)
			} else {
				console.log(
					`[ClineProvider:Vite] Port file not found at ${portFilePath}, using default port: ${localPort}`,
				)
			}
		} catch (err) {
			console.error("[ClineProvider:Vite] Failed to read Vite port file:", err)
		}

		const localServerUrl = `localhost:${localPort}`

		// Check if local dev server is running.
		try {
			await axios.get(`http://${localServerUrl}`)
		} catch (error) {
			vscode.window.showErrorMessage(t("common:errors.hmr_not_running"))
			return this.getHtmlContent(webview)
		}

		const nonce = getNonce()

		// Get the OpenRouter base URL from configuration
		const { apiConfiguration } = await this.getState()
		const openRouterBaseUrl = apiConfiguration.openRouterBaseUrl || "https://openrouter.ai"
		// Extract the domain for CSP
		const openRouterDomain = openRouterBaseUrl.match(/^(https?:\/\/[^\/]+)/)?.[1] || "https://openrouter.ai"

		const stylesUri = getUri(webview, this.contextProxy.extensionUri, [
			"webview-ui",
			"build",
			"assets",
			"index.css",
		])

		const codiconsUri = getUri(webview, this.contextProxy.extensionUri, ["assets", "codicons", "codicon.css"])
		const materialIconsUri = getUri(webview, this.contextProxy.extensionUri, [
			"assets",
			"vscode-material-icons",
			"icons",
		])
		const imagesUri = getUri(webview, this.contextProxy.extensionUri, ["assets", "images"])
		const audioUri = getUri(webview, this.contextProxy.extensionUri, ["webview-ui", "audio"])

		const file = "src/index.tsx"
		const scriptUri = `http://${localServerUrl}/${file}`

		const reactRefresh = /*html*/ `
			<script nonce="${nonce}" type="module">
				import RefreshRuntime from "http://localhost:${localPort}/@react-refresh"
				RefreshRuntime.injectIntoGlobalHook(window)
				window.$RefreshReg$ = () => {}
				window.$RefreshSig$ = () => (type) => type
				window.__vite_plugin_react_preamble_installed__ = true
			</script>
		`

		const csp = [
			"default-src 'none'",
			`font-src ${webview.cspSource} data:`,
			`style-src ${webview.cspSource} 'unsafe-inline' https://* http://${localServerUrl} http://0.0.0.0:${localPort}`,
			`img-src ${webview.cspSource} https://storage.googleapis.com https://img.clerk.com data:`,
			`media-src ${webview.cspSource}`,
			`script-src 'unsafe-eval' ${webview.cspSource} https://* http://${localServerUrl} http://0.0.0.0:${localPort} 'nonce-${nonce}'`,
			`connect-src ${webview.cspSource} ${openRouterDomain} https://* ws://${localServerUrl} ws://0.0.0.0:${localPort} http://${localServerUrl} http://0.0.0.0:${localPort}`,
		]

		return /*html*/ `
			<!DOCTYPE html>
			<html lang="en">
				<head>
					<meta charset="utf-8">
					<meta name="viewport" content="width=device-width,initial-scale=1,shrink-to-fit=no">
					<meta http-equiv="Content-Security-Policy" content="${csp.join("; ")}">
					<link rel="stylesheet" type="text/css" href="${stylesUri}">
					<link href="${codiconsUri}" rel="stylesheet" />
					<script nonce="${nonce}">
						window.IMAGES_BASE_URI = "${imagesUri}"
						window.AUDIO_BASE_URI = "${audioUri}"
						window.MATERIAL_ICONS_BASE_URI = "${materialIconsUri}"
					</script>
					<title>Roo Code</title>
				</head>
				<body>
					<div id="root"></div>
					${reactRefresh}
					<script type="module" src="${scriptUri}"></script>
				</body>
			</html>
		`
	}

	/**
	 * Defines and returns the HTML that should be rendered within the webview panel.
	 *
	 * @remarks This is also the place where references to the React webview build files
	 * are created and inserted into the webview HTML.
	 *
	 * @param webview A reference to the extension webview
	 * @param extensionUri The URI of the directory containing the extension
	 * @returns A template string literal containing the HTML that should be
	 * rendered within the webview panel
	 */
	private async getHtmlContent(webview: vscode.Webview): Promise<string> {
		// Get the local path to main script run in the webview,
		// then convert it to a uri we can use in the webview.

		// The CSS file from the React build output
		const stylesUri = getUri(webview, this.contextProxy.extensionUri, [
			"webview-ui",
			"build",
			"assets",
			"index.css",
		])

		const scriptUri = getUri(webview, this.contextProxy.extensionUri, ["webview-ui", "build", "assets", "index.js"])
		const codiconsUri = getUri(webview, this.contextProxy.extensionUri, ["assets", "codicons", "codicon.css"])
		const materialIconsUri = getUri(webview, this.contextProxy.extensionUri, [
			"assets",
			"vscode-material-icons",
			"icons",
		])
		const imagesUri = getUri(webview, this.contextProxy.extensionUri, ["assets", "images"])
		const audioUri = getUri(webview, this.contextProxy.extensionUri, ["webview-ui", "audio"])

		// Use a nonce to only allow a specific script to be run.
		/*
		content security policy of your webview to only allow scripts that have a specific nonce
		create a content security policy meta tag so that only loading scripts with a nonce is allowed
		As your extension grows you will likely want to add custom styles, fonts, and/or images to your webview. If you do, you will need to update the content security policy meta tag to explicitly allow for these resources. E.g.
				<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} https:; script-src 'nonce-${nonce}';">
		- 'unsafe-inline' is required for styles due to vscode-webview-toolkit's dynamic style injection
		- since we pass base64 images to the webview, we need to specify img-src ${webview.cspSource} data:;

		in meta tag we add nonce attribute: A cryptographic nonce (only used once) to allow scripts. The server must generate a unique nonce value each time it transmits a policy. It is critical to provide a nonce that cannot be guessed as bypassing a resource's policy is otherwise trivial.
		*/
		const nonce = getNonce()

		// Get the OpenRouter base URL from configuration
		const { apiConfiguration } = await this.getState()
		const openRouterBaseUrl = apiConfiguration.openRouterBaseUrl || "https://openrouter.ai"
		// Extract the domain for CSP
		const openRouterDomain = openRouterBaseUrl.match(/^(https?:\/\/[^\/]+)/)?.[1] || "https://openrouter.ai"

		// Tip: Install the es6-string-html VS Code extension to enable code highlighting below
		return /*html*/ `
        <!DOCTYPE html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width,initial-scale=1,shrink-to-fit=no">
            <meta name="theme-color" content="#000000">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} https://storage.googleapis.com https://img.clerk.com data:; media-src ${webview.cspSource}; script-src ${webview.cspSource} 'wasm-unsafe-eval' 'nonce-${nonce}' 'strict-dynamic'; connect-src ${webview.cspSource} ${openRouterDomain} https://api.requesty.ai;">
            <link rel="stylesheet" type="text/css" href="${stylesUri}">
			<link href="${codiconsUri}" rel="stylesheet" />
			<script nonce="${nonce}">
				window.IMAGES_BASE_URI = "${imagesUri}"
				window.AUDIO_BASE_URI = "${audioUri}"
				window.MATERIAL_ICONS_BASE_URI = "${materialIconsUri}"
			</script>
            <title>Roo Code</title>
          </head>
          <body>
            <noscript>You need to enable JavaScript to run this app.</noscript>
            <div id="root"></div>
            <script nonce="${nonce}" type="module" src="${scriptUri}"></script>
          </body>
        </html>
      `
	}

	/**
	 * Sets up an event listener to listen for messages passed from the webview context and
	 * executes code based on the message that is received.
	 *
	 * @param webview A reference to the extension webview
	 */
	private setWebviewMessageListener(webview: vscode.Webview) {
		const onReceiveMessage = async (message: WebviewMessage) => {
			if (isUserInitiatedMessage(message)) this.markActive()
			return this.handleWebviewMessage(message)
		}

		const messageDisposable = webview.onDidReceiveMessage(onReceiveMessage)
		this.webviewDisposables.push(messageDisposable)
	}

	/**
	 * Handle switching to a new mode, including updating the associated API configuration
	 * @param newMode The mode to switch to
	 */
	public async handleModeSwitch(newMode: Mode, options: { seed?: boolean } = {}) {
		const seed = options.seed ?? true
		const task = this.getCurrentTask()

		if (task) {
			task.emit(RooCodeEventName.TaskModeSwitched, task.taskId, newMode)

			try {
				// Update the task history with the new mode first.
				const taskHistoryItem = this.getTaskHistoryItem(task.taskId)

				if (taskHistoryItem) {
					await this.updateTaskHistory({ ...taskHistoryItem, mode: newMode })
				}

				// Only update the task's mode after successful persistence.
				;(task as any)._taskMode = newMode
			} catch (error) {
				// If persistence fails, log the error but don't update the in-memory state.
				this.log(
					`Failed to persist mode switch for task ${task.taskId}: ${error instanceof Error ? error.message : String(error)}`,
				)

				// This ensures the in-memory state remains consistent with persisted state.
				throw error
			}
		}

		await this.setInstanceMode(newMode, { seed })

		this.emit(RooCodeEventName.ModeChanged, newMode)

		// If workspace lock is on, keep the current API config — don't load mode-specific config
		const lockApiConfigAcrossModes = this.context.workspaceState.get("lockApiConfigAcrossModes", false)
		if (lockApiConfigAcrossModes) {
			await this.postStateToWebview()
			return
		}

		// Load the saved API config for the new mode if it exists.
		const savedConfigId = await this.providerSettingsManager.getModeConfigId(newMode)
		const listApiConfig = await this.providerSettingsManager.listConfig()

		// Update listApiConfigMeta first to ensure UI has latest data.
		await this.updateGlobalState("listApiConfigMeta", listApiConfig)

		// If this mode has a saved config, use it.
		if (savedConfigId) {
			const profile = listApiConfig.find(({ id }) => id === savedConfigId)

			if (profile?.name) {
				// Check if the profile has actual API configuration (not just an id).
				// In CLI mode, the ProviderSettingsManager may return empty default profiles
				// that only contain 'id' and 'name' fields. Activating such a profile would
				// overwrite the CLI's working API configuration with empty settings.
				// Skip activation if the profile has no apiProvider set - this indicates
				// an unconfigured/empty profile.
				const fullProfile = await this.providerSettingsManager.getProfile({ name: profile.name })
				const hasActualSettings = !!fullProfile.apiProvider

				if (hasActualSettings) {
					await this.activateProviderProfile({ name: profile.name }, { seed })
				} else {
					// The task will continue with the current/default configuration.
				}
			} else {
				// The task will continue with the current/default configuration.
			}
		} else {
			// If no saved config for this mode, save current config as default.
			const currentApiConfigNameAfter = this.instanceSelection.apiConfigName

			if (currentApiConfigNameAfter) {
				const config = listApiConfig.find((c) => c.name === currentApiConfigNameAfter)

				if (config?.id) {
					await this.runProfileUnit(() => this.providerSettingsManager.setModeConfig(newMode, config.id!))
				}
			}
		}

		await this.postStateToWebview()
	}

	// Provider Profile Management

	/**
	 * Updates the current task's API handler.
	 * Rebuilds when:
	 * - provider or model changes, OR
	 * - explicitly forced (e.g., user-initiated profile switch/save to apply changed settings like headers/baseUrl/tier).
	 * Always synchronizes task.apiConfiguration with latest provider settings.
	 * @param providerSettings The new provider settings to apply
	 * @param options.forceRebuild Force rebuilding the API handler regardless of provider/model equality
	 */
	private updateTaskApiHandlerIfNeeded(
		providerSettings: ProviderSettings,
		options: { forceRebuild?: boolean; task?: Task } = {},
	): void {
		const task = options.task ?? this.getCurrentTask()
		if (!task) return

		const { forceRebuild = false } = options

		// Determine if we need to rebuild using the previous configuration snapshot
		const prevConfig = task.apiConfiguration
		const prevProvider = prevConfig?.apiProvider
		const prevModelId = prevConfig ? getModelId(prevConfig) : undefined
		const newProvider = providerSettings.apiProvider
		const newModelId = getModelId(providerSettings)

		const needsRebuild = forceRebuild || prevProvider !== newProvider || prevModelId !== newModelId

		if (needsRebuild) {
			// Use updateApiConfiguration which handles both API handler rebuild and parser sync.
			// Note: updateApiConfiguration is declared async but has no actual async operations,
			// so we can safely call it without awaiting.
			task.updateApiConfiguration(providerSettings)
		} else {
			// No rebuild needed, just sync apiConfiguration
			;(task as any).apiConfiguration = providerSettings
		}
	}

	getProviderProfileEntries(): ProviderSettingsEntry[] {
		return this.contextProxy.getValues().listApiConfigMeta || []
	}

	getProviderProfileEntry(name: string): ProviderSettingsEntry | undefined {
		return this.getProviderProfileEntries().find((profile) => profile.name === name)
	}

	public hasProviderProfileEntry(name: string): boolean {
		return !!this.getProviderProfileEntry(name)
	}

	async upsertProviderProfile(
		name: string,
		providerSettings: ProviderSettings,
		activate: boolean = true,
	): Promise<string | undefined> {
		try {
			const id = await this.runProfileUnit(async () => {
				const id = await this.providerSettingsManager.saveConfig(name, providerSettings)

				if (activate) {
					const mode = this.instanceSelection.mode

					await Promise.all([
						this.updateGlobalState("listApiConfigMeta", await this.providerSettingsManager.listConfig()),
						this.setInstanceApiConfig(name, providerSettings, { seed: true }),
						this.providerSettingsManager.setModeConfig(mode, id),
					])

					// TODO: Rename `buildApiHandler` for clarity (e.g. `getProviderClient`).
					this.updateTaskApiHandlerIfNeeded(providerSettings, { forceRebuild: true })

					await this.persistStickyProviderProfileToCurrentTask(name)
				} else {
					await this.updateGlobalState("listApiConfigMeta", await this.providerSettingsManager.listConfig())
				}

				return id
			})
			await this.postStateToWebview()
			await ClineProvider.notifyProfileSaved(this, name)
			return id
		} catch (error) {
			this.log(
				`Error create new api configuration: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
			)

			vscode.window.showErrorMessage(t("common:errors.create_api_config"))
			return undefined
		}
	}

	async deleteProviderProfile(profileToDelete: ProviderSettingsEntry) {
		await this.runProfileUnit(async () => {
			const globalSettings = this.contextProxy.getValues()
			const fallbackProfile = this.getProviderProfileEntries().find(
				({ name }) => name !== profileToDelete.name,
			)?.name
			const seedProfile = globalSettings.currentApiConfigName
			// The seed moves only when it was the deleted profile (D2).
			const profileToActivate =
				seedProfile && seedProfile !== profileToDelete.name ? seedProfile : fallbackProfile
			const ownSelectionDeleted = this.instanceSelection.apiConfigName === profileToDelete.name

			if (!profileToActivate || !fallbackProfile) {
				throw new Error("You cannot delete the last profile")
			}

			const entries = this.getProviderProfileEntries().filter(({ name }) => name !== profileToDelete.name)

			await this.contextProxy.setValues({
				...globalSettings,
				currentApiConfigName: profileToActivate,
				listApiConfigMeta: entries,
			})
			if (ownSelectionDeleted || !this.instanceSelection.apiConfigName) {
				this.instanceSelection = { ...this.instanceSelection, apiConfigName: profileToActivate }
				this.instanceProviderSettings = undefined
				await this.loadInstanceProviderSettings(profileToActivate)
				this.updateTaskApiHandlerIfNeeded(this.getInstanceProviderSettings(), { forceRebuild: true })
			}
		})

		await this.postStateToWebview()
		await ClineProvider.notifySelectionDeleted(this, { apiConfigName: profileToDelete.name })
	}

	/** Called after a profile was removed from storage (webview delete path). The seed moves only if deleted (D2). */
	public async handleProviderProfileDeleted(deletedName: string, fallbackName: string): Promise<void> {
		const seedName = this.contextProxy.getValue("currentApiConfigName")
		const seedDeleted = !seedName || seedName === deletedName
		if (seedDeleted) await this.contextProxy.setValue("currentApiConfigName", fallbackName)
		if (this.instanceSelection.apiConfigName === deletedName) {
			await this.activateProviderProfile({ name: seedDeleted ? fallbackName : seedName }, { seed: seedDeleted })
		} else {
			await this.runProfileUnit(async () => {
				await this.contextProxy.setValue("listApiConfigMeta", await this.providerSettingsManager.listConfig())
			})
			await this.postStateToWebview()
		}
		await ClineProvider.notifySelectionDeleted(this, { apiConfigName: deletedName })
	}

	/** Called after a profile was renamed in storage; every view keeps it selected under the new name. */
	public async handleProviderProfileRenamed(oldName: string, newName: string): Promise<void> {
		const seedRenamed = this.contextProxy.getValue("currentApiConfigName") === oldName
		if (seedRenamed) await this.contextProxy.setValue("currentApiConfigName", newName)
		if (this.instanceSelection.apiConfigName === oldName) {
			this.instanceSelection = { ...this.instanceSelection, apiConfigName: newName }
		}
		await ClineProvider.notifyProfileRenamed(this, oldName, newName)
		if (this.instanceSelection.apiConfigName === newName) {
			await this.activateProviderProfile({ name: newName }, { seed: seedRenamed })
		} else {
			await this.contextProxy.setValue("listApiConfigMeta", await this.providerSettingsManager.listConfig())
			await this.postStateToWebview()
		}
	}

	/** API `setConfiguration`: per-view keys apply to this (sidebar) view as before D1, and the profile is shared. */
	public async setConfigurationFromApi(values: RooCodeSettings): Promise<void> {
		// Without a name, the settings go to this view's selected profile so they take effect, as before D11.
		const name = values.currentApiConfigName || this.instanceSelection.apiConfigName || "default"
		const providerValues = Object.fromEntries(
			Object.entries(values).filter(([key]) => PROVIDER_SETTINGS_KEYS.includes(key as keyof ProviderSettings)),
		) as ProviderSettings
		const hasProviderValues = Object.keys(providerValues).length > 0
		await this.runProfileUnit(async () => {
			this.applyInstanceValues(values)
			await this.contextProxy.setValues(values)
			if (!hasProviderValues) {
				// Match settings to a name-only selection (FR13); never rebuild from flat globals for an unknown name.
				if (values.currentApiConfigName && (await this.loadInstanceProviderSettings(name))) {
					this.updateTaskApiHandlerIfNeeded(this.getInstanceProviderSettings(), { forceRebuild: true })
				}
				return
			}
			// saveConfig replaces the profile, so unnamed partial settings overlay the stored one.
			const stored = values.currentApiConfigName
				? {}
				: await this.providerSettingsManager.getProfile({ name }).then(
						({ name: _name, id: _id, ...profile }) => profile,
						() => ({}),
					)
			await this.providerSettingsManager.saveConfig(name, { ...stored, ...providerValues })
			if (this.instanceSelection.apiConfigName === name) {
				await this.loadInstanceProviderSettings(name)
				this.updateTaskApiHandlerIfNeeded(this.getInstanceProviderSettings(), { forceRebuild: true })
			}
		})
		await this.postStateToWebview()
		if (hasProviderValues) await ClineProvider.notifyProfileSaved(this, name)
	}

	/** Called after a profile was saved without activation, so views using it reload (D11). */
	public async handleProviderProfileSaved(name: string): Promise<void> {
		await this.contextProxy.setValue("listApiConfigMeta", await this.providerSettingsManager.listConfig())
		if (this.instanceSelection.apiConfigName === name) await this.reloadSelectedProfile(name)
		await ClineProvider.notifyProfileSaved(this, name)
	}

	/** Called after a custom mode was deleted. */
	public async handleModeDeleted(deletedSlug: string): Promise<void> {
		if (this.contextProxy.getValue("mode") === deletedSlug) {
			await this.contextProxy.setValue("mode", defaultModeSlug)
		}
		if (this.instanceSelection.mode === deletedSlug) {
			await this.setInstanceMode(defaultModeSlug, { seed: false })
		}
		await ClineProvider.notifySelectionDeleted(this, { mode: deletedSlug })
	}

	private async persistStickyProviderProfileToCurrentTask(apiConfigName: string): Promise<void> {
		const task = this.getCurrentTask()
		if (!task) {
			return
		}

		try {
			// Update in-memory state immediately so sticky behavior works even before the task has
			// been persisted into taskHistory (it will be captured on the next save).
			task.setTaskApiConfigName(apiConfigName)

			const taskHistoryItem = this.getTaskHistoryItem(task.taskId)

			if (taskHistoryItem) {
				await this.updateTaskHistory({ ...taskHistoryItem, apiConfigName }, { broadcast: false })
			}
		} catch (error) {
			// If persistence fails, log the error but don't fail the profile switch.
			this.log(
				`Failed to persist provider profile switch for task ${task.taskId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
		}
	}

	async activateProviderProfile(
		args: { name: string } | { id: string },
		options?: { persistModeConfig?: boolean; persistTaskHistory?: boolean; seed?: boolean },
	) {
		const result = await this.runProfileUnit(() => this.activateProviderProfileInner(args, options))
		await this.postStateToWebview()
		if (result.providerSettings.apiProvider) {
			this.emit(RooCodeEventName.ProviderProfileChanged, {
				name: result.name,
				provider: result.providerSettings.apiProvider,
			})
		}
	}

	private async activateProviderProfileInner(
		args: { name: string } | { id: string },
		options?: { persistModeConfig?: boolean; persistTaskHistory?: boolean; task?: Task; seed?: boolean },
	) {
		const { name, id, ...providerSettings } = await this.providerSettingsManager.activateProfile(args)

		const persistModeConfig = options?.persistModeConfig ?? true
		const persistTaskHistory = options?.persistTaskHistory ?? true
		// Restores (history, resume) set only this view; a user or mode-switch selection is a seed (D2).
		const seed = options?.seed ?? persistTaskHistory

		await Promise.all([
			this.contextProxy.setValue("listApiConfigMeta", await this.providerSettingsManager.listConfig()),
			this.setInstanceApiConfig(name, providerSettings, { seed }),
		])

		const mode = this.instanceSelection.mode

		if (id && persistModeConfig) {
			await this.providerSettingsManager.setModeConfig(mode, id)
		}

		if (options?.task && this.getCurrentTask() !== options.task) return { name, providerSettings }
		this.updateTaskApiHandlerIfNeeded(providerSettings, { forceRebuild: true, task: options?.task })
		if (options?.task) options.task.setTaskApiConfigName(name)

		// Update the current task's sticky provider profile, unless this activation is
		// being used purely as a non-persisting restoration (e.g., reopening a task from history).
		if (persistTaskHistory) {
			await this.persistStickyProviderProfileToCurrentTask(name)
		}

		return { name, providerSettings }
	}

	public async synchronizeProviderProfiles(): Promise<void> {
		const activated = await this.runProfileUnit(async () => {
			const profiles = await this.providerSettingsManager.listConfig()
			if (!profiles) return undefined
			if (profiles.length === 1 && !checkExistKey(profiles[0])) {
				const { apiConfiguration } = await this.getState()
				if (checkExistKey(apiConfiguration)) {
					await this.providerSettingsManager.saveConfig(profiles[0].name ?? "default", apiConfiguration)
					profiles[0].apiProvider = apiConfiguration.apiProvider
				}
			}
			let name = this.instanceSelection.apiConfigName ?? this.contextProxy.getValue("currentApiConfigName")
			let activated
			if (name && !(await this.providerSettingsManager.hasConfig(name)) && profiles.length > 0) {
				name = profiles[0].name
				activated = await this.activateProviderProfileInner({ name })
			} else if (name && !this.instanceProviderSettings && (await this.providerSettingsManager.hasConfig(name))) {
				await this.loadInstanceProviderSettings(name)
			}
			if (name) this.instanceSelection = { ...this.instanceSelection, apiConfigName: name }
			if (!this.contextProxy.getValue("currentApiConfigName") || activated) {
				await this.contextProxy.setValue("currentApiConfigName", name)
			}
			await this.contextProxy.setValue("listApiConfigMeta", profiles)
			return activated
		})
		await this.postStateToWebview()
		await this.postMessageToWebview({ type: "listApiConfig", listApiConfig: this.getProviderProfileEntries() })
		if (activated?.providerSettings.apiProvider) {
			this.emit(RooCodeEventName.ProviderProfileChanged, {
				name: activated.name,
				provider: activated.providerSettings.apiProvider,
			})
		}
	}

	/** Loads the selected profile's saved settings without changing seeds (D11); returns success. */
	private async loadInstanceProviderSettings(name: string): Promise<boolean> {
		try {
			const {
				name: _name,
				id: _id,
				...providerSettings
			} = await this.providerSettingsManager.getProfile({
				name,
			})
			// A concurrent switch wins; do not cache settings for the old profile.
			if (this.instanceSelection.apiConfigName !== name) return false
			// An empty CLI default profile must not replace runtime-injected settings.
			if (providerSettings.apiProvider) this.instanceProviderSettings = providerSettings
			return true
		} catch (error) {
			this.log(`[loadInstanceProviderSettings] ${String(error)}`)
			return false
		}
	}

	async updateCustomInstructions(instructions?: string) {
		// User may be clearing the field.
		await this.updateGlobalState("customInstructions", instructions || undefined)
		await this.postStateToWebview()
	}

	// MCP

	async ensureMcpServersDirectoryExists(): Promise<string> {
		// Get platform-specific application data directory
		let mcpServersDir: string
		if (process.platform === "win32") {
			// Windows: %APPDATA%\Roo-Code\MCP
			mcpServersDir = path.join(os.homedir(), "AppData", "Roaming", "Roo-Code", "MCP")
		} else if (process.platform === "darwin") {
			// macOS: ~/Documents/Cline/MCP
			mcpServersDir = path.join(os.homedir(), "Documents", "Cline", "MCP")
		} else {
			// Linux: ~/.local/share/Cline/MCP
			mcpServersDir = path.join(os.homedir(), ".local", "share", "Roo-Code", "MCP")
		}

		try {
			await fs.mkdir(mcpServersDir, { recursive: true })
		} catch (error) {
			// Fallback to a relative path if directory creation fails
			return path.join(os.homedir(), ".roo-code", "mcp")
		}
		return mcpServersDir
	}

	async ensureSettingsDirectoryExists(): Promise<string> {
		const { getSettingsDirectoryPath } = await import("../../utils/storage")
		const globalStoragePath = this.contextProxy.globalStorageUri.fsPath
		return getSettingsDirectoryPath(globalStoragePath)
	}

	// OpenRouter

	async handleOpenRouterCallback(code: string) {
		let { apiConfiguration, currentApiConfigName = "default" } = await this.getState()

		let apiKey: string

		try {
			const baseUrl = apiConfiguration.openRouterBaseUrl || "https://openrouter.ai/api/v1"
			// Extract the base domain for the auth endpoint.
			const baseUrlDomain = baseUrl.match(/^(https?:\/\/[^\/]+)/)?.[1] || "https://openrouter.ai"
			const response = await axios.post(`${baseUrlDomain}/api/v1/auth/keys`, { code })

			if (response.data && response.data.key) {
				apiKey = response.data.key
			} else {
				throw new Error("Invalid response from OpenRouter API")
			}
		} catch (error) {
			this.log(
				`Error exchanging code for API key: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
			)

			throw error
		}

		const newConfiguration: ProviderSettings = {
			...apiConfiguration,
			apiProvider: "openrouter",
			openRouterApiKey: apiKey,
			openRouterModelId: apiConfiguration?.openRouterModelId || openRouterDefaultModelId,
		}

		await this.upsertProviderProfile(currentApiConfigName, newConfiguration)
	}

	// Requesty

	async handleRequestyCallback(code: string, baseUrl: string | null) {
		let { apiConfiguration } = await this.getState()

		const newConfiguration: ProviderSettings = {
			...apiConfiguration,
			apiProvider: "requesty",
			requestyApiKey: code,
			requestyModelId: apiConfiguration?.requestyModelId || requestyDefaultModelId,
		}

		// set baseUrl as undefined if we don't provide one
		// or if it is the default requesty url
		if (!baseUrl || baseUrl === REQUESTY_BASE_URL) {
			newConfiguration.requestyBaseUrl = undefined
		} else {
			newConfiguration.requestyBaseUrl = baseUrl
		}

		const profileName = `Requesty (${new Date().toLocaleString()})`
		await this.upsertProviderProfile(profileName, newConfiguration)
	}

	// Task history

	public getTaskHistoryItem(id: string): HistoryItem | undefined {
		const historyItem = this.taskHistoryStore.get(id)

		// Once initialization and migration succeed, the file-backed store is authoritative.
		// Legacy global state is only a fallback while startup is incomplete or has failed.
		if (historyItem || this.taskHistoryStoreInitialized) {
			return historyItem
		}

		return (this.getGlobalState("taskHistory") ?? []).find((item) => item.id === id)
	}

	async getTaskWithId(id: string): Promise<{
		historyItem: HistoryItem
		taskDirPath: string
		apiConversationHistoryFilePath: string
		uiMessagesFilePath: string
		apiConversationHistory: Anthropic.MessageParam[]
	}> {
		const historyItem = this.getTaskHistoryItem(id)

		if (!historyItem) {
			throw new Error("Task not found")
		}

		const { getTaskDirectoryPath } = await import("../../utils/storage")
		const globalStoragePath = this.contextProxy.globalStorageUri.fsPath
		const taskDirPath = await getTaskDirectoryPath(globalStoragePath, id)
		const apiConversationHistoryFilePath = path.join(taskDirPath, GlobalFileNames.apiConversationHistory)
		const uiMessagesFilePath = path.join(taskDirPath, GlobalFileNames.uiMessages)
		const fileExists = await fileExistsAtPath(apiConversationHistoryFilePath)

		let apiConversationHistory: Anthropic.MessageParam[] = []

		if (fileExists) {
			try {
				apiConversationHistory = JSON.parse(await fs.readFile(apiConversationHistoryFilePath, "utf8"))
			} catch (error) {
				console.warn(
					`[getTaskWithId] api_conversation_history.json corrupted for task ${id}, returning empty history: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		} else {
			console.warn(
				`[getTaskWithId] api_conversation_history.json missing for task ${id}, returning empty history`,
			)
		}

		return {
			historyItem,
			taskDirPath,
			apiConversationHistoryFilePath,
			uiMessagesFilePath,
			apiConversationHistory,
		}
	}

	async getTaskWithAggregatedCosts(taskId: string): Promise<{
		historyItem: HistoryItem
		aggregatedCosts: AggregatedCosts
	}> {
		const { historyItem } = await this.getTaskWithId(taskId)

		const aggregatedCosts = await aggregateTaskCostsRecursive(taskId, async (id: string) => {
			const result = await this.getTaskWithId(id)
			return result.historyItem
		})

		return { historyItem, aggregatedCosts }
	}

	private async getSessionHistory(id: string) {
		await this.taskHistoryStore.initialized
		const historyById = new Map(this.taskHistoryStore.getAll().map((item) => [item.id, item]))
		const root = resolveSessionRoot(id, historyById)
		return { historyById, root: historyById.get(root.taskId)! }
	}

	async guardSessionEdit(id: string): Promise<boolean> {
		const { root, historyById } = await this.getSessionHistory(id)
		if (root.sessionCompletedAt !== undefined) {
			vscode.window.showInformationMessage(t("common:session_history.reopen_first"))
		} else if (historyById.get(id)?.status === "delegated") {
			await this.resumeSession(id)
		} else {
			return true
		}
		vscode.window.showInformationMessage(t("common:session_history.edit_not_sent"))
		return false
	}

	async markSessionCompleted(id: string) {
		const startedAt = Date.now()
		const { root } = await this.getSessionHistory(id)
		const afterHistory = Date.now()
		await this.taskHistoryStore.updateIfPresent(root.id, () => ({ sessionCompletedAt: Date.now() }))
		const afterUpdate = Date.now()
		this.recentTasksCache = undefined
		this.notifyHistoryEntryWritten(root.id)
		await this.postStateToWebview()
		debugTiming("[FLOW] markSessionCompleted", {
			getSessionHistoryMs: afterHistory - startedAt,
			updateIfPresentMs: afterUpdate - afterHistory,
			postStateMs: Date.now() - afterUpdate,
			totalMs: Date.now() - startedAt,
		})
	}

	async reopenSession(id: string) {
		const { root } = await this.getSessionHistory(id)
		await this.taskHistoryStore.updateIfPresent(root.id, () => ({ sessionCompletedAt: undefined }))
		this.recentTasksCache = undefined
		this.notifyHistoryEntryWritten(root.id)
		await this.postStateToWebview()
	}

	async resumeSession(id: string, input?: string, images?: string[]) {
		const startedAt = Date.now()
		const { root, historyById } = await this.getSessionHistory(id)
		debugTiming("[FLOW] resumeSession getSessionHistory", { ms: Date.now() - startedAt })
		if (root.sessionCompletedAt !== undefined) {
			vscode.window.showInformationMessage(t("common:session_history.reopen_first"))
			return
		}
		const target = resolveResumeTarget(id, historyById)
		if (target.fallbackReason) {
			// Closing saves the instance's old status, so repair only after it has closed.
			if (this.getCurrentTask()?.taskId === root.id) {
				await this.removeClineFromStack()
			}
			await this.taskHistoryStore.updateIfPresent(root.id, () => ({
				status: "active",
				awaitingChildId: undefined,
			}))
			this.recentTasksCache = undefined
			this.notifyHistoryEntryWritten(root.id)
			await this.showTaskWithId(root.id)
			vscode.window.showWarningMessage(
				t("common:session_history.resume_fallback", {
					reason: t(`common:session_history.${target.fallbackReason}`),
				}),
			)
			return
		}
		const current = this.getCurrentTask()
		if (current?.taskId === target.taskId && current.taskAsk?.ask === "resume_task") {
			const hasInput = Boolean(input || images?.length)
			await current.handleWebviewAskResponse(hasInput ? "messageResponse" : "yesButtonClicked", input, images)
			await this.postMessageToWebview({ type: "resumeSessionInputUsed", text: target.taskId })
			debugTiming("[FLOW] resumeSession askResponse path", { totalMs: Date.now() - startedAt })
			return
		}
		const beforeShow = Date.now()
		await this.showTaskWithId(target.taskId)
		debugTiming("[FLOW] resumeSession showTaskWithId", {
			showMs: Date.now() - beforeShow,
			totalMs: Date.now() - startedAt,
		})
	}

	async showTaskWithId(id: string) {
		if (id !== this.getCurrentTask()?.taskId) {
			// Non-current task.
			const { historyItem } = await this.getTaskWithId(id)
			await this.createTaskWithHistoryItem(historyItem, { releaseAwaitingParent: true }) // Clears existing task.
		}

		await this.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
	}

	async exportTaskWithId(id: string) {
		const { historyItem, apiConversationHistory } = await this.getTaskWithId(id)
		const fileName = getTaskFileName(historyItem.ts)
		const defaultUri = await resolveDefaultSaveUri(this.contextProxy, "lastTaskExportPath", fileName, {
			useWorkspace: false,
			fallbackDir: path.join(os.homedir(), "Downloads"),
		})
		const saveUri = await downloadTask(historyItem.ts, apiConversationHistory, defaultUri)

		if (saveUri) {
			await saveLastExportPath(this.contextProxy, "lastTaskExportPath", saveUri)
		}
	}

	/* Condenses a task's message history to use fewer tokens. */
	async condenseTaskContext(taskId: string) {
		try {
			let task: Task | undefined
			for (let stackIndex = this.clineStack.length - 1; stackIndex >= 0; stackIndex--) {
				if (this.clineStack[stackIndex].taskId === taskId) {
					task = this.clineStack[stackIndex]
					break
				}
			}
			if (!task) {
				throw new Error(t("common:errors.condense_task_unavailable"))
			}
			await task.condenseContext()
		} catch (error) {
			const reason = error instanceof Error ? error.message : typeof error === "string" ? error : undefined
			this.log(`Failed to condense task ${taskId}: ${String(error)}`)
			vscode.window.showErrorMessage(
				reason
					? t("common:errors.condense_failed_with_reason", { reason })
					: t("common:errors.condense_failed"),
			)
		} finally {
			await this.postMessageToWebview({ type: "condenseTaskContextResponse", text: taskId })
		}
	}

	// this function deletes a task from task history, and deletes its checkpoints and delete the task folder
	// If the task has subtasks (childIds), they will also be deleted recursively
	async deleteTaskWithId(id: string, cascadeSubtasks: boolean = true) {
		try {
			// get the task directory full path and history item
			const { taskDirPath, historyItem } = await this.getTaskWithId(id)

			// Collect all task IDs to delete (parent + all subtasks)
			const allIdsToDelete: string[] = [id]
			const deletedIds = new Set(allIdsToDelete)

			if (cascadeSubtasks) {
				// Recursively collect all child IDs
				const collectChildIds = async (taskId: string): Promise<void> => {
					try {
						const { historyItem: item } = await this.getTaskWithId(taskId)
						if (item.childIds && item.childIds.length > 0) {
							for (const childId of item.childIds) {
								if (!deletedIds.has(childId)) {
									deletedIds.add(childId)
									allIdsToDelete.push(childId)
									await collectChildIds(childId)
								}
							}
						}
					} catch (error) {
						// Child task may already be deleted or not found, continue
						console.log(`[deleteTaskWithId] child task ${taskId} not found, skipping`)
					}
				}

				await collectChildIds(id)
			}

			// Remove from stack if any of the tasks to delete are in the current task stack
			for (const taskId of allIdsToDelete) {
				if (taskId === this.getCurrentTask()?.taskId) {
					// Close the current task instance; delegation flows will be handled via metadata if applicable.
					await this.removeClineFromStack()
					break
				}
			}

			for (const deletedId of deletedIds) {
				const deletedItem = this.taskHistoryStore.get(deletedId)
				const parentId = deletedItem?.parentTaskId
				if (!parentId || deletedIds.has(parentId)) {
					continue
				}
				try {
					const parent = this.taskHistoryStore.get(parentId)
					if (parent?.status !== "delegated" || parent.awaitingChildId !== deletedId) {
						continue
					}
					if (this.getCurrentTask()?.taskId === parentId) {
						await this.removeClineFromStack()
					}
					await this.taskHistoryStore.updateIfPresent(parentId, (storedParent) =>
						storedParent.status === "delegated" && storedParent.awaitingChildId === deletedId
							? { status: "active", awaitingChildId: undefined }
							: undefined,
					)
				} catch (error) {
					this.log(`[deleteTaskWithId] Failed to repair parent ${parentId}: ${String(error)}`)
				}
			}

			// Delete all tasks from state in one batch
			await this.taskHistoryStore.deleteMany(allIdsToDelete)
			this.recentTasksCache = undefined
			ClineProvider.notifyHistoryChanged(this)

			// Delete associated shadow repositories or branches and task directories
			const globalStorageDir = this.contextProxy.globalStorageUri.fsPath
			const workspaceDir = this.cwd
			const { getTaskDirectoryPath } = await import("../../utils/storage")
			const globalStoragePath = this.contextProxy.globalStorageUri.fsPath

			for (const taskId of allIdsToDelete) {
				try {
					await ShadowCheckpointService.deleteTask({ taskId, globalStorageDir, workspaceDir })
				} catch (error) {
					console.error(
						`[deleteTaskWithId${taskId}] failed to delete associated shadow repository or branch: ${error instanceof Error ? error.message : String(error)}`,
					)
				}

				// Delete the task directory
				try {
					const dirPath = await getTaskDirectoryPath(globalStoragePath, taskId)
					await fs.rm(dirPath, { recursive: true, force: true })
					console.log(`[deleteTaskWithId${taskId}] removed task directory`)
				} catch (error) {
					console.error(
						`[deleteTaskWithId${taskId}] failed to remove task directory: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}

			await this.postStateToWebview()
		} catch (error) {
			// If task is not found, just remove it from state
			if (error instanceof Error && error.message === "Task not found") {
				await this.deleteTaskFromState(id)
				return
			}
			throw error
		}
	}

	async deleteTaskFromState(id: string) {
		await this.taskHistoryStore.delete(id)
		this.recentTasksCache = undefined
		ClineProvider.notifyHistoryChanged(this)

		await this.postStateToWebview()
	}

	async refreshWorkspace() {
		this.currentWorkspacePath = getWorkspacePath()
		await this.postStateToWebview()
	}

	async postStateToWebview() {
		this.postedSharedSeq = this.sharedChangeSeq
		const startedAt = Date.now()
		const state = await this.getStateToPostToWebview()
		const builtAt = Date.now()
		this.clineMessagesSeq++
		state.clineMessagesSeq = this.clineMessagesSeq
		this.postMessageToWebview({ type: "state", state })
		if (isTimingEnabled()) {
			const postedAt = Date.now()
			// `bytes` is the serialized string length, an approximation of byte size.
			const bytes = JSON.stringify(state).length
			debugTiming("[STATE] postStateToWebview", {
				buildMs: builtAt - startedAt,
				postCallMs: postedAt - builtAt,
				historyCount: state.taskHistory?.length,
				messageCount: state.clineMessages?.length,
				bytes,
				instrumentationStringifyMs: Date.now() - postedAt,
			})
		}
	}

	/**
	 * Like postStateToWebview but intentionally omits taskHistory.
	 *
	 * Rationale:
	 * - taskHistory can be large and was being resent on every chat message update.
	 * - The webview maintains taskHistory in-memory and receives updates via
	 *   `taskHistoryUpdated` / `taskHistoryItemUpdated`.
	 */
	async postStateToWebviewWithoutTaskHistory(): Promise<void> {
		const state = await this.getStateToPostToWebview()
		this.clineMessagesSeq++
		state.clineMessagesSeq = this.clineMessagesSeq
		const { taskHistory: _omit, ...rest } = state
		this.postMessageToWebview({ type: "state", state: rest })
	}

	/**
	 * Like postStateToWebview but intentionally omits both clineMessages and taskHistory.
	 *
	 * Rationale:
	 * - Settings and mode changes trigger state pushes
	 *   that have nothing to do with chat messages. Including clineMessages in these pushes
	 *   creates race conditions where a stale snapshot of clineMessages (captured during async
	 *   getStateToPostToWebview) overwrites newer messages the task has streamed in the meantime.
	 * - This method ensures non-message events only push the state fields they actually affect
	 *   without interfering with task message streaming.
	 */
	async postStateToWebviewWithoutClineMessages(): Promise<void> {
		this.postedSharedSeq = this.sharedChangeSeq
		const state = await this.getStateToPostToWebview()
		const { clineMessages: _omitMessages, taskHistory: _omitHistory, ...rest } = state
		this.postMessageToWebview({ type: "state", state: rest })
	}

	/**
	 * Merges allowed commands from global state and workspace configuration
	 * with proper validation and deduplication
	 */
	private mergeAllowedCommands(globalStateCommands?: string[]): string[] {
		return this.mergeCommandLists("allowedCommands", "allowed", globalStateCommands)
	}

	/**
	 * Merges denied commands from global state and workspace configuration
	 * with proper validation and deduplication
	 */
	private mergeDeniedCommands(globalStateCommands?: string[]): string[] {
		return this.mergeCommandLists("deniedCommands", "denied", globalStateCommands)
	}

	/**
	 * Common utility for merging command lists from global state and workspace configuration.
	 * Implements the Command Denylist feature's merging strategy with proper validation.
	 *
	 * @param configKey - VSCode workspace configuration key
	 * @param commandType - Type of commands for error logging
	 * @param globalStateCommands - Commands from global state
	 * @returns Merged and deduplicated command list
	 */
	private mergeCommandLists(
		configKey: "allowedCommands" | "deniedCommands",
		commandType: "allowed" | "denied",
		globalStateCommands?: string[],
	): string[] {
		try {
			// Validate and sanitize global state commands
			const validGlobalCommands = Array.isArray(globalStateCommands)
				? globalStateCommands.filter((cmd) => typeof cmd === "string" && cmd.trim().length > 0)
				: []

			// Get workspace configuration commands
			const workspaceCommands = vscode.workspace.getConfiguration(Package.name).get<string[]>(configKey) || []

			// Validate and sanitize workspace commands
			const validWorkspaceCommands = Array.isArray(workspaceCommands)
				? workspaceCommands.filter((cmd) => typeof cmd === "string" && cmd.trim().length > 0)
				: []

			// Combine and deduplicate commands
			// Global state takes precedence over workspace configuration
			const mergedCommands = [...new Set([...validGlobalCommands, ...validWorkspaceCommands])]

			return mergedCommands
		} catch (error) {
			console.error(`Error merging ${commandType} commands:`, error)
			// Return empty array as fallback to prevent crashes
			return []
		}
	}

	async getStateToPostToWebview(): Promise<ExtensionState> {
		// Ensure the store is initialized before reading task history
		await this.taskHistoryStore.initialized

		const {
			apiConfiguration,
			lastShownAnnouncementId,
			customInstructions,
			alwaysAllowReadOnly,
			alwaysAllowReadOnlyOutsideWorkspace,
			alwaysAllowWrite,
			alwaysAllowWriteOutsideWorkspace,
			alwaysAllowWriteProtected,
			alwaysAllowExecute,
			allowedCommands,
			deniedCommands,
			alwaysAllowMcp,
			alwaysAllowModeSwitch,
			alwaysAllowSubtasks,
			allowedMaxRequests,
			allowedMaxCost,
			autoCondenseContext,
			autoCondenseContextPercent,
			soundEnabled,
			ttsEnabled,
			ttsSpeed,
			enableCheckpoints,
			checkpointTimeout,
			taskHistory,
			soundVolume,
			writeDelayMs,
			terminalShellIntegrationTimeout,
			terminalShellIntegrationDisabled,
			terminalCommandDelay,
			terminalPowershellCounter,
			terminalZshClearEolMark,
			terminalZshOhMy,
			terminalZshP10k,
			terminalZdotdir,
			terminalOutputPreviewSize,
			mcpEnabled,
			currentApiConfigName,
			listApiConfigMeta,
			pinnedApiConfigs,
			mode,
			customModePrompts,
			customSupportPrompts,
			enhancementApiConfigId,
			autoApprovalEnabled,
			customModes,
			experiments,
			maxOpenTabsContext,
			maxWorkspaceFiles,
			disabledTools,
			showRooIgnoredFiles,
			enableSubfolderRules,
			language,
			maxImageFileSize,
			maxTotalImageSize,
			historyPreviewCollapsed,
			reasoningBlockCollapsed,
			enterBehavior,
			organizationAllowList,
			customCondensingPrompt,
			codebaseIndexConfig,
			codebaseIndexModels,
			profileThresholds,
			alwaysAllowFollowupQuestions,
			followupAutoApproveTimeoutMs,
			includeDiagnosticMessages,
			maxDiagnosticMessages,
			includeTaskHistoryInEnhance,
			includeCurrentTime,
			includeCurrentCost,
			maxGitStatusFiles,
			imageGenerationProvider,
			openRouterImageApiKey,
			openRouterImageGenerationSelectedModel,
			lockApiConfigAcrossModes,
		} = await this.getState()

		const mergedAllowedCommands = this.mergeAllowedCommands(allowedCommands)
		const mergedDeniedCommands = this.mergeDeniedCommands(deniedCommands)
		const cwd = this.cwd
		const currentTask = this.getCurrentTask()

		return {
			version: this.context.extension?.packageJSON?.version ?? "",
			apiConfiguration,
			customInstructions,
			alwaysAllowReadOnly: alwaysAllowReadOnly ?? false,
			alwaysAllowReadOnlyOutsideWorkspace: alwaysAllowReadOnlyOutsideWorkspace ?? false,
			alwaysAllowWrite: alwaysAllowWrite ?? false,
			alwaysAllowWriteOutsideWorkspace: alwaysAllowWriteOutsideWorkspace ?? false,
			alwaysAllowWriteProtected: alwaysAllowWriteProtected ?? false,
			alwaysAllowExecute: alwaysAllowExecute ?? false,
			alwaysAllowMcp: alwaysAllowMcp ?? false,
			alwaysAllowModeSwitch: alwaysAllowModeSwitch ?? false,
			alwaysAllowSubtasks: alwaysAllowSubtasks ?? false,
			allowedMaxRequests,
			allowedMaxCost,
			autoCondenseContext: autoCondenseContext ?? true,
			autoCondenseContextPercent: autoCondenseContextPercent ?? 100,
			uriScheme: vscode.env.uriScheme,
			currentTaskId: currentTask?.taskId,
			currentTaskItem: currentTask?.taskId ? this.taskHistoryStore.get(currentTask.taskId) : undefined,
			clineMessages: currentTask?.clineMessages || [],
			currentTaskTodos: currentTask?.todoList || [],
			messageQueue: currentTask?.messageQueueService?.messages,
			taskHistory: this.taskHistoryStore.getAll().filter((item: HistoryItem) => item.ts && item.task),
			soundEnabled: soundEnabled ?? false,
			ttsEnabled: ttsEnabled ?? false,
			ttsSpeed: ttsSpeed ?? 1.0,
			enableCheckpoints: enableCheckpoints ?? true,
			checkpointTimeout: checkpointTimeout ?? DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
			shouldShowAnnouncement: lastShownAnnouncementId !== this.latestAnnouncementId,
			allowedCommands: mergedAllowedCommands,
			deniedCommands: mergedDeniedCommands,
			soundVolume: soundVolume ?? 0.5,
			writeDelayMs: writeDelayMs ?? DEFAULT_WRITE_DELAY_MS,
			terminalShellIntegrationTimeout: terminalShellIntegrationTimeout ?? Terminal.defaultShellIntegrationTimeout,
			terminalShellIntegrationDisabled: terminalShellIntegrationDisabled ?? true,
			terminalCommandDelay: terminalCommandDelay ?? 0,
			terminalPowershellCounter: terminalPowershellCounter ?? false,
			terminalZshClearEolMark: terminalZshClearEolMark ?? true,
			terminalZshOhMy: terminalZshOhMy ?? false,
			terminalZshP10k: terminalZshP10k ?? false,
			terminalZdotdir: terminalZdotdir ?? false,
			terminalOutputPreviewSize: terminalOutputPreviewSize ?? "medium",
			mcpEnabled: mcpEnabled ?? true,
			currentApiConfigName: currentApiConfigName ?? "default",
			listApiConfigMeta: listApiConfigMeta ?? [],
			pinnedApiConfigs: pinnedApiConfigs ?? {},
			mode: mode ?? defaultModeSlug,
			customModePrompts: customModePrompts ?? {},
			customSupportPrompts: customSupportPrompts ?? {},
			enhancementApiConfigId,
			autoApprovalEnabled: autoApprovalEnabled ?? false,
			customModes,
			experiments: experiments ?? experimentDefault,
			mcpServers: this.mcpHub?.getAllServers() ?? [],
			maxOpenTabsContext: maxOpenTabsContext ?? 20,
			maxWorkspaceFiles: maxWorkspaceFiles ?? 200,
			cwd,
			disabledTools,
			showRooIgnoredFiles: showRooIgnoredFiles ?? false,
			enableSubfolderRules: enableSubfolderRules ?? false,
			language: language ?? formatLanguage(vscode.env.language),
			renderContext: this.renderContext,
			maxImageFileSize: maxImageFileSize ?? 5,
			maxTotalImageSize: maxTotalImageSize ?? 20,
			settingsImportedAt: this.settingsImportedAt,
			historyPreviewCollapsed: historyPreviewCollapsed ?? false,
			reasoningBlockCollapsed: reasoningBlockCollapsed ?? true,
			enterBehavior: enterBehavior ?? "send",
			organizationAllowList,
			customCondensingPrompt,
			codebaseIndexModels: codebaseIndexModels ?? EMBEDDING_MODEL_PROFILES,
			codebaseIndexConfig: {
				codebaseIndexEnabled: codebaseIndexConfig?.codebaseIndexEnabled ?? false,
				codebaseIndexQdrantUrl: codebaseIndexConfig?.codebaseIndexQdrantUrl ?? "http://localhost:6333",
				codebaseIndexEmbedderProvider: codebaseIndexConfig?.codebaseIndexEmbedderProvider ?? "openai",
				codebaseIndexEmbedderBaseUrl: codebaseIndexConfig?.codebaseIndexEmbedderBaseUrl ?? "",
				codebaseIndexEmbedderModelId: codebaseIndexConfig?.codebaseIndexEmbedderModelId ?? "",
				codebaseIndexEmbedderModelDimension: codebaseIndexConfig?.codebaseIndexEmbedderModelDimension ?? 1536,
				codebaseIndexOpenAiCompatibleBaseUrl: codebaseIndexConfig?.codebaseIndexOpenAiCompatibleBaseUrl,
				codebaseIndexSearchMaxResults: codebaseIndexConfig?.codebaseIndexSearchMaxResults,
				codebaseIndexSearchMinScore: codebaseIndexConfig?.codebaseIndexSearchMinScore,
				codebaseIndexBedrockRegion: codebaseIndexConfig?.codebaseIndexBedrockRegion,
				codebaseIndexBedrockProfile: codebaseIndexConfig?.codebaseIndexBedrockProfile,
				codebaseIndexOpenRouterSpecificProvider: codebaseIndexConfig?.codebaseIndexOpenRouterSpecificProvider,
			},
			profileThresholds: profileThresholds ?? {},
			hasOpenedModeSelector: this.getGlobalState("hasOpenedModeSelector") ?? false,
			lockApiConfigAcrossModes: lockApiConfigAcrossModes ?? false,
			alwaysAllowFollowupQuestions: alwaysAllowFollowupQuestions ?? false,
			followupAutoApproveTimeoutMs: followupAutoApproveTimeoutMs ?? 60000,
			includeDiagnosticMessages: includeDiagnosticMessages ?? true,
			maxDiagnosticMessages: maxDiagnosticMessages ?? 50,
			includeTaskHistoryInEnhance: includeTaskHistoryInEnhance ?? true,
			includeCurrentTime: includeCurrentTime ?? true,
			includeCurrentCost: includeCurrentCost ?? true,
			maxGitStatusFiles: maxGitStatusFiles ?? 0,
			imageGenerationProvider,
			openRouterImageApiKey,
			openRouterImageGenerationSelectedModel,
			openAiCodexIsAuthenticated: await (async () => {
				try {
					const { openAiCodexOAuthManager } = await import("../../integrations/openai-codex/oauth")
					return await openAiCodexOAuthManager.isAuthenticated()
				} catch {
					return false
				}
			})(),
			debug: vscode.workspace.getConfiguration(Package.name).get<boolean>("debug", false),
			timingDiagnosticsEnabled: isTimingEnabled(),
		}
	}

	/**
	 * Storage
	 * https://dev.to/kompotkot/how-to-use-secretstorage-in-your-vscode-extensions-2hco
	 * https://www.eliostruyf.com/devhack-code-extension-storage-options/
	 */

	async getState(): Promise<
		Omit<
			ExtensionState,
			| "clineMessages"
			| "renderContext"
			| "hasOpenedModeSelector"
			| "version"
			| "shouldShowAnnouncement"
			| "timingDiagnosticsEnabled"
		>
	> {
		const stateValues = this.contextProxy.getValues()
		const customModes = await this.customModesManager.getCustomModes()

		// Determine apiProvider with the same logic as before, while filtering retired providers.
		const apiProvider: ProviderName =
			stateValues.apiProvider && !isRetiredProvider(stateValues.apiProvider)
				? stateValues.apiProvider
				: "openrouter"

		const selection = this.instanceSelection
		const autoApprove = selection.autoApprove
		// Per-view keys come from this view's selection, never the shared seeds (D1).
		stateValues.mode = selection.mode
		// A view without a recorded profile must not follow another view's later seed write.
		stateValues.currentApiConfigName = selection.apiConfigName ?? "default"
		for (const key of INSTANCE_AUTO_APPROVE_KEYS) {
			;(stateValues as Record<string, unknown>)[key] = autoApprove[key]
		}

		const providerSettings = this.getInstanceProviderSettings()

		// Ensure apiProvider is set properly if not already in state
		if (!providerSettings.apiProvider) {
			providerSettings.apiProvider = apiProvider
		}
		if (providerSettings.apiProvider === "openrouter" && !providerSettings.openRouterModelId) {
			providerSettings.openRouterModelId = openRouterDefaultModelId
		}

		const organizationAllowList = ORGANIZATION_ALLOW_ALL

		// Return the same structure as before.
		return {
			apiConfiguration: providerSettings,
			lastShownAnnouncementId: stateValues.lastShownAnnouncementId,
			customInstructions: stateValues.customInstructions,
			apiModelId: stateValues.apiModelId,
			alwaysAllowReadOnly: stateValues.alwaysAllowReadOnly ?? false,
			alwaysAllowReadOnlyOutsideWorkspace: stateValues.alwaysAllowReadOnlyOutsideWorkspace ?? false,
			alwaysAllowWrite: stateValues.alwaysAllowWrite ?? false,
			alwaysAllowWriteOutsideWorkspace: stateValues.alwaysAllowWriteOutsideWorkspace ?? false,
			alwaysAllowWriteProtected: stateValues.alwaysAllowWriteProtected ?? false,
			alwaysAllowExecute: stateValues.alwaysAllowExecute ?? false,
			alwaysAllowMcp: stateValues.alwaysAllowMcp ?? false,
			alwaysAllowModeSwitch: stateValues.alwaysAllowModeSwitch ?? false,
			alwaysAllowSubtasks: stateValues.alwaysAllowSubtasks ?? false,
			alwaysAllowFollowupQuestions: stateValues.alwaysAllowFollowupQuestions ?? false,
			followupAutoApproveTimeoutMs: stateValues.followupAutoApproveTimeoutMs ?? 60000,
			diagnosticsEnabled: stateValues.diagnosticsEnabled ?? true,
			allowedMaxRequests: stateValues.allowedMaxRequests,
			allowedMaxCost: stateValues.allowedMaxCost,
			autoCondenseContext: stateValues.autoCondenseContext ?? true,
			autoCondenseContextPercent: stateValues.autoCondenseContextPercent ?? 100,
			taskHistory: this.taskHistoryStore.getAll(),
			allowedCommands: stateValues.allowedCommands,
			deniedCommands: stateValues.deniedCommands,
			soundEnabled: stateValues.soundEnabled ?? false,
			ttsEnabled: stateValues.ttsEnabled ?? false,
			ttsSpeed: stateValues.ttsSpeed ?? 1.0,
			enableCheckpoints: stateValues.enableCheckpoints ?? true,
			checkpointTimeout: stateValues.checkpointTimeout ?? DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
			soundVolume: stateValues.soundVolume,
			writeDelayMs: stateValues.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS,
			terminalShellIntegrationTimeout:
				stateValues.terminalShellIntegrationTimeout ?? Terminal.defaultShellIntegrationTimeout,
			terminalShellIntegrationDisabled: stateValues.terminalShellIntegrationDisabled ?? true,
			terminalCommandDelay: stateValues.terminalCommandDelay ?? 0,
			terminalPowershellCounter: stateValues.terminalPowershellCounter ?? false,
			terminalZshClearEolMark: stateValues.terminalZshClearEolMark ?? true,
			terminalZshOhMy: stateValues.terminalZshOhMy ?? false,
			terminalZshP10k: stateValues.terminalZshP10k ?? false,
			terminalZdotdir: stateValues.terminalZdotdir ?? false,
			terminalOutputPreviewSize: stateValues.terminalOutputPreviewSize ?? "medium",
			mode: stateValues.mode ?? defaultModeSlug,
			language: stateValues.language ?? formatLanguage(vscode.env.language),
			mcpEnabled: stateValues.mcpEnabled ?? true,
			mcpServers: this.mcpHub?.getAllServers() ?? [],
			currentApiConfigName: stateValues.currentApiConfigName ?? "default",
			listApiConfigMeta: stateValues.listApiConfigMeta ?? [],
			pinnedApiConfigs: stateValues.pinnedApiConfigs ?? {},
			modeApiConfigs: stateValues.modeApiConfigs ?? ({} as Record<Mode, string>),
			customModePrompts: stateValues.customModePrompts ?? {},
			customSupportPrompts: stateValues.customSupportPrompts ?? {},
			enhancementApiConfigId: stateValues.enhancementApiConfigId,
			experiments: stateValues.experiments ?? experimentDefault,
			autoApprovalEnabled: stateValues.autoApprovalEnabled ?? false,
			customModes,
			maxOpenTabsContext: stateValues.maxOpenTabsContext ?? 20,
			maxWorkspaceFiles: stateValues.maxWorkspaceFiles ?? 200,
			disabledTools: stateValues.disabledTools,
			showRooIgnoredFiles: stateValues.showRooIgnoredFiles ?? false,
			enableSubfolderRules: stateValues.enableSubfolderRules ?? false,
			maxImageFileSize: stateValues.maxImageFileSize ?? 5,
			maxTotalImageSize: stateValues.maxTotalImageSize ?? 20,
			historyPreviewCollapsed: stateValues.historyPreviewCollapsed ?? false,
			reasoningBlockCollapsed: stateValues.reasoningBlockCollapsed ?? true,
			enterBehavior: stateValues.enterBehavior ?? "send",
			organizationAllowList,
			customCondensingPrompt: stateValues.customCondensingPrompt,
			codebaseIndexModels: stateValues.codebaseIndexModels ?? EMBEDDING_MODEL_PROFILES,
			codebaseIndexConfig: {
				codebaseIndexEnabled: stateValues.codebaseIndexConfig?.codebaseIndexEnabled ?? false,
				codebaseIndexQdrantUrl:
					stateValues.codebaseIndexConfig?.codebaseIndexQdrantUrl ?? "http://localhost:6333",
				codebaseIndexEmbedderProvider:
					stateValues.codebaseIndexConfig?.codebaseIndexEmbedderProvider ?? "openai",
				codebaseIndexEmbedderBaseUrl: stateValues.codebaseIndexConfig?.codebaseIndexEmbedderBaseUrl ?? "",
				codebaseIndexEmbedderModelId: stateValues.codebaseIndexConfig?.codebaseIndexEmbedderModelId ?? "",
				codebaseIndexEmbedderModelDimension:
					stateValues.codebaseIndexConfig?.codebaseIndexEmbedderModelDimension,
				codebaseIndexOpenAiCompatibleBaseUrl:
					stateValues.codebaseIndexConfig?.codebaseIndexOpenAiCompatibleBaseUrl,
				codebaseIndexSearchMaxResults: stateValues.codebaseIndexConfig?.codebaseIndexSearchMaxResults,
				codebaseIndexSearchMinScore: stateValues.codebaseIndexConfig?.codebaseIndexSearchMinScore,
				codebaseIndexBedrockRegion: stateValues.codebaseIndexConfig?.codebaseIndexBedrockRegion,
				codebaseIndexBedrockProfile: stateValues.codebaseIndexConfig?.codebaseIndexBedrockProfile,
				codebaseIndexOpenRouterSpecificProvider:
					stateValues.codebaseIndexConfig?.codebaseIndexOpenRouterSpecificProvider,
			},
			profileThresholds: stateValues.profileThresholds ?? {},
			lockApiConfigAcrossModes: this.context.workspaceState.get("lockApiConfigAcrossModes", false),
			includeDiagnosticMessages: stateValues.includeDiagnosticMessages ?? true,
			maxDiagnosticMessages: stateValues.maxDiagnosticMessages ?? 50,
			includeTaskHistoryInEnhance: stateValues.includeTaskHistoryInEnhance ?? true,
			includeCurrentTime: stateValues.includeCurrentTime ?? true,
			includeCurrentCost: stateValues.includeCurrentCost ?? true,
			maxGitStatusFiles: stateValues.maxGitStatusFiles ?? 0,
			imageGenerationProvider: stateValues.imageGenerationProvider,
			openRouterImageApiKey: stateValues.openRouterImageApiKey,
			openRouterImageGenerationSelectedModel: stateValues.openRouterImageGenerationSelectedModel,
		}
	}

	/**
	 * Updates a task in the task history and optionally broadcasts the updated history to the webview.
	 * Now delegates to TaskHistoryStore for per-task file persistence.
	 *
	 * @param item The history item to update or add
	 * @param options.broadcast Whether to broadcast the updated history to the webview (default: true)
	 * @returns The updated task history array
	 */
	async updateTaskHistory(item: HistoryItem, options: { broadcast?: boolean } = {}): Promise<HistoryItem[]> {
		const { broadcast = true } = options

		const history = await this.taskHistoryStore.upsert(item)
		this.recentTasksCache = undefined

		// Broadcast the updated history to the webview if requested.
		// Prefer per-item updates to avoid repeatedly cloning/sending the full history.
		if (broadcast && this.isViewLaunched) {
			const updatedItem = this.taskHistoryStore.get(item.id) ?? item
			await this.postMessageToWebview({ type: "taskHistoryItemUpdated", taskHistoryItem: updatedItem })
		}
		ClineProvider.notifyHistoryItemUpdated(this, this.taskHistoryStore.get(item.id) ?? item, broadcast)

		return history
	}

	/**
	 * Broadcasts a task history update to the webview.
	 * This sends a lightweight message with just the task history, rather than the full state.
	 * @param history The task history to broadcast (if not provided, reads from the store)
	 */
	public async broadcastTaskHistoryUpdate(history?: HistoryItem[]): Promise<void> {
		if (!this.isViewLaunched) {
			return
		}

		const taskHistory = history ?? this.taskHistoryStore.getAll()

		// Sort and filter the history the same way as getStateToPostToWebview
		const sortedHistory = taskHistory
			.filter((item: HistoryItem) => item.ts && item.task)
			.sort((a: HistoryItem, b: HistoryItem) => b.ts - a.ts)

		await this.postMessageToWebview({
			type: "taskHistoryUpdated",
			taskHistory: sortedHistory,
		})
	}

	// ContextProxy

	// @deprecated - Use `ContextProxy#setValue` instead.
	private async updateGlobalState<K extends keyof GlobalState>(key: K, value: GlobalState[K]) {
		await this.contextProxy.setValue(key, value)
	}

	// @deprecated - Use `ContextProxy#getValue` instead.
	private getGlobalState<K extends keyof GlobalState>(key: K) {
		return this.contextProxy.getValue(key)
	}

	public async setValue<K extends keyof RooCodeSettings>(key: K, value: RooCodeSettings[K]) {
		await this.setValues({ [key]: value } as RooCodeSettings)
	}

	public getValue<K extends keyof RooCodeSettings>(key: K) {
		return this.contextProxy.getValue(key)
	}

	public getValues() {
		return this.contextProxy.getValues()
	}

	public runProfileUnit<Result>(mutation: () => Promise<Result>, advanceEpoch = true): Promise<Result> {
		if (advanceEpoch) this.profileSelectionEpoch = (this.profileSelectionEpoch ?? 0) + 1
		const result = (this.profileCommitChain ?? Promise.resolve()).then(mutation)
		this.profileCommitChain = result.then(
			() => undefined,
			() => undefined,
		)
		return result
	}

	/** Shared write that also applies per-view keys to this view, as the sidebar did before D1. */
	public async setValues(values: RooCodeSettings) {
		this.applyInstanceValues(values)
		if (
			Object.keys(values).some(
				(key) =>
					key === "currentApiConfigName" || PROVIDER_SETTINGS_KEYS.includes(key as keyof ProviderSettings),
			)
		) {
			await this.runProfileUnit(async () => {
				await this.contextProxy.setValues(values)
				const name = values.currentApiConfigName
				if (typeof name === "string" && this.instanceSelection.apiConfigName === name) {
					await this.loadInstanceProviderSettings(name)
				} else if (typeof name !== "string" && this.instanceProviderSettings) {
					// Unnamed provider settings apply to this view at once, as before D11.
					const overrides = Object.fromEntries(
						Object.entries(values).filter(([key]) =>
							PROVIDER_SETTINGS_KEYS.includes(key as keyof ProviderSettings),
						),
					)
					this.instanceProviderSettings = { ...this.instanceProviderSettings, ...overrides }
				}
			})
		} else {
			await this.contextProxy.setValues(values)
		}
	}

	/** Mirrors per-view keys written through the shared setters onto this view (seeds are written by the caller). */
	private applyInstanceValues(values: RooCodeSettings): void {
		if (typeof values.mode === "string") {
			this.instanceSelection = { ...this.instanceSelection, mode: values.mode }
		}
		if (typeof values.currentApiConfigName === "string") {
			this.instanceSelection = { ...this.instanceSelection, apiConfigName: values.currentApiConfigName }
			this.instanceProviderSettings = undefined
		}
		const autoApprove: InstanceAutoApprove = {}
		let hasAutoApprove = false
		for (const key of INSTANCE_AUTO_APPROVE_KEYS) {
			if (key in values) {
				;(autoApprove as Record<string, unknown>)[key] = (values as Record<string, unknown>)[key]
				hasAutoApprove = true
			}
		}
		if (hasAutoApprove) {
			this.instanceSelection = {
				...this.instanceSelection,
				autoApprove: { ...this.instanceSelection.autoApprove, ...autoApprove },
			}
		}
	}

	/** Settings import applies the imported seeds to the importing view only (D2). */
	public async applyImportedSelection(): Promise<void> {
		this.resetInstanceSelectionToSeeds()
		const name = this.instanceSelection.apiConfigName
		if (name) await this.loadInstanceProviderSettings(name)
	}

	public async importSettingsFromPathAsUnit(filePath: string): Promise<ImportResult> {
		const parsed = await parseImportFile(filePath)
		if (!parsed.success) return parsed
		try {
			await importCustomModes(parsed.globalSettings.customModes, this.customModesManager)
			return await this.runProfileUnit(async () => {
				const result = await applyImportedProfiles(parsed, this)
				if (result.success) await this.applyImportedSelection()
				return result
			})
		} catch (error) {
			return { success: false, error: error instanceof Error ? error.message : "Unknown error" }
		}
	}

	// dev

	async resetState() {
		const answer = await vscode.window.showInformationMessage(
			t("common:confirmation.reset_state"),
			{ modal: true },
			t("common:answers.yes"),
		)

		if (answer !== t("common:answers.yes")) {
			return
		}

		await this.runProfileUnit(async () => {
			await this.contextProxy.resetAllState()
			await this.providerSettingsManager.resetAllConfigs()
			this.resetInstanceSelectionToSeeds()
		})
		await this.customModesManager.resetCustomModes()
		await this.removeClineFromStack({ releaseAwaitingParent: true })
		await this.postStateToWebview()
		// Other views drop their tasks too, so no old API key stays in memory.
		for (const instance of ClineProvider.otherInstances(this)) {
			try {
				await instance.removeClineFromStack({ releaseAwaitingParent: true })
			} catch (error) {
				this.log(`resetState: failed to stop a view's task: ${error}`)
			}
			await instance.runProfileUnit(async () => instance.resetInstanceSelectionToSeeds())
			await instance.postStateToWebview()
		}
		await this.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
	}

	// logging

	public log(message: string) {
		this.outputChannel.appendLine(message)
		console.log(message)
	}

	// getters

	public get workspaceTracker(): WorkspaceTracker | undefined {
		return this._workspaceTracker
	}

	get viewLaunched() {
		return this.isViewLaunched
	}

	get messages() {
		return this.getCurrentTask()?.clineMessages || []
	}

	public getMcpHub(): McpHub | undefined {
		return this.mcpHub
	}

	public getSkillsManager(): SkillsManager | undefined {
		return this.skillsManager
	}

	/**
	 * Gets the CodeIndexManager for the current active workspace
	 * @returns CodeIndexManager instance for the current workspace or the default one
	 */
	public getCurrentWorkspaceCodeIndexManager(): CodeIndexManager | undefined {
		return CodeIndexManager.getInstance(this.context)
	}

	/**
	 * Updates the code index status subscription to listen to the current workspace manager
	 */
	private updateCodeIndexStatusSubscription(): void {
		// Get the current workspace manager
		const currentManager = this.getCurrentWorkspaceCodeIndexManager()

		// If the manager hasn't changed, no need to update subscription
		if (currentManager === this.codeIndexManager) {
			return
		}

		// Dispose the old subscription if it exists
		if (this.codeIndexStatusSubscription) {
			this.codeIndexStatusSubscription.dispose()
			this.codeIndexStatusSubscription = undefined
		}

		// Update the current workspace manager reference
		this.codeIndexManager = currentManager

		// Subscribe to the new manager's progress updates if it exists
		if (currentManager) {
			this.codeIndexStatusSubscription = currentManager.onProgressUpdate((update) => {
				// Only send updates if this manager is still the current one
				if (currentManager === this.getCurrentWorkspaceCodeIndexManager()) {
					this.postMessageToWebview({
						type: "indexingStatusUpdate",
						values: update,
					})
				}
			})

			if (this.view) {
				this.webviewDisposables.push(this.codeIndexStatusSubscription)
			}

			// Send initial status for the current workspace
			this.postMessageToWebview({
				type: "indexingStatusUpdate",
				values: currentManager.getCurrentStatus(),
			})
		}
	}

	/**
	 * TaskProviderLike
	 */

	public getCurrentTask(): Task | undefined {
		if (this.clineStack.length === 0) {
			return undefined
		}

		return this.clineStack[this.clineStack.length - 1]
	}

	public getRecentTasks(): string[] {
		if (this.recentTasksCache) {
			return this.recentTasksCache
		}

		const history = this.taskHistoryStore.getAll()
		const workspaceTasks: HistoryItem[] = []

		for (const item of history) {
			if (!item.ts || !item.task || item.workspace !== this.cwd) {
				continue
			}

			workspaceTasks.push(item)
		}

		if (workspaceTasks.length === 0) {
			this.recentTasksCache = []
			return this.recentTasksCache
		}

		workspaceTasks.sort((a, b) => b.ts - a.ts)
		let recentTaskIds: string[] = []

		if (workspaceTasks.length >= 100) {
			// If we have at least 100 tasks, return tasks from the last 7 days.
			const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000

			for (const item of workspaceTasks) {
				// Stop when we hit tasks older than 7 days.
				if (item.ts < sevenDaysAgo) {
					break
				}

				recentTaskIds.push(item.id)
			}
		} else {
			// Otherwise, return the most recent 100 tasks (or all if less than 100).
			recentTaskIds = workspaceTasks.slice(0, Math.min(100, workspaceTasks.length)).map((item) => item.id)
		}

		this.recentTasksCache = recentTaskIds
		return this.recentTasksCache
	}

	// When initializing a new task, (not from history but from a tool command
	// new_task) there is no need to remove the previous task since the new
	// task is a subtask of the previous one, and when it finishes it is removed
	// from the stack and the caller is resumed in this way we can have a chain
	// of tasks, each one being a sub task of the previous one until the main
	// task is finished.
	public async createTask(
		text?: string,
		images?: string[],
		parentTask?: Task,
		options: CreateTaskOptions = {},
		configuration: RooCodeSettings = {},
	): Promise<Task> {
		if (configuration) {
			if (configuration.currentApiConfigName) {
				const activated = await this.runProfileUnit(async () => {
					this.applyInstanceValues(configuration)
					await this.contextProxy.setValues(configuration)
					return this.activateProviderProfileInner({ name: configuration.currentApiConfigName! })
				})
				await this.postStateToWebview()
				if (activated.providerSettings.apiProvider) {
					this.emit(RooCodeEventName.ProviderProfileChanged, {
						name: activated.name,
						provider: activated.providerSettings.apiProvider,
					})
				}
			} else {
				await this.setValues(configuration)
			}

			if (configuration.allowedCommands) {
				await vscode.workspace
					.getConfiguration(Package.name)
					.update("allowedCommands", configuration.allowedCommands, vscode.ConfigurationTarget.Global)
			}

			if (configuration.deniedCommands) {
				await vscode.workspace
					.getConfiguration(Package.name)
					.update("deniedCommands", configuration.deniedCommands, vscode.ConfigurationTarget.Global)
			}

			if (configuration.commandExecutionTimeout !== undefined) {
				await vscode.workspace
					.getConfiguration(Package.name)
					.update(
						"commandExecutionTimeout",
						configuration.commandExecutionTimeout,
						vscode.ConfigurationTarget.Global,
					)
			}

			// Register custom modes so the CustomModesManager knows about them.
			// setValues writes to global state, but the manager overwrites that
			// when it merges .roomodes + global settings on refresh.  Persisting
			// via updateCustomMode ensures modes survive the merge cycle.
			if (configuration.customModes?.length) {
				for (const mode of configuration.customModes) {
					await this.customModesManager.updateCustomMode(mode.slug, mode)
				}
			}
		}

		const { apiConfiguration, organizationAllowList, enableCheckpoints, checkpointTimeout, experiments } =
			await this.getState()

		// Single-open-task invariant: always enforce for user-initiated top-level tasks
		if (!parentTask) {
			try {
				await this.removeClineFromStack({ releaseAwaitingParent: true })
			} catch {
				// Non-fatal
			}
		}

		if (!ProfileValidator.isProfileAllowed(apiConfiguration, organizationAllowList)) {
			throw new OrganizationAllowListViolationError(t("common:errors.violated_organization_allowlist"))
		}

		const task = new Task({
			provider: this,
			apiConfiguration,
			enableCheckpoints,
			checkpointTimeout,
			consecutiveMistakeLimit: apiConfiguration.consecutiveMistakeLimit,
			task: text,
			images,
			experiments,
			rootTask: this.clineStack.length > 0 ? this.clineStack[0] : undefined,
			parentTask,
			taskNumber: this.clineStack.length + 1,
			onCreated: this.taskCreationCallback,
			initialTodos: options.initialTodos,
			// Ensure this task is present in clineStack before startTask() emits
			// its initial state update, so state.currentTaskId is available ASAP.
			startTask: false,
			...options,
		})

		await this.addClineToStack(task)
		task.start()

		this.log(
			`[createTask] ${task.parentTask ? "child" : "parent"} task ${task.taskId}.${task.instanceId} instantiated`,
		)

		return task
	}

	public async cancelTask(options?: {
		pendingEditOwner?: PendingEditOperation
		expectedSession?: Task
		rehydrate?: boolean
	}): Promise<void> {
		try {
			await this.cancelTaskInner(options)
		} finally {
			if (options?.pendingEditOwner) this.releaseOwnedResume(options.pendingEditOwner)
		}
	}

	private async cancelTaskInner(options?: {
		pendingEditOwner?: PendingEditOperation
		expectedSession?: Task
		rehydrate?: boolean
	}): Promise<void> {
		const task = this.getCurrentTask()

		if (!task || (options?.expectedSession && task !== options.expectedSession)) {
			return
		}

		console.log(`[cancelTask] cancelling task ${task.taskId}.${task.instanceId}`)

		let historyItem: HistoryItem | undefined
		try {
			const history = await this.getTaskWithId(task.taskId)
			historyItem = history.historyItem
		} catch (error) {
			// During task startup there is a short window where currentTask exists
			// but task history has not been persisted yet. Cancelling should still
			// abort safely; we just skip post-cancel rehydration in that case.
			if (error instanceof Error && error.message === "Task not found") {
				this.log(`[cancelTask] task history missing for ${task.taskId}; skipping rehydrate`)
			} else {
				throw error
			}
		}

		if (options?.expectedSession && this.getCurrentTask() !== options.expectedSession) return

		// Preserve parent and root task information for history item.
		const rootTask = task.rootTask
		const parentTask = task.parentTask

		// Mark this as a user-initiated cancellation so provider-only rehydration can occur
		task.abortReason = "user_cancelled"

		// Capture the current instance to detect if rehydrate already occurred elsewhere
		const originalInstanceId = task.instanceId

		// Immediately cancel the underlying HTTP request if one is in progress
		// This ensures the stream fails quickly rather than waiting for network timeout
		task.cancelCurrentRequest()

		// Begin abort (non-blocking)
		task.abortTask()

		// Immediately mark the original instance as abandoned to prevent any residual activity
		task.abandoned = true

		await pWaitFor(
			() =>
				this.getCurrentTask()! === undefined ||
				this.getCurrentTask()!.isStreaming === false ||
				this.getCurrentTask()!.didFinishAbortingStream ||
				// If only the first chunk is processed, then there's no
				// need to wait for graceful abort (closes edits, browser,
				// etc).
				this.getCurrentTask()!.isWaitingForFirstChunk,
			{
				timeout: 3_000,
			},
		).catch(() => {
			console.error("Failed to abort task")
		})

		// Defensive safeguard: if current instance already changed, skip rehydrate
		const current = this.getCurrentTask()
		if (current && current.instanceId !== originalInstanceId) {
			this.log(
				`[cancelTask] Skipping rehydrate: current instance ${current.instanceId} != original ${originalInstanceId}`,
			)
			return
		}

		// Final race check before rehydrate to avoid duplicate rehydration
		{
			const currentAfterCheck = this.getCurrentTask()
			if (currentAfterCheck && currentAfterCheck.instanceId !== originalInstanceId) {
				this.log(
					`[cancelTask] Skipping rehydrate after final check: current instance ${currentAfterCheck.instanceId} != original ${originalInstanceId}`,
				)
				return
			}
		}

		if (!historyItem || options?.rehydrate === false) {
			return
		}

		// Clears task again, so we need to abortTask manually above.
		await this.createTaskWithHistoryItem({ ...historyItem, rootTask, parentTask }, options)
	}

	// Clear the current task without treating it as a subtask.
	// This is used when the user cancels a task that is not a subtask.
	public async clearTask(options?: { releaseAwaitingParent?: boolean }): Promise<void> {
		if (this.clineStack.length > 0) {
			const task = this.clineStack[this.clineStack.length - 1]
			console.log(`[clearTask] clearing task ${task.taskId}.${task.instanceId}`)
			await this.removeClineFromStack(options)
		}
	}

	public resumeTask(taskId: string): void {
		// Use the existing showTaskWithId method which handles both current and
		// historical tasks.
		this.showTaskWithId(taskId).catch((error) => {
			this.log(`Failed to resume task ${taskId}: ${error.message}`)
		})
	}

	// Modes

	public async getModes(): Promise<{ slug: string; name: string }[]> {
		try {
			const customModes = await this.customModesManager.getCustomModes()
			return [...DEFAULT_MODES, ...customModes].map(({ slug, name }) => ({ slug, name }))
		} catch (error) {
			return DEFAULT_MODES.map(({ slug, name }) => ({ slug, name }))
		}
	}

	public async getMode(): Promise<string> {
		const { mode } = await this.getState()
		return mode
	}

	public async setMode(mode: string): Promise<void> {
		await this.setValues({ mode })
	}

	// Provider Profiles

	public async getProviderProfiles(): Promise<{ name: string; provider?: string }[]> {
		const { listApiConfigMeta = [] } = await this.getState()
		return listApiConfigMeta.map((profile) => ({ name: profile.name, provider: profile.apiProvider }))
	}

	public async getProviderProfile(): Promise<string> {
		const { currentApiConfigName = "default" } = await this.getState()
		return currentApiConfigName
	}

	public async setProviderProfile(name: string): Promise<void> {
		await this.activateProviderProfile({ name })
	}

	public get cwd() {
		return this.currentWorkspacePath || getWorkspacePath()
	}

	/**
	 * Delegate parent task and open child task.
	 *
	 * - Enforce single-open invariant
	 * - Persist parent delegation metadata
	 * - Emit TaskDelegated (task-level; API forwards to provider/bridge)
	 * - Create child as sole active and switch mode to child's mode
	 */
	public async delegateParentAndOpenChild(params: {
		parentTaskId: string
		message: string
		initialTodos: TodoItem[]
		mode: string
	}): Promise<Task> {
		const { parentTaskId, message, initialTodos, mode } = params

		// Metadata-driven delegation is always enabled

		// 1) Get parent (must be current task)
		const parent = this.getCurrentTask()
		if (!parent) {
			throw new Error("[delegateParentAndOpenChild] No current task")
		}
		if (parent.taskId !== parentTaskId) {
			throw new Error(
				`[delegateParentAndOpenChild] Parent mismatch: expected ${parentTaskId}, current ${parent.taskId}`,
			)
		}
		// 2) Flush pending tool results to API history BEFORE disposing the parent.
		//    This is critical: when tools are called before new_task,
		//    their tool_result blocks are in userMessageContent but not yet saved to API history.
		//    If we don't flush them, the parent's API conversation will be incomplete and
		//    cause 400 errors when resumed (missing tool_result for tool_use blocks).
		//
		//    NOTE: We do NOT pass the assistant message here because the assistant message
		//    is already added to apiConversationHistory by the normal flow in
		//    recursivelyMakeClineRequests BEFORE tools start executing. We only need to
		//    flush the pending user message with tool_results.
		try {
			const flushSuccess = await parent.flushPendingToolResultsToHistory()

			if (!flushSuccess) {
				console.warn(`[delegateParentAndOpenChild] Flush failed for parent ${parentTaskId}, retrying...`)
				const retrySuccess = await parent.retrySaveApiConversationHistory()

				if (!retrySuccess) {
					console.error(
						`[delegateParentAndOpenChild] CRITICAL: Parent ${parentTaskId} API history not persisted to disk. Child return may produce stale state.`,
					)
					vscode.window.showWarningMessage(
						"Warning: Parent task state could not be saved. The parent task may lose recent context when resumed.",
					)
				}
			}
		} catch (error) {
			this.log(
				`[delegateParentAndOpenChild] Error flushing pending tool results (non-fatal): ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
		}

		// 3) Enforce single-open invariant by closing/disposing the parent first
		//    This ensures we never have >1 tasks open at any time during delegation.
		//    Await abort completion to ensure clean disposal and prevent unhandled rejections.
		try {
			await this.removeClineFromStack()
		} catch (error) {
			this.log(
				`[delegateParentAndOpenChild] Error during parent disposal (non-fatal): ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
			// Non-fatal: proceed with child creation even if parent cleanup had issues
		}

		// 3) Switch provider mode to child's requested mode BEFORE creating the child task
		//    This ensures the child's system prompt and configuration are based on the correct mode.
		//    The mode switch must happen before createTask() because the Task constructor
		//    initializes its mode from provider.getState() during initializeTaskMode().
		try {
			// Delegation restores mode without changing the user's seed (D2, B13).
			await this.handleModeSwitch(mode as any, { seed: false })
		} catch (e) {
			this.log(
				`[delegateParentAndOpenChild] handleModeSwitch failed for mode '${mode}': ${
					(e as Error)?.message ?? String(e)
				}`,
			)
		}

		// 4) Create child as sole active (parent reference preserved for lineage)
		// Pass initialStatus: "active" to ensure the child task's historyItem is created
		// with status from the start, avoiding race conditions where the task might
		// call attempt_completion before status is persisted separately.
		//
		// Pass startTask: false to prevent the child from beginning its task loop
		// (and writing to globalState via saveClineMessages → updateTaskHistory)
		// before we persist the parent's delegation metadata in step 5.
		// Without this, the child's fire-and-forget startTask() races with step 5,
		// and the last writer to globalState overwrites the other's changes—
		// causing the parent's delegation fields to be lost.
		const child = await this.createTask(message, undefined, parent as any, {
			initialTodos,
			initialStatus: "active",
			startTask: false,
		})

		// 5) Stamp the child id onto the parent's pending `newTask` row so the UI can resolve
		// the link from the message itself. Positional matching against `childIds` drifts
		// whenever a delegation is rejected, aborted, or re-issued.
		try {
			const delegationStoragePath = this.contextProxy.globalStorageUri.fsPath
			const savedParentMessages = await readTaskMessages({
				taskId: parentTaskId,
				globalStoragePath: delegationStoragePath,
			})
			const parentMessages = savedParentMessages.length ? savedParentMessages : (parent.clineMessages ?? [])

			if (Array.isArray(parentMessages)) {
				for (let messageIndex = parentMessages.length - 1; messageIndex >= 0; messageIndex--) {
					const candidate = parentMessages[messageIndex]

					if (candidate.type !== "ask" || candidate.ask !== "tool") {
						continue
					}

					let parsedTool: { tool?: unknown; content?: unknown } | null | undefined
					try {
						parsedTool = candidate.text ? JSON.parse(candidate.text) : undefined
					} catch {
						parsedTool = undefined
					}

					if (parsedTool?.tool !== "newTask") {
						continue
					}

					// Never stamp an older request when the newest delegation does not match.
					const matchesDelegation =
						typeof parsedTool.content === "string" && delegationText(parsedTool.content) === message
					if (matchesDelegation && candidate.childTaskId === undefined) {
						candidate.childTaskId = child.taskId
						const inMemoryMessage = parent.clineMessages?.find((row) => row.ts === candidate.ts)
						if (inMemoryMessage) inMemoryMessage.childTaskId = child.taskId
						await saveTaskMessages({
							messages: parentMessages,
							taskId: parentTaskId,
							globalStoragePath: delegationStoragePath,
						})
					}

					break
				}
			}
		} catch (err) {
			this.log(
				`[delegateParentAndOpenChild] Failed to stamp childTaskId on parent ${parentTaskId}: ${
					(err as Error)?.message ?? String(err)
				}`,
			)
		}

		// 6) Persist parent delegation metadata BEFORE the child starts writing.
		try {
			const { historyItem } = await this.getTaskWithId(parentTaskId)
			const childIds = Array.from(new Set([...(historyItem.childIds ?? []), child.taskId]))
			const updatedHistory: typeof historyItem = {
				...historyItem,
				status: "delegated",
				delegatedToId: child.taskId,
				awaitingChildId: child.taskId,
				childIds,
			}
			await this.updateTaskHistory(updatedHistory)
		} catch (err) {
			this.log(
				`[delegateParentAndOpenChild] Failed to persist parent metadata for ${parentTaskId} -> ${child.taskId}: ${
					(err as Error)?.message ?? String(err)
				}`,
			)
		}

		// 6) Start the child task now that parent metadata is safely persisted.
		child.start()

		// 7) Emit TaskDelegated (provider-level)
		try {
			this.emit(RooCodeEventName.TaskDelegated, parentTaskId, child.taskId)
		} catch {
			// non-fatal
		}

		return child
	}

	/**
	 * Reopen parent task from delegation with write-back and events.
	 */
	public async reopenParentFromDelegation(params: {
		parentTaskId: string
		childTaskId: string
		completionResultSummary: string
	}): Promise<void> {
		const { parentTaskId, childTaskId, completionResultSummary } = params
		const globalStoragePath = this.contextProxy.globalStorageUri.fsPath

		// 1) Load parent from history and current persisted messages
		const { historyItem } = await this.getTaskWithId(parentTaskId)

		let parentClineMessages: ClineMessage[] = []
		try {
			parentClineMessages = await readTaskMessages({
				taskId: parentTaskId,
				globalStoragePath,
			})
		} catch {
			parentClineMessages = []
		}

		let parentApiMessages: any[] = []
		try {
			parentApiMessages = (await readApiMessages({
				taskId: parentTaskId,
				globalStoragePath,
			})) as any[]
		} catch {
			parentApiMessages = []
		}

		// 2) Inject synthetic records: UI subtask_result and update API tool_result
		const ts = Date.now()

		// Defensive: ensure arrays
		if (!Array.isArray(parentClineMessages)) parentClineMessages = []
		if (!Array.isArray(parentApiMessages)) parentApiMessages = []

		const subtaskUiMessage: ClineMessage = {
			type: "say",
			say: "subtask_result",
			text: completionResultSummary,
			ts,
			childTaskId,
		}
		const lastParentClineMessage = parentClineMessages.at(-1)
		if (
			lastParentClineMessage?.type === "say" &&
			lastParentClineMessage.say === "subtask_result" &&
			lastParentClineMessage.text === completionResultSummary &&
			(lastParentClineMessage.childTaskId === undefined || lastParentClineMessage.childTaskId === childTaskId)
		) {
			lastParentClineMessage.childTaskId = childTaskId
		} else {
			parentClineMessages.push(subtaskUiMessage)
		}
		await saveTaskMessages({ messages: parentClineMessages, taskId: parentTaskId, globalStoragePath })

		// Find the tool_use_id from the last assistant message's new_task tool_use
		let toolUseId: string | undefined
		for (let i = parentApiMessages.length - 1; i >= 0; i--) {
			const msg = parentApiMessages[i]
			if (msg.role === "assistant" && Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (block.type === "tool_use" && block.name === "new_task") {
						toolUseId = block.id
						break
					}
				}
				if (toolUseId) break
			}
		}

		// Preferred: if the parent history contains the native tool_use for new_task,
		// inject a matching tool_result for the Anthropic message contract:
		// user → assistant (tool_use) → user (tool_result)
		if (toolUseId) {
			// Check if the last message is already a user message with a tool_result for this tool_use_id
			// (in case this is a retry or the history was already updated)
			const lastMsg = parentApiMessages[parentApiMessages.length - 1]
			let alreadyHasToolResult = false
			if (lastMsg?.role === "user" && Array.isArray(lastMsg.content)) {
				for (const block of lastMsg.content) {
					if (block.type === "tool_result" && block.tool_use_id === toolUseId) {
						// Update the existing tool_result content
						block.content = `Subtask ${childTaskId} completed.\n\nResult:\n${completionResultSummary}`
						alreadyHasToolResult = true
						break
					}
				}
			}

			// If no existing tool_result found, create a NEW user message with the tool_result
			if (!alreadyHasToolResult) {
				parentApiMessages.push({
					role: "user",
					content: [
						{
							type: "tool_result" as const,
							tool_use_id: toolUseId,
							content: `Subtask ${childTaskId} completed.\n\nResult:\n${completionResultSummary}`,
						},
					],
					ts,
				})
			}

			// Validate the newly injected tool_result against the preceding assistant message.
			// This ensures the tool_result's tool_use_id matches a tool_use in the immediately
			// preceding assistant message (Anthropic API requirement).
			const lastMessage = parentApiMessages[parentApiMessages.length - 1]
			if (lastMessage?.role === "user") {
				const validatedMessage = validateAndFixToolResultIds(lastMessage, parentApiMessages.slice(0, -1))
				parentApiMessages[parentApiMessages.length - 1] = validatedMessage
			}
		} else {
			// If there is no corresponding tool_use in the parent API history, we cannot emit a
			// tool_result. Fall back to a plain user text note so the parent can still resume.
			parentApiMessages.push({
				role: "user",
				content: [
					{
						type: "text" as const,
						text: `Subtask ${childTaskId} completed.\n\nResult:\n${completionResultSummary}`,
					},
				],
				ts,
			})
		}

		await saveApiMessages({ messages: parentApiMessages as any, taskId: parentTaskId, globalStoragePath })

		// 3) Close child instance if still open (single-open-task invariant).
		//    This MUST happen BEFORE updating the child's status to "completed" because
		//    removeClineFromStack() → abortTask(true) → saveClineMessages() writes
		//    the historyItem with initialStatus (typically "active"), which would
		//    overwrite a "completed" status set earlier.
		const current = this.getCurrentTask()
		if (current?.taskId === childTaskId) {
			await this.removeClineFromStack()
		}

		// 4) Update child metadata to "completed" status.
		//    This runs after the abort so it overwrites the stale "active" status
		//    that saveClineMessages() may have written during step 3.
		try {
			const { historyItem: childHistory } = await this.getTaskWithId(childTaskId)
			await this.updateTaskHistory({
				...childHistory,
				status: "completed",
			})
		} catch (err) {
			this.log(
				`[reopenParentFromDelegation] Failed to persist child completed status for ${childTaskId}: ${
					(err as Error)?.message ?? String(err)
				}`,
			)
		}

		// 5) Update parent metadata and persist BEFORE emitting completion event
		const childIds = Array.from(new Set([...(historyItem.childIds ?? []), childTaskId]))
		const updatedHistory: typeof historyItem = {
			...historyItem,
			status: "active",
			completedByChildId: childTaskId,
			completionResultSummary,
			awaitingChildId: undefined,
			childIds,
		}
		await this.updateTaskHistory(updatedHistory)

		// 6) Emit TaskDelegationCompleted (provider-level)
		try {
			this.emit(RooCodeEventName.TaskDelegationCompleted, parentTaskId, childTaskId, completionResultSummary)
		} catch {
			// non-fatal
		}

		// 7) Reopen the parent from history as the sole active task (restores saved mode)
		//    IMPORTANT: startTask=false to suppress resume-from-history ask scheduling
		const parentInstance = await this.createTaskWithHistoryItem(updatedHistory, { startTask: false })

		// 8) Inject restored histories into the in-memory instance before resuming
		if (parentInstance) {
			try {
				await parentInstance.overwriteClineMessages(parentClineMessages)
			} catch {
				// non-fatal
			}
			try {
				await parentInstance.overwriteApiConversationHistory(parentApiMessages as any)
			} catch {
				// non-fatal
			}

			// Auto-resume parent without ask("resume_task")
			await parentInstance.resumeAfterDelegation()
		}

		// 9) Emit TaskDelegationResumed (provider-level)
		try {
			this.emit(RooCodeEventName.TaskDelegationResumed, parentTaskId, childTaskId)
		} catch {
			// non-fatal
		}
	}

	/**
	 * Convert a file path to a webview-accessible URI
	 * This method safely converts file paths to URIs that can be loaded in the webview
	 *
	 * @param filePath - The absolute file path to convert
	 * @returns The webview URI string, or the original file URI if conversion fails
	 * @throws {Error} When webview is not available
	 * @throws {TypeError} When file path is invalid
	 */
	public convertToWebviewUri(filePath: string): string {
		try {
			const fileUri = vscode.Uri.file(filePath)

			// Check if we have a webview available
			if (this.view?.webview) {
				const webviewUri = this.view.webview.asWebviewUri(fileUri)
				return webviewUri.toString()
			}

			// Specific error for no webview available
			const error = new Error("No webview available for URI conversion")
			console.error(error.message)
			// Fallback to file URI if no webview available
			return fileUri.toString()
		} catch (error) {
			// More specific error handling
			if (error instanceof TypeError) {
				console.error("Invalid file path provided for URI conversion:", error)
			} else {
				console.error("Failed to convert to webview URI:", error)
			}
			// Return file URI as fallback
			return vscode.Uri.file(filePath).toString()
		}
	}
}
