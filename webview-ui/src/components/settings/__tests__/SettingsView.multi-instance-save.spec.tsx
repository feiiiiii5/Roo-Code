import React, { StrictMode, useEffect } from "react"
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

import SettingsView from "../SettingsView"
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
				<button data-testid="edit-model" onClick={() => setApiConfigurationField("apiModelId", "model-c")}>
					edit
				</button>
				<button
					data-testid="edit-headers"
					onClick={() => setApiConfigurationField("openAiHeaders", { "X-Key": "v" }, false)}>
					headers
				</button>
			</>
		)
	}
	return { default: MockApiOptions }
})
vi.mock("../NotificationSettings", () => ({
	NotificationSettings: ({ setCachedStateField }: any) => (
		<button data-testid="toggle-sound" onClick={() => setCachedStateField("soundEnabled", true)}>
			sound
		</button>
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

function renderSettings(targetSection: string) {
	const queryClient = new QueryClient()
	const tree = () => (
		<StrictMode>
			<QueryClientProvider client={queryClient}>
				<SettingsView onDone={vi.fn()} targetSection={targetSection} />
			</QueryClientProvider>
		</StrictMode>
	)
	const view = render(tree())
	return {
		rerenderWith: (state: object) =>
			act(() => {
				vi.mocked(useExtensionState).mockReturnValue(state as any)
				view.rerender(tree())
			}),
	}
}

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

	it("saves a debounced header edit that arrives as a non-user call", async () => {
		// The header editor's mount-time sync has already stored empty headers.
		vi.mocked(useExtensionState).mockReturnValue(
			baseState({ apiConfiguration: { apiProvider: "openai", apiModelId: "model-a", openAiHeaders: {} } }) as any,
		)
		renderSettings("providers")
		await waitFor(() => expect(screen.getByTestId("edit-headers")).toBeInTheDocument())

		fireEvent.click(screen.getByTestId("edit-headers"))
		fireEvent.click(screen.getByTestId("save-button"))

		const upsert = postedMessages().find((message) => message.type === "upsertApiConfiguration")
		expect(upsert?.apiConfiguration).toMatchObject({ openAiHeaders: { "X-Key": "v" } })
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
