// The sandbox only accepts data: and blob: images. Direct entry uses the public asset.
declare const WORKBENCH_MARK: string
const mark = typeof WORKBENCH_MARK === 'string' ? WORKBENCH_MARK : './favicon.svg'

export function HarborMark({ size = 16 }: { readonly size?: number }) {
  return <img src={mark} width={size} height={size} alt="" aria-hidden="true" />
}
