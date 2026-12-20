import { TaskCommandErrorCode } from "@roo-code/types"

import type { ClineProvider } from "../../../core/webview/ClineProvider"
import { TaskRouter } from "../TaskRouter"

type FakeTask = { taskId: string; abort: boolean; abandoned: boolean }

function fakeProvider(task?: FakeTask, options: { disposed?: boolean; history?: Record<string, unknown>[] } = {}) {
	const history = options.history ?? []
	return {
		isDisposed: options.disposed ?? false,
		getCurrentTask: () => task,
		getTaskHistoryItem: (id: string) => history.find((item) => item.id === id),
		taskHistoryStore: { getAll: () => history },
		createTaskWithHistoryItem: vi.fn().mockResolvedValue(undefined),
	} as unknown as ClineProvider & { createTaskWithHistoryItem: ReturnType<typeof vi.fn> }
}

const task = (taskId: string, extra: Partial<FakeTask> = {}): FakeTask => ({
	taskId,
	abort: false,
	abandoned: false,
	...extra,
})

describe("TaskRouter.resolve", () => {
	it("finds the task in whichever provider holds it", () => {
		const tab = fakeProvider(task("b"))
		const router = new TaskRouter({ getProviders: () => [fakeProvider(task("a")), tab], openTab: vi.fn() })

		const route = router.resolve("b")

		expect(route.ok && route.target.provider).toBe(tab)
	})

	it("returns TaskNotFound when no provider holds the id", () => {
		const router = new TaskRouter({ getProviders: () => [fakeProvider(task("a"))], openTab: vi.fn() })

		expect(router.resolve("z")).toMatchObject({
			ok: false,
			outcome: { error: { code: TaskCommandErrorCode.TaskNotFound } },
		})
	})

	it("ignores disposed providers", () => {
		const router = new TaskRouter({
			getProviders: () => [fakeProvider(task("a"), { disposed: true })],
			openTab: vi.fn(),
		})

		expect(router.resolve("a")).toMatchObject({
			ok: false,
			outcome: { error: { code: TaskCommandErrorCode.TaskNotFound } },
		})
	})

	it("rejects one history item open in two providers as TaskUnavailable, without tie-breaking", () => {
		const router = new TaskRouter({
			getProviders: () => [fakeProvider(task("dup")), fakeProvider(task("dup"))],
			openTab: vi.fn(),
		})

		expect(router.resolve("dup")).toMatchObject({
			ok: false,
			outcome: { error: { code: TaskCommandErrorCode.TaskUnavailable } },
		})
	})

	it.each([{ abort: true }, { abandoned: true }])("rejects a stopping task %o as TaskUnavailable", (state) => {
		const router = new TaskRouter({ getProviders: () => [fakeProvider(task("a", state))], openTab: vi.fn() })

		expect(router.resolve("a")).toMatchObject({
			ok: false,
			outcome: { error: { code: TaskCommandErrorCode.TaskUnavailable } },
		})
	})
})

describe("TaskRouter.checkResumable", () => {
	it("refuses a delegated parent", () => {
		const provider = fakeProvider(undefined, { history: [{ id: "p", status: "delegated" }] })
		const router = new TaskRouter({ getProviders: () => [provider], openTab: vi.fn() })

		expect(router.checkResumable("p")).toMatchObject({ error: { code: TaskCommandErrorCode.ActionNotApplicable } })
	})

	it("refuses a task whose session root is marked completed", () => {
		const provider = fakeProvider(undefined, {
			history: [
				{ id: "root", sessionCompletedAt: 1 },
				{ id: "child", parentTaskId: "root" },
			],
		})
		const router = new TaskRouter({ getProviders: () => [provider], openTab: vi.fn() })

		expect(router.checkResumable("child")).toMatchObject({
			error: { code: TaskCommandErrorCode.ActionNotApplicable },
		})
	})

	it("checks the session in the provider whose store holds the item", () => {
		const empty = fakeProvider()
		const holder = fakeProvider(undefined, {
			history: [
				{ id: "root", sessionCompletedAt: 1 },
				{ id: "child", parentTaskId: "root" },
			],
		})
		const router = new TaskRouter({ getProviders: () => [empty, holder], openTab: vi.fn() })

		expect(router.checkResumable("child", empty)).toMatchObject({
			error: { code: TaskCommandErrorCode.ActionNotApplicable },
		})
	})

	it("allows an ordinary active task", () => {
		const provider = fakeProvider(undefined, { history: [{ id: "a", status: "active" }] })
		const router = new TaskRouter({ getProviders: () => [provider], openTab: vi.fn() })

		expect(router.checkResumable("a")).toBeUndefined()
	})
})

describe("TaskRouter.reopen", () => {
	it("opens the saved task in a new tab and touches no existing provider", async () => {
		const sidebar = fakeProvider(task("running"), { history: [{ id: "saved", status: "active" }] })
		const newTab = fakeProvider()
		const openTab = vi.fn().mockResolvedValue(newTab)
		const router = new TaskRouter({ getProviders: () => [sidebar], openTab })

		expect(await router.reopen("saved")).toEqual({ taskId: "saved", ok: true, result: { reopened: true } })
		expect(openTab).toHaveBeenCalledOnce()
		expect(newTab.createTaskWithHistoryItem).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ id: "saved" }),
		)
		expect(sidebar.createTaskWithHistoryItem).not.toHaveBeenCalled()
	})

	it("does not open a second tab for a retry while the first reopen is in progress", async () => {
		const sidebar = fakeProvider(undefined, { history: [{ id: "saved" }] })
		let finish!: (provider: ClineProvider) => void
		const openTab = vi.fn(() => new Promise<ClineProvider>((resolve) => (finish = resolve)))
		const router = new TaskRouter({ getProviders: () => [sidebar], openTab })

		const first = router.reopen("saved")
		expect(router.isReopening("saved")).toBe(true)
		expect(await router.reopen("saved")).toMatchObject({ ok: true, result: { reopened: true } })

		finish(fakeProvider())
		await first
		expect(openTab).toHaveBeenCalledOnce()
		expect(router.isReopening("saved")).toBe(false)
	})

	it("returns TaskNotFound for an id not in history", async () => {
		const openTab = vi.fn()
		const router = new TaskRouter({ getProviders: () => [fakeProvider()], openTab })

		expect(await router.reopen("nope")).toMatchObject({
			ok: false,
			error: { code: TaskCommandErrorCode.TaskNotFound },
		})
		expect(openTab).not.toHaveBeenCalled()
	})

	it("returns TaskUnavailable with the error message when reopening fails", async () => {
		const sidebar = fakeProvider(undefined, { history: [{ id: "saved" }] })
		const router = new TaskRouter({
			getProviders: () => [sidebar],
			openTab: vi.fn().mockRejectedValue(new Error("boom")),
		})

		const outcome = await router.reopen("saved")

		expect(outcome).toMatchObject({ ok: false, error: { code: TaskCommandErrorCode.TaskUnavailable } })
		expect(outcome.ok === false && outcome.error.message).toContain("boom")
		expect(router.isReopening("saved")).toBe(false)
	})

	it("refuses to reopen a delegated parent", async () => {
		const openTab = vi.fn()
		const sidebar = fakeProvider(undefined, { history: [{ id: "p", status: "delegated" }] })
		const router = new TaskRouter({ getProviders: () => [sidebar], openTab })

		expect(await router.reopen("p")).toMatchObject({ error: { code: TaskCommandErrorCode.ActionNotApplicable } })
		expect(openTab).not.toHaveBeenCalled()
	})
})
