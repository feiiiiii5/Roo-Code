import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import type { ClineProvider } from "../../webview/ClineProvider"
import { FileContextTracker } from "../FileContextTracker"

describe("FileContextTracker", () => {
	let tempDir: string
	let tracker: FileContextTracker
	let originalWorkspaceFolders: typeof vscode.workspace.workspaceFolders

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-file-context-"))
		originalWorkspaceFolders = vscode.workspace.workspaceFolders
		;(vscode.workspace as { workspaceFolders: typeof vscode.workspace.workspaceFolders }).workspaceFolders = [
			{ uri: vscode.Uri.file(tempDir), name: "test", index: 0 },
		]

		const provider = {
			contextProxy: {
				globalStorageUri: { fsPath: path.join(tempDir, "storage") },
			},
		} as unknown as ClineProvider
		tracker = new FileContextTracker(provider, "task-1")
		vi.spyOn(tracker, "setupFileWatcher").mockResolvedValue(undefined)
	})

	afterEach(async () => {
		tracker.dispose()
		vi.restoreAllMocks()
		;(vscode.workspace as { workspaceFolders: typeof vscode.workspace.workspaceFolders }).workspaceFolders =
			originalWorkspaceFolders
		await fs.rm(tempDir, { recursive: true, force: true })
	})

	it("serializes concurrent metadata updates for one task", async () => {
		const originalGetTaskMetadata = tracker.getTaskMetadata.bind(tracker)
		vi.spyOn(tracker, "getTaskMetadata").mockImplementation(async (taskId) => {
			const metadata = await originalGetTaskMetadata(taskId)
			// Keep the read-modify-write window open so overlapping calls would overwrite each other.
			await new Promise((resolve) => setTimeout(resolve, 10))
			return metadata
		})

		const files = ["a.ts", "b.ts", "c.ts"]
		await Promise.all(files.map((filePath) => tracker.trackFileContext(filePath, "read_tool")))

		const metadata = await tracker.getTaskMetadata("task-1")
		expect(metadata.files_in_context.map((entry) => entry.path).sort()).toEqual(files)
	})
})
