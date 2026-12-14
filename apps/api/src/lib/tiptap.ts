/**
 * Renders TipTap editor JSON to HTML for bpat.ca.
 * Only the node and mark types below are allowed; anything else is dropped,
 * and every string is escaped, so stored posts can't inject markup.
 */
type Node = {
  type?: string
  text?: string
  attrs?: Record<string, unknown>
  marks?: { type?: string; attrs?: Record<string, unknown> }[]
  content?: Node[]
}

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const safeUrl = (u: unknown) => {
  const s = String(u ?? '')
  return /^(https?:|mailto:|\/(?!\/))/i.test(s) ? s : null
}

function marks(text: string, list: Node['marks']) {
  let out = esc(text)
  for (const m of list ?? []) {
    if (m.type === 'bold') out = `<strong>${out}</strong>`
    else if (m.type === 'italic') out = `<em>${out}</em>`
    else if (m.type === 'code') out = `<code>${out}</code>`
    else if (m.type === 'link') {
      const href = safeUrl(m.attrs?.href)
      if (href) out = `<a href="${esc(href)}">${out}</a>`
    }
  }
  return out
}

function render(node: Node): string {
  const inner = () => (node.content ?? []).map(render).join('')
  switch (node.type) {
    case 'doc':
      return inner()
    case 'text':
      return marks(node.text ?? '', node.marks)
    case 'paragraph':
      return `<p>${inner()}</p>`
    case 'heading': {
      const level = Math.min(4, Math.max(2, Number(node.attrs?.level) || 2))
      return `<h${level}>${inner()}</h${level}>`
    }
    case 'bulletList':
      return `<ul>${inner()}</ul>`
    case 'orderedList':
      return `<ol>${inner()}</ol>`
    case 'listItem':
      return `<li>${inner()}</li>`
    case 'blockquote':
      return `<blockquote>${inner()}</blockquote>`
    case 'codeBlock':
      return `<pre><code>${esc((node.content ?? []).map((n) => n.text ?? '').join(''))}</code></pre>`
    case 'hardBreak':
      return '<br>'
    case 'horizontalRule':
      return '<hr>'
    case 'image': {
      const src = safeUrl(node.attrs?.src)
      return src ? `<img src="${esc(src)}" alt="${esc(node.attrs?.alt)}">` : ''
    }
    default:
      return ''
  }
}

export const tiptapToHtml = (doc: unknown) => (doc && typeof doc === 'object' ? render(doc as Node) : '')

export const emptyDoc = () => ({ type: 'doc', content: [] })
