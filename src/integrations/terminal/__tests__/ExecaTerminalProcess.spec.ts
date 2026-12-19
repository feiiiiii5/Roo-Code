// npx vitest run integrations/terminal/__tests__/ExecaTerminalProcess.spec.ts

const mockPid = 12345

vitest.mock("execa", () => {
	const mockKill = vitest.fn()
	const execa = vitest.fn((options: any) => {
		return (_template: TemplateStringsArray, ...args: any[]) => ({
			pid: mockPid,
			iterable: (_opts: any) =>
				(async function* () {
					yield "test output\n"
				})(),
			kill: mockKill,
			exitCode: null,
			signalCode: null,
		})
	})
	return { execa, ExecaError: class extends Error {} }
})

vitest.mock("../processTree", () => ({
	getDescendants: vitest.fn(async () => []),
	killProcessTree: vitest.fn(async () => {}),
}))

import { execa } from "execa"
import { getDescendants, killProcessTree } from "../processTree"
import { ExecaTerminalProcess, selectCommandPid } from "../ExecaTerminalProcess"
import { BaseTerminal } from "../BaseTerminal"
import type { RooTerminal } from "../types"

describe("ExecaTerminalProcess", () => {
	let mockTerminal: RooTerminal
	let terminalProcess: ExecaTerminalProcess
	let originalEnv: NodeJS.ProcessEnv

	beforeEach(() => {
		originalEnv = { ...process.env }
		BaseTerminal.setExecaShellPath(undefined)
		mockTerminal = {
			provider: "execa",
			id: 1,
			busy: false,
			running: false,
			getCurrentWorkingDirectory: vitest.fn().mockReturnValue("/test/cwd"),
			isClosed: vitest.fn().mockReturnValue(false),
			runCommand: vitest.fn(),
			setActiveStream: vitest.fn(),
			shellExecutionComplete: vitest.fn(),
			getProcessesWithOutput: vitest.fn().mockReturnValue([]),
			getUnretrievedOutput: vitest.fn().mockReturnValue(""),
			getLastCommand: vitest.fn().mockReturnValue(""),
			cleanCompletedProcessQueue: vitest.fn(),
		} as unknown as RooTerminal
		terminalProcess = new ExecaTerminalProcess(mockTerminal)
	})

	afterEach(() => {
		process.env = originalEnv
		vitest.clearAllMocks()
	})

	describe("UTF-8 encoding fix", () => {
		it("should set LANG and LC_ALL to en_US.UTF-8", async () => {
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			expect(execaMock).toHaveBeenCalledWith(
				expect.objectContaining({
					shell: true,
					cwd: "/test/cwd",
					all: true,
					env: expect.objectContaining({
						LANG: "en_US.UTF-8",
						LC_ALL: "en_US.UTF-8",
					}),
				}),
			)
		})

		it("should preserve existing environment variables", async () => {
			process.env.EXISTING_VAR = "existing"
			terminalProcess = new ExecaTerminalProcess(mockTerminal)
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			const calledOptions = execaMock.mock.calls[0][0] as any
			expect(calledOptions.env.EXISTING_VAR).toBe("existing")
		})

		it("should override existing LANG and LC_ALL values", async () => {
			process.env.LANG = "C"
			process.env.LC_ALL = "POSIX"
			terminalProcess = new ExecaTerminalProcess(mockTerminal)
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			const calledOptions = execaMock.mock.calls[0][0] as any
			expect(calledOptions.env.LANG).toBe("en_US.UTF-8")
			expect(calledOptions.env.LC_ALL).toBe("en_US.UTF-8")
		})

		it("should use execaShellPath when set", async () => {
			BaseTerminal.setExecaShellPath("/bin/bash")
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			expect(execaMock).toHaveBeenCalledWith(
				expect.objectContaining({
					shell: "/bin/bash",
				}),
			)
		})

		it("should fall back to shell=true when execaShellPath is undefined", async () => {
			BaseTerminal.setExecaShellPath(undefined)
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			expect(execaMock).toHaveBeenCalledWith(
				expect.objectContaining({
					shell: true,
				}),
			)
		})
	})

	describe("basic functionality", () => {
		it("should create instance with terminal reference", () => {
			expect(terminalProcess).toBeInstanceOf(ExecaTerminalProcess)
			expect(terminalProcess.terminal).toBe(mockTerminal)
		})

		it("should emit shell_execution_complete with exitCode 0", async () => {
			const spy = vitest.fn()
			terminalProcess.on("shell_execution_complete", spy)
			await terminalProcess.run("echo test")
			expect(spy).toHaveBeenCalledWith({ exitCode: 0 })
		})

		it("should emit completed event with full output", async () => {
			const spy = vitest.fn()
			terminalProcess.on("completed", spy)
			await terminalProcess.run("echo test")
			expect(spy).toHaveBeenCalledWith("test output\n")
		})

		it("should set and clear active stream", async () => {
			await terminalProcess.run("echo test")
			expect(mockTerminal.setActiveStream).toHaveBeenCalledWith(expect.any(Object), mockPid)
			expect(mockTerminal.setActiveStream).toHaveBeenLastCalledWith(undefined)
		})
	})

	describe("trimRetrievedOutput", () => {
		it("clears buffer when all output has been retrieved", () => {
			// Set up a scenario where all output has been retrieved
			terminalProcess["fullOutput"] = "test output data"
			terminalProcess["lastRetrievedIndex"] = 16 // Same as fullOutput.length

			// Access the protected method through type casting
			;(terminalProcess as any).trimRetrievedOutput()

			expect(terminalProcess["fullOutput"]).toBe("")
			expect(terminalProcess["lastRetrievedIndex"]).toBe(0)
		})

		it("does not clear buffer when there is unretrieved output", () => {
			// Set up a scenario where not all output has been retrieved
			terminalProcess["fullOutput"] = "test output data"
			terminalProcess["lastRetrievedIndex"] = 5 // Less than fullOutput.length
			;(terminalProcess as any).trimRetrievedOutput()

			// Buffer should NOT be cleared - there's still unretrieved content
			expect(terminalProcess["fullOutput"]).toBe("test output data")
			expect(terminalProcess["lastRetrievedIndex"]).toBe(5)
		})

		it("does nothing when buffer is already empty", () => {
			terminalProcess["fullOutput"] = ""
			terminalProcess["lastRetrievedIndex"] = 0
			;(terminalProcess as any).trimRetrievedOutput()

			expect(terminalProcess["fullOutput"]).toBe("")
			expect(terminalProcess["lastRetrievedIndex"]).toBe(0)
		})

		it("clears buffer when lastRetrievedIndex exceeds fullOutput length", () => {
			// Edge case: index is greater than current length (could happen if output was modified)
			terminalProcess["fullOutput"] = "short"
			terminalProcess["lastRetrievedIndex"] = 100
			;(terminalProcess as any).trimRetrievedOutput()

			expect(terminalProcess["fullOutput"]).toBe("")
			expect(terminalProcess["lastRetrievedIndex"]).toBe(0)
		})
	})

	describe("process tree", () => {
		const getDescendantsMock = vitest.mocked(getDescendants)
		const killProcessTreeMock = vitest.mocked(killProcessTree)

		afterEach(() => {
			getDescendantsMock.mockReset()
			getDescendantsMock.mockImplementation(async () => [])
		})

		function primeRunningProcess(subprocessOverrides: Record<string, unknown> = {}) {
			const subprocess = { kill: vitest.fn(), exitCode: null, signalCode: null, ...subprocessOverrides }
			terminalProcess["subprocess"] = subprocess as any
			terminalProcess["shellPid"] = 100
			terminalProcess["pid"] = 200
			terminalProcess["spawnedAtMs"] = 5_000
			return subprocess
		}

		async function flushPromises() {
			for (let iter = 0; iter < 10; iter++) {
				await Promise.resolve()
			}
		}

		it("selectCommandPid skips conhost.exe and keeps the shell PID when nothing matches", () => {
			const descendants = [
				{ pid: 101, parentPid: 100, name: "CONHOST.EXE" },
				{ pid: 102, parentPid: 100, name: "node.exe" },
			]
			expect(selectCommandPid(100, descendants)).toBe(102)
			expect(selectCommandPid(100, [{ pid: 101, parentPid: 100, name: "conhost.exe" }])).toBe(100)
			expect(selectCommandPid(100, [])).toBe(100)
		})

		it("updates the tracked PID from the launch lookup", async () => {
			// Persistent, not Once: launch-lookup timers left by earlier tests would consume a Once value.
			getDescendantsMock.mockResolvedValue([
				{ pid: 101, parentPid: mockPid, name: "conhost.exe" },
				{ pid: 102, parentPid: mockPid, name: "node.exe" },
			])

			await terminalProcess.run("echo test")
			await terminalProcess["pidUpdatePromise"]

			expect(getDescendantsMock).toHaveBeenCalledWith(mockPid)
			expect(terminalProcess["pid"]).toBe(102)
		})

		it("keeps the shell PID and logs when the launch lookup rejects", async () => {
			getDescendantsMock.mockImplementation(async () => {
				throw new Error("spawn wmic.exe ENOENT")
			})
			const error = vitest.spyOn(console, "error").mockImplementation(() => {})

			await terminalProcess.run("echo test")
			await expect(terminalProcess["pidUpdatePromise"]).resolves.toBeUndefined()

			expect(terminalProcess["pid"]).toBe(mockPid)
			expect(error).toHaveBeenCalledWith(expect.stringContaining("spawn wmic.exe ENOENT"))
			error.mockRestore()
		})

		it("aborts during an in-flight lookup without waiting for it to settle", async () => {
			let resolveLookup: (value: any[]) => void = () => {}
			getDescendantsMock.mockReturnValueOnce(new Promise((resolve) => (resolveLookup = resolve)))
			primeRunningProcess()
			terminalProcess["pid"] = 100
			terminalProcess["pidUpdatePromise"] = getDescendantsMock(100).then(() => {})
			const kill = vitest.spyOn(process, "kill").mockImplementation((() => true) as typeof process.kill)

			try {
				terminalProcess.abort()

				expect(killProcessTreeMock).toHaveBeenCalledWith(100, {
					createdAfterMs: 5_000,
					commandPid: 100,
					rootExited: false,
				})
				resolveLookup([{ pid: 102, parentPid: 100, name: "node.exe" }])
				await flushPromises()
				expect(kill).toHaveBeenCalledWith(100, "SIGKILL")
			} finally {
				kill.mockRestore()
			}
		})

		it("does not update the PID when the launch lookup resolves after abort", async () => {
			vitest.useFakeTimers()
			try {
				getDescendantsMock.mockResolvedValue([{ pid: 102, parentPid: mockPid, name: "node.exe" }])
				vitest.spyOn(process, "kill").mockImplementation((() => true) as typeof process.kill)

				const runPromise = terminalProcess.run("echo test")
				terminalProcess.abort()
				await vitest.advanceTimersByTimeAsync(200)
				await runPromise
				await terminalProcess["pidUpdatePromise"]

				expect(terminalProcess["pid"]).toBe(mockPid)
			} finally {
				vitest.useRealTimers()
				vitest.restoreAllMocks()
			}
		})

		it("runs backstop kills only after the tree kill settles", async () => {
			let settleTreeKill: () => void = () => {}
			killProcessTreeMock.mockReturnValueOnce(new Promise<void>((resolve) => (settleTreeKill = resolve)))
			const subprocess = primeRunningProcess()
			const kill = vitest.spyOn(process, "kill").mockImplementation((() => true) as typeof process.kill)

			terminalProcess.abort()
			await flushPromises()
			expect(subprocess.kill).not.toHaveBeenCalled()
			expect(kill).not.toHaveBeenCalled()

			settleTreeKill()
			await flushPromises()
			expect(subprocess.kill).toHaveBeenCalledWith("SIGKILL")
			expect(kill).toHaveBeenCalledWith(200, "SIGKILL")
			kill.mockRestore()
		})

		it("passes rootExited when the shell has exited or the subprocess is cleared", async () => {
			const kill = vitest.spyOn(process, "kill").mockImplementation((() => true) as typeof process.kill)

			try {
				primeRunningProcess({ exitCode: 1 })
				terminalProcess.abort()
				expect(killProcessTreeMock).toHaveBeenLastCalledWith(100, expect.objectContaining({ rootExited: true }))

				terminalProcess["subprocess"] = undefined
				terminalProcess.abort()
				expect(killProcessTreeMock).toHaveBeenLastCalledWith(100, expect.objectContaining({ rootExited: true }))
				await flushPromises()
				expect(kill).toHaveBeenCalledWith(200, "SIGKILL")
			} finally {
				kill.mockRestore()
			}
		})

		it("handles tree-kill and backstop failures without unhandled rejections", async () => {
			const unhandled = vitest.fn()
			process.on("unhandledRejection", unhandled)
			killProcessTreeMock.mockImplementationOnce(async () => {
				throw new Error("tree failed")
			})
			primeRunningProcess({
				kill: vitest.fn(() => {
					throw new Error("kill failed")
				}),
			})
			const kill = vitest.spyOn(process, "kill").mockImplementation((() => {
				throw new Error("ESRCH")
			}) as typeof process.kill)
			const error = vitest.spyOn(console, "error").mockImplementation(() => {})
			const warn = vitest.spyOn(console, "warn").mockImplementation(() => {})

			try {
				terminalProcess.abort()
				await new Promise((resolve) => setTimeout(resolve, 10))

				expect(unhandled).not.toHaveBeenCalled()
				expect(error).toHaveBeenCalledWith(expect.stringContaining("tree failed"))
				expect(warn).toHaveBeenCalledTimes(2)
			} finally {
				process.off("unhandledRejection", unhandled)
				kill.mockRestore()
				error.mockRestore()
				warn.mockRestore()
			}
		})

		it("does not warn when the backstop kill finds the command already gone (ESRCH)", async () => {
			primeRunningProcess()
			const kill = vitest.spyOn(process, "kill").mockImplementation((() => {
				throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" })
			}) as typeof process.kill)
			const warn = vitest.spyOn(console, "warn").mockImplementation(() => {})

			try {
				terminalProcess.abort()
				await flushPromises()

				expect(kill).toHaveBeenCalledWith(200, "SIGKILL")
				expect(warn).not.toHaveBeenCalled()
			} finally {
				kill.mockRestore()
				warn.mockRestore()
			}
		})
	})
})
