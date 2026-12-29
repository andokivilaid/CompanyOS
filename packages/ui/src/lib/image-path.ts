/** Says which file a picture shows, on the picture or around it: its right-click menu copies the path. */
export const IMAGE_PATH = 'data-image-path';

/** The prop for a file on the agent's computer. No prop for a web address, inline bytes or a stored attachment. */
export function imagePathProps(path: string | null | undefined): { [IMAGE_PATH]?: string } {
  return path && /^\/(workspace|drives)\//.test(path) ? { [IMAGE_PATH]: path } : {};
}

export const imagePathOf = (image: Element): string | null => image.closest(`[${IMAGE_PATH}]`)?.getAttribute(IMAGE_PATH) ?? null;
