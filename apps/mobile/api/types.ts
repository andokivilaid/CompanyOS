/**
 * Shared sandbox file metadata used by the file preview sheet and files page.
 */

export interface SandboxFile {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  modified?: string;
  content?: string;
}
