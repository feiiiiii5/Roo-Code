# Roo Code API

The Roo Code extension exposes an API that can be used by other extensions.
To use this API in your extension:

1. Install `@roo-code/types` with npm, pnpm, or yarn.
2. Import the `RooCodeAPI` type.
3. Load the extension API.

```typescript
import { RooCodeAPI } from "@roo-code/types"

const extension = vscode.extensions.getExtension<RooCodeAPI>("RooVeterinaryInc.roo-cline")

if (!extension?.isActive) {
	throw new Error("Extension is not activated")
}

const api = extension.exports

if (!api) {
	throw new Error("API is not available")
}

// Start a task with a message; keep its id for controls.
const taskId = await api.startNewTask({ text: "Hello, Roo Code API! Let's make a new project..." })

await api.sendMessage(taskId, "Can you fix the @problems?")

// Answer the pending question, e.g. approve or deny tool use.
const result = await api.answerAsk(taskId, "approve")

if (!result.ok) {
	console.log(result.error.code, result.error.message)
}
```

Task controls require a task id and return outcomes instead of throwing.
`pressPrimaryButton()` and `pressSecondaryButton()` were removed; use `answerAsk()`.

**NOTE:** To ensure that the `RooVeterinaryInc.roo-cline` extension is activated before your extension, add it to the `extensionDependencies` in your `package.json`:

```json
"extensionDependencies": ["RooVeterinaryInc.roo-cline"]
```

For detailed information on the available methods and their usage, refer to the `roo-code.d.ts` file.
