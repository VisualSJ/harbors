// Return the original spelling. Decode local paths only at the read boundary.
export function inlineDestination(input: string, start: number) {
  let depth = 0
  for (let i = start; i < Math.min(start + 4097, input.length); i++) {
    const c = input[i]
    if (c === '\n') break
    if (c === '(') depth++
    if (c !== ')' || depth-- > 0) continue
    const raw = input.slice(start,i).trim()
    const value = raw.replace(/\s+("[^"]*"|'[^']*')$/, '').replace(/^<([^<>]+)>$/, '$1')
    return { value, end: i }
  }
  return null
}

export function bareResource(input: string, index: number) {
  if (index && !/[\s<（(：]/.test(input[index-1]!)) return null
  if (!/[hf/.]/i.test(input[index] ?? '')) return null
  const match = /^(?:https?:\/\/|file:\/\/\/|\.{1,2}\/|\/(?:Users|Volumes|home|tmp|private|var|mnt|opt)\/)[^\s<>"'\x60，。；！？）]+/i.exec(input.slice(index,index+4096))
  if (!match) return null
  let value = match[0].replace(/[.,;!]+$/, '')
  let balance = 0
  for (const c of value) balance += c === '(' ? 1 : c === ')' ? -1 : 0
  while (balance++ < 0 && value.endsWith(')')) value = value.slice(0,-1)
  return /^https?:\/\/.+/i.test(value) || /(?:\.\w{1,10}|\/(?:README|LICENSE|Dockerfile|Makefile))(?:[?#].*)?$/i.test(value) ? value : null
}

export function canOpenResource(path: string) {
  return /\.(?:glb|gltf|obj|fbx|stl|usdz|blend|png|jpe?g|webp|gif|avif|bmp|ico|pdf|mp[34]|webm|mov|m4[av]|wav|ogg|txt|md|markdown|csv|tsv|json|docx?|xlsx?|pptx?)$/i.test(path)
}
