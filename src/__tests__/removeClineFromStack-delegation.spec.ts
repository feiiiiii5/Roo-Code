import type { HistoryItem } from "@roo-code/types"
import { ClineProvider } from "../core/webview/ClineProvider"

function makeProvider(stored: Record<string, Partial<HistoryItem>>, parentTaskId?: string) {
	const cleanup = vi.fn()
	const task = { taskId: "child", parentTaskId, emit: vi.fn(), abortTask: vi.fn() }
	const updateIfPresent = vi.fn(
		async (id: string, update: (entry: HistoryItem) => Partial<HistoryItem> | undefined) => {
			const existing = stored[id] as HistoryItem | undefined
			if (!existing) return undefined
			const changes = update(existing)
			if (!changes) return undefined
			stored[id] = { ...existing, ...changes }
			return stored[id] as HistoryItem
		},
	)
	const provider = Object.assign(Object.create(ClineProvider.prototype), {
		clineStack: [task],
		taskEventListeners: new Map([[task, [cleanup]]]),
		taskHistoryStore: { get: (id: string) => stored[id], updateIfPresent },
		notifyHistoryEntryWritten: vi.fn(),
		log: vi.fn(),
	})
	return { provider, task, cleanup, updateIfPresent }
}

describe("ClineProvider.removeClineFromStack", () => {
	it.each([undefined, "parent-1"])("SH-07: a default pop never writes metadata (parent %s)", async (parentTaskId) => {
		const stored = { "parent-1": { id: "parent-1", status: "delegated", awaitingChildId: "child" } } as any
		const { provider, task, cleanup, updateIfPresent } = makeProvider(stored, parentTaskId)
		await provider.removeClineFromStack()
		expect(provider.clineStack).toEqual([])
		expect(task.abortTask).toHaveBeenCalledWith(true)
		expect(cleanup).toHaveBeenCalledOnce()
		expect(updateIfPresent).not.toHaveBeenCalled()
	})

	it("SH-07: with the option it releases a parent awaiting the popped id, after the abort", async () => {
		const stored = {
			"parent-1": { id: "parent-1", status: "delegated", awaitingChildId: "child" },
			child: { id: "child", status: "active" },
		} as any
		const { provider, task, updateIfPresent } = makeProvider(stored, "parent-1")
		await provider.removeClineFromStack({ releaseAwaitingParent: true })
		expect(stored["parent-1"]).toMatchObject({ status: "active", awaitingChildId: undefined })
		expect(task.abortTask.mock.invocationCallOrder[0]).toBeLessThan(updateIfPresent.mock.invocationCallOrder[0])
	})

	it.each([
		["awaits another child", { status: "delegated", awaitingChildId: "other" }, "active"],
		["is not delegated", { status: "active", awaitingChildId: "child" }, "active"],
		["is missing", undefined, "active"],
		[
			"is awaited but the popped task is delegated (rule B)",
			{ status: "delegated", awaitingChildId: "child" },
			"delegated",
		],
	] as const)("SH-07/12: no write when the parent %s", async (_name, parent, childStatus) => {
		const stored: any = { child: { id: "child", status: childStatus } }
		if (parent) stored["parent-1"] = { id: "parent-1", ...parent }
		const original = structuredClone(stored)
		const { provider } = makeProvider(stored, "parent-1")
		await provider.removeClineFromStack({ releaseAwaitingParent: true })
		expect(stored).toEqual(original)
		expect(provider.notifyHistoryEntryWritten).not.toHaveBeenCalled()
	})

	it("SH-12: release errors are logged, never thrown", async () => {
		const stored = { child: { id: "child", status: "active" } } as any
		const { provider, updateIfPresent } = makeProvider(stored, "parent-1")
		updateIfPresent.mockRejectedValueOnce(new Error("storage unavailable"))
		await expect(provider.removeClineFromStack({ releaseAwaitingParent: true })).resolves.toBeUndefined()
		expect(provider.log).toHaveBeenCalledWith(expect.stringContaining("failed to release parent parent-1"))
	})

	it("still cleans up when abort fails", async () => {
		const task = { taskId: "child", emit: vi.fn(), abortTask: vi.fn().mockRejectedValue(new Error("abort")) }
		const provider = { clineStack: [task], taskEventListeners: new Map(), log: vi.fn() }
		await ClineProvider.prototype.removeClineFromStack.call(provider as any)
		expect(provider.clineStack).toEqual([])
		expect(provider.log).toHaveBeenCalledOnce()
	})

	it("handles an empty stack", async () => {
		await ClineProvider.prototype.removeClineFromStack.call({ clineStack: [] } as any)
	})
})
