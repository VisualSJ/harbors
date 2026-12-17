import { useContext, useEffect, useState } from 'react'
import { type TaskArtifact } from '@harbor/contracts'
import { Button, useI18n } from '../../design-system/index.js'
import { tasks as taskApi } from '../../state-tasks/index.js'
import { MarkdownContent, ResourceLink, ResourceContext, isLoopback } from '../../markdown-renderer/index.js'
import { taskMarkdown } from './task-view.js'

type Source = { id: number; version?: number; host?:string }
function useLabel() {
  const { locale } = useI18n()
  return (zh: string, en: string) => (locale === 'zh' ? zh : en)
}

function Resource({
  source,
  refId,
  title,
  kind
}: {
  source: Source
  refId: string
  title: string
  kind: 'image' | 'markdown' | 'file'
}) {
  const l = useLabel()
  const [content, setContent] = useState<string | null>()
  useEffect(() => {
    let live = true
    let url = ''
    void taskApi.asset({ ...source, ref: refId })
      .then((reply) => {
        if (!live) return
        if (!reply.ok) return setContent(null)
        const bytes = Uint8Array.from(atob(reply.value.data), (c) => c.charCodeAt(0))
        if (kind === 'markdown') return setContent(new TextDecoder().decode(bytes))
        url = URL.createObjectURL(
          new Blob([bytes], {
            type: kind === 'file' ? 'application/octet-stream' : reply.value.mime
          })
        )
        setContent(url)
      })
    return () => {
      live = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [refId, source.id, source.version, source.host, kind])
  if (content === undefined) return <small>{l('读取附件…', 'Loading…')}</small>
  if (!content) return <small role="alert">{l('附件不可用', 'Attachment unavailable')}</small>
  if (kind === 'markdown')
    return (
      <div className="task-document">
        <MarkdownContent parentFile={refId} content={taskMarkdown(content)} loadImages={false} />
      </div>
    )
  if (kind === 'file')
    return (
      <a download={title} href={content}>
        {l('下载附件', 'Download')} · {title}
      </a>
    )
  return (
    <figure>
      <figcaption>{title}</figcaption>
      <a href={content} target="_blank" rel="noreferrer">
        <img alt={title} src={content} />
      </a>
    </figure>
  )
}

function Item({ item, source }: { item: TaskArtifact; source: Source }) {
  const l = useLabel()
  const [show, setShow] = useState(false)
  const reader = useContext(ResourceContext)
  if ('url' in item && isLoopback(item.url) && reader?.forward)
    return <ResourceLink path={item.url}>{l('在原设备预览','Preview on source host')} · {item.url}</ResourceLink>
  if ('url' in item)
    return (
      <>
        <a href={item.url} target="_blank" rel="noopener noreferrer">
          {item.url} ↗
        </a>
        {item.type === 'browser' && (
          <>
            <Button size="sm" variant="secondary" onClick={() => setShow(!show)}>
              {show ? l('收起预览', 'Hide preview') : l('在此体验', 'Try here')}
            </Button>
            {show && (
              <>
                <iframe
                  title={item.title}
                  sandbox="allow-scripts allow-forms"
                  referrerPolicy="no-referrer"
                  src={item.url}
                />
                <small>
                  {l(
                    '若页面限制嵌入，请通过上方链接打开。',
                    'If embedding is blocked, open the link above.'
                  )}
                </small>
              </>
            )}
          </>
        )}
      </>
    )
  if (item.type === 'comparison')
    return (
      <div className="task-compare">
        <Resource kind="image" title={l('改版前', 'Before')} source={source} refId={item.before} />
        <Resource kind="image" title={l('改版后', 'After')} source={source} refId={item.after} />
      </div>
    )
  return <Resource source={source} title={item.title} refId={item.ref} kind={item.type} />
}

export function TaskAssets({ items, source }: { items: TaskArtifact[]; source: Source }) {
  const [index, select] = useState(0)
  const current = items[index]
  if (!current) return null
  return (
    <section className="task-assets">
      <div className="task-review-tabs">
        {items.map((item, i) => (
          <Button
            key={i}
            size="sm"
            variant={i === index ? 'secondary' : 'ghost'}
            aria-pressed={i === index}
            onClick={() => select(i)}
          >
            {item.title}
          </Button>
        ))}
      </div>
      <Item item={current} source={source} key={index} />
    </section>
  )
}
