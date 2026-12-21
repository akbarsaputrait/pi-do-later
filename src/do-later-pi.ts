import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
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
  const integration = new Integration({
    runtime: 'pi',
    profile: getAgentDir,
    active: () => true,
    send: text => pi.sendUserMessage(text, { deliverAs: 'followUp', expandPromptTemplates: false }),
  });
  pi.on('session_start', (_event, ctx) =>
    integration.start(ctx, (callback, delay) => {
      const timer = setTimeout(callback, delay);
      timer.unref();
      return () => clearTimeout(timer);
    }),
  );
  pi.on('session_shutdown', () => integration.stop());
  pi.on('agent_end', (_event, ctx) => integration.refreshed(ctx));
  pi.on('message_start', (event, ctx) => integration.message(ctx, event.message));
  pi.registerCommand(commandName, {
    description: commandDescription,
    getArgumentCompletions: commandCompletions,
    handler: (args, ctx) => integration.command(ctx, args),
  });
  pi.registerTool({
    name: toolName,
    label: 'Schedule prompt',
    description: toolDescription,
    parameters: Type.Object({
      kind: Type.Union(
        toolKinds.map(kind => Type.Literal(kind)),
        { description: toolFieldHelp.kind },
      ),
      prompt: Type.String({ description: toolFieldHelp.prompt }),
      amount: Type.Optional(Type.Number({ description: toolFieldHelp.amount })),
      unit: Type.Optional(
        Type.Union(
          toolUnits.map(unit => Type.Literal(unit)),
          { description: toolFieldHelp.unit },
        ),
      ),
      date: Type.Optional(Type.String({ description: toolFieldHelp.date })),
      timestamp: Type.Optional(Type.String({ description: toolFieldHelp.timestamp })),
      time: Type.Optional(Type.String({ description: toolFieldHelp.time })),
      timeZone: Type.Optional(Type.String({ description: toolFieldHelp.timeZone })),
      day: Type.Optional(
        Type.Union(
          weekdays.map(day => Type.Literal(day)),
          { description: toolFieldHelp.day },
        ),
      ),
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
