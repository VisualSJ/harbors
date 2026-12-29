import mark from '../../public/favicon.svg?inline'

export function HarborMark({ size = 16 }: { readonly size?: number }) {
  return <img src={mark} width={size} height={size} alt="" aria-hidden="true" />
}
