import React, { StrictMode, createRef, useEffect } from "react"
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

import SettingsView, { type SettingsViewRef } from "../SettingsView"
import { useExtensionState } from "@src/context/ExtensionStateContext"
import { vscode } from "@src/utils/vscode"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@src/context/ExtensionStateContext", () => ({ useExtensionState: vi.fn() }))
vi.mock("@src/i18n/TranslationContext", () => ({ useAppTranslation: () => ({ t: (key: string) => key }) }))

vi.mock("@src/components/ui", () => ({
	AlertDialog: ({ open, children }: any) => (open ? <div data-testid="alert-dialog">{children}</div> : null),
	AlertDialogContent: ({ children }: any) => <div>{children}</div>,
	AlertDialogTitle: ({ children }: any) => <div>{children}</div>,
	AlertDialogDescription: ({ children }: any) => <div>{children}</div>,
	AlertDialogCancel: ({ children, onClick }: any) => <button onClick={onClick}>{children}</button>,
	AlertDialogAction: ({ children, onClick }: any) => <button onClick={onClick}>{children}</button>,
	AlertDialogHeader: ({ children }: any) => <div>{children}</div>,
	AlertDialogFooter: ({ children }: any) => <div>{children}</div>,
	Button: ({ children, onClick, disabled, ...props }: any) => (
		<button onClick={onClick} disabled={disabled} {...props}>
			{children}
		</button>
	),
	StandardTooltip: ({ children }: any) => <>{children}</>,
	Tooltip: ({ children }: any) => <>{children}</>,
	TooltipProvider: ({ children }: any) => <>{children}</>,
	TooltipTrigger: ({ children }: any) => <>{children}</>,
	TooltipContent: ({ children }: any) => <div>{children}</div>,
}))

vi.mock("@src/components/modes/ModesView", () => ({ default: () => null }))
vi.mock("@src/components/mcp/McpView", () => ({ default: () => null }))
vi.mock("../common/Tab", () => ({
	Tab: ({ children }: any) => <div>{children}</div>,
	TabContent: React.forwardRef<HTMLDivElement, any>(({ children }, ref) => <div ref={ref}>{children}</div>),
	TabHeader: ({ children }: any) => <div>{children}</div>,
	TabList: ({ children }: any) => <div>{children}</div>,
	TabTrigger: React.forwardRef<HTMLButtonElement, any>(({ children }, ref) => <button ref={ref}>{children}</button>),
}))
vi.mock("../ApiConfigManager", () => ({ default: () => null }))

// Mirrors ApiOptions/ModelPicker: automatic mount sync and a user edit button.
vi.mock("../ApiOptions", () => {
	function MockApiOptions({ apiConfiguration, setApiConfigurationField }: any) {
		const missing = apiConfiguration?.modelTemperature === undefined
		useEffect(() => {
			if (missing) setApiConfigurationField("modelTemperature", 0.5, false)
		}, [missing, setApiConfigurationField])
		return (
			<>
				<span data-testid="model-id">{apiConfiguration?.apiModelId}</span>
				<button data-testid="edit-model" onClick={() => setApiConfigurationField("apiModelId", "model-c")}>
					edit
				</button>
				<button
					data-testid="auto-adjust-model"
					onClick={() => setApiConfigurationField("apiModelId", "model-auto", false)}>
					auto
				</button>
				<button
					data-testid="edit-headers"
					onClick={() => setApiConfigurationField("openAiHeaders", { "X-Key": "v" }, true)}>
					headers
				</button>
				<button
					data-testid="sync-headers"
					onClick={() => setApiConfigurationField("openAiHeaders", { "X-Key": "v" }, false)}>
					sync headers
				</button>
			</>
		)
	}
	return { default: MockApiOptions }
})
vi.mock("../NotificationSettings", () => ({
	NotificationSettings: ({ setCachedStateField, soundEnabled }: any) => (
		<>
			<span data-testid="sound-value">{String(soundEnabled)}</span>
			<button data-testid="toggle-sound" onClick={() => setCachedStateField("soundEnabled", true)}>
				sound
			</button>
			<button data-testid="toggle-tts" onClick={() => setCachedStateField("ttsEnabled", true)}>
				tts
			</button>
			<button data-testid="set-tts-speed" onClick={() => setCachedStateField("ttsSpeed", 2)}>
				speed
			</button>
			<button data-testid="set-volume" onClick={() => setCachedStateField("soundVolume", 0.9)}>
				volume
			</button>
		</>
	),
}))
vi.mock("../AutoApproveSettings", () => ({ AutoApproveSettings: () => null }))
vi.mock("../SectionHeader", () => ({ SectionHeader: ({ children }: any) => <div>{children}</div> }))
vi.mock("../Section", () => ({ Section: ({ children }: any) => <div>{children}</div> }))
vi.mock("../CheckpointSettings", () => ({ CheckpointSettings: () => null }))
vi.mock("../ContextManagementSettings", () => ({ ContextManagementSettings: () => null }))
vi.mock("../TerminalSettings", () => ({ TerminalSettings: () => null }))
vi.mock("../ExperimentalSettings", () => ({ ExperimentalSettings: () => null }))
vi.mock("../LanguageSettings", () => ({ LanguageSettings: () => null }))
vi.mock("../About", () => ({ About: () => null }))
vi.mock("../PromptsSettings", () => ({ default: () => null }))
vi.mock("../SlashCommandsSettings", () => ({ SlashCommandsSettings: () => null }))
vi.mock("../SkillsSettings", () => ({ SkillsSettings: () => null }))
vi.mock("../UISettings", () => ({ UISettings: () => null }))
vi.mock("../SettingsSearch", () => ({ SettingsSearch: () => null }))

const baseState = (overrides: Record<string, unknown> = {}) => ({
	currentApiConfigName: "shared",
	listApiConfigMeta: [],
	uriScheme: "vscode",
	settingsImportedAt: undefined,
	apiConfiguration: { apiProvider: "openai", apiModelId: "model-a" },
	soundEnabled: false,
	experiments: {},
	customSupportPrompts: {},
	...overrides,
})

const postedMessages = () => vi.mocked(vscode.postMessage).mock.calls.map(([message]) => message as any)

function renderSettings(initialSection: string) {
	const queryClient = new QueryClient()
	const settingsRef = createRef<SettingsViewRef>()
	let section = initialSection
	const tree = () => (
		<StrictMode>
			<QueryClientProvider client={queryClient}>
				<SettingsView ref={settingsRef} onDone={vi.fn()} targetSection={section} />
			</QueryClientProvider>
		</StrictMode>
	)
	const view = render(tree())
	return {
		settingsRef,
		rerenderWith: (state: object) =>
			act(() => {
				vi.mocked(useExtensionState).mockReturnValue(state as any)
				view.rerender(tree())
			}),
		showSection: (name: string) =>
			act(() => {
				section = name
				view.rerender(tree())
			}),
	}
}

const isSaveDisabled = () => (screen.getByTestId("save-button") as HTMLButtonElement).disabled

describe("SettingsView save with another view's profile edit", () => {
	beforeEach(() => {
		vi.mocked(vscode.postMessage).mockClear()
		vi.mocked(useExtensionState).mockReturnValue(baseState() as any)
	})

	it("an automatic profile sync does not re-send a stale profile over another view's save", async () => {
		const { rerenderWith } = renderSettings("notifications")
		await waitFor(() => expect(screen.getByTestId("toggle-sound")).toBeInTheDocument())

		// View A saved model-b on the shared profile; this view re-receives it.
		rerenderWith(baseState({ apiConfiguration: { apiProvider: "openai", apiModelId: "model-b" } }))

		fireEvent.click(screen.getByTestId("toggle-sound"))
		fireEvent.click(screen.getByTestId("save-button"))

		const messages = postedMessages()
		expect(messages.find((message) => message.type === "upsertApiConfiguration")).toBeUndefined()
		expect(messages.find((message) => message.type === "updateSettings")?.updatedSettings).toEqual({
			soundEnabled: true,
		})
		expect(messages.find((message) => message.type === "debugSetting")).toBeUndefined()
	})

	it("saves a debounced header edit only when it arrives as a user call", async () => {
		// The header editor's mount-time sync has already stored empty headers.
		vi.mocked(useExtensionState).mockReturnValue(
			baseState({ apiConfiguration: { apiProvider: "openai", apiModelId: "model-a", openAiHeaders: {} } }) as any,
		)
		renderSettings("providers")
		await waitFor(() => expect(screen.getByTestId("edit-headers")).toBeInTheDocument())

		fireEvent.click(screen.getByTestId("sync-headers"))
		expect(isSaveDisabled()).toBe(true)

		fireEvent.click(screen.getByTestId("edit-headers"))
		fireEvent.click(screen.getByTestId("save-button"))

		const upsert = postedMessages().find((message) => message.type === "upsertApiConfiguration")
		expect(upsert?.apiConfiguration).toMatchObject({ openAiHeaders: { "X-Key": "v" } })
	})

	it("a stale re-post after saving keeps an automatically adjusted field that the save sent", async () => {
		const { rerenderWith } = renderSettings("providers")
		await waitFor(() => expect(screen.getByTestId("auto-adjust-model")).toBeInTheDocument())

		fireEvent.click(screen.getByTestId("auto-adjust-model"))
		fireEvent.click(screen.getByTestId("edit-headers"))
		fireEvent.click(screen.getByTestId("save-button"))
		const upsert = postedMessages().find((message) => message.type === "upsertApiConfiguration")
		expect(upsert?.apiConfiguration).toMatchObject({ apiModelId: "model-auto" })

		// A post sent before the save still carries the old model.
		rerenderWith(baseState({ terminalCommandDelay: 50 }))
		expect(screen.getByTestId("model-id")).toHaveTextContent("model-auto")
	})

	it("a newer save from another view replaces an automatically adjusted field", async () => {
		const { rerenderWith } = renderSettings("providers")
		await waitFor(() => expect(screen.getByTestId("auto-adjust-model")).toBeInTheDocument())

		fireEvent.click(screen.getByTestId("auto-adjust-model"))
		expect(screen.getByTestId("model-id")).toHaveTextContent("model-auto")
		rerenderWith(baseState({ apiConfiguration: { apiProvider: "openai", apiModelId: "model-new" } }))
		expect(screen.getByTestId("model-id")).toHaveTextContent("model-new")

		fireEvent.click(screen.getByTestId("edit-headers"))
		fireEvent.click(screen.getByTestId("save-button"))
		const upsert = postedMessages().find((message) => message.type === "upsertApiConfiguration")
		expect(upsert?.apiConfiguration).toMatchObject({ apiModelId: "model-new", openAiHeaders: { "X-Key": "v" } })
	})

	it("leaving after only automatic adjustments shows no Unsaved Changes prompt", async () => {
		const { settingsRef, rerenderWith } = renderSettings("providers")
		await waitFor(() => expect(screen.getByTestId("auto-adjust-model")).toBeInTheDocument())

		fireEvent.click(screen.getByTestId("auto-adjust-model"))
		fireEvent.click(screen.getByTestId("sync-headers"))
		rerenderWith(baseState({ apiConfiguration: { apiProvider: "openai", apiModelId: "model-new" } }))

		const leave = vi.fn()
		act(() => settingsRef.current?.checkUnsaveChanges(leave))
		expect(leave).toHaveBeenCalledTimes(1)
		expect(screen.queryByTestId("alert-dialog")).toBeNull()
		expect(isSaveDisabled()).toBe(true)
	})

	it("unrelated re-posts while a task streams keep the saved value on screen", async () => {
		const { rerenderWith } = renderSettings("notifications")
		await waitFor(() => expect(screen.getByTestId("toggle-sound")).toBeInTheDocument())

		fireEvent.click(screen.getByTestId("toggle-sound"))
		fireEvent.click(screen.getByTestId("save-button"))
		// Chat updates change no mergeable setting; the delayed settings post still carries the old value.
		for (let iter = 0; iter < 6; iter++) {
			rerenderWith(baseState({ clineMessages: [{ ts: iter }] }))
		}
		rerenderWith(baseState({ soundEnabled: false }))

		expect(screen.getByTestId("sound-value")).toHaveTextContent("true")
	})

	it("partial echoes of a multi-key save keep the new profile value on screen", async () => {
		const { rerenderWith, showSection } = renderSettings("notifications")
		await waitFor(() => expect(screen.getByTestId("toggle-sound")).toBeInTheDocument())

		fireEvent.click(screen.getByTestId("toggle-sound"))
		fireEvent.click(screen.getByTestId("toggle-tts"))
		fireEvent.click(screen.getByTestId("set-tts-speed"))
		fireEvent.click(screen.getByTestId("set-volume"))
		showSection("providers")
		await waitFor(() => expect(screen.getByTestId("edit-model")).toBeInTheDocument())
		fireEvent.click(screen.getByTestId("edit-model"))
		fireEvent.click(screen.getByTestId("save-button"))

		const echoes: Record<string, unknown>[] = [
			{ soundEnabled: true },
			{ soundEnabled: true, ttsEnabled: true },
			{ soundEnabled: true, ttsEnabled: true, ttsSpeed: 2 },
			{ soundEnabled: true, ttsEnabled: true, ttsSpeed: 2, soundVolume: 0.9 },
			{ soundEnabled: true, ttsEnabled: true, ttsSpeed: 2, soundVolume: 0.9 },
		]
		for (const [index, echo] of echoes.entries()) {
			// Each echo also carries a stale model and a changed field that has no pending save.
			const apiConfiguration = { apiProvider: "openai", apiModelId: "model-a", openAiBaseUrl: `u${index}` }
			rerenderWith(baseState({ ...echo, apiConfiguration }))
			expect(screen.getByTestId("model-id")).toHaveTextContent("model-c")
		}
	})

	it("stops protecting a save the extension never echoes", async () => {
		const { rerenderWith } = renderSettings("notifications")
		await waitFor(() => expect(screen.getByTestId("toggle-sound")).toBeInTheDocument())

		fireEvent.click(screen.getByTestId("toggle-sound"))
		fireEvent.click(screen.getByTestId("save-button"))
		// The save was rejected: every re-post keeps the old value.
		for (let iter = 0; iter < 5; iter++) rerenderWith(baseState({ terminalCommandDelay: iter }))
		vi.mocked(vscode.postMessage).mockClear()

		fireEvent.click(screen.getByTestId("toggle-sound"))
		fireEvent.click(screen.getByTestId("save-button"))
		expect(postedMessages().find((message) => message.type === "updateSettings")?.updatedSettings).toEqual({
			soundEnabled: true,
		})
	})

	it("still upserts the profile after a user edit", async () => {
		renderSettings("providers")
		await waitFor(() => expect(screen.getByTestId("edit-model")).toBeInTheDocument())

		fireEvent.click(screen.getByTestId("edit-model"))
		fireEvent.click(screen.getByTestId("save-button"))

		const upsert = postedMessages().find((message) => message.type === "upsertApiConfiguration")
		expect(upsert?.apiConfiguration).toMatchObject({ apiModelId: "model-c" })
	})

	it("a stale re-post between the save messages does not revert the just-saved value", async () => {
		const { rerenderWith } = renderSettings("notifications")
		await waitFor(() => expect(screen.getByTestId("toggle-sound")).toBeInTheDocument())

		fireEvent.click(screen.getByTestId("toggle-sound"))
		fireEvent.click(screen.getByTestId("save-button"))
		// Re-post carrying the old value, then an unrelated shared change.
		rerenderWith(baseState({ soundEnabled: false, terminalCommandDelay: 50 }))
		vi.mocked(vscode.postMessage).mockClear()

		fireEvent.click(screen.getByTestId("toggle-sound"))
		expect((screen.getByTestId("save-button") as HTMLButtonElement).disabled).toBe(true)
	})
})
