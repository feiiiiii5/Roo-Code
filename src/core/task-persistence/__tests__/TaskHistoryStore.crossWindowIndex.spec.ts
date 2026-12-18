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
		seeder.dispose()
	}

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-xwin-"))
		storeA = new TaskHistoryStore(tmpDir)
		storeB = new TaskHistoryStore(tmpDir)
	})

	afterEach(async () => {
		indexReadHook.error = null
		indexReadHook.count = 0
		storeA.dispose()
		storeB.dispose()
		await new Promise((resolve) => setTimeout(resolve, 50))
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
		storeB.dispose()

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
		storeB.dispose()
		await (storeB as unknown as { indexWriteChain: Promise<void> }).indexWriteChain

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
})
