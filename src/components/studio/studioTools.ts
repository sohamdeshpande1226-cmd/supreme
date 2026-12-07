import {
  CalendarIcon,
  ChartIcon,
  DocumentIcon,
  FolderIcon,
  ImageIcon,
  LayersIcon,
  ShareIcon,
  SmileyIcon,
  VideoIcon,
} from "@/components/icons";
import type { ComponentType, SVGProps } from "react";

type ToolIcon = ComponentType<SVGProps<SVGSVGElement>>;

export interface CreatorTool {
  /** Stable id, used to remember which card is open. */
  id: string;
  title: string;
  description: string;
  icon: ToolIcon;
  /**
   * True only for a tool that really produces output in this build.
   *
   * Drives the dashboard badge, so a card can never claim more than the tool
   * actually does. Every other tool stays a clearly-labelled preview.
   */
  isLive?: boolean;
  /**
   * Capabilities that do not exist in this build.
   *
   * These are listed openly on the tool's own screen so a card never looks
   * like it will do something it cannot. Nothing here is stubbed to look
   * functional.
   */
  notImplemented: readonly string[];
  /**
   * What wiring the tool would actually require. Stated plainly so the gap
   * between this preview and a working tool is never guessed at.
   */
  needs: string;
}

/**
 * The nine Creator Studio tools.
 *
 * Cards stay honest by construction: `isLive` marks tools that really work
 * in this build, `notImplemented` lists capabilities that genuinely do not
 * exist here, and `needs` says what is still missing. A description never
 * promises more than the tool behind it does, and nothing on this list posts
 * or publishes anything on the user's behalf.
 */
export const CREATOR_TOOLS: readonly CreatorTool[] = [
  {
    id: "photo-studio",
    title: "Photo Studio",
    description:
      "Crop, resize with presets, tune colours, add text, shapes and stickers, build collages, and export - all inside your browser.",
    icon: ImageIcon,
    isLive: true,
    notImplemented: [
      "Background removal and AI retouching",
      "Curves, hue shading and per-channel colour tools",
      "Editable project files (PSD) - imports and exports",
    ],
    needs:
      "Nothing to connect: every edit runs on a local canvas, so no upload, no key and no service are involved. Still missing are background removal and AI retouching, which would need an image-editing model this build does not have.",
  },
  {
    id: "video-studio",
    title: "Video Studio",
    description: "Video editing, captions, subtitles, and creative effects.",
    icon: VideoIcon,
    notImplemented: [
      "Trimming, splitting and transitions",
      "Automatic captions and subtitle tracks",
      "Effects, overlays and rendering",
    ],
    needs:
      "A server-side video pipeline. A browser tab cannot cut and re-encode video on its own.",
  },
  {
    id: "social-media-studio",
    title: "Social Media Studio",
    description:
      "Create Instagram posts, Reels, YouTube Shorts, and social media content.",
    icon: ShareIcon,
    notImplemented: [
      "Uploading Reels, Shorts or posts",
      "Direct publishing to Instagram or YouTube",
      "Connecting your accounts",
    ],
    needs:
      "Each platform's official API plus an authorised login from you. Automatic posting is deliberately not implemented.",
  },
  {
    id: "social-media-scheduler",
    title: "Social Media Scheduler",
    description:
      "Connect a Facebook Page, schedule text posts, and follow their publishing status.",
    icon: CalendarIcon,
    isLive: true,
    notImplemented: [
      "Instagram and YouTube - their APIs and consent flows are not wired yet",
      "Media uploads - only text posts can be scheduled",
      "Automatic publishing - no external scheduler calls the server's publish endpoint yet",
      "A confirmed live Facebook post - the flow is tested up to Facebook's own error responses, but no real post has been made",
    ],
    needs:
      "Your Facebook consent through the app (Meta keeps un-reviewed apps in development mode, so only your own account can connect) and an external cron trigger pointed at the server's publish endpoint. Connecting, scheduling, editing, deleting and log reading are live and tested; nothing is published without that trigger.",
  },
  {
    id: "video-analyzer",
    title: "Video Analyzer",
    description:
      "Analyze uploaded videos and generate summaries and improvement suggestions. Temporarily unavailable while the AI backend is upgraded.",
    icon: ChartIcon,
    notImplemented: [
      "Analysing videos longer than 3 minutes or larger than 20 MB",
      "Exporting timestamps as chapter or caption files",
      "Saving analyses to a project",
    ],
    needs:
      "The full upload and analysis UI is preserved, but the AI backend has been removed for now, so requests return a clear \"temporarily unavailable\" message. No analysis is ever invented.",
  },
  {
    id: "sticker-studio",
    title: "Sticker Studio",
    description: "Create custom stickers, emojis, and creative designs.",
    icon: SmileyIcon,
    notImplemented: [
      "Generating sticker artwork",
      "Transparent PNG export",
      "Emoji and sticker packs",
    ],
    needs:
      "An image generation API, which this build does not include and has no key for.",
  },
  {
    id: "thumbnail-maker",
    title: "AI Thumbnail Maker",
    description:
      "Design YouTube thumbnails and video covers. Temporarily unavailable while the AI backend is upgraded.",
    icon: LayersIcon,
    notImplemented: [
      "Bringing your own photo as the base image",
      "Exact pixel dimensions and multi-size export",
      "Saving thumbnails to a project",
    ],
    needs:
      "The prompt and preview UI is preserved, but image generation is temporarily unavailable until a new AI backend is connected. No placeholder or stock image is ever shown in place of a real generation.",
  },
  {
    id: "content-writer",
    title: "AI Content Writer",
    description:
      "Generate captions, hashtags, scripts, descriptions, and content ideas. Temporarily unavailable while the AI backend is upgraded.",
    icon: DocumentIcon,
    notImplemented: ["Saving drafts to a project", "Hashtag and caption presets"],
    needs:
      "The full brief and result UI is preserved, but the AI backend has been removed for now, so generating content returns a clear \"temporarily unavailable\" message. Nothing is ever fabricated in its place.",
  },
  {
    id: "creator-workspace",
    title: "Creator Workspace",
    description: "Organize and manage creative projects and generated content.",
    icon: FolderIcon,
    notImplemented: [
      "Project folders and organisation",
      "Storing generated files",
      "Search across projects",
    ],
    needs:
      "Storage and a data model for projects. Today the only thing kept is your chat history, on this device.",
  },
];
