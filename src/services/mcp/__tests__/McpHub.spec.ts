import fs from "fs/promises"
import * as vscode from "vscode"

import type { Mock } from "vitest"
import type { ExtensionContext, Uri } from "vscode"

import type { ClineProvider } from "../../../core/webview/ClineProvider"

import type { McpHub as McpHubType, McpConnection, ConnectedMcpConnection, DisconnectedMcpConnection } from "../McpHub"
import { ServerConfigSchema, McpHub } from "../McpHub"
import { McpServerManager } from "../McpServerManager"
import { getMcpServerTools } from "../../../core/prompts/tools/native-tools/mcp_server"

// Mock fs/promises before importing anything that uses it
vi.mock("fs/promises", () => ({
	default: {
		access: vi.fn().mockResolvedValue(undefined),
		writeFile: vi.fn().mockResolvedValue(undefined),
		readFile: vi.fn().mockResolvedValue("{}"),
		unlink: vi.fn().mockResolvedValue(undefined),
		rename: vi.fn().mockResolvedValue(undefined),
		lstat: vi.fn().mockImplementation(() =>
			Promise.resolve({
				isDirectory: () => true,
			}),
		),
		mkdir: vi.fn().mockResolvedValue(undefined),
	},
	access: vi.fn().mockResolvedValue(undefined),
	writeFile: vi.fn().mockResolvedValue(undefined),
	readFile: vi.fn().mockResolvedValue("{}"),
	unlink: vi.fn().mockResolvedValue(undefined),
	rename: vi.fn().mockResolvedValue(undefined),
	lstat: vi.fn().mockImplementation(() =>
		Promise.resolve({
			isDirectory: () => true,
		}),
	),
	mkdir: vi.fn().mockResolvedValue(undefined),
}))

// Import safeWriteJson to use in mocks
import { safeWriteJson } from "../../../utils/safeWriteJson"

// Mock safeWriteJson
vi.mock("../../../utils/safeWriteJson", () => ({
	safeWriteJson: vi.fn(async (filePath, data) => {
		// Instead of trying to write to the file system, just call fs.writeFile mock
		// This avoids the complex file locking and temp file operations
		const fs = await import("fs/promises")
		return fs.writeFile(filePath, JSON.stringify(data), "utf8")
	}),
}))

vi.mock("vscode", () => ({
	workspace: {
		createFileSystemWatcher: vi.fn().mockReturnValue({
			onDidChange: vi.fn(),
			onDidCreate: vi.fn(),
			onDidDelete: vi.fn(),
			dispose: vi.fn(),
		}),
		onDidSaveTextDocument: vi.fn(),
		onDidChangeWorkspaceFolders: vi.fn(),
		workspaceFolders: [],
	},
	window: {
		showErrorMessage: vi.fn(),
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
		createTextEditorDecorationType: vi.fn().mockReturnValue({
			dispose: vi.fn(),
		}),
	},
	Disposable: {
		from: vi.fn(),
	},
}))
vi.mock("fs/promises")
vi.mock("../../../core/webview/ClineProvider")

// Mock the MCP SDK modules
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
	StdioClientTransport: vi.fn(),
	getDefaultEnvironment: vi.fn().mockReturnValue({ PATH: "/usr/bin" }),
}))

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
	Client: vi.fn(),
}))

// Mock chokidar
vi.mock("chokidar", () => ({
	default: {
		watch: vi.fn().mockReturnValue({
			on: vi.fn().mockReturnThis(),
			close: vi.fn(),
		}),
	},
}))

describe("McpHub", () => {
	let mcpHub: McpHubType
	let mockProvider: Partial<ClineProvider>

	// Store original console methods
	const originalConsoleError = console.error
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")

	beforeEach(() => {
		vi.clearAllMocks()

		// Mock console.error to suppress error messages during tests
		console.error = vi.fn()

		const mockUri: Uri = {
			scheme: "file",
			authority: "",
			path: "/test/path",
			query: "",
			fragment: "",
			fsPath: "/test/path",
			with: vi.fn(),
			toJSON: vi.fn(),
		}

		mockProvider = {
			ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
			ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
			postMessageToWebview: vi.fn(),
			getState: vi.fn().mockResolvedValue({ mcpEnabled: true }),
			context: {
				subscriptions: [],
				workspaceState: {} as any,
				globalState: {} as any,
				secrets: {} as any,
				extensionUri: mockUri,
				extensionPath: "/test/path",
				storagePath: "/test/storage",
				globalStoragePath: "/test/global-storage",
				environmentVariableCollection: {} as any,
				extension: {
					id: "test-extension",
					extensionUri: mockUri,
					extensionPath: "/test/path",
					extensionKind: 1,
					isActive: true,
					packageJSON: {
						version: "1.0.0",
					},
					activate: vi.fn(),
					exports: undefined,
				} as any,
				asAbsolutePath: (path: string) => path,
				storageUri: mockUri,
				globalStorageUri: mockUri,
				logUri: mockUri,
				extensionMode: 1,
				logPath: "/test/path",
				languageModelAccessInformation: {} as any,
			} as ExtensionContext,
		}

		// Mock fs.readFile for initial settings
		vi.mocked(fs.readFile).mockResolvedValue(
			JSON.stringify({
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["allowed-tool"],
						disabledTools: ["disabled-tool"],
					},
				},
			}),
		)

		mcpHub = new McpHub(mockProvider as ClineProvider)
	})

	afterEach(() => {
		// Restore original console methods
		console.error = originalConsoleError
		// Restore original platform
		if (originalPlatform) {
			Object.defineProperty(process, "platform", originalPlatform)
		}
	})

	describe("Discriminated union type handling", () => {
		it("should create connected connections with proper type", async () => {
			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(() => mockTransport)

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(() => mockClient)

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"union-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create McpHub and let it initialize
			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "union-test-server")
			expect(connection).toBeDefined()

			// Type guard check - connected connections should have client and transport
			if (connection && connection.type === "connected") {
				expect(connection.client).toBeDefined()
				expect(connection.transport).toBeDefined()
				expect(connection.server.status).toBe("connected")
			} else {
				throw new Error("Connection should be of type 'connected'")
			}
		})

		it("should create disconnected connections for disabled servers", async () => {
			// Mock the config file read with a disabled server
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-union-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			// Create McpHub and let it initialize
			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "disabled-union-server")
			expect(connection).toBeDefined()

			// Type guard check - disconnected connections should have null client and transport
			if (connection && connection.type === "disconnected") {
				expect(connection.client).toBeNull()
				expect(connection.transport).toBeNull()
				expect(connection.server.status).toBe("disconnected")
				expect(connection.server.disabled).toBe(true)
			} else {
				throw new Error("Connection should be of type 'disconnected'")
			}
		})

		it("should handle type narrowing correctly in callTool", async () => {
			// Mock fs.readFile to return empty config so no servers are initialized
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {},
				}),
			)

			// Create a mock McpHub instance
			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Wait for initialization
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Clear any connections that might have been created
			mcpHub.connections = []

			// Directly set up a connected connection
			const connectedConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: JSON.stringify({ command: "node", args: ["test.js"] }),
					status: "connected",
					source: "global",
					errorHistory: [],
				} as any,
				client: {
					request: vi.fn().mockResolvedValue({ result: "success" }),
				} as any,
				transport: {} as any,
			}

			// Add the connected connection
			mcpHub.connections = [connectedConnection]

			// Call tool should work with connected server
			const result = await mcpHub.callTool("test-server", "test-tool", {})
			expect(result).toEqual({ result: "success" })
			expect(connectedConnection.client.request).toHaveBeenCalled()

			// Now test with a disconnected connection
			const disconnectedConnection: DisconnectedMcpConnection = {
				type: "disconnected",
				server: {
					name: "disabled-server",
					config: JSON.stringify({ command: "node", args: ["test.js"], disabled: true }),
					status: "disconnected",
					disabled: true,
					source: "global",
					errorHistory: [],
				} as any,
				client: null,
				transport: null,
			}

			// Replace connections with disconnected one
			mcpHub.connections = [disconnectedConnection]

			// Call tool should fail with disconnected server
			await expect(mcpHub.callTool("disabled-server", "test-tool", {})).rejects.toThrow(
				"No connection found for server: disabled-server",
			)
		})
	})

	describe("File watcher cleanup", () => {
		it("should clean up file watchers when server is disabled", async () => {
			// Get the mocked chokidar
			const chokidar = (await import("chokidar")).default
			const mockWatcher = {
				on: vi.fn().mockReturnThis(),
				close: vi.fn(),
			}
			vi.mocked(chokidar.watch).mockReturnValue(mockWatcher as any)

			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(() => mockTransport)

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(() => mockClient)

			// Create server with watchPaths
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"watcher-test-server": {
							command: "node",
							args: ["test.js"],
							watchPaths: ["/path/to/watch"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Verify watcher was created
			expect(chokidar.watch).toHaveBeenCalledWith(["/path/to/watch"], expect.any(Object))

			// Now disable the server
			await mcpHub.toggleServerDisabled("watcher-test-server", true)

			// Verify watcher was closed
			expect(mockWatcher.close).toHaveBeenCalled()
		})

		it("should clean up all file watchers when server is deleted", async () => {
			// Get the mocked chokidar
			const chokidar = (await import("chokidar")).default
			const mockWatcher1 = {
				on: vi.fn().mockReturnThis(),
				close: vi.fn(),
			}
			const mockWatcher2 = {
				on: vi.fn().mockReturnThis(),
				close: vi.fn(),
			}

			// Return different watchers for different paths
			let watcherIndex = 0
			vi.mocked(chokidar.watch).mockImplementation(() => {
				return (watcherIndex++ === 0 ? mockWatcher1 : mockWatcher2) as any
			})

			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(() => mockTransport)

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(() => mockClient)

			// Create server with multiple watchPaths
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"multi-watcher-server": {
							command: "node",
							args: ["test.js", "build/index.js"], // This will create a watcher for build/index.js
							watchPaths: ["/path/to/watch1", "/path/to/watch2"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Verify watchers were created
			expect(chokidar.watch).toHaveBeenCalled()

			// Delete the connection (this should clean up all watchers)
			await mcpHub.deleteConnection("multi-watcher-server")

			// Verify all watchers were closed
			expect(mockWatcher1.close).toHaveBeenCalled()
			expect(mockWatcher2.close).toHaveBeenCalled()
		})

		it("should not create file watchers for disabled servers on initialization", async () => {
			// Get the mocked chokidar
			const chokidar = (await import("chokidar")).default

			// Create disabled server with watchPaths
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-watcher-server": {
							command: "node",
							args: ["test.js"],
							watchPaths: ["/path/to/watch"],
							disabled: true,
						},
					},
				}),
			)

			vi.mocked(chokidar.watch).mockClear()

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Verify no watcher was created for disabled server
			expect(chokidar.watch).not.toHaveBeenCalled()
		})
	})

	describe("DisableReason enum usage", () => {
		it("should use MCP_DISABLED reason when MCP is globally disabled", async () => {
			// Mock provider with mcpEnabled: false
			mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: false })

			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"mcp-disabled-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "mcp-disabled-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")
			expect(connection?.server.status).toBe("disconnected")

			// The server should not be marked as disabled individually
			expect(connection?.server.disabled).toBeUndefined()
		})

		it("should use SERVER_DISABLED reason when server is individually disabled", async () => {
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"server-disabled-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "server-disabled-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")
			expect(connection?.server.status).toBe("disconnected")
			expect(connection?.server.disabled).toBe(true)
		})

		it("should handle both disable reasons correctly", async () => {
			// First test with MCP globally disabled
			mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: false })

			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"both-reasons-server": {
							command: "node",
							args: ["test.js"],
							disabled: true, // Server is also individually disabled
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "both-reasons-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")

			// When MCP is globally disabled, it takes precedence
			// The server's individual disabled state should be preserved
			expect(connection?.server.disabled).toBe(true)
		})
	})

	describe("Null safety improvements", () => {
		it("should handle null client safely in disconnected connections", async () => {
			// Mock fs.readFile to return a disabled server config
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"null-safety-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Wait for initialization
			await new Promise((resolve) => setTimeout(resolve, 100))

			// The server should be created as a disconnected connection with null client/transport
			const connection = mcpHub.connections.find((conn) => conn.server.name === "null-safety-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")

			// Type guard to ensure it's a disconnected connection
			if (connection?.type === "disconnected") {
				expect(connection.client).toBeNull()
				expect(connection.transport).toBeNull()
			}

			// Try to call tool on disconnected server
			await expect(mcpHub.callTool("null-safety-server", "test-tool", {})).rejects.toThrow(
				"No connection found for server: null-safety-server",
			)

			// Try to read resource on disconnected server
			await expect(mcpHub.readResource("null-safety-server", "test-uri")).rejects.toThrow(
				"No connection found for server: null-safety-server",
			)
		})

		it("should handle connection type checks safely", async () => {
			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(() => mockTransport)

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(() => mockClient)

			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"type-check-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Get the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "type-check-server")
			expect(connection).toBeDefined()

			// Safe type checking
			if (connection?.type === "connected") {
				expect(connection.client).toBeDefined()
				expect(connection.transport).toBeDefined()
			} else if (connection?.type === "disconnected") {
				expect(connection.client).toBeNull()
				expect(connection.transport).toBeNull()
			}
		})

		it("should handle missing connections safely", async () => {
			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Try operations on non-existent server
			await expect(mcpHub.callTool("non-existent-server", "test-tool", {})).rejects.toThrow(
				"No connection found for server: non-existent-server",
			)

			await expect(mcpHub.readResource("non-existent-server", "test-uri")).rejects.toThrow(
				"No connection found for server: non-existent-server",
			)
		})

		it("should handle connection deletion safely", async () => {
			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(() => mockTransport)

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(() => mockClient)

			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"delete-safety-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Delete the connection
			await mcpHub.deleteConnection("delete-safety-server")

			// Verify connection is removed
			const connection = mcpHub.connections.find((conn) => conn.server.name === "delete-safety-server")
			expect(connection).toBeUndefined()

			// Verify transport and client were closed
			expect(mockTransport.close).toHaveBeenCalled()
			expect(mockClient.close).toHaveBeenCalled()
		})
	})

	describe("toggleToolAlwaysAllow", () => {
		it("should add tool to always allow list when enabling", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: [],
					},
				},
			}

			// Mock reading initial config
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Set up mock connection without alwaysAllow
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					source: "global",
				} as any,
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			await mcpHub.toggleToolAlwaysAllow("test-server", "global", "new-tool", true)

			// Verify the config was updated correctly
			const writeCalls = vi.mocked(fs.writeFile).mock.calls
			expect(writeCalls.length).toBeGreaterThan(0)

			// Find the write call
			const callToUse = writeCalls[writeCalls.length - 1]
			expect(callToUse).toBeTruthy()

			// The path might be normalized differently on different platforms,
			// so we'll just check that we have a call with valid content
			const writtenConfig = JSON.parse(callToUse[1] as string)
			expect(writtenConfig.mcpServers).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"]).toBeDefined()
			expect(Array.isArray(writtenConfig.mcpServers["test-server"].alwaysAllow)).toBe(true)
			expect(writtenConfig.mcpServers["test-server"].alwaysAllow).toContain("new-tool")
		})

		it("should remove tool from always allow list when disabling", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["existing-tool"],
					},
				},
			}

			// Mock reading initial config
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					alwaysAllow: ["existing-tool"],
					source: "global",
				} as any,
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			await mcpHub.toggleToolAlwaysAllow("test-server", "global", "existing-tool", false)

			// Verify the config was updated correctly
			const writeCalls = vi.mocked(fs.writeFile).mock.calls
			expect(writeCalls.length).toBeGreaterThan(0)

			// Find the write call
			const callToUse = writeCalls[writeCalls.length - 1]
			expect(callToUse).toBeTruthy()

			// The path might be normalized differently on different platforms,
			// so we'll just check that we have a call with valid content
			const writtenConfig = JSON.parse(callToUse[1] as string)
			expect(writtenConfig.mcpServers).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"]).toBeDefined()
			expect(Array.isArray(writtenConfig.mcpServers["test-server"].alwaysAllow)).toBe(true)
			expect(writtenConfig.mcpServers["test-server"].alwaysAllow).not.toContain("existing-tool")
		})

		it("should initialize alwaysAllow if it does not exist", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
					},
				},
			}

			// Mock reading initial config
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					alwaysAllow: [],
					source: "global",
				} as any,
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			await mcpHub.toggleToolAlwaysAllow("test-server", "global", "new-tool", true)

			// Verify the config was updated with initialized alwaysAllow
			// Find the write call with the normalized path
			const normalizedSettingsPath = "/mock/settings/path/cline_mcp_settings.json"
			const writeCalls = vi.mocked(fs.writeFile).mock.calls

			// Find the write call with the normalized path
			const writeCall = writeCalls.find((call: any) => call[0] === normalizedSettingsPath)
			const callToUse = writeCall || writeCalls[0]

			const writtenConfig = JSON.parse(callToUse[1] as string)
			expect(writtenConfig.mcpServers["test-server"].alwaysAllow).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"].alwaysAllow).toContain("new-tool")
		})

		it("should mark all tools as always allowed when wildcard is present", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["*"],
					},
				},
			}

			// Mock reading config - needs to return for every read
			vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig))

			// Set up mock connection with tools
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					source: "global",
				} as any,
				client: {
					request: vi.fn().mockResolvedValue({
						tools: [
							{ name: "tool1", description: "Tool 1" },
							{ name: "tool2", description: "Tool 2" },
							{ name: "tool3", description: "Tool 3" },
						],
					}),
				} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Fetch tools list to test wildcard matching
			const tools = await mcpHub["fetchToolsList"]("test-server", "global")

			// All tools should be marked as always allowed
			expect(tools.length).toBe(3)
			expect(tools[0].alwaysAllow).toBe(true)
			expect(tools[1].alwaysAllow).toBe(true)
			expect(tools[2].alwaysAllow).toBe(true)
		})

		it("should support both wildcard and specific tool names in alwaysAllow", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["*", "specific-tool"],
					},
				},
			}

			// Mock reading config - needs to return for every read
			vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig))

			// Set up mock connection with tools
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					source: "global",
				} as any,
				client: {
					request: vi.fn().mockResolvedValue({
						tools: [
							{ name: "tool1", description: "Tool 1" },
							{ name: "specific-tool", description: "Specific Tool" },
						],
					}),
				} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Fetch tools list
			const tools = await mcpHub["fetchToolsList"]("test-server", "global")

			// All tools should be marked as always allowed due to wildcard
			expect(tools.length).toBe(2)
			expect(tools[0].alwaysAllow).toBe(true)
			expect(tools[1].alwaysAllow).toBe(true)
		})

		it("should only allow specific tools when no wildcard is present", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["allowed-tool"],
					},
				},
			}

			// Mock reading config - needs to return for every read
			vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig))

			// Set up mock connection with tools
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					source: "global",
				} as any,
				client: {
					request: vi.fn().mockResolvedValue({
						tools: [
							{ name: "allowed-tool", description: "Allowed Tool" },
							{ name: "not-allowed-tool", description: "Not Allowed Tool" },
						],
					}),
				} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Fetch tools list
			const tools = await mcpHub["fetchToolsList"]("test-server", "global")

			// Only the specifically allowed tool should be marked as always allowed
			expect(tools.length).toBe(2)
			expect(tools[0].alwaysAllow).toBe(true) // allowed-tool
			expect(tools[1].alwaysAllow).toBe(false) // not-allowed-tool
		})
	})

	describe("toggleToolEnabledForPrompt", () => {
		it("should add tool to disabledTools list when enabling", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						disabledTools: [],
					},
				},
			}

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: "test-server-config",
					status: "connected",
					source: "global",
				},
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Mock reading initial config
			;(fs.readFile as Mock).mockResolvedValueOnce(JSON.stringify(mockConfig))

			await mcpHub.toggleToolEnabledForPrompt("test-server", "global", "new-tool", false)

			// Verify the config was updated correctly
			const writeCalls = (fs.writeFile as Mock).mock.calls
			expect(writeCalls.length).toBeGreaterThan(0)

			// Find the write call
			const callToUse = writeCalls[writeCalls.length - 1]
			expect(callToUse).toBeTruthy()

			// The path might be normalized differently on different platforms,
			// so we'll just check that we have a call with valid content
			const writtenConfig = JSON.parse(callToUse[1])
			expect(writtenConfig.mcpServers).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"]).toBeDefined()
			expect(Array.isArray(writtenConfig.mcpServers["test-server"].enabledForPrompt)).toBe(false)
			expect(writtenConfig.mcpServers["test-server"].disabledTools).toContain("new-tool")
		})

		it("should remove tool from disabledTools list when disabling", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						disabledTools: ["existing-tool"],
					},
				},
			}

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: "test-server-config",
					status: "connected",
					source: "global",
				},
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Mock reading initial config
			;(fs.readFile as Mock).mockResolvedValueOnce(JSON.stringify(mockConfig))

			await mcpHub.toggleToolEnabledForPrompt("test-server", "global", "existing-tool", true)

			// Verify the config was updated correctly
			const writeCalls = (fs.writeFile as Mock).mock.calls
			expect(writeCalls.length).toBeGreaterThan(0)

			// Find the write call
			const callToUse = writeCalls[writeCalls.length - 1]
			expect(callToUse).toBeTruthy()

			// The path might be normalized differently on different platforms,
			// so we'll just check that we have a call with valid content
			const writtenConfig = JSON.parse(callToUse[1])
			expect(writtenConfig.mcpServers).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"]).toBeDefined()
			expect(Array.isArray(writtenConfig.mcpServers["test-server"].enabledForPrompt)).toBe(false)
			expect(writtenConfig.mcpServers["test-server"].disabledTools).not.toContain("existing-tool")
		})

		it("should initialize disabledTools if it does not exist", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
					},
				},
			}

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: "test-server-config",
					status: "connected",
					source: "global",
				},
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Mock reading initial config
			;(fs.readFile as Mock).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Call with false because of "true" is default value
			await mcpHub.toggleToolEnabledForPrompt("test-server", "global", "new-tool", false)

			// Verify the config was updated with initialized disabledTools
			// Find the write call with the normalized path
			const normalizedSettingsPath = "/mock/settings/path/cline_mcp_settings.json"
			const writeCalls = (fs.writeFile as Mock).mock.calls

			// Find the write call with the normalized path
			const writeCall = writeCalls.find((call) => call[0] === normalizedSettingsPath)
			const callToUse = writeCall || writeCalls[0]

			const writtenConfig = JSON.parse(callToUse[1])
			expect(writtenConfig.mcpServers["test-server"].disabledTools).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"].disabledTools).toContain("new-tool")
		})
	})

	describe("server disabled state", () => {
		it("should toggle server disabled state", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						disabled: false,
					},
				},
			}

			// Mock reading initial config
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					disabled: false,
					source: "global",
				} as any,
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			await mcpHub.toggleServerDisabled("test-server", true)

			// Verify the config was updated correctly
			// Find the write call with the normalized path
			const normalizedSettingsPath = "/mock/settings/path/cline_mcp_settings.json"
			const writeCalls = vi.mocked(fs.writeFile).mock.calls

			// Find the write call with the normalized path
			const writeCall = writeCalls.find((call: any) => call[0] === normalizedSettingsPath)
			const callToUse = writeCall || writeCalls[0]

			const writtenConfig = JSON.parse(callToUse[1] as string)
			expect(writtenConfig.mcpServers["test-server"].disabled).toBe(true)
		})

		it("should filter out disabled servers from getServers", () => {
			const mockConnections: McpConnection[] = [
				{
					type: "connected",
					server: {
						name: "enabled-server",
						config: "{}",
						status: "connected",
						disabled: false,
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
				{
					type: "disconnected",
					server: {
						name: "disabled-server",
						config: "{}",
						status: "disconnected",
						disabled: true,
					},
					client: null,
					transport: null,
				} as DisconnectedMcpConnection,
			]

			mcpHub.connections = mockConnections
			const servers = mcpHub.getServers()

			expect(servers.length).toBe(1)
			expect(servers[0].name).toBe("enabled-server")
		})

		it("should deduplicate servers by name with project servers taking priority", () => {
			const mockConnections: McpConnection[] = [
				{
					type: "connected",
					server: {
						name: "shared-server",
						config: '{"source":"global"}',
						status: "connected",
						disabled: false,
						source: "global",
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
				{
					type: "connected",
					server: {
						name: "shared-server",
						config: '{"source":"project"}',
						status: "connected",
						disabled: false,
						source: "project",
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
				{
					type: "connected",
					server: {
						name: "unique-global-server",
						config: "{}",
						status: "connected",
						disabled: false,
						source: "global",
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
			]

			mcpHub.connections = mockConnections
			const servers = mcpHub.getServers()

			// Should have 2 servers: deduplicated "shared-server" + "unique-global-server"
			expect(servers.length).toBe(2)

			// Find the shared-server - it should be the project version
			const sharedServer = servers.find((s) => s.name === "shared-server")
			expect(sharedServer).toBeDefined()
			expect(sharedServer!.source).toBe("project")
			expect(sharedServer!.config).toBe('{"source":"project"}')

			// The unique global server should also be present
			const uniqueServer = servers.find((s) => s.name === "unique-global-server")
			expect(uniqueServer).toBeDefined()
		})

		it("should keep global server when no project server with same name exists", () => {
			const mockConnections: McpConnection[] = [
				{
					type: "connected",
					server: {
						name: "global-only-server",
						config: "{}",
						status: "connected",
						disabled: false,
						source: "global",
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
			]

			mcpHub.connections = mockConnections
			const servers = mcpHub.getServers()

			expect(servers.length).toBe(1)
			expect(servers[0].name).toBe("global-only-server")
			expect(servers[0].source).toBe("global")
		})

		it("should prevent calling tools on disabled servers", async () => {
			// Mock fs.readFile to return a disabled server config
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Wait for initialization
			await new Promise((resolve) => setTimeout(resolve, 100))

			// The server should be created as a disconnected connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "disabled-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")
			expect(connection?.server.disabled).toBe(true)

			// Try to call tool on disabled server
			await expect(mcpHub.callTool("disabled-server", "some-tool", {})).rejects.toThrow(
				"No connection found for server: disabled-server",
			)
		})

		it("should prevent reading resources from disabled servers", async () => {
			// Mock fs.readFile to return a disabled server config
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Wait for initialization
			await new Promise((resolve) => setTimeout(resolve, 100))

			// The server should be created as a disconnected connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "disabled-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")
			expect(connection?.server.disabled).toBe(true)

			// Try to read resource from disabled server
			await expect(mcpHub.readResource("disabled-server", "some/uri")).rejects.toThrow(
				"No connection found for server: disabled-server",
			)
		})
	})

	describe("callTool", () => {
		it("should execute tool successfully", async () => {
			// Mock the connection with a minimal client implementation
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: JSON.stringify({}),
					status: "connected" as const,
				},
				client: {
					request: vi.fn().mockResolvedValue({ result: "success" }),
				} as any,
				transport: {
					start: vi.fn(),
					close: vi.fn(),
					stderr: { on: vi.fn() },
				} as any,
			}

			mcpHub.connections = [mockConnection]

			await mcpHub.callTool("test-server", "some-tool", {})

			// Verify the request was made with correct parameters
			expect(mockConnection.client!.request).toHaveBeenCalledWith(
				{
					method: "tools/call",
					params: {
						name: "some-tool",
						arguments: {},
					},
				},
				expect.any(Object),
				expect.objectContaining({ timeout: 60000 }), // Default 60 second timeout
			)
		})

		it("should throw error if server not found", async () => {
			await expect(mcpHub.callTool("non-existent-server", "some-tool", {})).rejects.toThrow(
				"No connection found for server: non-existent-server",
			)
		})

		describe("timeout configuration", () => {
			it("should validate timeout values", () => {
				// Test valid timeout values
				const validConfig = {
					type: "stdio",
					command: "test",
					timeout: 60,
				}
				expect(() => ServerConfigSchema.parse(validConfig)).not.toThrow()

				// Test invalid timeout values
				const invalidConfigs = [
					{ type: "stdio", command: "test", timeout: 0 }, // Too low
					{ type: "stdio", command: "test", timeout: 3601 }, // Too high
					{ type: "stdio", command: "test", timeout: -1 }, // Negative
				]

				invalidConfigs.forEach((config) => {
					expect(() => ServerConfigSchema.parse(config)).toThrow()
				})
			})

			it("should use default timeout of 60 seconds if not specified", async () => {
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						config: JSON.stringify({ type: "stdio", command: "test" }), // No timeout specified
						status: "connected",
					},
					client: {
						request: vi.fn().mockResolvedValue({ content: [] }),
					} as any,
					transport: {} as any,
				}

				mcpHub.connections = [mockConnection]
				await mcpHub.callTool("test-server", "test-tool")

				expect(mockConnection.client!.request).toHaveBeenCalledWith(
					expect.anything(),
					expect.anything(),
					expect.objectContaining({ timeout: 60000 }), // 60 seconds in milliseconds
				)
			})

			it("should apply configured timeout to tool calls", async () => {
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						config: JSON.stringify({ type: "stdio", command: "test", timeout: 120 }), // 2 minutes
						status: "connected",
					},
					client: {
						request: vi.fn().mockResolvedValue({ content: [] }),
					} as any,
					transport: {} as any,
				}

				mcpHub.connections = [mockConnection]
				await mcpHub.callTool("test-server", "test-tool")

				expect(mockConnection.client!.request).toHaveBeenCalledWith(
					expect.anything(),
					expect.anything(),
					expect.objectContaining({ timeout: 120000 }), // 120 seconds in milliseconds
				)
			})
		})

		describe("updateServerTimeout", () => {
			it("should update server timeout in settings file", async () => {
				const mockConfig = {
					mcpServers: {
						"test-server": {
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 60,
						},
					},
				}

				// Mock reading initial config
				vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

				// Set up mock connection
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						type: "stdio",
						command: "node",
						args: ["test.js"],
						timeout: 60,
						source: "global",
					} as any,
					client: {} as any,
					transport: {} as any,
				}
				mcpHub.connections = [mockConnection]

				await mcpHub.updateServerTimeout("test-server", 120)

				// Verify the config was updated correctly
				// Find the write call with the normalized path
				const normalizedSettingsPath = "/mock/settings/path/cline_mcp_settings.json"
				const writeCalls = vi.mocked(fs.writeFile).mock.calls

				// Find the write call with the normalized path
				const writeCall = writeCalls.find((call: any) => call[0] === normalizedSettingsPath)
				const callToUse = writeCall || writeCalls[0]

				const writtenConfig = JSON.parse(callToUse[1] as string)
				expect(writtenConfig.mcpServers["test-server"].timeout).toBe(120)
			})

			it("should fallback to default timeout when config has invalid timeout", async () => {
				const mockConfig = {
					mcpServers: {
						"test-server": {
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 60,
						},
					},
				}

				// Mock initial read
				vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

				// Set up mock connection before updating
				const mockConnectionInitial: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						type: "stdio",
						command: "node",
						args: ["test.js"],
						timeout: 60,
						source: "global",
					} as any,
					client: {
						request: vi.fn().mockResolvedValue({ content: [] }),
					} as any,
					transport: {} as any,
				}
				mcpHub.connections = [mockConnectionInitial]

				// Update with invalid timeout
				await mcpHub.updateServerTimeout("test-server", 3601)

				// Config is written
				expect(fs.writeFile).toHaveBeenCalled()

				// Setup connection with invalid timeout
				const mockConnectionInvalid: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						config: JSON.stringify({
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 3601, // Invalid timeout
						}),
						status: "connected",
					},
					client: {
						request: vi.fn().mockResolvedValue({ content: [] }),
					} as any,
					transport: {} as any,
				}

				mcpHub.connections = [mockConnectionInvalid]

				// Call tool - should use default timeout
				await mcpHub.callTool("test-server", "test-tool")

				// Verify default timeout was used
				expect(mockConnectionInvalid.client!.request).toHaveBeenCalledWith(
					expect.anything(),
					expect.anything(),
					expect.objectContaining({ timeout: 60000 }), // Default 60 seconds
				)
			})

			it("should accept valid timeout values", async () => {
				const mockConfig = {
					mcpServers: {
						"test-server": {
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 60,
						},
					},
				}

				vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

				// Set up mock connection
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						type: "stdio",
						command: "node",
						args: ["test.js"],
						timeout: 60,
						source: "global",
					} as any,
					client: {} as any,
					transport: {} as any,
				}
				mcpHub.connections = [mockConnection]

				// Test valid timeout values
				const validTimeouts = [1, 60, 3600]
				for (const timeout of validTimeouts) {
					await mcpHub.updateServerTimeout("test-server", timeout)
					expect(fs.writeFile).toHaveBeenCalled()
					vi.clearAllMocks() // Reset for next iteration
					;(fs.readFile as any).mockResolvedValueOnce(JSON.stringify(mockConfig))
				}
			})

			it("should notify webview after updating timeout", async () => {
				const mockConfig = {
					mcpServers: {
						"test-server": {
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 60,
						},
					},
				}

				vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

				// Set up mock connection
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						type: "stdio",
						command: "node",
						args: ["test.js"],
						timeout: 60,
						source: "global",
					} as any,
					client: {} as any,
					transport: {} as any,
				}
				mcpHub.connections = [mockConnection]

				await mcpHub.updateServerTimeout("test-server", 120)

				expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
					expect.objectContaining({
						type: "mcpServers",
					}),
				)
			})
		})
	})

	describe("MCP global enable/disable", () => {
		beforeEach(() => {
			// Clear all mocks before each test
			vi.clearAllMocks()
		})

		it("should disconnect all servers when MCP is toggled from enabled to disabled", async () => {
			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(() => mockTransport)

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(() => mockClient)

			// Start with MCP enabled
			mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: true })

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"toggle-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create McpHub and let it initialize with MCP enabled
			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Verify server is connected
			const connectedServer = mcpHub.connections.find((conn) => conn.server.name === "toggle-test-server")
			expect(connectedServer).toBeDefined()
			expect(connectedServer!.server.status).toBe("connected")
			expect(connectedServer!.client).toBeDefined()
			expect(connectedServer!.transport).toBeDefined()

			// Now simulate toggling MCP to disabled
			mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: false })

			// Manually trigger what would happen when MCP is disabled
			// (normally this would be triggered by the webview message handler)
			const existingConnections = [...mcpHub.connections]
			for (const conn of existingConnections) {
				await mcpHub.deleteConnection(conn.server.name, conn.server.source)
			}
			await mcpHub.refreshAllConnections()

			// Verify server is now tracked but disconnected
			const disconnectedServer = mcpHub.connections.find((conn) => conn.server.name === "toggle-test-server")
			expect(disconnectedServer).toBeDefined()
			expect(disconnectedServer!.server.status).toBe("disconnected")
			expect(disconnectedServer!.client).toBeNull()
			expect(disconnectedServer!.transport).toBeNull()

			// Verify close was called on the original client and transport
			expect(mockClient.close).toHaveBeenCalled()
			expect(mockTransport.close).toHaveBeenCalled()
		})

		it("should not connect to servers when MCP is globally disabled", async () => {
			// Mock provider with mcpEnabled: false
			const disabledMockProvider = {
				ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				postMessageToWebview: vi.fn(),
				getState: vi.fn().mockResolvedValue({ mcpEnabled: false }),
				context: mockProvider.context,
			}

			// Mock the config file read with a different server name to avoid conflicts
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create a new McpHub instance with disabled MCP
			const mcpHub = new McpHub(disabledMockProvider as unknown as ClineProvider)

			// Wait for initialization
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the disabled-test-server
			const disabledServer = mcpHub.connections.find((conn) => conn.server.name === "disabled-test-server")

			// Verify that the server is tracked but not connected
			expect(disabledServer).toBeDefined()
			expect(disabledServer!.server.status).toBe("disconnected")
			expect(disabledServer!.client).toBeNull()
			expect(disabledServer!.transport).toBeNull()
		})

		it("should connect to servers when MCP is globally enabled", async () => {
			// Clear all mocks
			vi.clearAllMocks()

			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(() => mockTransport)

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			Client.mockImplementation(() => ({
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}))

			// Mock provider with mcpEnabled: true
			const enabledMockProvider = {
				ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				postMessageToWebview: vi.fn(),
				getState: vi.fn().mockResolvedValue({ mcpEnabled: true }),
				context: mockProvider.context,
			}

			// Mock the config file read with a different server name
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"enabled-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create a new McpHub instance with enabled MCP
			const mcpHub = new McpHub(enabledMockProvider as unknown as ClineProvider)

			// Wait for initialization
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Find the enabled-test-server
			const enabledServer = mcpHub.connections.find((conn) => conn.server.name === "enabled-test-server")

			// Verify that the server is connected
			expect(enabledServer).toBeDefined()
			expect(enabledServer!.server.status).toBe("connected")
			expect(enabledServer!.client).toBeDefined()
			expect(enabledServer!.transport).toBeDefined()

			// Verify StdioClientTransport was called
			expect(StdioClientTransport).toHaveBeenCalled()
		})

		it("should handle refreshAllConnections when MCP is disabled", async () => {
			// Mock provider with mcpEnabled: false
			const disabledMockProvider = {
				ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				postMessageToWebview: vi.fn(),
				getState: vi.fn().mockResolvedValue({ mcpEnabled: false }),
				context: mockProvider.context,
			}

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"refresh-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create McpHub with disabled MCP
			const mcpHub = new McpHub(disabledMockProvider as unknown as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Clear previous calls
			vi.clearAllMocks()

			// Call refreshAllConnections
			await mcpHub.refreshAllConnections()

			// Verify that servers are tracked but not connected
			const server = mcpHub.connections.find((conn) => conn.server.name === "refresh-test-server")
			expect(server).toBeDefined()
			expect(server!.server.status).toBe("disconnected")
			expect(server!.client).toBeNull()
			expect(server!.transport).toBeNull()

			// Verify postMessageToWebview was called to update the UI
			expect(disabledMockProvider.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "mcpServers",
				}),
			)
		})

		it("should skip restarting connection when MCP is disabled", async () => {
			// Mock provider with mcpEnabled: false
			const disabledMockProvider = {
				ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				postMessageToWebview: vi.fn(),
				getState: vi.fn().mockResolvedValue({ mcpEnabled: false }),
				context: mockProvider.context,
			}

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"restart-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create McpHub with disabled MCP
			const mcpHub = new McpHub(disabledMockProvider as unknown as ClineProvider)
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Set isConnecting to false to ensure it's properly reset
			mcpHub.isConnecting = false

			// Try to restart a connection
			await mcpHub.restartConnection("restart-test-server")

			// Verify that isConnecting was reset to false
			expect(mcpHub.isConnecting).toBe(false)

			// Verify that the server remains disconnected
			const server = mcpHub.connections.find((conn) => conn.server.name === "restart-test-server")
			expect(server).toBeDefined()
			expect(server!.server.status).toBe("disconnected")
			expect(server!.client).toBeNull()
			expect(server!.transport).toBeNull()
		})
	})

	describe("Automatic stdio reconnection", () => {
		let startTransport: Mock
		let connectClient: Mock
		let transports: Array<{
			start: Mock
			close: Mock
			stderr: { on: Mock }
			onclose?: () => unknown
			onerror?: (error: Error) => unknown
		}>
		let serverConfig: { command: string; args: string[]; disabled: boolean }

		beforeEach(async () => {
			await mcpHub.waitUntilReady()
			await mcpHub.dispose()
			vi.useFakeTimers()
			vi.clearAllMocks()

			vi.mocked(fs.access).mockResolvedValue(undefined)
			serverConfig = { command: "docker", args: ["run", "-i", "--rm", "github-mcp-server"], disabled: false }
			vi.mocked(fs.readFile).mockImplementation(async (file) =>
				JSON.stringify({
					mcpServers: String(file).endsWith("mcp_settings.json") ? { github: serverConfig } : {},
				}),
			)

			startTransport = vi.fn().mockResolvedValue(undefined)
			connectClient = vi.fn().mockResolvedValue(undefined)
			transports = []

			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>
			StdioClientTransport.mockImplementation(() => {
				const transport: (typeof transports)[number] = {
					start: startTransport,
					// The real SDK calls onclose synchronously inside close().
					close: vi.fn(async () => {
						transport.onclose?.()
					}),
					stderr: { on: vi.fn() },
				}
				transports.push(transport)
				return transport
			})

			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>
			// Match SDK callback replacement and forwarding to the client.
			Client.mockImplementation(() => {
				const client: Record<string, any> = {}
				client.connect = vi.fn(async (transport: (typeof transports)[number]) => {
					transport.onclose = () => client.onclose?.()
					transport.onerror = (error) => client.onerror?.(error)
					return connectClient(transport)
				})
				return Object.assign(client, {
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn(),
					request: vi.fn().mockImplementation(async ({ method }: { method: string }) => {
						if (method === "tools/list") {
							return { tools: [{ name: "get_me", inputSchema: { type: "object" } }] }
						}
						if (method === "tools/call") {
							return { content: [{ type: "text", text: "GitHub request succeeded" }] }
						}
						return { resources: [], resourceTemplates: [] }
					}),
				})
			})
		})

		afterEach(async () => {
			await mcpHub.dispose()
			vi.clearAllTimers()
			vi.useRealTimers()
		})

		it.each(["start", "handshake"])(
			"recovers tool discovery and calls after repeated %s failures",
			async (phase) => {
				const failure = new Error("Docker engine is not available")
				const failingOperation = phase === "start" ? startTransport : connectClient
				failingOperation.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure)

				mcpHub = new McpHub(mockProvider as ClineProvider)
				await mcpHub.waitUntilReady()

				expect(mcpHub.getServers()).toEqual([
					expect.objectContaining({ name: "github", status: "disconnected", error: failure.message }),
				])
				expect(getMcpServerTools(mcpHub)).toEqual([])

				await vi.advanceTimersByTimeAsync(29_999)
				expect(startTransport).toHaveBeenCalledTimes(1)
				await vi.advanceTimersByTimeAsync(1)
				expect(startTransport).toHaveBeenCalledTimes(2)
				expect(mcpHub.getServers()[0].status).toBe("disconnected")

				await vi.advanceTimersByTimeAsync(30_000)
				expect(startTransport).toHaveBeenCalledTimes(3)
				expect(mcpHub.getServers()[0].status).toBe("connected")
				expect(getMcpServerTools(mcpHub)).toEqual([
					expect.objectContaining({
						function: expect.objectContaining({ name: "mcp--github--get_me" }),
					}),
				])
				await expect(mcpHub.callTool("github", "get_me", {}, "global")).resolves.toEqual({
					content: [{ type: "text", text: "GitHub request succeeded" }],
				})
			},
		)

		it.each(["sse", "streamable-http"])("does not retry %s servers", async (type) => {
			vi.mocked(fs.readFile).mockImplementation(async (file) =>
				JSON.stringify({
					mcpServers: String(file).endsWith("mcp_settings.json")
						? { remote: { type, url: "http://localhost:3000/mcp" } }
						: {},
				}),
			)
			connectClient.mockRejectedValue(new Error("refused"))
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			await vi.advanceTimersByTimeAsync(90_000)
			expect(connectClient).toHaveBeenCalledTimes(1)
			expect((mcpHub as any).reconnectTimers.size).toBe(0)
		})

		it("defers a due retry while another connection operation is running", async () => {
			connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			;(mcpHub as any).isConnecting = true

			await vi.advanceTimersByTimeAsync(30_000)
			expect(startTransport).toHaveBeenCalledTimes(1)
			;(mcpHub as any).isConnecting = false
			await vi.advanceTimersByTimeAsync(30_000)
			expect(startTransport).toHaveBeenCalledTimes(2)
			expect(mcpHub.getServers()[0].status).toBe("connected")
		})

		it("retries with the configuration re-read from the settings file", async () => {
			connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			serverConfig.args = ["run", "-i", "--rm", "github-mcp-server:v2"]

			await vi.advanceTimersByTimeAsync(30_000)
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const lastCall = vi.mocked(stdioModule.StdioClientTransport).mock.calls.at(-1)
			expect(lastCall?.[0].args).toContain("github-mcp-server:v2")
		})

		it("does not revive a configuration replaced while its retry is pending", async () => {
			connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			const replacement = { ...serverConfig, args: ["run", "-i", "--rm", "github-mcp-server:v2"] }
			await mcpHub.updateServerConnections({ github: replacement }, "global")
			expect(startTransport).toHaveBeenCalledTimes(2)

			await vi.advanceTimersByTimeAsync(60_000)
			expect(startTransport).toHaveBeenCalledTimes(2)
			expect(mcpHub.getServers()[0].status).toBe("connected")
		})

		it.each([false, true])("recovers with no registered views when provider released is %s", async (released) => {
			connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
			mockProvider.context!.globalState.update = vi.fn().mockResolvedValue(undefined)
			try {
				mcpHub = await McpServerManager.getInstance(mockProvider.context!, mockProvider as ClineProvider)
				McpServerManager.unregisterProvider(mockProvider as ClineProvider)
				expect(McpServerManager.notifyProviders({ type: "mcpServers", mcpServers: [] })).toBe(false)
				if (released) {
					;(mcpHub as any).providerRef = { deref: () => undefined }
				}

				await vi.advanceTimersByTimeAsync(60_000)
				expect(mcpHub.getServers()[0].status).toBe("connected")
				expect(startTransport).toHaveBeenCalledTimes(2)
			} finally {
				await McpServerManager.cleanup(mockProvider.context!)
			}
		})

		it("follows a settings directory change while the provider is available", async () => {
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			vi.mocked(mockProvider.ensureSettingsDirectoryExists!).mockResolvedValue("/new/settings/path")

			expect(await mcpHub.getMcpSettingsFilePath()).toMatch(/new[\\/]settings[\\/]path[\\/]mcp_settings\.json$/)
		})

		it("retries from the changed settings directory and retains it after the provider is released", async () => {
			connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
			connectClient.mockRejectedValueOnce(new Error("Docker engine is still unavailable"))
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			vi.mocked(mockProvider.ensureSettingsDirectoryExists!).mockResolvedValue("/new/settings/path")
			const replacementConfig = { ...serverConfig, args: ["run", "-i", "--rm", "github-mcp-server:v2"] }
			vi.mocked(fs.readFile)
				.mockClear()
				.mockImplementation(async (file) =>
					JSON.stringify({
						mcpServers: /new[\\/]settings[\\/]path[\\/]mcp_settings\.json$/.test(String(file))
							? { github: replacementConfig }
							: { github: serverConfig },
					}),
				)

			await vi.advanceTimersByTimeAsync(30_000)
			expect(startTransport).toHaveBeenCalledTimes(2)
			expect(mcpHub.getServers()[0].status).toBe("disconnected")
			expect(fs.readFile).toHaveBeenCalledWith(
				expect.stringMatching(/new[\\/]settings[\\/]path[\\/]mcp_settings\.json$/),
				"utf-8",
			)
			;(mcpHub as any).providerRef = { deref: () => undefined }
			vi.mocked(fs.readFile).mockClear()

			await vi.advanceTimersByTimeAsync(30_000)
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			expect(vi.mocked(stdioModule.StdioClientTransport).mock.calls.at(-1)?.[0].args).toContain(
				"github-mcp-server:v2",
			)
			expect(startTransport).toHaveBeenCalledTimes(3)
			expect(mcpHub.getServers()[0].status).toBe("connected")
			expect(getMcpServerTools(mcpHub)).toHaveLength(1)
			expect(fs.readFile).toHaveBeenCalledWith(
				expect.stringMatching(/new[\\/]settings[\\/]path[\\/]mcp_settings\.json$/),
				"utf-8",
			)
		})

		it("uses the last known settings directory once the provider is released", async () => {
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			const ensureSettingsDirectory = vi.mocked(mockProvider.ensureSettingsDirectoryExists!)
			ensureSettingsDirectory.mockResolvedValue("/new/settings/path")
			await mcpHub.getMcpSettingsFilePath()
			;(mcpHub as any).providerRef = { deref: () => undefined }
			ensureSettingsDirectory.mockClear()

			expect(await mcpHub.getMcpSettingsFilePath()).toMatch(/new[\\/]settings[\\/]path[\\/]mcp_settings\.json$/)
			expect(ensureSettingsDirectory).not.toHaveBeenCalled()
		})

		it("keeps retrying when no view accepts updates", async () => {
			vi.mocked(mockProvider.postMessageToWebview!).mockRejectedValue(new Error("no webview"))
			connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			await vi.advanceTimersByTimeAsync(30_000)
			expect(mcpHub.getServers()[0].status).toBe("connected")
		})

		it("keeps a connected server connected after a non-fatal transport error", async () => {
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			await transports[0].onerror?.(new Error("bad JSON line"))
			expect(mcpHub.getServers()[0]).toEqual(expect.objectContaining({ status: "connected" }))
			expect(mcpHub.getServers()[0].errorHistory).toHaveLength(1)
		})

		it("recovers an unexpectedly closed transport without letting stale close events disconnect its replacement", async () => {
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			const originalOnClose = transports[0].onclose

			await originalOnClose?.()
			expect(mcpHub.getServers()[0].status).toBe("disconnected")
			expect(getMcpServerTools(mcpHub)).toEqual([])

			await vi.advanceTimersByTimeAsync(30_000)
			expect(startTransport).toHaveBeenCalledTimes(2)
			expect(mcpHub.getServers()[0].status).toBe("connected")

			await originalOnClose?.()
			await vi.advanceTimersByTimeAsync(30_000)
			expect(startTransport).toHaveBeenCalledTimes(2)
			expect(mcpHub.getServers()[0].status).toBe("connected")
		})

		it("recovers a project server without changing the same-named global server", async () => {
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			const globalConnection = mcpHub.connections[0]
			const projectConfig = { ...serverConfig, args: ["project-server.js"] }
			vi.spyOn(mcpHub as any, "getProjectMcpPath").mockResolvedValue("/project/.roo/mcp.json")
			vi.mocked(fs.readFile).mockImplementation(async (file) =>
				JSON.stringify({
					mcpServers: { github: String(file).endsWith("mcp_settings.json") ? serverConfig : projectConfig },
				}),
			)
			connectClient.mockRejectedValueOnce(new Error("project dependency unavailable"))
			await mcpHub.updateServerConnections({ github: projectConfig }, "project")
			expect(mcpHub.isConnecting).toBe(false)

			await vi.advanceTimersByTimeAsync(30_000)

			expect(mcpHub.connections.find((connection) => connection.server.source === "global")).toBe(
				globalConnection,
			)
			expect(globalConnection.server.status).toBe("connected")
			expect(
				mcpHub.getServers().find((server) => server.source === "project"),
				JSON.stringify(mcpHub.getServers()),
			).toMatchObject({
				status: "connected",
			})
			expect(startTransport).toHaveBeenCalledTimes(3)
		})

		it("ignores a second close and a late error after intentional replacement", async () => {
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			const originalTransport = transports[0]

			await mcpHub.updateServerConnections({ github: { ...serverConfig, args: ["replacement.js"] } }, "global")
			expect(originalTransport.close).toHaveBeenCalledTimes(1)
			const replacement = mcpHub.getServers()[0]
			const snapshot = JSON.parse(JSON.stringify(replacement))

			await originalTransport.onclose?.()
			await originalTransport.onerror?.(new Error("late obsolete error"))
			await vi.advanceTimersByTimeAsync(60_000)

			expect(mcpHub.getServers()[0]).toEqual(snapshot)
			expect(startTransport).toHaveBeenCalledTimes(2)
			expect((mcpHub as any).reconnectTimers.size).toBe(0)
		})

		it("refreshes tools, resources and templates after closure", async () => {
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			const connection = mcpHub.connections[0] as ConnectedMcpConnection
			connection.server.resources = [{ uri: "test://old", name: "old" }]
			connection.server.resourceTemplates = [{ uriTemplate: "test://old/{id}", name: "old" }]
			connectClient.mockImplementationOnce(async () => {
				const replacement = mcpHub.connections[0] as ConnectedMcpConnection
				vi.mocked(replacement.client.request).mockImplementation(async ({ method }: any) => {
					if (method === "tools/list") {
						return { tools: [{ name: "new_tool", inputSchema: { type: "object" } }] }
					}
					if (method === "resources/list") {
						return { resources: [{ uri: "test://new", name: "new" }] }
					}
					return { resourceTemplates: [{ uriTemplate: "test://new/{id}", name: "new" }] }
				})
			})

			await transports[0].onclose?.()
			expect(connection.server).toMatchObject({ tools: [], resources: [], resourceTemplates: [] })
			await vi.advanceTimersByTimeAsync(30_000)

			expect(mcpHub.getServers()[0]).toMatchObject({
				status: "connected",
				tools: [expect.objectContaining({ name: "new_tool" })],
				resources: [{ uri: "test://new", name: "new" }],
				resourceTemplates: [{ uriTemplate: "test://new/{id}", name: "new" }],
			})
			expect(getMcpServerTools(mcpHub)).toEqual([
				expect.objectContaining({ function: expect.objectContaining({ name: "mcp--github--new_tool" }) }),
			])
		})

		it("recovers after a transient settings read failure during a retry", async () => {
			connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			vi.mocked(fs.readFile).mockRejectedValueOnce(new Error("settings temporarily unavailable"))

			await vi.advanceTimersByTimeAsync(30_000)
			expect(startTransport).toHaveBeenCalledTimes(1)
			expect(mcpHub.getServers()[0].error).toContain("settings temporarily unavailable")
			await vi.advanceTimersByTimeAsync(30_000)
			expect(startTransport).toHaveBeenCalledTimes(2)
			expect(mcpHub.getServers()[0].status).toBe("connected")
		})

		it.each(["update", "restart"])(
			"releases the connection flag after a failed %s notification",
			async (operation) => {
				connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
				mcpHub = new McpHub(mockProvider as ClineProvider)
				await mcpHub.waitUntilReady()
				const notify = vi.spyOn(mcpHub as any, "notifyWebviewOfServerChanges")
				const failure = new Error("settings temporarily unavailable")
				if (operation === "restart") {
					notify.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
					connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
				}
				notify.mockRejectedValueOnce(failure)
				const request =
					operation === "update"
						? mcpHub.updateServerConnections(
								{ github: JSON.parse(mcpHub.getServers()[0].config) },
								"global",
							)
						: mcpHub.restartConnection("github", "global")
				const outcome = request.then(
					() => undefined,
					(error: unknown) => error,
				)
				await vi.advanceTimersByTimeAsync(500)
				expect(await outcome).toBe(failure)
				notify.mockRestore()
				const startsBeforeRetry = startTransport.mock.calls.length

				await vi.advanceTimersByTimeAsync(90_000)
				expect(startTransport).toHaveBeenCalledTimes(startsBeforeRetry + 1)
				expect(mcpHub.isConnecting).toBe(false)
				expect(mcpHub.getServers()[0].status).toBe("connected")
			},
		)

		it("notifies both sidebar and editor webviews when the shared connection recovers", async () => {
			connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
			mockProvider.context!.globalState.update = vi.fn().mockResolvedValue(undefined)
			vi.mocked(mockProvider.postMessageToWebview!).mockResolvedValue(undefined)
			const editorProvider: Partial<ClineProvider> = {
				...mockProvider,
				postMessageToWebview: vi.fn().mockResolvedValue(undefined),
			}

			try {
				mcpHub = await McpServerManager.getInstance(mockProvider.context!, mockProvider as ClineProvider)
				await McpServerManager.getInstance(mockProvider.context!, editorProvider as ClineProvider)
				vi.mocked(mockProvider.postMessageToWebview!).mockClear()

				await vi.advanceTimersByTimeAsync(30_000)

				const message = expect.objectContaining({
					type: "mcpServers",
					mcpServers: expect.arrayContaining([
						expect.objectContaining({
							name: "github",
							status: "connected",
							tools: [expect.objectContaining({ name: "get_me" })],
						}),
					]),
				})
				expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(message)
				expect(editorProvider.postMessageToWebview).toHaveBeenCalledWith(message)
			} finally {
				await McpServerManager.cleanup(mockProvider.context!)
			}
		})

		it.each(["disable", "remove", "disable MCP", "dispose"])("cancels pending retries on %s", async (action) => {
			connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			if (action === "disable") {
				serverConfig.disabled = true
				await mcpHub.updateServerConnections({ github: serverConfig }, "global")
			} else if (action === "remove") {
				await mcpHub.updateServerConnections({}, "global")
			} else if (action === "disable MCP") {
				mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: false })
				await mcpHub.handleMcpEnabledChange(false)
			} else {
				await mcpHub.dispose()
			}

			await vi.advanceTimersByTimeAsync(60_000)
			expect(startTransport).toHaveBeenCalledTimes(1)
			expect(getMcpServerTools(mcpHub)).toEqual([])
		})

		it("keeps repeated retry failures quiet while leaving one readable error per failure", async () => {
			const failure = new Error("Docker engine is not available")
			connectClient.mockRejectedValue(failure)
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			vi.mocked(vscode.window.showErrorMessage).mockClear()
			vi.mocked(mockProvider.postMessageToWebview!).mockClear()

			await vi.advanceTimersByTimeAsync(30_000)
			expect(mcpHub.getServers()[0].errorHistory).toHaveLength(1)
			expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({ type: "mcpServers" }),
			)

			await vi.advanceTimersByTimeAsync(60_000)
			expect(startTransport).toHaveBeenCalledTimes(4)
			expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
			expect(mcpHub.getServers()[0]).toEqual(
				expect.objectContaining({ status: "disconnected", error: failure.message }),
			)
		})

		it("disconnects servers when MCP is turned off before the setting is stored", async () => {
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			await mcpHub.handleMcpEnabledChange(false)
			await vi.advanceTimersByTimeAsync(60_000)

			expect(startTransport).toHaveBeenCalledTimes(1)
			expect(mcpHub.getServers().every((server) => server.status !== "connected")).toBe(true)
			expect(getMcpServerTools(mcpHub)).toEqual([])
		})

		it("does not retry a connected server removed while its close event creates a timer", async () => {
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			await mcpHub.updateServerConnections({}, "global")
			expect(transports[0].close).toHaveBeenCalled()
			expect((mcpHub as any).reconnectTimers.size).toBe(0)
			await vi.advanceTimersByTimeAsync(60_000)
			expect(startTransport).toHaveBeenCalledTimes(1)
		})

		it("does not retry when the timer fires while a disable is writing its configuration", async () => {
			connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			let releaseWrite!: () => void
			vi.mocked(safeWriteJson).mockImplementationOnce(
				() => new Promise<void>((resolve) => (releaseWrite = resolve)),
			)

			const toggle = mcpHub.toggleServerDisabled("github", true, "global")
			await vi.advanceTimersByTimeAsync(30_000)
			expect(startTransport).toHaveBeenCalledTimes(1)
			releaseWrite()
			await toggle
			await vi.advanceTimersByTimeAsync(60_000)
			expect(startTransport).toHaveBeenCalledTimes(1)
			expect(mcpHub.getServers()).toEqual([])
		})

		it("keeps the retry promise resolved when the view update after a retry fails", async () => {
			connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			let releaseStart!: () => void
			startTransport.mockImplementationOnce(() => new Promise<void>((resolve) => (releaseStart = resolve)))
			await vi.advanceTimersByTimeAsync(30_000)
			vi.mocked(fs.readFile).mockRejectedValue(new Error("half-edited settings file"))

			const turnOff = mcpHub.handleMcpEnabledChange(false)
			releaseStart()
			await vi.advanceTimersByTimeAsync(200)
			await expect(turnOff).resolves.toBeUndefined()
		})

		it("does not let a project-config cleanup race a retry", async () => {
			connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
			mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()
			let releaseStart!: () => void
			startTransport.mockImplementationOnce(() => new Promise<void>((resolve) => (releaseStart = resolve)))
			await vi.advanceTimersByTimeAsync(30_000)

			const cleanup = (mcpHub as any).cleanupProjectMcpServers()
			expect((mcpHub as any).isConnecting).toBe(true)
			releaseStart()
			await vi.advanceTimersByTimeAsync(200)
			await cleanup
			expect((mcpHub as any).isConnecting).toBe(false)
			const startsAfterCleanup = startTransport.mock.calls.length
			await vi.advanceTimersByTimeAsync(60_000)
			expect(startTransport).toHaveBeenCalledTimes(startsAfterCleanup)
		})

		describe("requests arriving during an in-flight retry", () => {
			let releaseStart: () => void

			beforeEach(async () => {
				connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
				mcpHub = new McpHub(mockProvider as ClineProvider)
				await mcpHub.waitUntilReady()
				startTransport.mockImplementationOnce(() => new Promise<void>((resolve) => (releaseStart = resolve)))
				await vi.advanceTimersByTimeAsync(30_000)
				expect(startTransport).toHaveBeenCalledTimes(2)
			})

			it("waits for an in-flight retry during disposal and cancels all future attempts", async () => {
				const disposal = mcpHub.dispose()
				releaseStart()
				await vi.advanceTimersByTimeAsync(200)
				await disposal

				await vi.advanceTimersByTimeAsync(90_000)
				expect(startTransport).toHaveBeenCalledTimes(2)
				expect(mcpHub.connections).toEqual([])
				expect((mcpHub as any).reconnectTimers.size).toBe(0)
			})

			it("runs a refresh after the retry instead of dropping it", async () => {
				const refresh = mcpHub.refreshAllConnections()
				releaseStart()
				await vi.advanceTimersByTimeAsync(200)
				await refresh

				expect(startTransport).toHaveBeenCalledTimes(3)
				expect(mcpHub.getServers()[0].status).toBe("connected")
			})

			it("does not revive a server removed during the retry", async () => {
				connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
				const remove = mcpHub.updateServerConnections({}, "global")
				releaseStart()
				await vi.advanceTimersByTimeAsync(200)
				await remove

				await vi.advanceTimersByTimeAsync(60_000)
				expect((mcpHub as any).connections).toEqual([])
				expect(startTransport).toHaveBeenCalledTimes(2)
			})

			it("does not disturb a configuration replaced during the retry", async () => {
				connectClient.mockRejectedValueOnce(new Error("Docker engine is not available"))
				const replacement = { ...serverConfig, args: ["run", "-i", "--rm", "github-mcp-server:v2"] }
				const replace = mcpHub.updateServerConnections({ github: replacement }, "global")
				releaseStart()
				await vi.advanceTimersByTimeAsync(200)
				await replace

				await vi.advanceTimersByTimeAsync(60_000)
				expect(startTransport).toHaveBeenCalledTimes(3)
				expect(mcpHub.getServers()[0].status).toBe("connected")
				expect(JSON.parse(mcpHub.getServers()[0].config).args).toContain("github-mcp-server:v2")
			})

			it("leaves a server disabled during the retry disconnected", async () => {
				vi.mocked(fs.writeFile).mockImplementation(async (_file, data) => {
					serverConfig = JSON.parse(String(data)).mcpServers.github
				})
				const disable = mcpHub.toggleServerDisabled("github", true, "global")
				releaseStart()
				await vi.advanceTimersByTimeAsync(200)
				await disable

				await vi.advanceTimersByTimeAsync(60_000)
				const [server] = (mcpHub as any).connections.map((connection: McpConnection) => connection.server)
				expect(server).toEqual(expect.objectContaining({ disabled: true, status: "disconnected" }))
				expect(getMcpServerTools(mcpHub)).toEqual([])
			})

			it("runs a restart after the retry", async () => {
				const restart = mcpHub.restartConnection("github", "global")
				releaseStart()
				await vi.advanceTimersByTimeAsync(1_000)
				await restart

				expect(startTransport).toHaveBeenCalledTimes(3)
				expect(mcpHub.getServers()[0].status).toBe("connected")
			})

			it("leaves the server disconnected when MCP is turned off during the retry", async () => {
				mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: false })
				const disable = mcpHub.handleMcpEnabledChange(false)
				releaseStart()
				await vi.advanceTimersByTimeAsync(200)
				await disable

				await vi.advanceTimersByTimeAsync(60_000)
				expect(startTransport).toHaveBeenCalledTimes(2)
				expect(mcpHub.getServers().every((server) => server.status !== "connected")).toBe(true)
				expect(getMcpServerTools(mcpHub)).toEqual([])
			})
		})
	})

	describe("McpServerManager.notifyProviders", () => {
		it("keeps notifying other views when one view rejects the update", async () => {
			const rejectingProvider = {
				postMessageToWebview: vi.fn().mockRejectedValue(new Error("webview disposed")),
			} as any
			const healthyProvider = { postMessageToWebview: vi.fn().mockResolvedValue(undefined) } as any
			const providers = (McpServerManager as any).providers as Set<ClineProvider>
			providers.add(rejectingProvider)
			providers.add(healthyProvider)
			try {
				const message = { type: "mcpServers" as const, mcpServers: [] }
				expect(McpServerManager.notifyProviders(message)).toBe(true)
				await Promise.resolve()
				expect(rejectingProvider.postMessageToWebview).toHaveBeenCalledWith(message)
				expect(healthyProvider.postMessageToWebview).toHaveBeenCalledWith(message)
			} finally {
				McpServerManager.unregisterProvider(rejectingProvider)
				McpServerManager.unregisterProvider(healthyProvider)
			}
		})
	})

	describe("Windows command wrapping", () => {
		let StdioClientTransport: ReturnType<typeof vi.fn>
		let Client: ReturnType<typeof vi.fn>

		beforeEach(async () => {
			// Reset mocks
			vi.clearAllMocks()

			// Get references to the mocked constructors
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>
			Client = clientModule.Client as ReturnType<typeof vi.fn>

			// Mock Windows platform
			Object.defineProperty(process, "platform", {
				value: "win32",
				writable: true,
				enumerable: true,
				configurable: true,
			})
		})

		it("should wrap commands with cmd.exe on Windows", async () => {
			// Mock StdioClientTransport
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation((config: any) => {
				// Verify that cmd.exe wrapping is applied
				expect(config.command).toBe("cmd.exe")
				expect(config.args).toEqual([
					"/c",
					"npx",
					"-y",
					"@modelcontextprotocol/server-filesystem",
					"/test/path",
				])
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(() => ({
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}))

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-npx-server": {
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-filesystem", "/test/path"],
						},
					},
				}),
			)

			// Initialize servers (this will trigger connectToServer)
			await mcpHub["initializeGlobalMcpServers"]()

			// Verify StdioClientTransport was called with wrapped command
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "cmd.exe",
					args: ["/c", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/test/path"],
				}),
			)
		})

		it("should not wrap commands on non-Windows platforms", async () => {
			// Mock non-Windows platform
			Object.defineProperty(process, "platform", {
				value: "darwin",
				writable: true,
				enumerable: true,
				configurable: true,
			})

			// Mock StdioClientTransport
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation((config: any) => {
				// Verify that no cmd.exe wrapping is applied
				expect(config.command).toBe("npx")
				expect(config.args).toEqual(["-y", "@modelcontextprotocol/server-filesystem", "/test/path"])
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(() => ({
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}))

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-npx-server": {
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-filesystem", "/test/path"],
						},
					},
				}),
			)

			// Initialize servers (this will trigger connectToServer)
			await mcpHub["initializeGlobalMcpServers"]()

			// Verify StdioClientTransport was called without wrapping
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "npx",
					args: ["-y", "@modelcontextprotocol/server-filesystem", "/test/path"],
				}),
			)
		})

		it("should not double-wrap commands that are already cmd.exe", async () => {
			// Mock Windows platform
			Object.defineProperty(process, "platform", {
				value: "win32",
				writable: true,
				enumerable: true,
				configurable: true,
			})

			// Mock StdioClientTransport
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation((config: any) => {
				// Verify that cmd.exe is not double-wrapped
				expect(config.command).toBe("cmd.exe")
				expect(config.args).toEqual(["/c", "echo", "test"])
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(() => ({
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}))

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Mock the config file read with cmd.exe already as command
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-cmd-server": {
							command: "cmd.exe",
							args: ["/c", "echo", "test"],
						},
					},
				}),
			)

			// Initialize servers (this will trigger connectToServer)
			await mcpHub["initializeGlobalMcpServers"]()

			// Verify StdioClientTransport was called without double-wrapping
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "cmd.exe",
					args: ["/c", "echo", "test"],
				}),
			)
		})

		it("should handle npx.ps1 scenario from node version managers", async () => {
			// Mock Windows platform
			Object.defineProperty(process, "platform", {
				value: "win32",
				writable: true,
				enumerable: true,
				configurable: true,
			})

			// Mock StdioClientTransport to simulate the ENOENT error without wrapping
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			let callCount = 0
			StdioClientTransport.mockImplementation((config: any) => {
				callCount++
				// First call would fail with ENOENT if not wrapped
				// Second call should be wrapped with cmd.exe
				if (callCount === 1) {
					// This simulates what would happen without wrapping
					expect(config.command).toBe("cmd.exe")
					expect(config.args[0]).toBe("/c")
					expect(config.args[1]).toBe("npx")
				}
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(() => ({
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}))

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Mock the config file read - simulating fnm/nvm-windows scenario
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-fnm-npx-server": {
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-example"],
							env: {
								// Simulate fnm environment
								FNM_DIR: "C:\\Users\\test\\.fnm",
								FNM_NODE_DIST_MIRROR: "https://nodejs.org/dist",
								FNM_ARCH: "x64",
							},
						},
					},
				}),
			)

			// Initialize servers (this will trigger connectToServer)
			await mcpHub["initializeGlobalMcpServers"]()

			// Verify that the command was wrapped with cmd.exe
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "cmd.exe",
					args: ["/c", "npx", "-y", "@modelcontextprotocol/server-example"],
					env: expect.objectContaining({
						FNM_DIR: "C:\\Users\\test\\.fnm",
						FNM_NODE_DIST_MIRROR: "https://nodejs.org/dist",
						FNM_ARCH: "x64",
					}),
				}),
			)
		})

		it("should handle case-insensitive cmd command check", async () => {
			// Mock Windows platform
			Object.defineProperty(process, "platform", {
				value: "win32",
				writable: true,
				enumerable: true,
				configurable: true,
			})

			// Mock StdioClientTransport
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation((config: any) => {
				// Verify that CMD (uppercase) is not double-wrapped
				expect(config.command).toBe("CMD")
				expect(config.args).toEqual(["/c", "echo", "test"])
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(() => ({
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}))

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Mock the config file read with CMD (uppercase) as command
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-cmd-uppercase-server": {
							command: "CMD",
							args: ["/c", "echo", "test"],
						},
					},
				}),
			)

			// Initialize servers (this will trigger connectToServer)
			await mcpHub["initializeGlobalMcpServers"]()

			// Verify StdioClientTransport was called without double-wrapping
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "CMD",
					args: ["/c", "echo", "test"],
				}),
			)
		})
	})
})
