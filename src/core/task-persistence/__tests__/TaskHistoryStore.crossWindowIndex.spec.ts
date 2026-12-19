// cd src && npx vitest run core/task-persistence/__tests__/TaskHistoryStore.crossWindowIndex.spec.ts
// Uses the real safeWriteJson and proper-lockfile so the cross-process merge lock is exercised.

import * as fs from "fs/promises"
import * as path from "path"
import * as os from "os"
import * as lockfile from "proper-lockfile"

import type { HistoryItem } from "@roo-code/types"

import { getStorageBasePath } from "../../../utils/storage"
import { TaskHistoryStore } from "../TaskHistoryStore"

vi.mock("../../../utils/storage", () => ({
	getStorageBasePath: vi.fn().mockImplementation((defaultPath: string) => defaultPath),
}))

const indexReadHook = vi.hoisted(() => ({
	error: null as NodeJS.ErrnoException | null,
	count: 0,
}))

vi.mock("fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs/promises")>()
	const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
		if (String(args[0]).endsWith("_index.json")) {
			indexReadHook.count++
			if (indexReadHook.error) {
				throw indexReadHook.error
			}
		}
		return actual.readFile(...args)
	}) as typeof actual.readFile
	return { ...actual, default: { ...actual, readFile }, readFile }
})

function makeHistoryItem(overrides: Partial<HistoryItem> & { id: string }): HistoryItem {
	return {
		number: 1,
		ts: Date.now(),
		task: "Test task",
		tokensIn: 100,
		tokensOut: 50,
		totalCost: 0.01,
		workspace: "/test/workspace",
		...overrides,
	}
}

describe("TaskHistoryStore cross-window index integrity", () => {
	let tmpDir: string
	let storeA: TaskHistoryStore
	let storeB: TaskHistoryStore

	async function readIndexEntries(): Promise<Map<string, HistoryItem>> {
		const raw = await fs.readFile(path.join(tmpDir, "tasks", "_index.json"), "utf8")
		const index = JSON.parse(raw)
		return new Map((index.entries as HistoryItem[]).map((entry) => [entry.id, entry]))
	}

	async function seedTasks(...items: HistoryItem[]): Promise<void> {
		const seeder = new TaskHistoryStore(tmpDir)
		await seeder.initialize()
		for (const item of items) {
			await seeder.upsert(item)
		}
		await seeder.flushIndex()
		await seeder.dispose()
	}

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-xwin-"))
		storeA = new TaskHistoryStore(tmpDir)
		storeB = new TaskHistoryStore(tmpDir)
	})

	afterEach(async () => {
		vi.useRealTimers()
		indexReadHook.error = null
		indexReadHook.count = 0
		await storeA.dispose()
		await storeB.dispose()
		await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
	})

	it("R2: a flush from one window does not drop a task created by another", async () => {
		await storeA.initialize()
		await storeB.initialize()

		await storeA.upsert(makeHistoryItem({ id: "task-1" }))
		await storeA.flushIndex()
		await storeB.upsert(makeHistoryItem({ id: "task-2" }))
		await storeB.flushIndex()

		const entries = await readIndexEntries()
		expect([...entries.keys()].sort()).toEqual(["task-1", "task-2"])
	})

	it("R3: a stale window does not revert another window's newer metadata", async () => {
		await seedTasks(makeHistoryItem({ id: "task-1", status: "active" }))
		await storeA.initialize()
		await storeB.initialize()

		await storeA.updateIfPresent("task-1", () => ({ status: "completed", totalCost: 9 }))
		await storeA.flushIndex()
		await storeB.upsert(makeHistoryItem({ id: "task-2", task: "from B" }))
		await storeB.flushIndex()

		const entries = await readIndexEntries()
		expect(entries.get("task-1")).toMatchObject({ status: "completed", totalCost: 9 })
		expect(entries.get("task-2")).toMatchObject({ task: "from B" })
	})

	it("R4: a stale window does not resurrect a task deleted by another", async () => {
		await seedTasks(makeHistoryItem({ id: "task-1" }), makeHistoryItem({ id: "task-2" }))
		await storeA.initialize()
		await storeB.initialize()

		await storeA.delete("task-1")
		await fs.rm(path.join(tmpDir, "tasks", "task-1"), { recursive: true, force: true })
		await storeA.flushIndex()
		await storeB.updateIfPresent("task-2", () => ({ totalCost: 5 }))
		await storeB.flushIndex()

		const entries = await readIndexEntries()
		expect(entries.has("task-1")).toBe(false)
		expect(entries.get("task-2")).toMatchObject({ totalCost: 5 })
	})

	it("R6: disposing an idle window does not overwrite another window's index", async () => {
		await seedTasks(makeHistoryItem({ id: "task-2", status: "active" }))
		await storeA.initialize()
		await storeB.initialize()

		await storeA.upsert(makeHistoryItem({ id: "task-1" }))
		await storeA.updateIfPresent("task-2", () => ({ status: "completed" }))
		await storeA.flushIndex()
		await storeB.flushIndex()
		await storeB.dispose()

		const entries = await readIndexEntries()
		expect(entries.has("task-1")).toBe(true)
		expect(entries.get("task-2")).toMatchObject({ status: "completed" })
	})

	it("R7: overlapping flushes from two windows keep valid JSON and both windows' changes", async () => {
		await storeA.initialize()
		await storeB.initialize()

		for (let iter = 0; iter < 5; iter++) {
			await storeA.upsert(makeHistoryItem({ id: `a-${iter}` }))
			await storeB.upsert(makeHistoryItem({ id: `b-${iter}` }))
		}
		await Promise.all([storeA.flushIndex(), storeB.flushIndex()])

		const entries = await readIndexEntries()
		expect(entries.size).toBe(10)
		const taskDirNames = (await fs.readdir(path.join(tmpDir, "tasks"))).filter(
			(name) => !name.startsWith("_") && !name.startsWith("."),
		)
		expect(taskDirNames).toHaveLength(10)
	})

	it("keeps an ID marked by migration during an in-flight index write for the next write", async () => {
		await storeA.initialize()
		await storeA.upsert(makeHistoryItem({ id: "task-1" }))

		const task2Dir = path.join(tmpDir, "tasks", "task-2")
		await fs.mkdir(task2Dir, { recursive: true })
		const task2File = path.join(task2Dir, "history_item.json")

		// Hold the merge lock so firstFlush swaps dirtyIds and then suspends before writing.
		const mergeLockTarget = path.join(tmpDir, "tasks", "_index.merge")
		const releaseExternalLock = await lockfile.lock(mergeLockTarget, { realpath: false })
		try {
			const firstFlush = storeA.flushIndex()
			await new Promise((resolve) => setTimeout(resolve, 25))

			const migration = storeA.migrateFromGlobalState([makeHistoryItem({ id: "task-2" })])

			// Wait until migration has written history_item.json and marked task-2 dirty mid-flush.
			const deadline = Date.now() + 2000
			while (Date.now() < deadline) {
				try {
					await fs.access(task2File)
					break
				} catch {
					await new Promise((resolve) => setTimeout(resolve, 10))
				}
			}

			await releaseExternalLock()
			await Promise.all([firstFlush, migration])
		} finally {
			await releaseExternalLock().catch(() => {})
		}

		const entries = await readIndexEntries()
		expect([...entries.keys()].sort()).toEqual(["task-1", "task-2"])
	})

	async function createTaskInA(taskId: string): Promise<void> {
		await storeA.upsert(makeHistoryItem({ id: taskId, status: "active" }))
		await storeA.flushIndex()
	}

	it("#144: a busy window's reconciled copy does not overwrite the creator's newer entry", async () => {
		await storeA.initialize()
		await storeB.initialize()

		await storeA.upsert(makeHistoryItem({ id: "task-1", status: "active" }))
		await storeB.reconcile()
		await storeA.updateIfPresent("task-1", () => ({ status: "completed" }))
		await storeA.flushIndex()
		await storeB.upsert(makeHistoryItem({ id: "task-2" }))
		await storeB.flushIndex()

		const entries = await readIndexEntries()
		expect(entries.get("task-1")).toMatchObject({ status: "completed" })
		expect(entries.has("task-2")).toBe(true)
	})

	it("#144: a reconciled copy kept after a failed write does not overwrite the creator's entry on close", async () => {
		await storeA.initialize()
		await storeB.initialize()

		await createTaskInA("task-1")
		await storeB.reconcile()

		vi.mocked(getStorageBasePath).mockRejectedValueOnce(new Error("simulated index write failure"))
		await expect(storeB.flushIndex()).rejects.toThrow("simulated index write failure")

		await storeA.updateIfPresent("task-1", () => ({ status: "completed" }))
		await storeA.flushIndex()
		await storeB.dispose()

		const entries = await readIndexEntries()
		expect(entries.get("task-1")).toMatchObject({ status: "completed" })
	})

	it("adds a reconciled task that is missing from the disk index", async () => {
		await seedTasks(makeHistoryItem({ id: "task-1" }))
		await fs.writeFile(
			path.join(tmpDir, "tasks", "_index.json"),
			JSON.stringify({ version: 1, updatedAt: Date.now(), entries: [] }),
		)
		await storeB.initialize()
		await storeB.flushIndex()

		const entries = await readIndexEntries()
		expect(entries.has("task-1")).toBe(true)
	})

	it("does not make task saves wait for an in-flight index write", async () => {
		await storeA.initialize()
		await storeA.upsert(makeHistoryItem({ id: "task-1" }))

		const releaseExternalLock = await lockfile.lock(path.join(tmpDir, "tasks", "_index.merge"), {
			realpath: false,
		})
		try {
			let flushFinished = false
			const blockedFlush = storeA.flushIndex().finally(() => {
				flushFinished = true
			})
			await new Promise((resolve) => setTimeout(resolve, 25))

			const save = storeA.upsert(makeHistoryItem({ id: "task-2" }))
			const winner = await Promise.race([
				save.then(() => "save" as const),
				blockedFlush.then(
					() => "flush" as const,
					() => "flush-failed" as const,
				),
			])
			expect(winner).toBe("save")
			expect(flushFinished).toBe(false)

			await releaseExternalLock()
			await blockedFlush
		} finally {
			await releaseExternalLock().catch(() => {})
		}

		await storeA.flushIndex()
		const entries = await readIndexEntries()
		expect([...entries.keys()].sort()).toEqual(["task-1", "task-2"])
	})

	it("reuses the cached index when unchanged on disk and invalidates it after another window writes", async () => {
		await seedTasks(makeHistoryItem({ id: "task-1" }))
		await storeA.initialize()
		await storeB.initialize()

		// First flush on an unchanged index reuses the entries loaded at initialize() without re-reading.
		indexReadHook.count = 0
		await storeA.upsert(makeHistoryItem({ id: "task-a1" }))
		await storeA.flushIndex()
		expect(indexReadHook.count).toBe(0)

		// Second flush from the same window reuses lastWrittenIndex without re-reading.
		await storeA.upsert(makeHistoryItem({ id: "task-a2" }))
		await storeA.flushIndex()
		expect(indexReadHook.count).toBe(0)

		// Window B writes a new task, changing the on-disk index.
		await storeB.upsert(makeHistoryItem({ id: "task-b1" }))
		await storeB.flushIndex()

		// Window A must detect the changed index, re-read it, and keep task-b1.
		indexReadHook.count = 0
		await storeA.upsert(makeHistoryItem({ id: "task-a3" }))
		await storeA.flushIndex()
		expect(indexReadHook.count).toBe(1)

		const entries = await readIndexEntries()
		expect([...entries.keys()].sort()).toEqual(["task-1", "task-a1", "task-a2", "task-a3", "task-b1"])
	})

	it("does not replace a valid index with the full cache when the index read fails", async () => {
		await seedTasks(makeHistoryItem({ id: "task-1" }))
		await storeB.initialize()
		await storeA.initialize()
		await createTaskInA("task-other")

		await storeB.upsert(makeHistoryItem({ id: "task-2" }))
		indexReadHook.error = Object.assign(new Error("simulated read failure"), { code: "EBUSY" })
		await expect(storeB.flushIndex()).rejects.toThrow("simulated read failure")
		indexReadHook.error = null

		let entries = await readIndexEntries()
		expect(entries.has("task-other")).toBe(true)
		expect(entries.has("task-2")).toBe(false)

		await storeB.flushIndex()
		entries = await readIndexEntries()
		expect([...entries.keys()].sort()).toEqual(["task-1", "task-2", "task-other"])
	})

	it("restores dirty and deleted IDs after a failed index write so the next flush persists them", async () => {
		await seedTasks(makeHistoryItem({ id: "task-keep" }), makeHistoryItem({ id: "task-delete" }))
		await storeA.initialize()

		await storeA.delete("task-delete")
		await storeA.upsert(makeHistoryItem({ id: "task-dirty" }))

		vi.mocked(getStorageBasePath).mockRejectedValueOnce(new Error("simulated index write failure"))
		await expect(storeA.flushIndex()).rejects.toThrow("simulated index write failure")

		await storeA.flushIndex()

		const entries = await readIndexEntries()
		expect(entries.has("task-keep")).toBe(true)
		expect(entries.has("task-dirty")).toBe(true)
		expect(entries.has("task-delete")).toBe(false)
	})

	describe("contention tolerance, retry and dispose", () => {
		type StoreInternals = {
			indexWriteChain: Promise<void>
			indexWriteTimer: unknown
			scheduledWriteQueued: boolean
		}
		const internals = (store: TaskHistoryStore) => store as unknown as StoreInternals

		// proper-lockfile alternates real libuv fs callbacks with retry setTimeout calls;
		// wait for each fs callback to arm its fake timer before advancing simulated time.
		async function driveFakeTimersWithRealIo(targetMs: number, isDone: () => boolean): Promise<number> {
			let advancedMs = 0
			while (advancedMs < targetMs && !isDone()) {
				const waitDeadline = Date.now() + 5000
				while (!isDone() && vi.getTimerCount() === 0 && Date.now() < waitDeadline) {
					await new Promise<void>((resolve) => setImmediate(resolve))
				}
				if (isDone() || vi.getTimerCount() === 0) {
					break
				}
				const step = Math.min(100, targetMs - advancedMs)
				await vi.advanceTimersByTimeAsync(step)
				advancedMs += step
			}
			return advancedMs
		}

		afterEach(() => {
			vi.useRealTimers()
		})

		it("D4: the merge-lock retry budget waits 16-20 s with per-attempt delays capped at 1 s", () => {
			const options = (
				TaskHistoryStore as unknown as {
					INDEX_MERGE_LOCK_RETRIES: {
						retries: number
						factor: number
						minTimeout: number
						maxTimeout: number
					}
				}
			).INDEX_MERGE_LOCK_RETRIES
			let totalWaitMs = 0
			for (let attempt = 0; attempt < options.retries; attempt++) {
				totalWaitMs += Math.min(options.minTimeout * options.factor ** attempt, options.maxTimeout)
			}
			expect(options.maxTimeout).toBeLessThanOrEqual(1000)
			expect(totalWaitMs).toBeGreaterThanOrEqual(16000)
			expect(totalWaitMs).toBeLessThanOrEqual(20000)
		})

		it("R10(a): waits through 15 s of merge-lock contention and persists once released", async () => {
			await storeA.initialize()
			await storeA.upsert(makeHistoryItem({ id: "task-1" }))

			const mergeLockTarget = path.join(tmpDir, "tasks", "_index.merge")
			const releaseExternalLock = await lockfile.lock(mergeLockTarget, {
				stale: 31000,
				update: 10000,
				realpath: false,
			})
			try {
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
				let settled = false
				const flushPromise = storeA.flushIndex().finally(() => {
					settled = true
				})

				const waitedMs = await driveFakeTimersWithRealIo(15000, () => settled)
				expect(waitedMs).toBe(15000)
				expect(settled).toBe(false)

				await releaseExternalLock()
				await driveFakeTimersWithRealIo(1000, () => settled)
				await flushPromise
				expect(settled).toBe(true)
			} finally {
				vi.useRealTimers()
				await releaseExternalLock().catch(() => {})
			}

			expect((await readIndexEntries()).has("task-1")).toBe(true)
		})

		it("D4: rejects with ELOCKED when merge-lock contention exceeds the 16-20 s wait budget", async () => {
			await storeA.initialize()
			await storeA.upsert(makeHistoryItem({ id: "task-1" }))

			const mergeLockTarget = path.join(tmpDir, "tasks", "_index.merge")
			const releaseExternalLock = await lockfile.lock(mergeLockTarget, {
				stale: 31000,
				update: 10000,
				realpath: false,
			})
			try {
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
				let settled = false
				let caughtError: NodeJS.ErrnoException | undefined
				const flushPromise = storeA
					.flushIndex()
					.catch((err) => {
						caughtError = err as NodeJS.ErrnoException
					})
					.finally(() => {
						settled = true
					})

				const waitedMs = await driveFakeTimersWithRealIo(21000, () => settled)
				await flushPromise
				expect(caughtError?.code).toBe("ELOCKED")
				expect(waitedMs).toBeGreaterThanOrEqual(16000)
				expect(waitedMs).toBeLessThanOrEqual(20000)
			} finally {
				vi.useRealTimers()
				await releaseExternalLock().catch(() => {})
			}
		})

		it("R10(b): a failed scheduled write retries by itself after 1 s", async () => {
			await storeA.initialize()
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
			const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await storeA.upsert(makeHistoryItem({ id: "task-1" }))

				indexReadHook.error = Object.assign(new Error("simulated contention"), { code: "EBUSY" })
				await vi.advanceTimersByTimeAsync(2000)
				await internals(storeA).indexWriteChain
				expect(internals(storeA).indexWriteTimer).not.toBeNull()

				await vi.advanceTimersByTimeAsync(999)
				await expect(fs.access(path.join(tmpDir, "tasks", "_index.json"))).rejects.toThrow()
				indexReadHook.error = null
				await vi.advanceTimersByTimeAsync(1)
				vi.useRealTimers()
				await internals(storeA).indexWriteChain
			} finally {
				consoleError.mockRestore()
			}

			expect((await readIndexEntries()).has("task-1")).toBe(true)
		})

		it("R10(c): backs off 1, 2, 4, 8, 15 s, caps at 15 s, and resets after success", async () => {
			await storeA.initialize()
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
			const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await storeA.upsert(makeHistoryItem({ id: "task-1" }))
				indexReadHook.error = Object.assign(new Error("persistent read error"), { code: "EBUSY" })

				await vi.advanceTimersByTimeAsync(2000)
				await internals(storeA).indexWriteChain
				expect(indexReadHook.count).toBe(1)

				for (const expectedDelayMs of [1000, 2000, 4000, 8000, 15000, 15000]) {
					const countBefore = indexReadHook.count
					await vi.advanceTimersByTimeAsync(expectedDelayMs - 1)
					await internals(storeA).indexWriteChain
					expect(indexReadHook.count).toBe(countBefore)

					await vi.advanceTimersByTimeAsync(1)
					await internals(storeA).indexWriteChain
					expect(indexReadHook.count).toBe(countBefore + 1)
				}

				indexReadHook.error = null
				await vi.advanceTimersByTimeAsync(15000)
				await internals(storeA).indexWriteChain
				expect((await readIndexEntries()).has("task-1")).toBe(true)

				await storeA.upsert(makeHistoryItem({ id: "task-2" }))
				// Force a disk read on the next write without triggering storeA's fs.watch reconcile.
				;(storeA as unknown as { lastWrittenIndex: unknown }).lastWrittenIndex = null

				indexReadHook.count = 0
				indexReadHook.error = Object.assign(new Error("second failure"), { code: "EBUSY" })
				await vi.advanceTimersByTimeAsync(2000)
				await internals(storeA).indexWriteChain
				expect(indexReadHook.count).toBe(1)

				await vi.advanceTimersByTimeAsync(999)
				await internals(storeA).indexWriteChain
				expect(indexReadHook.count).toBe(1)

				await vi.advanceTimersByTimeAsync(1)
				await internals(storeA).indexWriteChain
				expect(indexReadHook.count).toBe(2)
			} finally {
				consoleError.mockRestore()
			}
		})

		it("D5: queues at most one waiting scheduled write behind an in-flight write", async () => {
			await storeA.initialize()
			const mergeLockTarget = path.join(tmpDir, "tasks", "_index.merge")
			const releaseExternalLock = await lockfile.lock(mergeLockTarget, {
				stale: 31000,
				update: 10000,
				realpath: false,
			})
			try {
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
				await storeA.upsert(makeHistoryItem({ id: "task-1" }))
				await vi.advanceTimersByTimeAsync(2000)
				await new Promise<void>((resolve) => setImmediate(resolve))
				expect(internals(storeA).scheduledWriteQueued).toBe(false)

				await storeA.upsert(makeHistoryItem({ id: "task-2" }))
				await vi.advanceTimersByTimeAsync(2000)
				expect(internals(storeA).scheduledWriteQueued).toBe(true)

				const chainBeforeThird = internals(storeA).indexWriteChain
				await storeA.upsert(makeHistoryItem({ id: "task-3" }))
				await vi.advanceTimersByTimeAsync(2000)
				expect(internals(storeA).indexWriteChain).toBe(chainBeforeThird)

				await releaseExternalLock()
				let done = false
				const chainDone = internals(storeA).indexWriteChain.finally(() => {
					done = true
				})
				await driveFakeTimersWithRealIo(1000, () => done)
				vi.useRealTimers()
				await chainDone
			} finally {
				vi.useRealTimers()
				await releaseExternalLock().catch(() => {})
			}

			const entries = await readIndexEntries()
			expect([...entries.keys()].sort()).toEqual(["task-1", "task-2", "task-3"])
		})

		it("D5: suppresses retry timer when a debounce timer is pending or a later scheduled write is queued", async () => {
			await storeA.initialize()
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
			const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				// Case 1: debounce timer pending when in-flight scheduled write fails.
				await storeA.upsert(makeHistoryItem({ id: "task-1" }))
				let rejectFirstRead!: (err: Error) => void
				const firstReadBlocked = new Promise<never>((_resolve, reject) => {
					rejectFirstRead = reject
				})
				const readFileSpy = vi.spyOn(fs, "readFile").mockImplementationOnce(() => firstReadBlocked)

				await vi.advanceTimersByTimeAsync(2000)
				await new Promise<void>((resolve) => setImmediate(resolve))

				await storeA.upsert(makeHistoryItem({ id: "task-2" }))
				const debounceTimer = internals(storeA).indexWriteTimer
				expect(debounceTimer).not.toBeNull()

				rejectFirstRead(Object.assign(new Error("in-flight failure"), { code: "EBUSY" }))
				await internals(storeA).indexWriteChain
				expect(internals(storeA).indexWriteTimer).toBe(debounceTimer)
				readFileSpy.mockRestore()

				// Case 2: a later scheduled write is already queued when the in-flight write fails.
				let rejectSecondRead!: (err: Error) => void
				const secondReadBlocked = new Promise<never>((_resolve, reject) => {
					rejectSecondRead = reject
				})
				const secondReadSpy = vi.spyOn(fs, "readFile").mockImplementationOnce(() => secondReadBlocked)

				await vi.advanceTimersByTimeAsync(2000)
				await new Promise<void>((resolve) => setImmediate(resolve))

				await storeA.upsert(makeHistoryItem({ id: "task-3" }))
				await vi.advanceTimersByTimeAsync(2000)
				expect(internals(storeA).scheduledWriteQueued).toBe(true)
				expect(internals(storeA).indexWriteTimer).toBeNull()

				rejectSecondRead(Object.assign(new Error("in-flight failure 2"), { code: "EBUSY" }))
				vi.useRealTimers()
				await internals(storeA).indexWriteChain
				expect(internals(storeA).indexWriteTimer).toBeNull()
				secondReadSpy.mockRestore()
			} finally {
				consoleError.mockRestore()
			}

			const entries = await readIndexEntries()
			expect([...entries.keys()].sort()).toEqual(["task-1", "task-2", "task-3"])
		})

		it("D5: a new mutation replaces a pending retry timer with the 2 s debounce", async () => {
			await storeA.initialize()
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
			const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await storeA.upsert(makeHistoryItem({ id: "task-1" }))
				indexReadHook.error = Object.assign(new Error("simulated contention"), { code: "EBUSY" })

				// Drive three failures so a 4 s retry timer is pending before the next mutation.
				await vi.advanceTimersByTimeAsync(2000)
				await internals(storeA).indexWriteChain
				await vi.advanceTimersByTimeAsync(1000)
				await internals(storeA).indexWriteChain
				await vi.advanceTimersByTimeAsync(2000)
				await internals(storeA).indexWriteChain

				indexReadHook.error = null
				await storeA.upsert(makeHistoryItem({ id: "task-2" }))

				await vi.advanceTimersByTimeAsync(1999)
				await expect(fs.access(path.join(tmpDir, "tasks", "_index.json"))).rejects.toThrow()

				await vi.advanceTimersByTimeAsync(1)
				vi.useRealTimers()
				await internals(storeA).indexWriteChain
			} finally {
				consoleError.mockRestore()
			}

			const entries = await readIndexEntries()
			expect([...entries.keys()].sort()).toEqual(["task-1", "task-2"])
		})

		it("flushIndex() leaves a pending retry timer in place", async () => {
			await storeA.initialize()
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
			const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await storeA.upsert(makeHistoryItem({ id: "task-1" }))
				indexReadHook.error = Object.assign(new Error("simulated contention"), { code: "EBUSY" })
				await vi.advanceTimersByTimeAsync(2000)
				await internals(storeA).indexWriteChain

				indexReadHook.error = Object.assign(new Error("flush failure"), { code: "EBUSY" })
				await expect(storeA.flushIndex()).rejects.toThrow("flush failure")
				expect(internals(storeA).indexWriteTimer).not.toBeNull()

				indexReadHook.error = null
				await vi.advanceTimersByTimeAsync(1000)
				vi.useRealTimers()
				await internals(storeA).indexWriteChain
			} finally {
				consoleError.mockRestore()
			}
			expect((await readIndexEntries()).has("task-1")).toBe(true)
		})

		it("R10(c): dispose stops retries and later mutations arm nothing", async () => {
			await storeA.initialize()
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
			const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await storeA.upsert(makeHistoryItem({ id: "task-1" }))
				indexReadHook.error = Object.assign(new Error("simulated contention"), { code: "EBUSY" })
				await vi.advanceTimersByTimeAsync(2000)
				await internals(storeA).indexWriteChain
				expect(internals(storeA).indexWriteTimer).not.toBeNull()

				await storeA.dispose()
				expect(internals(storeA).indexWriteTimer).toBeNull()

				const readsAfterDispose = indexReadHook.count
				await vi.advanceTimersByTimeAsync(30000)
				await internals(storeA).indexWriteChain
				expect(indexReadHook.count).toBe(readsAfterDispose)

				await storeA.upsert(makeHistoryItem({ id: "task-after-dispose" }))
				expect(internals(storeA).indexWriteTimer).toBeNull()
			} finally {
				consoleError.mockRestore()
			}
		})

		it("R11(a): dispose awaits final flush through 15 s of contention and preserves both windows' changes", async () => {
			await storeA.initialize()
			await storeB.initialize()
			await storeA.upsert(makeHistoryItem({ id: "task-a" }))
			await storeB.upsert(makeHistoryItem({ id: "task-b" }))
			await storeB.flushIndex()

			const mergeLockTarget = path.join(tmpDir, "tasks", "_index.merge")
			const releaseExternalLock = await lockfile.lock(mergeLockTarget, {
				stale: 31000,
				update: 10000,
				realpath: false,
			})
			try {
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
				let disposed = false
				const disposePromise = storeA.dispose().then(() => {
					disposed = true
				})

				const waitedMs = await driveFakeTimersWithRealIo(15000, () => disposed)
				expect(waitedMs).toBe(15000)
				expect(disposed).toBe(false)

				await releaseExternalLock()
				await driveFakeTimersWithRealIo(1000, () => disposed)
				await disposePromise
				expect(disposed).toBe(true)
			} finally {
				vi.useRealTimers()
				await releaseExternalLock().catch(() => {})
			}

			const entries = await readIndexEntries()
			expect([...entries.keys()].sort()).toEqual(["task-a", "task-b"])
		})

		it("R11(b): dispose awaits the final flush, never rejects, and returns the first call's promise", async () => {
			await storeA.initialize()
			await storeA.upsert(makeHistoryItem({ id: "task-1" }))
			const first = storeA.dispose()
			expect(storeA.dispose()).toBe(first)
			await first
			expect((await readIndexEntries()).has("task-1")).toBe(true)

			await storeB.initialize()
			await storeB.upsert(makeHistoryItem({ id: "task-2" }))
			const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				vi.mocked(getStorageBasePath).mockRejectedValueOnce(new Error("disk full"))
				await expect(storeB.dispose()).resolves.toBeUndefined()
				expect(consoleError).toHaveBeenCalled()
			} finally {
				consoleError.mockRestore()
			}
			// Shared index remains valid JSON after the failed final flush.
			expect((await readIndexEntries()).has("task-1")).toBe(true)
		})

		it("R11: disposeAll() reaches a store whose final flush is already in flight", async () => {
			await storeA.initialize()
			await storeA.upsert(makeHistoryItem({ id: "task-1" }))
			const releaseExternalLock = await lockfile.lock(path.join(tmpDir, "tasks", "_index.merge"), {
				realpath: false,
			})
			try {
				const providerDispose = storeA.dispose()
				let allDone = false
				const all = TaskHistoryStore.disposeAll().then(() => {
					allDone = true
				})
				await new Promise((resolve) => setTimeout(resolve, 50))
				expect(allDone).toBe(false)
				await releaseExternalLock()
				await Promise.all([providerDispose, all])
			} finally {
				await releaseExternalLock().catch(() => {})
			}
			expect((await readIndexEntries()).has("task-1")).toBe(true)
		})
	})
})
