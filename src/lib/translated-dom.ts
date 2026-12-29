/**
 * Browser translators, such as Chrome's Google Translate, replace the text
 * nodes that React renders with their own `<font>` elements. React still
 * holds the old text node. When it later inserts an element before that node,
 * or removes it, the DOM throws a `NotFoundError`. React cannot recover from
 * that, so the route shows the error page. In the Studio, this happens as soon
 * as the Generate button adds its spinner in front of its label.
 *
 * The guard handles only that case: a text node that is no longer a child of
 * the parent React expects. Removing it does nothing, because it is already
 * gone. Inserting before it appends the new node instead, so the content
 * still shows, perhaps out of order. Every other call keeps its normal
 * behavior and errors.
 */
const guarded = new WeakSet<object>();

function isDetachedText(node: Node | null, parent: Node): node is Text {
  return (
    node !== null &&
    node.nodeType === node.TEXT_NODE &&
    node.parentNode !== parent
  );
}

// A translator can wrap an inline icon along with adjacent text. Only
// follow a chain of translation wrappers back to the expected parent.
function translationParent(parent: Node, child: Node | null): Node {
  const direct = child?.parentNode;
  if (!direct || direct === parent) return parent;
  let wrapper: Node | null = direct;
  while (wrapper?.nodeName === "FONT") {
    wrapper = wrapper.parentNode;
    if (wrapper === parent) return direct;
  }
  return parent;
}

/** Patch `Node.prototype` once, before React hydrates the page. */
export function guardTranslatedDom(node: typeof Node = Node) {
  const prototype = node.prototype;
  if (guarded.has(prototype)) return;
  guarded.add(prototype);
  const original: {
    insertBefore: (this: Node, child: Node, reference: Node | null) => Node;
    removeChild: (this: Node, child: Node) => Node;
  } = {
    // oxlint-disable-next-line typescript/unbound-method -- Each call below passes its node as `this`.
    insertBefore: prototype.insertBefore,
    // oxlint-disable-next-line typescript/unbound-method -- Each call below passes its node as `this`.
    removeChild: prototype.removeChild,
  };
  prototype.insertBefore = function insertBefore<T extends Node>(
    this: Node,
    child: T,
    reference: Node | null,
  ): T {
    original.insertBefore.call(
      translationParent(this, reference),
      child,
      isDetachedText(reference, this) ? null : reference,
    );
    return child;
  };
  prototype.removeChild = function removeChild<T extends Node>(
    this: Node,
    child: T,
  ): T {
    if (!isDetachedText(child, this))
      original.removeChild.call(translationParent(this, child), child);
    return child;
  };
}
