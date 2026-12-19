// npx vitest run integrations/terminal/__tests__/ExecaTerminalProcess.win32.spec.ts

import { ExecaTerminalProcess } from "../ExecaTerminalProcess"
import { BaseTerminal } from "../BaseTerminal"
import { getDescendants } from "../processTree"
import type { RooTerminal } from "../types"

const isWindows = process.platform === "win32"

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (await condition()) {
			return true
		}
		await new Promise((resolve) => setTimeout(resolve, 250))
	}
	return condition()
}

function createTerminal(): RooTerminal {
	return {
		provider: "execa",
		id: 1,
		busy: false,
		running: false,
		getCurrentWorkingDirectory: () => process.cwd(),
		isClosed: () => false,
		runCommand: () => {},
		setActiveStream: () => {},
		shellExecutionComplete: () => {},
		getProcessesWithOutput: () => [],
		getUnretrievedOutput: () => "",
		getLastCommand: () => "",
		cleanCompletedProcessQueue: () => {},
	} as unknown as RooTerminal
}

interface StartedTree {
	// Held strongly: ExecaTerminalProcess keeps only a WeakRef, and GC would break run().
	terminal: RooTerminal
	terminalProcess: ExecaTerminalProcess
	runPromise: Promise<void>
	shellPid: number
	commandPid: number
	childPid: number
}

describe.skipIf(!isWindows)("ExecaTerminalProcess on Windows without wmic.exe", () => {
	const startedPids: number[] = []

	beforeEach(() => {
		BaseTerminal.setExecaShellPath(undefined)
	})

	function trackPid(pid: number | undefined): number {
		if (typeof pid === "number" && pid > 0) {
			startedPids.push(pid)
			return pid
		}
		return 0
	}

	afterEach(() => {
		for (const pid of startedPids.splice(0)) {
			if (pid > 0 && isAlive(pid)) {
				try {
					process.kill(pid, "SIGKILL")
				} catch {}
			}
		}
	})

	async function startTree(command = "cmd /d /c ping -n 120 127.0.0.1"): Promise<StartedTree> {
		const terminal = createTerminal()
		const terminalProcess = new ExecaTerminalProcess(terminal)
		const runPromise = terminalProcess.run(command)
		const shellPid = trackPid(terminalProcess["shellPid"])
		if (shellPid === 0) {
			throw new Error("Expected a nonzero shell PID")
		}

		await terminalProcess["pidUpdatePromise"]
		const commandPid = trackPid(terminalProcess["pid"])
		if (commandPid === 0) {
			throw new Error("Expected a nonzero command PID")
		}

		let childPid = 0
		const foundChild = await waitFor(async () => {
			const child = (await getDescendants(commandPid)).find((info) => info.name.toLowerCase() === "ping.exe")
			childPid = child?.pid ?? 0
			return childPid > 0
		}, 8_000)
		if (!foundChild || childPid <= 0) {
			throw new Error(`Expected a ping.exe child under command PID ${commandPid}`)
		}
		trackPid(childPid)

		return { terminal, terminalProcess, runPromise, shellPid, commandPid, childPid }
	}

	it("tracks the command process and stops shell, command and child on abort", async () => {
		const tree = await startTree()

		expect(tree.commandPid).not.toBe(tree.shellPid)
		const commandInfo = (await getDescendants(tree.shellPid)).find((info) => info.pid === tree.commandPid)
		expect(commandInfo?.name.toLowerCase()).toBe("cmd.exe")
		expect(tree.childPid).not.toBe(0)

		tree.terminalProcess.abort()

		expect(await waitFor(() => ![tree.shellPid, tree.commandPid, tree.childPid].some(isAlive), 12_000)).toBe(true)
		await tree.runPromise
	}, 30_000)

	it("stops the child when the shell was killed before cancelling", async () => {
		const tree = await startTree()

		process.kill(tree.shellPid, "SIGKILL")
		await waitFor(() => !isAlive(tree.shellPid), 3_000)
		tree.terminalProcess.abort()

		expect(await waitFor(() => !isAlive(tree.childPid), 12_000)).toBe(true)
		await tree.runPromise
	}, 30_000)

	it("stops the child when only the tracked command process was killed while the shell stays alive", async () => {
		// Second command keeps the outer shell alive after the first command process is killed.
		const tree = await startTree("cmd /d /c ping -n 120 127.0.0.1 & ping -n 120 127.0.0.1")

		process.kill(tree.commandPid, "SIGKILL")
		await waitFor(() => !isAlive(tree.commandPid), 3_000)
		expect(isAlive(tree.shellPid)).toBe(true)
		expect(isAlive(tree.childPid)).toBe(true)
		tree.terminalProcess.abort()

		expect(await waitFor(() => ![tree.shellPid, tree.childPid].some(isAlive), 12_000)).toBe(true)
		await tree.runPromise
	}, 30_000)
})
