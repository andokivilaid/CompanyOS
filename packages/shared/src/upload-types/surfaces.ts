/**
 * The allowlist of each upload surface. `catalogue` is every type in
 * ./catalogue.ts: a surface that feeds an agent's workspace takes documents,
 * images, audio, video, text, data, archives, fonts and design files. Every
 * other surface names the formats it takes; a file there is identified by its
 * bytes alone, whatever its name says.
 */
import type { SignatureId } from './signatures';

export interface UploadAllowlist {
  formats: 'catalogue' | readonly (SignatureId | 'svg')[];
  /** What to send, in the message of a refusal: "Upload <expects>." */
  expects: string;
}

const CATALOGUE: UploadAllowlist = {
  formats: 'catalogue',
  expects: 'a document, image, audio, video, text, data or archive file',
};

export const UPLOAD_SURFACES = {
  /** A file in the chat composer, and a `data:` file part of a prompt. */
  chat_attachment: CATALOGUE,
  /** A file saved with one session. */
  session_attachment: CATALOGUE,
  /** Files (the workspace Drive): one request or a block upload. */
  drive_file: CATALOGUE,
  /** A file put into a running session's workspace (web, mobile, `kortix sessions cp`). */
  workspace_file: CATALOGUE,
  /** A file of the workspace repository, saved from an editor. */
  repository_file: CATALOGUE,
  /** A file of an artifact. */
  artifact_file: CATALOGUE,
  /** A file a person sends an agent in Telegram, Discord, iMessage or a text message. */
  channel_message: CATALOGUE,
  /** A file an agent posts to Slack or Teams. */
  channel_post: CATALOGUE,
  /** A file staged for a connector call (an email attachment). */
  connector_attachment: CATALOGUE,
  /** The source archive of a Kortix App. */
  app_archive: { formats: ['gzip'], expects: 'a .tar.gz archive' },
  /** The workspace logo and icon. */
  branding_image: { formats: ['png', 'jpeg', 'webp', 'ico', 'svg'], expects: 'a PNG, JPEG, WebP, SVG or ICO image' },
  /** A person's profile picture. */
  avatar: { formats: ['png', 'jpeg', 'webp', 'gif', 'heif', 'avif'], expects: 'a PNG, JPEG, WebP, GIF or HEIC image' },
  /** A recording to transcribe: dictation and the gateway's transcription route. */
  audio_clip: { formats: ['matroska', 'ogg', 'm4a', 'mp4', 'mov', 'wav', 'flac', 'mp3'], expects: 'a WebM, Ogg, MP4/M4A, MP3, WAV or FLAC recording' },
  /** The screen video, audio and event lines a Kortix Capture device writes to the capture store. */
  capture_video: { formats: ['mp4'], expects: 'an MP4 video' },
  capture_audio: { formats: ['m4a', 'mp4'], expects: 'an M4A recording' },
  /** An action screenshot or app icon, checked when its URL is asked for. */
  capture_image: { formats: ['jpeg', 'png', 'webp', 'ico'], expects: 'a JPEG, PNG, WebP or ICO image' },
  capture_lines: { formats: ['zstd'], expects: 'a .jsonl.zst file' },
} as const satisfies Record<string, UploadAllowlist>;

export type UploadSurface = keyof typeof UPLOAD_SURFACES;
