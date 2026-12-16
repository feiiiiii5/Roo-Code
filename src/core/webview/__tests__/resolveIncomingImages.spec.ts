import { resolveImageMentions } from "../../mentions/resolveImageMentions"
import type { Task } from "../../task/Task"
import type { ClineProvider } from "../ClineProvider"
import { resolveIncomingImages } from "../resolveIncomingImages"

vi.mock("../../mentions/resolveImageMentions", () => ({ resolveImageMentions: vi.fn() }))

function setup() {
	const currentTask = { cwd: "/sidebar", rooIgnoreController: { source: "sidebar" } }
	const provider = {
		cwd: "/workspace",
		getCurrentTask: vi.fn().mockReturnValue(currentTask),
		getState: vi.fn().mockResolvedValue({ maxImageFileSize: 5, maxTotalImageSize: 20 }),
	}
	const resolved = { text: "resolved", images: ["data:image/png;base64,AA"] }
	vi.mocked(resolveImageMentions).mockResolvedValue(resolved)
	return { provider, resolved }
}

beforeEach(() => vi.clearAllMocks())

describe("resolveIncomingImages", () => {
	it("uses the explicitly routed task rather than the provider's current task", async () => {
		const { provider, resolved } = setup()
		const task = { cwd: "/tab", rooIgnoreController: { source: "tab" } } as unknown as Task
		const payload = { text: " see @/image.png ", images: ["existing-image"] }

		expect(await resolveIncomingImages(provider as unknown as ClineProvider, payload, task)).toBe(resolved)
		expect(provider.getCurrentTask).not.toHaveBeenCalled()
		expect(resolveImageMentions).toHaveBeenCalledWith({
			...payload,
			cwd: "/tab",
			rooIgnoreController: task.rooIgnoreController,
			maxImageFileSize: 5,
			maxTotalImageSize: 20,
		})
	})

	it("defaults to the current task for the manual webview path", async () => {
		const { provider } = setup()
		await resolveIncomingImages(provider as unknown as ClineProvider, {})
		expect(provider.getCurrentTask).toHaveBeenCalledOnce()
		expect(resolveImageMentions).toHaveBeenCalledWith(
			expect.objectContaining({
				text: "",
				images: undefined,
				cwd: "/sidebar",
				rooIgnoreController: { source: "sidebar" },
			}),
		)
	})

	it("uses the provider workspace when there is no current task", async () => {
		const { provider } = setup()
		provider.getCurrentTask.mockReturnValue(undefined)
		await resolveIncomingImages(provider as unknown as ClineProvider, {})
		expect(resolveImageMentions).toHaveBeenCalledWith(
			expect.objectContaining({
				cwd: "/workspace",
				rooIgnoreController: undefined,
			}),
		)
	})

	it("propagates resolution failures without claiming successful delivery", async () => {
		const { provider } = setup()
		const error = new Error("image read failed")
		vi.mocked(resolveImageMentions).mockRejectedValueOnce(error)
		await expect(resolveIncomingImages(provider as unknown as ClineProvider, {})).rejects.toBe(error)
	})
})
