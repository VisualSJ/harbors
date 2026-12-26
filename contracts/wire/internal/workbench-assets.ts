// Both consumers live in <package>[/dist]/<module>/internal. Resolve from
// the installed module, never from a project opened by the user.
export function workbenchBuilds(moduleUrl: string): URL[] {
  return ['../../../../frontend/dist/', '../../../frontend/dist/'].map(path => new URL(path, moduleUrl))
}

export function workbenchAssetType(name: string): string | undefined {
  const extension = /^[\w-]+\.(js|css|woff2)$/.exec(name)?.[1]
  switch (extension) {
    case 'js': return 'text/javascript; charset=utf-8'
    case 'css': return 'text/css; charset=utf-8'
    case 'woff2': return 'font/woff2'
  }
}

export function extractWorkbenchHtmlBuildId(html: string): string | undefined {
  const metaMatch =
    /<meta\s+[^>]*name=["']harbor-build-id["'][^>]*content=["']([A-Za-z0-9._:@/-]{1,128})["']/i.exec(
      html
    )
  if (metaMatch?.[1]) return metaMatch[1]
  const scriptMatch = /\bsrc=["'](?:\.\/|\/)?assets\/([A-Za-z0-9._-]{1,128})\.js["']/i.exec(html)
  return scriptMatch?.[1]
}
