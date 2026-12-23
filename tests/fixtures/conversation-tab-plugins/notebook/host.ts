import type { CanvasHost, WorkspaceTabContext } from "../../../../shared/canvas-plugins.ts";

const linesOf = ({ storage, conversationId }: WorkspaceTabContext) => (storage.get(`lines of ${conversationId}`) as string[] | undefined) ?? [];

/** A workspace tab that keeps the user's lines for each conversation apart. */
const host: CanvasHost = {
  items: {},
  tools: {},
  workspaceTab: {
    perConversation: true,
    state: (context) => ({ conversationId: context.conversationId, lines: linesOf(context) }),
    action(line, context) {
      context.storage.set(`lines of ${context.conversationId}`, [...linesOf(context), String(line)]);
      context.changed();
      return { writtenIn: context.conversationId };
    },
  },
};

export default host;
