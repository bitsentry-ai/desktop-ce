import { z } from 'zod'
import { jsonInputObjectSchema } from '../../shared/json'

export const agentToolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  args: jsonInputObjectSchema,
  thoughtSignature: z.string().optional(),
}).strict()

export type AgentToolCall = z.infer<typeof agentToolCallSchema>
export const agentToolProtocolSchema = z.enum([
  "native_function_calling",
  "mcp",
  "none",
]);
export type AgentToolProtocol = z.infer<typeof agentToolProtocolSchema>
