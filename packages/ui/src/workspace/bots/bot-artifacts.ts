import { parseArtifactUrl, type BotMessage } from '@kortix/sdk';
import { isArtifactLink } from '../../markdown/artifact-link';

/**
 * The Kortix artifacts a chat message shows under its text, as the URLs their
 * cards open: first the artifacts the message hands over (`artifacts`, in
 * their order), then every artifact link in its text (a Slack-style unfurl),
 * in reading order. Each artifact shows once: a link to an artifact the
 * message already hands over adds nothing. The text keeps its links.
 *
 * A link in the text unfurls only when it points at the app (`isArtifactLink`,
 * the rule markdown artifact links use), and every URL returned is the
 * artifact's own in-app path, never the host as typed: a card shows a real
 * artifact, so its click must open that artifact and never another site.
 */
export function messageArtifactUrls(message: Pick<BotMessage, 'text'> & { artifacts?: BotMessage['artifacts'] }): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (url: string, id: string | null) => {
    const parsed = parseArtifactUrl(url);
    const key = (id ?? parsed?.artifactId ?? '').toLowerCase();
    if (!parsed || !key || seen.has(key)) return;
    seen.add(key);
    out.push(parsed.projectId ? `/workspaces/${parsed.projectId}/artifacts/${parsed.artifactId}` : `/share/artifact/${parsed.artifactId}`);
  };
  for (const artifact of message.artifacts ?? []) if (artifact.url) add(artifact.url, artifact.artifact_id);
  for (const url of linkedUrls(message.text)) if (isArtifactLink(url)) add(url, null);
  return out;
}

/** A link in chat text: an absolute `http(s)` URL, or an app path (`/workspaces/…`, `/share/…`). */
const LINK = /(?:https?:\/\/|(?<![\w/.])\/(?=workspaces\/|projects\/|share\/))[^\s<>()[\]{}"'`]+/gi;
/** What may close a sentence around a link: never part of it. */
const TRAILING = /[.,;:!?*_~]+$/;

/** Every link in `text`, in reading order, with the punctuation that closes a sentence dropped. Pure. */
function linkedUrls(text: string): string[] {
  return [...(text ?? '').matchAll(LINK)].map((match) => match[0].replace(TRAILING, ''));
}
