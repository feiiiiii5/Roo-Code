import { resolveImageMentions } from "../mentions/resolveImageMentions"
import type { Task } from "../task/Task"
import type { ClineProvider } from "./ClineProvider"

/**
 * Resolves image file mentions in incoming user content.
 * Matches read_file behavior: respects size limits and model capabilities.
 * `task` defaults to the provider's current task, as on the webview path.
 */
export async function resolveIncomingImages(
	provider: ClineProvider,
	payload: { text?: string; images?: string[] },
	task: Task | undefined = provider.getCurrentTask(),
) {
	const state = await provider.getState()

	return resolveImageMentions({
		text: payload.text ?? "",
		images: payload.images,
		cwd: task?.cwd || provider.cwd,
		rooIgnoreController: task?.rooIgnoreController,
		maxImageFileSize: state.maxImageFileSize,
		maxTotalImageSize: state.maxTotalImageSize,
	})
}
