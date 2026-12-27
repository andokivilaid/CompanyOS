/** Every method the marketing canvases call. A new call in one of them goes here too. */
const METHODS = [
  'attachShader',
  'bindBuffer',
  'bufferData',
  'compileShader',
  'createBuffer',
  'createProgram',
  'createShader',
  'deleteBuffer',
  'deleteProgram',
  'deleteShader',
  'drawArrays',
  'enableVertexAttribArray',
  'getAttribLocation',
  'getProgramParameter',
  'getUniformLocation',
  'linkProgram',
  'shaderSource',
  'uniform1f',
  'uniform2f',
  'uniform3f',
  'uniform3fv',
  'useProgram',
  'vertexAttribPointer',
  'viewport',
] as const satisfies readonly (keyof WebGLRenderingContext)[];

/**
 * The canvas's WebGL context and its linked program, or null when it cannot draw. A
 * truthy context is not proof: automation browsers and anti-fingerprinting extensions
 * return stubs with some or none of the methods, and a context can be lost before or
 * during setup, where some browsers return null from the create calls. Unchecked, either
 * one throws in the caller's effect, and React then replaces the whole page with the
 * error page.
 */
export function openWebgl(
  canvas: HTMLCanvasElement,
  attributes: WebGLContextAttributes,
  vertex: string,
  fragment: string,
): { gl: WebGLRenderingContext; program: WebGLProgram } | null {
  const gl = canvas.getContext('webgl', attributes);
  if (!gl || METHODS.some((method) => typeof gl[method] !== 'function')) return null;

  const program = gl.createProgram();
  const vertexShader = gl.createShader(gl.VERTEX_SHADER);
  const fragmentShader = gl.createShader(gl.FRAGMENT_SHADER);
  if (!program || !vertexShader || !fragmentShader) return null;
  gl.shaderSource(vertexShader, vertex);
  gl.shaderSource(fragmentShader, fragment);
  for (const shader of [vertexShader, fragmentShader]) {
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    // Freed together with the program: an attached shader outlives its delete call.
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (gl.getProgramParameter(program, gl.LINK_STATUS)) return { gl, program };
  gl.deleteProgram(program);
  return null;
}
