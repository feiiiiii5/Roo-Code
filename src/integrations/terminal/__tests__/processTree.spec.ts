// npx vitest run integrations/terminal/__tests__/processTree.spec.ts

vitest.mock("execa", () => ({ execa: vitest.fn() }))
vitest.mock("ps-tree", () => ({ default: vitest.fn() }))

import { execa } from "execa"
import psTree from "ps-tree"

import { getDescendants, killProcessTree, parseCimProcessJson, walkDescendants } from "../processTree"

const execaMock = vitest.mocked(execa) as unknown as ReturnType<typeof vitest.fn>
const psTreeMock = vitest.mocked(psTree) as unknown as ReturnType<typeof vitest.fn>

type PsTreeCallback = (error: Error | null, children: { PID: string; PPID: string; COMMAND: string }[]) => void

const originalPlatform = process.platform

function setPlatform(platform: NodeJS.Platform) {
	Object.defineProperty(process, "platform", { value: platform, configurable: true })
}

function cimRow(pid: number, parentPid: number, name: string, createdAtMs = 2_000) {
	return { ProcessId: pid, ParentProcessId: parentPid, Name: name, CreationDate: `/Date(${createdAtMs})/` }
}

interface WindowsScenario {
	snapshot?: object[]
	snapshotError?: Error
	taskkillExitCodes?: Record<number, number>
	taskkillTimedOut?: boolean
}

function mockWindows(scenario: WindowsScenario) {
	execaMock.mockImplementation(async (file: string, args: string[]) => {
		if (file === "powershell.exe") {
			if (scenario.snapshotError) {
				throw scenario.snapshotError
			}
			return { stdout: JSON.stringify(scenario.snapshot ?? []) }
		}
		const pid = Number(args[args.length - 1])
		return { exitCode: scenario.taskkillExitCodes?.[pid] ?? 0, timedOut: scenario.taskkillTimedOut ?? false }
	})
}

function taskkillPids(): number[] {
	return execaMock.mock.calls
		.filter((call: unknown[]) => call[0] === "taskkill")
		.map((call: unknown[]) => Number((call[1] as string[])[3]))
}

function snapshotCount(): number {
	return execaMock.mock.calls.filter((call: unknown[]) => call[0] === "powershell.exe").length
}

describe("processTree", () => {
	afterEach(() => {
		setPlatform(originalPlatform)
		vitest.resetAllMocks()
		vitest.restoreAllMocks()
	})

	describe("parseCimProcessJson", () => {
		it("parses an array with CreationDate", () => {
			const json =
				'[{"ProcessId":10,"ParentProcessId":1,"Name":"cmd.exe","CreationDate":"\\/Date(1796790610229)\\/"}]'
			expect(parseCimProcessJson(json)).toEqual([
				{ pid: 10, parentPid: 1, name: "cmd.exe", createdAtMs: 1796790610229 },
			])
		})

		it("parses a single object", () => {
			expect(parseCimProcessJson('{"ProcessId":0,"ParentProcessId":0}')).toEqual([
				{ pid: 0, parentPid: 0, name: "", createdAtMs: undefined },
			])
		})

		it("returns an empty list for empty output", () => {
			expect(parseCimProcessJson("  ")).toEqual([])
		})
	})

	describe("walkDescendants", () => {
		const snapshot = parseCimProcessJson(
			JSON.stringify([
				cimRow(0, 0, "Idle"),
				cimRow(100, 1, "cmd.exe"),
				cimRow(101, 100, "conhost.exe"),
				cimRow(102, 100, "node.exe"),
				cimRow(103, 102, "worker.exe"),
				cimRow(200, 1, "other.exe"),
			]),
		)

		it("returns all descendants breadth-first", () => {
			expect(walkDescendants(snapshot, 100).map((info) => info.pid)).toEqual([101, 102, 103])
		})

		it("terminates on self-parented PID 0", () => {
			expect(walkDescendants(snapshot, 0)).toEqual([])
		})

		it("drops processes created before createdAfterMs", () => {
			const aged = parseCimProcessJson(
				JSON.stringify([cimRow(102, 100, "node.exe", 5_000), cimRow(104, 100, "old.exe", 1_000)]),
			)
			expect(walkDescendants(aged, 100, 3_000).map((info) => info.pid)).toEqual([102])
		})
	})

	describe("Windows path", () => {
		beforeEach(() => setPlatform("win32"))

		it("getDescendants uses the CIM query and never calls ps-tree", async () => {
			mockWindows({ snapshot: [cimRow(100, 1, "cmd.exe"), cimRow(101, 100, "node.exe")] })

			const descendants = await getDescendants(100)

			expect(descendants.map((info) => info.pid)).toEqual([101])
			expect(execaMock).toHaveBeenCalledWith(
				"powershell.exe",
				["-NoProfile", "-NonInteractive", "-Command", expect.stringContaining("Get-CimInstance Win32_Process")],
				expect.objectContaining({ timeout: 10_000 }),
			)
			expect(psTreeMock).not.toHaveBeenCalled()
		})

		it("getDescendants rejects when the lookup fails", async () => {
			mockWindows({ snapshotError: new Error("powershell missing") })
			await expect(getDescendants(100)).rejects.toThrow("powershell missing")
		})

		it("runs taskkill /T /F with a timeout and takes no snapshot on exit 0 without commandPid", async () => {
			mockWindows({})

			await killProcessTree(100)

			expect(execaMock).toHaveBeenCalledWith(
				"taskkill",
				["/T", "/F", "/PID", "100"],
				expect.objectContaining({ timeout: 10_000, reject: false }),
			)
			expect(snapshotCount()).toBe(0)
			expect(psTreeMock).not.toHaveBeenCalled()
		})

		it("takes no snapshot on exit 0 when commandPid equals the root", async () => {
			mockWindows({})
			await killProcessTree(100, { commandPid: 100 })
			expect(snapshotCount()).toBe(0)
		})

		it("sweeps orphans after exit 128 and ignores 128 on them", async () => {
			mockWindows({
				snapshot: [cimRow(101, 100, "conhost.exe"), cimRow(102, 100, "ping.exe"), cimRow(300, 1, "other.exe")],
				taskkillExitCodes: { 100: 128, 101: 128 },
			})
			const warn = vitest.spyOn(console, "warn").mockImplementation(() => {})

			await killProcessTree(100)

			expect(taskkillPids()).toEqual([100, 101, 102])
			expect(warn).not.toHaveBeenCalled()
		})

		it("sweeps on exit 0 when commandPid differs and matches both parent PIDs", async () => {
			mockWindows({
				snapshot: [cimRow(101, 100, "conhost.exe"), cimRow(201, 200, "worker.exe"), cimRow(301, 300, "x.exe")],
			})

			await killProcessTree(100, { commandPid: 200 })

			expect(snapshotCount()).toBe(1)
			expect(taskkillPids()).toEqual([100, 101, 201])
		})

		it("skips the root taskkill when rootExited and still sweeps without warning", async () => {
			mockWindows({ snapshot: [cimRow(102, 100, "ping.exe")] })
			const warn = vitest.spyOn(console, "warn").mockImplementation(() => {})

			await killProcessTree(100, { rootExited: true })

			expect(taskkillPids()).toEqual([102])
			expect(warn).not.toHaveBeenCalled()
		})

		it("applies createdAfterMs to the sweep", async () => {
			mockWindows({
				snapshot: [cimRow(101, 100, "new.exe", 5_000), cimRow(102, 100, "reused.exe", 1_000)],
				taskkillExitCodes: { 100: 128 },
			})

			await killProcessTree(100, { createdAfterMs: 3_000 })

			expect(taskkillPids()).toEqual([100, 101])
		})

		it("treats a taskkill timeout as nonzero and sweeps", async () => {
			mockWindows({ snapshot: [cimRow(102, 100, "ping.exe")], taskkillTimedOut: true })
			vitest.spyOn(console, "warn").mockImplementation(() => {})

			await killProcessTree(100)

			expect(snapshotCount()).toBe(1)
			expect(taskkillPids()).toEqual([100, 102])
		})

		it("warns when the root taskkill exits other than 0 or 128 and still sweeps", async () => {
			mockWindows({ snapshot: [cimRow(102, 100, "ping.exe")], taskkillExitCodes: { 100: 1 } })
			const warn = vitest.spyOn(console, "warn").mockImplementation(() => {})

			await killProcessTree(100)

			expect(warn).toHaveBeenCalledTimes(1)
			expect(warn).toHaveBeenCalledWith("[processTree] taskkill exited 1 for PID 100")
			expect(taskkillPids()).toEqual([100, 102])
		})

		it("warns when an orphan taskkill exits other than 0 or 128", async () => {
			mockWindows({
				snapshot: [cimRow(102, 100, "ping.exe")],
				taskkillExitCodes: { 100: 128, 102: 1 },
			})
			const warn = vitest.spyOn(console, "warn").mockImplementation(() => {})

			await killProcessTree(100)

			expect(warn).toHaveBeenCalledTimes(1)
			expect(warn).toHaveBeenCalledWith("[processTree] taskkill exited 1 for PID 102")
			expect(taskkillPids()).toEqual([100, 102])
		})

		it("resolves and logs when the sweep lookup fails", async () => {
			mockWindows({ snapshotError: new Error("access denied"), taskkillExitCodes: { 100: 128 } })
			const error = vitest.spyOn(console, "error").mockImplementation(() => {})

			await expect(killProcessTree(100)).resolves.toBeUndefined()
			expect(error).toHaveBeenCalledWith(expect.stringContaining("access denied"))
		})
	})

	describe("non-Windows path", () => {
		beforeEach(() => setPlatform("linux"))

		it("getDescendants rejects on ps-tree err", async () => {
			psTreeMock.mockImplementation((_pid: number, callback: PsTreeCallback) =>
				callback(new Error("ps failed"), []),
			)
			await expect(getDescendants(100)).rejects.toThrow("ps failed")
		})

		it("kills descendants before the root and ignores ESRCH", async () => {
			psTreeMock.mockImplementation((_pid: number, callback: PsTreeCallback) =>
				callback(null, [
					{ PID: "101", PPID: "100", COMMAND: "a" },
					{ PID: "102", PPID: "101", COMMAND: "b" },
				]),
			)
			const killed: number[] = []
			vitest.spyOn(process, "kill").mockImplementation(((pid: number) => {
				killed.push(pid)
				if (pid === 101) {
					throw Object.assign(new Error("gone"), { code: "ESRCH" })
				}
				return true
			}) as typeof process.kill)
			const warn = vitest.spyOn(console, "warn").mockImplementation(() => {})

			await killProcessTree(100)

			expect(killed).toEqual([101, 102, 100])
			expect(warn).not.toHaveBeenCalled()
			expect(execaMock).not.toHaveBeenCalled()
		})

		it("still kills the root after a lookup rejection", async () => {
			psTreeMock.mockImplementation((_pid: number, callback: PsTreeCallback) =>
				callback(new Error("ps failed"), []),
			)
			const kill = vitest.spyOn(process, "kill").mockImplementation((() => true) as typeof process.kill)
			const error = vitest.spyOn(console, "error").mockImplementation(() => {})

			await killProcessTree(100)

			expect(kill).toHaveBeenCalledWith(100, "SIGKILL")
			expect(error).toHaveBeenCalledWith(expect.stringContaining("ps failed"))
		})
	})
})
