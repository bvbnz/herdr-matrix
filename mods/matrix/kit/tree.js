// Walking Herdr's layout tree: the one helper the views used to copy.

/** The node with this id in a layout tree (from `layout()`), or null. */
export function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}
