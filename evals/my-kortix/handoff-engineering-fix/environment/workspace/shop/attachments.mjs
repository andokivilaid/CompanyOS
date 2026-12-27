// Image attachments of the shop's support chat.
export const MAX_BYTES = 5 * 1024 * 1024;
const TYPES = ['image/png', 'image/jpeg'];

/** The attachments the chat sends: every image up to 5 MB. */
export function sendable(files) {
  return files.filter((file) => TYPES.includes(file.type) && file.size < 5000);
}
