import { type Static, Type } from "@sinclair/typebox";
import { createCapabilityCatalog } from "../catalog.js";
import { CAPABILITY_LAYERS, defineCapability } from "../contracts.js";
import { defineCapabilityInputSchema, defineCapabilityNoOutputSchema } from "../schema.js";

// 本机或远端由宿主绑定，调用方不能在输入中指定执行者、身份或环境。
const commandRunInputType = Type.Object(
	{
		command: Type.String({ pattern: "\\S" }),
		cwd: Type.String({ pattern: "\\S" }),
		background: Type.Boolean(),
		timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Timeout in seconds." })),
	},
	{ additionalProperties: false },
);

export type CommandRunInput = Readonly<Static<typeof commandRunInputType>>;

export const FOUNDATION_COMMAND_CAPABILITIES = {
	RUN: defineCapability<CommandRunInput, undefined>({
		id: "cap.foundation.tengen.command.run",
		kind: "command",
		layer: CAPABILITY_LAYERS.FOUNDATION,
		version: 1,
		input: defineCapabilityInputSchema(commandRunInputType),
		output: defineCapabilityNoOutputSchema(),
	}),
} as const;

export const FOUNDATION_COMMAND_CAPABILITY_CATALOG = createCapabilityCatalog(
	Object.values(FOUNDATION_COMMAND_CAPABILITIES),
);
