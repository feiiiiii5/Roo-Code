import * as fs from "fs/promises"
import * as fsSync from "fs"
import * as path from "path"
import * as lockfile from "proper-lockfile"

import type { HistoryItem } from "@roo-code/types"

import { GlobalFileNames } from "../../shared/globalFileNames"
import { safeWriteJson } from "../../utils/safeWriteJson"
import { getStorageBasePath } from "../../utils/storage"
import { debugTiming } from "../../utils/debugTiming"

/**
 * Index file format for fast startup reads.
 */
interface HistoryIndex {
	version: number
	updatedAt: number
	entries: HistoryItem[]
}

/**
 * TaskHistoryStore encapsulates all task history persistence logic.
 *
 * Each task's HistoryItem is stored as an individual JSON file in its
 * existing task directory (`globalStorage/tasks/<taskId>/history_item.json`).
 * A single index file (`globalStorage/tasks/_index.json`) is maintained
 * as a cache for fast list reads at startup.
 *
 * Cross-process safety comes from `safeWriteJson`'s `proper-lockfile`
 * on per-task file writes. Within a single extension host process,
 * an in-process write lock serializes mutations.
 */
/**
 * Options for TaskHistoryStore constructor.
 */
export interface TaskHistoryStoreOptions {
	/**
	 * Optional callback invoked inside the write lock after each mutation
	 * (upsert, delete, deleteMany). Used for serialized write-through to
	 * globalState during the transition period.
	 */
	onWrite?: (items: HistoryItem[]) => Promise<void>
}

export class TaskHistoryStore {
	private readonly globalStoragePath: string
	private readonly onWrite?: (items: HistoryItem[]) => Promise<void>
	private cache: Map<string, HistoryItem> = new Map()
	private writeLock: Promise<void> = Promise.resolve()
	// Separate from writeLock so task saves never wait on a slow index write.
	private indexWriteChain: Promise<void> = Promise.resolve()
	// The single debounce or retry timer; at most one exists at a time.
	private indexWriteTimer: ReturnType<typeof setTimeout> | null = null
	// A debounce or retry attempt is queued but not started; it captures every later mark when it starts.
	private scheduledWriteQueued = false
	private consecutiveWriteFailures = 0
	private disposePromise: Promise<void> | null = null
	private fsWatcher: fsSync.FSWatcher | null = null
	private reconcileTimer: ReturnType<typeof setTimeout> | null = null
	private disposed = false
	// IDs this window changed since the last successful index write; only these are merged into the disk index.
	private dirtyIds = new Set<string>()
	private deletedIds = new Set<string>()
	// Reconcile copies may be older than another window's entry, so they only fill gaps in the disk index.
	private reconciledIds = new Set<string>()
	// Entries this window last wrote, reused while the index file is unchanged to skip re-parsing it.
	private lastWrittenIndex: { mtimeMs: number; size: number; entries: HistoryItem[] } | null = null

	/**
	 * Promise that resolves when initialization is complete.
	 * Callers can await this to ensure the store is ready before reading.
	 */
	public readonly initialized: Promise<void>
	private resolveInitialized!: () => void

	/** Debounce window for index writes in milliseconds. */
	private static readonly INDEX_WRITE_DEBOUNCE_MS = 2000

	/** Periodic reconciliation interval in milliseconds. */
	private static readonly RECONCILE_INTERVAL_MS = 5 * 60 * 1000

	private static readonly INDEX_MERGE_LOCK_NAME = "_index.merge"

	// Delays 0.1+0.2+0.4+0.8 s then 16 x 1 s: about 17.5 s, so the last attempt falls after a 15 s hold.
	private static readonly INDEX_MERGE_LOCK_RETRIES = { retries: 20, factor: 2, minTimeout: 100, maxTimeout: 1000 }

	private static readonly INDEX_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000]

	// Stores not yet fully disposed, so deactivation reaches one whose final flush is still running.
	private static readonly liveStores = new Set<TaskHistoryStore>()

	/** Dispose every store, including ones whose final flush is already in flight. */
	static disposeAll(): Promise<void> {
		return Promise.all(Array.from(TaskHistoryStore.liveStores, (store) => store.dispose())).then(() => {})
	}

	constructor(globalStoragePath: string, options?: TaskHistoryStoreOptions) {
		this.globalStoragePath = globalStoragePath
		this.onWrite = options?.onWrite
		this.initialized = new Promise<void>((resolve) => {
			this.resolveInitialized = resolve
		})
		TaskHistoryStore.liveStores.add(this)
	}

	// ────────────────────────────── Lifecycle ──────────────────────────────

	/**
	 * Load index, reconcile if needed, start watchers.
	 */
	async initialize(): Promise<void> {
		try {
			const tasksDir = await this.getTasksDir()
			await fs.mkdir(tasksDir, { recursive: true })

			// 1. Load existing index into the cache
			await this.loadIndex()

			// 2. Reconcile cache against actual task directories on disk
			await this.reconcile()

			// 3. Start fs.watch for cross-instance reactivity
			this.startWatcher()

			// 4. Start periodic reconciliation as a defensive fallback
			this.startPeriodicReconciliation()
		} finally {
			// Mark initialization as complete so callers awaiting `initialized` can proceed
			this.resolveInitialized()
		}
	}

	/**
	 * Cancel timers and watchers, then await a final index flush. Never rejects; later calls return
	 * the first call's promise.
	 */
	dispose(): Promise<void> {
		if (!this.disposePromise) {
			this.disposePromise = this.disposeOnce().finally(() => TaskHistoryStore.liveStores.delete(this))
		}
		return this.disposePromise
	}

	private async disposeOnce(): Promise<void> {
		this.disposed = true

		if (this.indexWriteTimer) {
			clearTimeout(this.indexWriteTimer)
			this.indexWriteTimer = null
		}

		if (this.reconcileTimer) {
			clearTimeout(this.reconcileTimer)
			this.reconcileTimer = null
		}

		if (this.fsWatcher) {
			this.fsWatcher.close()
			this.fsWatcher = null
		}

		try {
			await this.flushIndex()
		} catch (err) {
			console.error("[TaskHistoryStore] Error flushing index on dispose:", err)
		}
	}

	// ────────────────────────────── Reads ──────────────────────────────

	/**
	 * Get a single history item by task ID.
	 */
	get(taskId: string): HistoryItem | undefined {
		return this.cache.get(taskId)
	}

	/**
	 * Get all history items, sorted by timestamp descending (newest first).
	 */
	getAll(): HistoryItem[] {
		return Array.from(this.cache.values()).sort((a, b) => b.ts - a.ts)
	}

	/**
	 * Get history items filtered by workspace path.
	 */
	getByWorkspace(workspace: string): HistoryItem[] {
		return this.getAll().filter((item) => item.workspace === workspace)
	}

	// ────────────────────────────── Mutations ──────────────────────────────

	/**
	 * Insert or update a history item.
	 *
	 * Writes the per-task file immediately (source of truth),
	 * updates the in-memory Map, and schedules a debounced index write.
	 */
	async upsert(item: HistoryItem): Promise<HistoryItem[]> {
		return this.withLock("upsert", async () => {
			const existing = this.cache.get(item.id)

			// Merge: preserve existing metadata unless explicitly overwritten
			const merged = existing ? { ...existing, ...item } : item

			// Write per-task file (source of truth)
			await this.writeTaskFile(merged)

			// Update in-memory cache
			this.cache.set(merged.id, merged)
			this.markDirty(merged.id)

			// Schedule debounced index write
			this.scheduleIndexWrite()

			const all = this.getAll()

			// Call onWrite callback inside the lock for serialized write-through
			if (this.onWrite) {
				await this.onWrite(all)
			}

			return all
		})
	}

	async updateIfPresent(
		taskId: string,
		update: (item: HistoryItem) => Partial<Omit<HistoryItem, "id">> | undefined,
	): Promise<HistoryItem | undefined> {
		return this.withLock("updateIfPresent", async () => {
			const existing = this.cache.get(taskId)
			if (!existing) {
				return undefined
			}
			const changes = update(existing)
			if (!changes) {
				return undefined
			}
			const merged = { ...existing, ...changes, id: taskId }
			await this.writeTaskFile(merged)
			this.cache.set(taskId, merged)
			this.markDirty(taskId)
			this.scheduleIndexWrite()
			await this.onWrite?.(this.getAll())
			return merged
		})
	}

	/**
	 * Delete a single task's history item.
	 */
	async delete(taskId: string): Promise<void> {
		return this.withLock("delete", async () => {
			this.cache.delete(taskId)
			this.markDeleted(taskId)

			// Remove per-task file (best-effort)
			try {
				const filePath = await this.getTaskFilePath(taskId)
				await fs.unlink(filePath)
			} catch {
				// File may already be deleted
			}

			this.scheduleIndexWrite()

			// Call onWrite callback inside the lock for serialized write-through
			if (this.onWrite) {
				await this.onWrite(this.getAll())
			}
		})
	}

	/**
	 * Delete multiple tasks' history items in a batch.
	 */
	async deleteMany(taskIds: string[]): Promise<void> {
		return this.withLock("deleteMany", async () => {
			for (const taskId of taskIds) {
				this.cache.delete(taskId)
				this.markDeleted(taskId)

				try {
					const filePath = await this.getTaskFilePath(taskId)
					await fs.unlink(filePath)
				} catch {
					// File may already be deleted
				}
			}

			this.scheduleIndexWrite()

			// Call onWrite callback inside the lock for serialized write-through
			if (this.onWrite) {
				await this.onWrite(this.getAll())
			}
		})
	}

	// ────────────────────────────── Reconciliation ──────────────────────────────

	/**
	 * Scan task directories vs index and fix any drift.
	 *
	 * - Tasks on disk but missing from cache: read and add
	 * - Tasks in cache but missing from disk: remove
	 */
	async reconcile(): Promise<void> {
		// Run through the write lock to prevent interleaving with upsert/delete
		return this.withLock("reconcile", async () => {
			const tasksDir = await this.getTasksDir()

			let dirEntries: string[]
			try {
				dirEntries = await fs.readdir(tasksDir)
			} catch {
				return // tasks dir doesn't exist yet
			}

			// Filter out the index file and hidden files
			const taskDirNames = dirEntries.filter((name) => !name.startsWith("_") && !name.startsWith("."))

			const onDiskIds = new Set(taskDirNames)
			const cacheIds = new Set(this.cache.keys())
			let changed = false

			// Tasks on disk but not in cache: read their history_item.json
			for (const taskId of onDiskIds) {
				if (!cacheIds.has(taskId)) {
					try {
						const item = await this.readTaskFile(taskId)
						if (item) {
							this.cache.set(taskId, item)
							this.markReconciled(taskId)
							changed = true
						}
					} catch {
						// Corrupted or missing file, skip
					}
				}
			}

			// Tasks in cache but not on disk: remove from cache
			for (const taskId of cacheIds) {
				if (!onDiskIds.has(taskId)) {
					this.cache.delete(taskId)
					this.markDeleted(taskId)
					changed = true
				}
			}

			if (changed) {
				this.scheduleIndexWrite()
			}
		})
	}

	// ────────────────────────────── Cache invalidation ──────────────────────────────

	/**
	 * Invalidate a single task's cache entry (re-read from disk on next access).
	 */
	async invalidate(taskId: string): Promise<void> {
		try {
			const item = await this.readTaskFile(taskId)
			if (item) {
				this.cache.set(taskId, item)
			} else {
				this.cache.delete(taskId)
			}
		} catch {
			this.cache.delete(taskId)
		}
	}

	/**
	 * Clear all in-memory cache and reload from index.
	 */
	invalidateAll(): void {
		this.cache.clear()
	}

	// ────────────────────────────── Migration ──────────────────────────────

	/**
	 * Migrate from globalState taskHistory array to per-task files.
	 *
	 * For each entry in the globalState array, writes a `history_item.json`
	 * file if one doesn't already exist. This is idempotent and safe to re-run.
	 */
	async migrateFromGlobalState(taskHistoryEntries: HistoryItem[]): Promise<void> {
		if (!taskHistoryEntries || taskHistoryEntries.length === 0) {
			return
		}

		for (const item of taskHistoryEntries) {
			if (!item.id) {
				continue
			}

			// Check if task directory exists on disk
			const tasksDir = await this.getTasksDir()
			const taskDir = path.join(tasksDir, item.id)

			try {
				await fs.access(taskDir)
			} catch {
				// Task directory doesn't exist; skip this entry as it's orphaned in globalState
				continue
			}

			// Write history_item.json if it doesn't exist yet
			const filePath = path.join(taskDir, GlobalFileNames.historyItem)
			try {
				await fs.access(filePath)
				// File already exists, skip (don't overwrite existing per-task files)
			} catch {
				// File doesn't exist, write it
				await safeWriteJson(filePath, item)
				this.cache.set(item.id, item)
				this.markDirty(item.id)
			}
		}

		// Write the index
		await this.writeIndex()
	}

	// ────────────────────────────── Private: Index management ──────────────────────────────

	/**
	 * Load the `_index.json` file into the in-memory cache.
	 */
	private async loadIndex(): Promise<void> {
		const indexPath = await this.getIndexPath()

		try {
			// Stat before reading: if the file changes in between, the stale stat only forces a re-read.
			const loaded = await fs.stat(indexPath)
			const raw = await fs.readFile(indexPath, "utf8")
			const index: HistoryIndex = JSON.parse(raw)

			if (index.version === 1 && Array.isArray(index.entries)) {
				this.lastWrittenIndex = { mtimeMs: loaded.mtimeMs, size: loaded.size, entries: index.entries }
				for (const entry of index.entries) {
					if (entry.id) {
						this.cache.set(entry.id, entry)
					}
				}
			}
		} catch {
			// Index doesn't exist or is corrupted; cache stays empty.
			// Reconciliation will rebuild it from per-task files.
		}
	}

	private markDirty(taskId: string): void {
		this.deletedIds.delete(taskId)
		this.reconciledIds.delete(taskId)
		this.dirtyIds.add(taskId)
	}

	private markDeleted(taskId: string): void {
		this.dirtyIds.delete(taskId)
		this.reconciledIds.delete(taskId)
		this.deletedIds.add(taskId)
	}

	private markReconciled(taskId: string): void {
		this.deletedIds.delete(taskId)
		this.dirtyIds.delete(taskId)
		this.reconciledIds.add(taskId)
	}

	/**
	 * Merge this window's changed IDs into the on-disk index.
	 *
	 * 1. Nothing changed locally: no write, so an idle window never overwrites another window's index.
	 * 2. Disk index is valid v1: start from its entries, drop `deletedIds`, set `dirtyIds` from the
	 *    cache, and add `reconciledIds` only where the disk index has no entry for that ID.
	 * 3. Disk index missing, unparsable or not v1: write the full cache (existing rebuild behavior).
	 * 4. Any other read error: fail the write, so a possibly stale cache never replaces a valid index.
	 *
	 * Runs on its own queue, not `withLock()`, so saves do not wait for it. The sets and cached items
	 * are captured synchronously, so IDs marked while the write is in flight stay marked for the next
	 * write. On failure the captured IDs are restored and the error is rethrown; scheduled writes retry.
	 */
	private writeIndex(onStart?: () => void): Promise<void> {
		const result = this.indexWriteChain.then(() => {
			onStart?.()
			return this.mergeIndexOnce()
		})
		this.indexWriteChain = result.catch(() => {})
		return result
	}

	private async mergeIndexOnce(): Promise<void> {
		if (this.dirtyIds.size === 0 && this.deletedIds.size === 0 && this.reconciledIds.size === 0) {
			return
		}

		const capturedDirtyIds = this.dirtyIds
		const capturedDeletedIds = this.deletedIds
		const capturedReconciledIds = this.reconciledIds
		this.dirtyIds = new Set()
		this.deletedIds = new Set()
		this.reconciledIds = new Set()
		const dirtyItems = this.collectCachedItems(capturedDirtyIds)
		const reconciledItems = this.collectCachedItems(capturedReconciledIds)
		const fullCacheSnapshot = this.getAll()

		try {
			await this.withIndexMergeLock(async (indexPath) => {
				const diskEntries = await this.readIndexEntriesCached(indexPath)
				let entries: HistoryItem[]
				if (diskEntries) {
					const merged = new Map<string, HistoryItem>()
					for (const entry of diskEntries) {
						if (entry.id && !capturedDeletedIds.has(entry.id)) {
							merged.set(entry.id, entry)
						}
					}
					for (const [taskId, item] of reconciledItems) {
						if (!merged.has(taskId)) {
							merged.set(taskId, item)
						}
					}
					for (const [taskId, item] of dirtyItems) {
						merged.set(taskId, item)
					}
					entries = Array.from(merged.values()).sort((a, b) => b.ts - a.ts)
				} else {
					entries = fullCacheSnapshot
				}

				const index: HistoryIndex = { version: 1, updatedAt: Date.now(), entries }
				this.lastWrittenIndex = null
				await safeWriteJson(indexPath, index)
				const written = await fs.stat(indexPath)
				this.lastWrittenIndex = { mtimeMs: written.mtimeMs, size: written.size, entries }
			})
			this.consecutiveWriteFailures = 0
		} catch (err) {
			for (const taskId of capturedDirtyIds) {
				if (!this.deletedIds.has(taskId) && !this.reconciledIds.has(taskId)) {
					this.dirtyIds.add(taskId)
				}
			}
			for (const taskId of capturedDeletedIds) {
				if (!this.dirtyIds.has(taskId) && !this.reconciledIds.has(taskId)) {
					this.deletedIds.add(taskId)
				}
			}
			for (const taskId of capturedReconciledIds) {
				if (!this.dirtyIds.has(taskId) && !this.deletedIds.has(taskId)) {
					this.reconciledIds.add(taskId)
				}
			}
			throw err
		}
	}

	private collectCachedItems(taskIds: Set<string>): Map<string, HistoryItem> {
		const items = new Map<string, HistoryItem>()
		for (const taskId of taskIds) {
			const item = this.cache.get(taskId)
			if (item) {
				items.set(taskId, item)
			}
		}
		return items
	}

	private async readIndexEntriesCached(indexPath: string): Promise<HistoryItem[] | null> {
		if (this.lastWrittenIndex) {
			const current = await fs.stat(indexPath).catch(() => null)
			if (
				current &&
				current.mtimeMs === this.lastWrittenIndex.mtimeMs &&
				current.size === this.lastWrittenIndex.size
			) {
				return this.lastWrittenIndex.entries
			}
		}
		return this.readIndexEntries(indexPath)
	}

	private async readIndexEntries(indexPath: string): Promise<HistoryItem[] | null> {
		let raw: string
		try {
			raw = await fs.readFile(indexPath, "utf8")
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				return null
			}
			throw err
		}
		try {
			const index: HistoryIndex = JSON.parse(raw)
			return index.version === 1 && Array.isArray(index.entries) ? index.entries : null
		} catch {
			return null
		}
	}

	/**
	 * Cross-process lock around read-merge-write. It cannot lock `_index.json` itself because
	 * `safeWriteJson` locks that path. The `_` prefix keeps the `.lock` directory out of reconcile.
	 */
	private async withIndexMergeLock(fn: (indexPath: string) => Promise<void>): Promise<void> {
		const tasksDir = await this.getTasksDir()
		await fs.mkdir(tasksDir, { recursive: true })
		const lockTarget = path.join(tasksDir, TaskHistoryStore.INDEX_MERGE_LOCK_NAME)
		// Same options as safeWriteJson; realpath must be false because the target file never exists.
		const releaseLock = await lockfile.lock(lockTarget, {
			stale: 31000,
			update: 10000,
			realpath: false,
			retries: TaskHistoryStore.INDEX_MERGE_LOCK_RETRIES,
			onCompromised: (err) => {
				console.error(`[TaskHistoryStore] Index merge lock was compromised:`, err)
				throw err
			},
		})
		try {
			await fn(path.join(tasksDir, GlobalFileNames.historyIndex))
		} finally {
			await releaseLock().catch((err) => {
				console.error("[TaskHistoryStore] Failed to release index merge lock:", err)
			})
		}
	}

	/**
	 * Schedule a debounced index write; replaces any pending retry timer.
	 */
	private scheduleIndexWrite(): void {
		this.armIndexWriteTimer(TaskHistoryStore.INDEX_WRITE_DEBOUNCE_MS)
	}

	private armIndexWriteTimer(delayMs: number): void {
		if (this.disposed) {
			return
		}
		if (this.indexWriteTimer) {
			clearTimeout(this.indexWriteTimer)
		}
		this.indexWriteTimer = setTimeout(() => {
			this.indexWriteTimer = null
			this.runScheduledIndexWrite()
		}, delayMs)
	}

	/**
	 * Runs a debounce or retry attempt.
	 *
	 * 1. Already queued: an attempt waiting to start will include this change, so queue nothing.
	 * 2. Fails: retry after 1, 2, 4, 8, then 15 s, unless disposed, a timer is pending, or a later
	 *    scheduled attempt is queued (that attempt or timer owns the retry).
	 */
	private runScheduledIndexWrite(): void {
		if (this.scheduledWriteQueued) {
			return
		}
		this.scheduledWriteQueued = true
		this.writeIndex(() => {
			this.scheduledWriteQueued = false
		}).catch((err) => {
			console.error("[TaskHistoryStore] Failed to write index:", err)
			this.consecutiveWriteFailures++
			if (this.indexWriteTimer || this.scheduledWriteQueued) {
				return
			}
			const delays = TaskHistoryStore.INDEX_RETRY_DELAYS_MS
			this.armIndexWriteTimer(delays[Math.min(this.consecutiveWriteFailures, delays.length) - 1])
		})
	}

	/**
	 * Write the index now and propagate errors. Leaves any pending debounce or retry timer in place,
	 * so a failed flush still gets retried; only dispose() cancels timers.
	 */
	async flushIndex(): Promise<void> {
		await this.writeIndex()
	}

	// ────────────────────────────── Private: Per-task file I/O ──────────────────────────────

	/**
	 * Write a HistoryItem to its per-task `history_item.json` file.
	 */
	private async writeTaskFile(item: HistoryItem): Promise<void> {
		const filePath = await this.getTaskFilePath(item.id)
		await safeWriteJson(filePath, item)
	}

	/**
	 * Read a HistoryItem from its per-task `history_item.json` file.
	 */
	private async readTaskFile(taskId: string): Promise<HistoryItem | null> {
		const filePath = await this.getTaskFilePath(taskId)

		try {
			const raw = await fs.readFile(filePath, "utf8")
			const item: HistoryItem = JSON.parse(raw)
			return item.id ? item : null
		} catch {
			return null
		}
	}

	// ────────────────────────────── Private: fs.watch ──────────────────────────────

	/**
	 * Watch the tasks directory for changes from other instances.
	 */
	private startWatcher(): void {
		if (this.disposed) {
			return
		}

		// Use a debounced handler to avoid excessive reconciliation
		let watchDebounce: ReturnType<typeof setTimeout> | null = null

		this.getTasksDir()
			.then((tasksDir) => {
				if (this.disposed) {
					return
				}

				try {
					this.fsWatcher = fsSync.watch(tasksDir, { recursive: false }, (_eventType, _filename) => {
						if (this.disposed) {
							return
						}

						// Debounce the reconciliation triggered by fs.watch
						if (watchDebounce) {
							clearTimeout(watchDebounce)
						}
						watchDebounce = setTimeout(() => {
							this.reconcile().catch((err) => {
								console.error("[TaskHistoryStore] Reconciliation after fs.watch failed:", err)
							})
						}, 500)
					})

					this.fsWatcher.on("error", (err) => {
						console.error("[TaskHistoryStore] fs.watch error:", err)
						// fs.watch is unreliable on some platforms; periodic reconciliation
						// serves as the fallback.
					})
				} catch (err) {
					console.error("[TaskHistoryStore] Failed to start fs.watch:", err)
				}
			})
			.catch((err) => {
				console.error("[TaskHistoryStore] Failed to get tasks dir for watcher:", err)
			})
	}

	/**
	 * Start periodic reconciliation as a defensive fallback for platforms
	 * where fs.watch is unreliable.
	 */
	private startPeriodicReconciliation(): void {
		if (this.disposed) {
			return
		}

		this.reconcileTimer = setTimeout(async () => {
			if (this.disposed) {
				return
			}
			try {
				await this.reconcile()
			} catch (err) {
				console.error("[TaskHistoryStore] Periodic reconciliation failed:", err)
			}
			this.startPeriodicReconciliation()
		}, TaskHistoryStore.RECONCILE_INTERVAL_MS)
	}

	// ────────────────────────────── Private: Write lock ──────────────────────────────

	/**
	 * Serializes all read-modify-write operations within a single extension
	 * host process to prevent concurrent interleaving.
	 */
	private withLock<T>(label: string, fn: () => Promise<T>): Promise<T> {
		const queuedAt = Date.now()
		const timed = async () => {
			const startedAt = Date.now()
			try {
				return await fn()
			} finally {
				debugTiming("[LOCK] withLock", { label, waitMs: startedAt - queuedAt, runMs: Date.now() - startedAt })
			}
		}
		const result = this.writeLock.then(timed, timed)
		this.writeLock = result.then(
			() => {},
			() => {},
		)
		return result
	}

	// ────────────────────────────── Private: Path helpers ──────────────────────────────

	/**
	 * Get the tasks base directory path, resolving custom storage paths.
	 */
	private async getTasksDir(): Promise<string> {
		const basePath = await getStorageBasePath(this.globalStoragePath)
		return path.join(basePath, "tasks")
	}

	/**
	 * Get the path to a task's `history_item.json` file.
	 */
	private async getTaskFilePath(taskId: string): Promise<string> {
		const tasksDir = await this.getTasksDir()
		return path.join(tasksDir, taskId, GlobalFileNames.historyItem)
	}

	/**
	 * Get the path to the `_index.json` file.
	 */
	private async getIndexPath(): Promise<string> {
		const tasksDir = await this.getTasksDir()
		return path.join(tasksDir, GlobalFileNames.historyIndex)
	}
}
