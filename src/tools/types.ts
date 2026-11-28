import { FunctionDeclaration } from '@google/genai';

// Who a tool is running for. Memory, reminders, alerts and confirmations are per person.
export interface ToolContext {
  phone: string;
  name: string;
  role: 'owner' | 'member';
}

// One capability Gemini can call. `declaration` is what the model sees; `run` executes it.
// Return plain JSON. Return { error } instead of throwing for problems the model should explain.
// `ownerOnly` tools are not offered to members at all.
export interface AgentTool {
  declaration: FunctionDeclaration;
  ownerOnly?: boolean;
  run(args: Record<string, any>, ctx: ToolContext): Promise<unknown>;
}
