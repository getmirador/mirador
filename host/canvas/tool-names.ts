export { canvasToolName, USE_TOOL_TOOL } from "../../shared/tool-title.ts";
import { ROOM_CANVAS_TOOL, ROOM_HISTORY_TOOL, ROOM_REACT_TOOL, ROOM_TAG_TOOL } from "../../shared/rooms.ts";
import { ROOM_EDIT_TOOL, ROOM_READ_TOOL, ROOM_RUN_TOOL } from "../../shared/room-workspace.ts";
import { USE_TOOL_TOOL } from "../../shared/tool-title.ts";

export const USAGE_STATS_TOOL = "usage_stats";
export const PLAN_USAGE_TOOL = "plan_usage";
export const PLAN_USAGE_ALERT_TOOL = "plan_usage_alert";
export const PROFILES_TOOL = "profiles";
export const TITLE_CONVERSATION_TOOL = "title_conversation";
export const LAND_TOOL = "land";
export const GENERATE_IMAGE_TOOL = "generate_image";
export const EDIT_IMAGE_TOOL = "edit_image";
export const UPSCALE_IMAGE_TOOL = "upscale_image";
export const MASK_IMAGE_TOOL = "mask_image";
export const GENERATE_VIDEO_TOOL = "generate_video";
export const UPSCALE_VIDEO_TOOL = "upscale_video";
export const GENERATE_AUDIO_TOOL = "generate_audio";
export const GENERATE_3D_TOOL = "generate_3d";
export const COMPUTER_APPS_TOOL = "computer_apps";
export const COMPUTER_OPEN_TOOL = "computer_open";
export const COMPUTER_LOOK_TOOL = "computer_look";
export const COMPUTER_ACT_TOOL = "computer_act";
/** Brings a plugin that loads on request into the conversation: its instructions, and the names of its tools, which run through use_tool. */
export const PLUGIN_LOAD_TOOL = "plugin_load";

/** Answers with the guide a plugin's plugin.json names: how to work with the plugin, at more length than its line of the instructions. */
export const PLUGIN_GUIDE_TOOL = "plugin_guide";

export const MEDIA_CANVAS_TOOLS = [
  GENERATE_IMAGE_TOOL,
  EDIT_IMAGE_TOOL,
  UPSCALE_IMAGE_TOOL,
  MASK_IMAGE_TOOL,
  GENERATE_VIDEO_TOOL,
  UPSCALE_VIDEO_TOOL,
  GENERATE_AUDIO_TOOL,
  GENERATE_3D_TOOL,
];

/** They ask the user themselves, once per app, so the agent's own prompt for the tool would only ask twice. */
export const COMPUTER_CANVAS_TOOLS = [COMPUTER_APPS_TOOL, COMPUTER_OPEN_TOOL, COMPUTER_LOOK_TOOL, COMPUTER_ACT_TOOL];

/** None of them changes files or runs commands for the agent, so none is worth a permission prompt. */
export const PRE_ALLOWED_CANVAS_TOOLS = ["show", "ask", "when_done", USAGE_STATS_TOOL, PLAN_USAGE_TOOL, PLAN_USAGE_ALERT_TOOL, PROFILES_TOOL, TITLE_CONVERSATION_TOOL, USE_TOOL_TOOL, PLUGIN_GUIDE_TOOL, ROOM_HISTORY_TOOL, ROOM_CANVAS_TOOL, ROOM_TAG_TOOL, ROOM_REACT_TOOL];

/** What a conversation's own agent runs without its own prompt: what changes nothing, and what asks the user itself. */
export const UNPROMPTED_CANVAS_TOOLS = [...PRE_ALLOWED_CANVAS_TOOLS, ...COMPUTER_CANVAS_TOOLS];

/** All of the canvas server a room's agent gets: what its pages, questions and room need, and nothing that reaches past the room. */
export const ROOM_CANVAS_TOOLS = ["show", "ask", ROOM_HISTORY_TOOL, ROOM_CANVAS_TOOL, ROOM_TAG_TOOL, ROOM_REACT_TOOL];

/** All an agent you brought to work in a room's workspace has: the canvas here, and that workspace, where the room's machine decides what it may do. */
export const ROOMS_WORKSPACE_CANVAS_TOOLS = ["show", "ask", ROOM_READ_TOOL, ROOM_EDIT_TOOL, ROOM_RUN_TOOL];

export const APP_TOOLS = ["app_open", "apply", "app_state", "app_run"];

/** The canvas server's own tools, whose names a plugin's tools can't take. */
export const BUILT_IN_CANVAS_TOOLS = [...new Set([...PRE_ALLOWED_CANVAS_TOOLS, ...MEDIA_CANVAS_TOOLS, ...COMPUTER_CANVAS_TOOLS, ...ROOMS_WORKSPACE_CANVAS_TOOLS, ...APP_TOOLS, LAND_TOOL, PLUGIN_LOAD_TOOL])];
