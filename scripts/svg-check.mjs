// Strict icon subset, not a general XML parser: one SVG root, quoted attributes,
// paired/self-closing SVG drawing elements, whitespace text and XML entities.
// Declarations, comments, namespaces other than SVG, scripts and embedded HTML
// are outside this deliberately small subset.
const ELEMENTS = new Set(["svg", "g", "defs", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "title", "desc", "text", "tspan", "linearGradient", "radialGradient", "stop", "clipPath", "mask", "use", "symbol"])
const NAME = /^[A-Za-z_][A-Za-z0-9_.-]*/
function entitiesValid(text) {
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) return false
  let valid = true
  const rest = text.replace(/&(?:amp|lt|gt|quot|apos);|&#(?:[0-9]+|x[0-9a-fA-F]+);/g, (entity) => {
    if (entity.startsWith("&#")) {
      const hex = entity.startsWith("&#x")
      const point = Number.parseInt(entity.slice(hex ? 3 : 2, -1), hex ? 16 : 10)
      if (!(point === 9 || point === 10 || point === 13 || (point >= 32 && point <= 0xD7FF) || (point >= 0xE000 && point <= 0xFFFD) || (point >= 0x10000 && point <= 0x10FFFF))) valid = false
    }
    return ""
  })
  return valid && !rest.includes("&")
}
export function validateSVGIcon(svg) {
  if (typeof svg !== "string" || svg.includes("\uFFFD")) return false
  const stack = []
  let pos = 0
  let rooted = false
  let closed = false
  while (pos < svg.length) {
    if (svg[pos] !== "<") {
      const end = svg.indexOf("<", pos)
      const text = svg.slice(pos, end < 0 ? svg.length : end)
      if (text.includes("]]>") || !entitiesValid(text) || ((!stack.length || !["text", "tspan", "title", "desc"].includes(stack.at(-1))) && text.trim())) return false
      pos = end < 0 ? svg.length : end
      continue
    }
    pos += 1
    const closing = svg[pos] === "/"
    if (closing) pos += 1
    const match = NAME.exec(svg.slice(pos))
    if (!match || !ELEMENTS.has(match[0])) return false
    const name = match[0]
    pos += name.length
    if (closing) {
      while (/\s/.test(svg[pos] ?? "") && pos < svg.length) pos += 1
      if (svg[pos++] !== ">" || stack.pop() !== name) return false
      if (!stack.length) closed = true
      continue
    }
    if (closed || (!rooted && name !== "svg") || (rooted && !stack.length)) return false
    const attrs = new Map()
    let selfClosing = false
    for (;;) {
      const start = pos
      while (/\s/.test(svg[pos] ?? "") && pos < svg.length) pos += 1
      if (svg[pos] === ">") { pos += 1; break }
      if (svg.slice(pos, pos + 2) === "/>") { pos += 2; selfClosing = true; break }
      if (start === pos) return false
      const attr = NAME.exec(svg.slice(pos))
      if (!attr || attrs.has(attr[0]) || /^on/i.test(attr[0])) return false
      pos += attr[0].length
      while (/\s/.test(svg[pos] ?? "") && pos < svg.length) pos += 1
      if (svg[pos++] !== "=") return false
      while (/\s/.test(svg[pos] ?? "") && pos < svg.length) pos += 1
      const quote = svg[pos++]
      if (quote !== '"' && quote !== "'") return false
      const end = svg.indexOf(quote, pos)
      if (end < 0) return false
      const value = svg.slice(pos, end)
      if (value.includes("<") || !entitiesValid(value) || (attr[0] === "xmlns" && value !== "http://www.w3.org/2000/svg")) return false
      attrs.set(attr[0], value)
      pos = end + 1
    }
    if (!rooted) {
      if (attrs.get("xmlns") !== "http://www.w3.org/2000/svg") return false
      rooted = true
    }
    if (!selfClosing) stack.push(name)
    else if (!stack.length) closed = true
  }
  return rooted && closed && stack.length === 0
}
