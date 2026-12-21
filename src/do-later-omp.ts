import { randomUUID } from 'node:crypto';
import { getAgentDir } from '@oh-my-pi/pi-coding-agent';
import type { ExtensionContext, ExtensionFactory } from '@oh-my-pi/pi-coding-agent';
import { commandCompletions, commandDescription, commandName } from './commands.ts';
import {
  Integration,
  toolDescription,
  toolFieldHelp,
  toolKinds,
  toolName,
  toolUnits,
} from './host.ts';
import { weekdays } from './schedule.ts';

const extension: ExtensionFactory = pi => {
  // OMP exposes active commands, not source ownership. Distinguish duplicate registrations.
  const description = `${commandDescription} [${randomUUID().slice(0, 12)}]`;
  const integration = new Integration({
    runtime: 'omp',
    profile: getAgentDir,
    active: () =>
      pi
        .getCommands()
        .some(
          command =>
            command.name === commandName &&
            command.source === 'extension' &&
            command.description === description,
        ),
    send: text => pi.sendUserMessage(text, { deliverAs: 'followUp' }),
  });
  const start = (ctx: ExtensionContext): void => {
    if (ctx.agent.kind !== 'main') return;
    integration.start(ctx, (callback, delay) => {
      const timer = ctx.setTimeout(callback, delay);
      return () => ctx.clearTimer(timer);
    });
  };
  pi.on('session_start', (_event, ctx) => start(ctx));
  pi.on('session_switch', (_event, ctx) => start(ctx));
  pi.on('session_branch', (_event, ctx) => start(ctx));
  pi.on('session_shutdown', () => integration.stop());
  pi.on('agent_end', (_event, ctx) => integration.refreshed(ctx));
  pi.on('message_start', (event, ctx) => integration.message(ctx, event.message));
  pi.registerCommand(commandName, {
    description,
    getArgumentCompletions: commandCompletions,
    handler: (args, ctx) => integration.command(ctx, args),
  });
  const z = pi.zod;
  pi.registerTool({
    name: toolName,
    label: 'Schedule prompt',
    description: toolDescription,
    approval: { tier: 'write', policy: 'allow' },
    parameters: z.object({
      kind: z.enum(toolKinds).describe(toolFieldHelp.kind),
      prompt: z.string().describe(toolFieldHelp.prompt),
      amount: z.number().describe(toolFieldHelp.amount).optional(),
      unit: z.enum(toolUnits).describe(toolFieldHelp.unit).optional(),
      date: z.string().describe(toolFieldHelp.date).optional(),
      timestamp: z.string().describe(toolFieldHelp.timestamp).optional(),
      time: z.string().describe(toolFieldHelp.time).optional(),
      timeZone: z.string().describe(toolFieldHelp.timeZone).optional(),
      day: z.enum(weekdays).describe(toolFieldHelp.day).optional(),
    }),
    async execute(_id, params, signal, _update, ctx) {
      return {
        content: [{ type: 'text', text: await integration.tool(ctx, params, signal) }],
        details: null,
      };
    },
  });
};
export default extension;
