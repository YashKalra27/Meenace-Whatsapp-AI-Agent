import { AgentTool, ToolContext } from './types.js';
import { coreTools } from './core.js';
import { kalvionTools } from './kalvion.js';
import { deskTools } from './desk.js';
import { memoryTools } from './memory.js';
import { reminderTools } from './reminders.js';
import { webTools } from './web.js';
import { userTools } from './users.js';
import { brokerTools } from './brokers.js';
import { ledgerTools } from './ledger.js';
import { saudaTools } from './sauda.js';
import { updateTools } from './updates.js';
import { owner } from '../users/registry.js';

// Every tool Meenace can use. Add a new capability by writing an AgentTool and listing it here.
export const agentTools: AgentTool[] = [
  ...coreTools, ...memoryTools, ...reminderTools, ...webTools, ...kalvionTools, ...deskTools, ...saudaTools, ...updateTools, ...ledgerTools, ...brokerTools, ...userTools
];

export function toolsFor(ctx: ToolContext): AgentTool[] {
  return agentTools.filter(t => !t.ownerOnly || ctx.role === 'owner');
}

export function findTool(name: string): AgentTool | undefined {
  return agentTools.find(t => t.declaration.name === name);
}

// The owner, for callers without a person (admin API, tests)
export function ownerContext(): ToolContext {
  const o = owner();
  return { phone: o?.phone || '', name: o?.name || 'Yash', role: 'owner' };
}

export async function executeTool(name: string, args: Record<string, any>, ctx: ToolContext = ownerContext()): Promise<unknown> {
  const tool = findTool(name);
  if (!tool) return { error: `Unknown tool: ${name}` };
  if (tool.ownerOnly && ctx.role !== 'owner') return { error: 'Only the owner can do that.' };
  try {
    return await tool.run(args, ctx);
  } catch (err: any) {
    return { error: err.message };
  }
}
