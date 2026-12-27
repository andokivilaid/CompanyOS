/**
 * The FUSE node table: nodeid ↔ the computer path it names.
 *
 * A node is a parent and a name, so a renamed directory moves every node
 * under it. The kernel counts lookups (LOOKUP, CREATE, MKDIR, a READDIRPLUS
 * entry) and gives them back with FORGET; a node is dropped when its count and
 * its children both reach zero. Node ids are never reused, so the generation
 * is always 0. Nodeid 1 is the root, the computer's `/`.
 */

export const ROOT = 1

export interface Node {
  readonly id: number
  parent: number
  name: string
  lookups: number
  children: number
  /** Unlinked or replaced by a rename: it names nothing on the computer any more. */
  detached: boolean
  /** Size and mtime at the last OPEN: an unchanged file keeps its page cache. */
  opened?: { size: number; mtimeMs: number }
}

const key = (parent: number, name: string) => `${parent}/${name}`

export class NodeTable {
  private readonly nodes = new Map<number, Node>([[ROOT, { id: ROOT, parent: ROOT, name: '', lookups: 1, children: 0, detached: false }]])
  private readonly byName = new Map<string, number>()
  private next = ROOT + 1

  get(id: number): Node | undefined {
    return this.nodes.get(id)
  }

  /** The computer path of a node, or null when it is gone or detached. */
  path(id: number): string | null {
    const parts: string[] = []
    let node = this.nodes.get(id)
    for (let depth = 0; node && depth < 4096; depth++) {
      if (node.id === ROOT) return `/${parts.reverse().join('/')}`
      if (node.detached) return null
      parts.push(node.name)
      node = this.nodes.get(node.parent)
    }
    return null
  }

  /** The node for `parent/name`, made when new. Its lookup count is the caller's to raise. */
  child(parent: number, name: string): Node {
    const existing = this.byName.get(key(parent, name))
    if (existing !== undefined) return this.nodes.get(existing)!
    const node: Node = { id: this.next++, parent, name, lookups: 0, children: 0, detached: false }
    this.nodes.set(node.id, node)
    this.byName.set(key(parent, name), node.id)
    this.nodes.get(parent)!.children++
    return node
  }

  /** `parent/name` as the kernel now holds it: one more lookup. */
  lookUp(parent: number, name: string): Node {
    const node = this.child(parent, name)
    node.lookups++
    return node
  }

  forget(id: number, count: number) {
    const node = this.nodes.get(id)
    if (!node || id === ROOT) return
    node.lookups = Math.max(0, node.lookups - count)
    this.dropIfUnused(node)
  }

  /** `parent/name` was unlinked, removed or replaced. Its node lives on until forgotten. */
  removed(parent: number, name: string) {
    const id = this.byName.get(key(parent, name))
    if (id === undefined) return
    this.byName.delete(key(parent, name))
    const node = this.nodes.get(id)!
    node.detached = true
    this.dropIfUnused(node)
  }

  moved(parent: number, name: string, newParent: number, newName: string) {
    this.removed(newParent, newName)
    const id = this.byName.get(key(parent, name))
    if (id === undefined || !this.nodes.has(newParent)) return
    this.byName.delete(key(parent, name))
    const node = this.nodes.get(id)!
    node.parent = newParent
    node.name = newName
    this.byName.set(key(newParent, newName), id)
    this.nodes.get(newParent)!.children++
    const old = this.nodes.get(parent)
    if (old) {
      old.children--
      this.dropIfUnused(old)
    }
  }

  dropIfUnused(node: Node) {
    if (node.id === ROOT || node.lookups > 0 || node.children > 0) return
    this.nodes.delete(node.id)
    if (this.byName.get(key(node.parent, node.name)) === node.id) this.byName.delete(key(node.parent, node.name))
    const parent = this.nodes.get(node.parent)
    if (!parent) return
    parent.children--
    this.dropIfUnused(parent)
  }
}
