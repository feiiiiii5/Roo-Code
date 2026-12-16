import { z } from "zod"

import { type TaskEvent, taskEventSchema } from "./events.js"
import { rooCodeSettingsSchema } from "./global-settings.js"
import { clineAskSchema } from "./message.js"
import { TaskStatus } from "./task.js"

/**
 * IpcMessageType
 */

export enum IpcMessageType {
	Connect = "Connect",
	Disconnect = "Disconnect",
	Ack = "Ack",
	TaskCommand = "TaskCommand",
	TaskEvent = "TaskEvent",
	TaskCommandResult = "TaskCommandResult",
}

/**
 * IpcOrigin
 */

export enum IpcOrigin {
	Client = "client",
	Server = "server",
}

/**
 * Ack
 */

export const ackSchema = z.object({
	clientId: z.string(),
	pid: z.number(),
	ppid: z.number(),
})

export type Ack = z.infer<typeof ackSchema>

/**
 * TaskCommandName
 */

export enum TaskCommandName {
	StartNewTask = "StartNewTask",
	CancelTask = "CancelTask",
	CloseTask = "CloseTask",
	ResumeTask = "ResumeTask",
	SendMessage = "SendMessage",
	GetCommands = "GetCommands",
	GetModes = "GetModes",
	GetModels = "GetModels",
	DeleteQueuedMessage = "DeleteQueuedMessage",
	AnswerAsk = "AnswerAsk",
	ClearTask = "ClearTask",
	GetTaskStatus = "GetTaskStatus",
	GetTaskStack = "GetTaskStack",
	IsTaskReady = "IsTaskReady",
}

/**
 * Commands that act on, or report about, one named task. Each requires `data.taskId`.
 */
export const taskScopedCommandNames: readonly TaskCommandName[] = [
	TaskCommandName.CancelTask,
	TaskCommandName.ResumeTask,
	TaskCommandName.SendMessage,
	TaskCommandName.DeleteQueuedMessage,
	TaskCommandName.AnswerAsk,
	TaskCommandName.ClearTask,
	TaskCommandName.GetTaskStatus,
	TaskCommandName.GetTaskStack,
	TaskCommandName.IsTaskReady,
]

export function isTaskScopedCommandName(name: unknown): name is TaskCommandName {
	return (taskScopedCommandNames as readonly unknown[]).includes(name)
}

export const taskAnswers = [
	"approve",
	"deny",
	"retry",
	"terminalContinue",
	"terminalAbort",
	"resume",
	"message",
] as const

export const taskAnswerSchema = z.enum(taskAnswers)

export type TaskAnswer = z.infer<typeof taskAnswerSchema>

const taskTargetSchema = z.object({
	taskId: z.string().min(1),
	requestId: z.string().optional(),
})

/**
 * TaskCommand
 */

export const taskCommandSchema = z.discriminatedUnion("commandName", [
	z.object({
		commandName: z.literal(TaskCommandName.StartNewTask),
		data: z.object({
			configuration: rooCodeSettingsSchema,
			text: z.string(),
			images: z.array(z.string()).optional(),
			newTab: z.boolean().optional(),
		}),
	}),
	z.object({
		commandName: z.literal(TaskCommandName.CancelTask),
		data: taskTargetSchema,
	}),
	z.object({
		commandName: z.literal(TaskCommandName.CloseTask),
	}),
	z.object({
		commandName: z.literal(TaskCommandName.ResumeTask),
		data: taskTargetSchema,
	}),
	z.object({
		commandName: z.literal(TaskCommandName.SendMessage),
		data: taskTargetSchema.extend({
			text: z.string().optional(),
			images: z.array(z.string()).optional(),
		}),
	}),
	z.object({
		commandName: z.literal(TaskCommandName.GetCommands),
	}),
	z.object({
		commandName: z.literal(TaskCommandName.GetModes),
	}),
	z.object({
		commandName: z.literal(TaskCommandName.GetModels),
	}),
	z.object({
		commandName: z.literal(TaskCommandName.DeleteQueuedMessage),
		data: taskTargetSchema.extend({ messageId: z.string().min(1) }),
	}),
	z.object({
		commandName: z.literal(TaskCommandName.AnswerAsk),
		data: taskTargetSchema.extend({
			answer: taskAnswerSchema,
			text: z.string().optional(),
			images: z.array(z.string()).optional(),
		}),
	}),
	z.object({
		commandName: z.literal(TaskCommandName.ClearTask),
		data: taskTargetSchema,
	}),
	z.object({
		commandName: z.literal(TaskCommandName.GetTaskStatus),
		data: taskTargetSchema,
	}),
	z.object({
		commandName: z.literal(TaskCommandName.GetTaskStack),
		data: taskTargetSchema,
	}),
	z.object({
		commandName: z.literal(TaskCommandName.IsTaskReady),
		data: taskTargetSchema,
	}),
])

export type TaskCommand = z.infer<typeof taskCommandSchema>

/**
 * TaskCommandResult
 */

export enum TaskCommandErrorCode {
	TaskIdRequired = "TaskIdRequired",
	TaskNotFound = "TaskNotFound",
	TaskUnavailable = "TaskUnavailable",
	ActionNotApplicable = "ActionNotApplicable",
	InvalidInput = "InvalidInput",
}

export const taskStatusResultSchema = z.object({
	status: z.nativeEnum(TaskStatus),
	pendingAsk: clineAskSchema.optional(),
})

export const taskStackResultSchema = z.object({
	rootTaskId: z.string().optional(),
	parentTaskId: z.string().optional(),
	taskId: z.string(),
})

export const taskReadyResultSchema = z.object({ ready: z.boolean() })

export const taskReopenedResultSchema = z.object({ reopened: z.literal(true) })

export type TaskStatusResult = z.infer<typeof taskStatusResultSchema>
export type TaskStackResult = z.infer<typeof taskStackResultSchema>
export type TaskReadyResult = z.infer<typeof taskReadyResultSchema>
export type TaskReopenedResult = z.infer<typeof taskReopenedResultSchema>

export const taskCommandOutcomeSchema = z.union([
	z.object({
		taskId: z.string().optional(),
		ok: z.literal(true),
		result: z
			.union([taskStatusResultSchema, taskStackResultSchema, taskReadyResultSchema, taskReopenedResultSchema])
			.optional(),
	}),
	z.object({
		taskId: z.string().optional(),
		ok: z.literal(false),
		error: z.object({ code: z.nativeEnum(TaskCommandErrorCode), message: z.string() }),
	}),
])

/**
 * Outcome of a task-scoped command, without the IPC correlation fields.
 */
export type TaskCommandOutcome = z.infer<typeof taskCommandOutcomeSchema>

export const taskCommandResultSchema = z.intersection(
	z.object({ requestId: z.string().optional(), commandName: z.string() }),
	taskCommandOutcomeSchema,
)

export type TaskCommandResult = z.infer<typeof taskCommandResultSchema>

/**
 * IpcMessage
 */

export const ipcMessageSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal(IpcMessageType.Ack),
		origin: z.literal(IpcOrigin.Server),
		data: ackSchema,
	}),
	z.object({
		type: z.literal(IpcMessageType.TaskCommand),
		origin: z.literal(IpcOrigin.Client),
		clientId: z.string(),
		data: taskCommandSchema,
	}),
	z.object({
		type: z.literal(IpcMessageType.TaskEvent),
		origin: z.literal(IpcOrigin.Server),
		relayClientId: z.string().optional(),
		data: taskEventSchema,
	}),
	z.object({
		type: z.literal(IpcMessageType.TaskCommandResult),
		origin: z.literal(IpcOrigin.Server),
		data: taskCommandResultSchema,
	}),
])

export type IpcMessage = z.infer<typeof ipcMessageSchema>

/**
 * IpcClientEvents
 */

export type IpcClientEvents = {
	[IpcMessageType.Connect]: []
	[IpcMessageType.Disconnect]: []
	[IpcMessageType.Ack]: [data: Ack]
	[IpcMessageType.TaskCommand]: [data: TaskCommand]
	[IpcMessageType.TaskEvent]: [data: TaskEvent]
	[IpcMessageType.TaskCommandResult]: [data: TaskCommandResult]
}

/**
 * IpcServerEvents
 */

export type IpcServerEvents = {
	[IpcMessageType.Connect]: [clientId: string]
	[IpcMessageType.Disconnect]: [clientId: string]
	[IpcMessageType.TaskCommand]: [clientId: string, data: TaskCommand]
	[IpcMessageType.TaskEvent]: [relayClientId: string | undefined, data: TaskEvent]
}
